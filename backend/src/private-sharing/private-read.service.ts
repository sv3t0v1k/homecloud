import { BadRequestException, HttpException, Injectable, NotFoundException, OnModuleDestroy, UnauthorizedException, UnsupportedMediaTypeException } from "@nestjs/common";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { EntityManager } from "typeorm";
import { UserInfo } from "../auth/jwt.strategy";
import { FileEntity } from "../entities/file.entity";
import { NativeDownloadSlots } from "../files/native-download-slots";
import { StorageService } from "../storage/storage.service";
import { viewerFingerprint } from "../viewer/viewer-content";
import { officePreviews } from "../previews/office-preview";
import { isPrivatePreviewMime, privateFileId, privateGrantId, privatePreviewKind, PrivateSharingService } from "./private-sharing.service";

const PREVIEW_TTL=15*60_000,DOWNLOAD_TTL=2*60*60_000,MAX_DERIVATIVE_BYTES=16*1024**2;
type Purpose="download"|"preview";
export type PrivateReadSession={id:string;grantId:string;fileId:number;actor:UserInfo;purpose:Purpose;tokenHash:Buffer;identity:string;name:string;mimeType:string;size:number;previewKind?:"native"|"text"|"office";truncated?:boolean;derivative?:Buffer;expires:number;published:boolean;activeReads:number;activeNativeGets:number;nativeGetFailed:boolean;lastSettledAt?:number};
const missing=()=>new NotFoundException("Private read unavailable");
const tooMany=()=>new HttpException("Too many private read sessions",429);
const digest=(token:string)=>createHash("sha256").update(token).digest();
export const privateSessionPath=(grantId:string,fileId:number,id:string)=>`/uploads/session/hc-private-v1-${grantId}.${fileId}.${id}`;

@Injectable()
export class PrivateReadService implements OnModuleDestroy {
  private readonly sessions=new Map<string,PrivateReadSession>();
  private derivativeBytes=0;
  private readonly preparationSlots=new NativeDownloadSlots();
  private readonly pruning=setInterval(()=>this.prune(),60_000).unref();
  onModuleDestroy(){clearInterval(this.pruning);this.sessions.clear();this.derivativeBytes=0;}
  constructor(private readonly sharing:PrivateSharingService,private readonly storage:StorageService){}
  private clear(id:string){
    const old=this.sessions.get(id);
    if(old?.derivative)this.derivativeBytes-=old.derivative.length;
    this.sessions.delete(id);
  }
  private prune(){
    const now=performance.now();
    for(const [id,item] of this.sessions)if(item.expires<=now)this.clear(id);
  }
  private assertLive(session:PrivateReadSession){
    if(!session.published||session.expires<=performance.now()||this.sessions.get(session.id)!==session)throw missing();
  }
  private reclaimCompletedDownload(userId:number){
    let oldest:PrivateReadSession|undefined;
    for(const entry of this.sessions.values()){
      if(entry.actor.userId!==userId||entry.purpose!=="download"||!entry.published||entry.activeReads!==0||entry.lastSettledAt===undefined)continue;
      if(!oldest||entry.lastSettledAt<oldest.lastSettledAt!)oldest=entry;
    }
    if(!oldest)throw tooMany();
    this.clear(oldest.id);
  }
  beginRead(session:PrivateReadSession,isGet:boolean){
    this.assertLive(session);session.activeReads++;
    const native=isGet&&session.purpose==="download";
    if(native){
      if(session.activeNativeGets===0){session.lastSettledAt=undefined;session.nativeGetFailed=false;}
      session.activeNativeGets++;
    }
    let held=true;
    return (completed:boolean)=>{
      if(!held)return;held=false;session.activeReads--;
      if(native){
        if(!completed)session.nativeGetFailed=true;
        session.activeNativeGets--;
        if(session.activeNativeGets===0&&!session.nativeGetFailed&&this.sessions.get(session.id)===session)session.lastSettledAt=performance.now();
      }
    };
  }
  abandonPrepared(id:string,token:string){
    const session=this.sessions.get(id);
    if(session&&session.activeReads===0&&session.lastSettledAt===undefined&&timingSafeEqual(session.tokenHash,digest(token)))this.clear(id);
  }
  private actorMatches(a:UserInfo,b:UserInfo){
    return a.userId===b.userId&&a.sessionVersion===b.sessionVersion&&a.authFamilyId===b.authFamilyId;
  }
  private async authorize(manager:EntityManager,actor:UserInfo,grantId:string,fileId:number):Promise<FileEntity>{
    if(!actor.authFamilyId)throw new UnauthorizedException("Private read requires an active login");
    const authorized=await this.sharing.authorize(manager,actor,grantId,fileId,true);
    // The full typed storage record is fetched using the owner derived only
    // from the live grant, while the same two account locks remain held.
    const file=await manager.findOne(FileEntity,{where:{id:authorized.file.id,userId:authorized.grant.ownerUserId,isDeleted:false,isFolder:false}});
    if(!file||!file.storagePath)throw missing();
    return file;
  }
  private fingerprint(file:FileEntity) {
    let fd:number|undefined;
    try{
      fd=this.storage.openReadOnlyFileSecure(this.storage.resolveFilePath(file));
      const snapshot=viewerFingerprint(fd,file.contentGeneration);
      if(String(snapshot.size)!==String(file.size))throw missing();
      return snapshot;
    }catch{throw missing();}finally{if(fd!==undefined)closeSync(fd);}
  }
  private async capture(actor:UserInfo,grantId:string,fileId:number){
    return this.sharing.transact(async manager=>{
      const file=await this.authorize(manager,actor,grantId,fileId);
      return {file,...this.fingerprint(file)};
    });
  }
  private async check(actor:UserInfo,grantId:string,fileId:number,identity:string){
    const current=await this.capture(actor,grantId,fileId);
    if(current.identity!==identity)throw missing();
    return current;
  }
  async prepare(actor:UserInfo,rawGrant:unknown,rawFile:unknown,body:Record<string,unknown>,signal?:AbortSignal){
    if(!actor.authFamilyId)throw new UnauthorizedException("Private read requires an active login");
    if(!body||Object.keys(body).length!==1||(body.purpose!=="download"&&body.purpose!=="preview"))throw new BadRequestException("Invalid private read purpose");
    const purpose=body.purpose as Purpose,grantId=privateGrantId(rawGrant),fileId=privateFileId(rawFile);
    const release=this.preparationSlots.acquire(actor.userId,fileId);
    const assertConnected=()=>{if(signal?.aborted)throw missing();};
    let reservedId:string|undefined;
    try{
      const before=await this.capture(actor,grantId,fileId);assertConnected();
      let mimeType="application/octet-stream",size=before.size,derivative:Buffer|undefined,previewKind:PrivateReadSession["previewKind"],truncated=false;
      if(purpose==="preview"){
        previewKind=privatePreviewKind({...before.file,size:String(before.file.size)})??undefined;
        if(!previewKind)throw new UnsupportedMediaTypeException("Private preview unavailable");
        if(previewKind==="native"){
          const probe=await this.storage.probeViewerOriginal(before.file,signal);
          if(probe.identity!==before.identity||!isPrivatePreviewMime(probe.mimeType))throw missing();
          mimeType=probe.mimeType;size=probe.size;
        }else if(previewKind==="text"){
          const snapshot=await this.storage.readPreviewSnapshot(before.file,"text",signal);
          let content:string;
          try{content=new TextDecoder("utf-8",{fatal:true}).decode(snapshot.data,{stream:snapshot.truncated});}
          catch{throw new UnsupportedMediaTypeException("Private preview requires UTF-8");}
          if(/(?![\t\r\n])\p{Cc}/u.test(content))throw new UnsupportedMediaTypeException("Private preview requires UTF-8");
          mimeType="text/plain";derivative=Buffer.from(content,"utf8");size=derivative.length;truncated=snapshot.truncated;
        }else{
          derivative=await officePreviews.get(async current=>{
            const first=await this.check(actor,grantId,fileId,before.identity);
            const bytes=await this.storage.readPreviewSnapshot(first.file,"media",current);
            if(bytes.truncated)throw missing();
            return {key:["private",actor.userId,grantId,fileId,before.identity],name:first.file.name,data:bytes.data};
          },async(_,current)=>{
            current.throwIfAborted();await this.check(actor,grantId,fileId,before.identity);current.throwIfAborted();
          },signal);
          mimeType="application/pdf";size=derivative.length;
        }
      }
      // Issue only in a fresh locked admission after probe/conversion.
      const prepared=await this.sharing.transact(async manager=>{
        const file=await this.authorize(manager,actor,grantId,fileId);
        if(this.fingerprint(file).identity!==before.identity)throw missing();
        assertConnected();this.prune();
        let own=0;
        for(const item of this.sessions.values())if(item.actor.userId===actor.userId&&item.purpose===purpose)own++;
        if(this.derivativeBytes+(derivative?.length??0)>MAX_DERIVATIVE_BYTES)throw tooMany();
        if(purpose==="preview"&&own>=8)throw tooMany();
        if(purpose==="download"&&(own>=64||this.sessions.size>=10000))this.reclaimCompletedDownload(actor.userId);
        if(this.sessions.size>=10000)throw tooMany();
        const id=randomUUID(),token=randomBytes(32).toString("hex"),ttl=purpose==="preview"?PREVIEW_TTL:DOWNLOAD_TTL;
        const session:PrivateReadSession={id,grantId,fileId,actor:{userId:actor.userId,email:"",sessionVersion:actor.sessionVersion,authFamilyId:actor.authFamilyId},purpose,tokenHash:digest(token),identity:before.identity,name:file.name,mimeType,size,previewKind,truncated,derivative,expires:performance.now()+ttl,published:false,activeReads:0,activeNativeGets:0,nativeGetFailed:false};
        reservedId=id;this.sessions.set(id,session);this.derivativeBytes+=derivative?.length??0;
        return {id,token,ttl,metadata:{sessionId:id,name:file.name,mimeType,size,contentPath:privateSessionPath(grantId,fileId,id)+"/complete",expiresInSeconds:ttl/1000,...(purpose==="preview"?{previewKind,truncated}:{})}};
      });
      // A reservation counts toward all limits, but credentials are usable
      // only once the database admission transaction really committed.
      assertConnected();
      const session=this.sessions.get(prepared.id);
      if(!session)throw missing();
      session.published=true;
      return prepared;
    }catch(error){if(reservedId)this.clear(reservedId);throw error;}
    finally{release();}
  }
  credential(rawGrant:unknown,rawFile:unknown,rawSession:unknown,token:string|undefined){
    const grantId=privateGrantId(rawGrant),fileId=privateFileId(rawFile),id=privateGrantId(rawSession);
    this.prune();
    const session=this.sessions.get(id);
    if(!session||!session.published||session.grantId!==grantId||session.fileId!==fileId||!token||!(/^[0-9a-f]{64}$/.test(token))||!timingSafeEqual(session.tokenHash,digest(token)))throw missing();
    return session;
  }
  async withContent<T>(session:PrivateReadSession,access:(file:FileEntity,manager:EntityManager)=>Promise<T>|T){
    return this.sharing.transact(async manager=>{
      this.assertLive(session);
      const file=await this.authorize(manager,session.actor,session.grantId,session.fileId);
      this.assertLive(session);
      return access(file,manager);
    }).catch(error=>{
      if(error instanceof UnauthorizedException||error instanceof NotFoundException){this.clear(session.id);throw missing();}
      throw error;
    });
  }
  verify(session:PrivateReadSession,file:FileEntity,fd:number){
    this.assertLive(session);
    if(viewerFingerprint(fd,file.contentGeneration).identity!==session.identity)throw missing();
  }
  async recheck(session:PrivateReadSession,assertConnected:()=>void=()=>{}){
    return this.withContent(session,file=>{
      assertConnected();if(this.fingerprint(file).identity!==session.identity)throw missing();assertConnected();
    });
  }
  async renew(session:PrivateReadSession,actor:UserInfo){
    if(session.purpose!=="preview"||!this.actorMatches(session.actor,actor))throw missing();
    await this.recheck(session);
    this.assertLive(session);session.expires=performance.now()+PREVIEW_TTL;
    return PREVIEW_TTL;
  }
  async close(session:PrivateReadSession,actor:UserInfo){
    if(!this.actorMatches(session.actor,actor))throw missing();
    this.clear(session.id);
  }
}
