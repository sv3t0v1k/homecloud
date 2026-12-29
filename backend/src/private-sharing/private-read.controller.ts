import { Body, Controller, Delete, Get, Head, HttpCode, HttpException, NotFoundException, Param, Post, Req, Res, UseGuards } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { Request,Response } from "express";
import { performance } from "node:perf_hooks";
import { JwtGuard } from "../auth/guards/jwt.guard";
import type { UserInfo } from "../auth/jwt.strategy";
import type { FilesService } from "../files/files.service";
import { streamOriginalDownload, parseDownloadRange } from "../files/files.controller";
import { NativeDownloadSlots } from "../files/native-download-slots";
import { StorageService } from "../storage/storage.service";
import { assertViewerLease, monitorViewerStream } from "../viewer/viewer-stream-lease";
import { attachmentContentDisposition } from "../common/content-disposition";
import { PrivateReadService, privateSessionPath, PrivateReadSession } from "./private-read.service";
import { privateFileId, privateGrantId } from "./private-sharing.service";

const COOKIE="hc_private_read";
class PrivatePreviewSlots {
  private total=0;
  private readonly users=new Map<number,number>();
  private readonly sessions=new Map<string,number>();
  acquire(session:PrivateReadSession){
    const user=session.actor.userId,key=session.id;
    if(this.total>=64||(this.users.get(user)??0)>=16||(this.sessions.get(key)??0)>=8)throw new HttpException("Too many active private preview reads",429);
    this.total++;this.users.set(user,(this.users.get(user)??0)+1);this.sessions.set(key,(this.sessions.get(key)??0)+1);
    let held=true;
    return ()=>{if(!held)return;held=false;this.total--;this.drop(this.users,user);this.drop(this.sessions,key);};
  }
  private drop<K>(map:Map<K,number>,key:K){const remaining=(map.get(key)??1)-1;if(remaining)map.set(key,remaining);else map.delete(key);}
}
const headers={"Cache-Control":"private, no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff","Cross-Origin-Resource-Policy":"same-origin"};
function sameOrigin(req:Request){
  const site=req.headers["sec-fetch-site"];
  if(site!==undefined&&site!=="same-origin"&&site!=="none")throw new NotFoundException("Private read unavailable");
  // Browser Fetch Metadata is authoritative for same-origin requests. A
  // trusted ingress may normalize Host (e.g. omit a non-default fixture port).
  if(site!=="same-origin"&&req.headers.origin){
    try{if(new URL(req.headers.origin).host!==req.headers.host)throw new Error();}catch{throw new NotFoundException("Private read unavailable");}
  }
}
function cookie(req:Request){
  const matches=(req.headers.cookie??"").split(";").map(value=>value.trim()).filter(value=>value.startsWith(COOKIE+"="));
  return matches.length===1?matches[0].slice(COOKIE.length+1):undefined;
}
@Controller("private-shares/:grantId/files/:fileId")
export class PrivateReadController {
  private readonly slots=new NativeDownloadSlots();
  private readonly previewSlots=new PrivatePreviewSlots();
  constructor(private readonly reader:PrivateReadService,private readonly storage:StorageService,private readonly config:ConfigService){}
  private options(grant:string,file:number,id:string){
    return {path:"/api/v1"+privateSessionPath(grant,file,id),httpOnly:true,sameSite:"strict" as const,secure:this.config.get("NODE_ENV")==="production"};
  }
  @Post("prepare")
  @HttpCode(200)
  @UseGuards(JwtGuard)
  async prepare(@Req() req:Request & {user:UserInfo},@Res({passthrough:true}) res:Response,@Param("grantId") rawGrant:string,@Param("fileId") rawFile:string,@Body() body:Record<string,unknown>){
    res.set(headers);sameOrigin(req);
    const grant=privateGrantId(rawGrant),file=privateFileId(rawFile),controller=new AbortController();
    let prepared:Awaited<ReturnType<PrivateReadService["prepare"]>>|undefined;
    const abort=()=>{
      controller.abort();
      if(prepared&&!res.headersSent)this.reader.abandonPrepared(prepared.id,prepared.token);
    };
    res.once("close",abort);if(res.destroyed)abort();
    try{
      prepared=await this.reader.prepare(req.user,grant,file,body,controller.signal);
      if(controller.signal.aborted){this.reader.abandonPrepared(prepared.id,prepared.token);return;}
      res.cookie(COOKIE,prepared.token,{...this.options(grant,file,prepared.id),maxAge:prepared.ttl});
      return prepared.metadata;
    }catch(error){if(prepared&&!res.headersSent)this.reader.abandonPrepared(prepared.id,prepared.token);throw error;}
    finally{
      if(!prepared||controller.signal.aborted)res.off("close",abort);
      else res.once("finish",()=>res.off("close",abort));
    }
  }
  @Head(":sessionId/content")
  head(@Req() req:Request,@Res() res:Response,@Param("grantId") grant:string,@Param("fileId") file:string,@Param("sessionId") id:string){
    return this.content(req,res,grant,file,id);
  }
  @Get(":sessionId/content")
  async content(@Req() req:Request,@Res() res:Response,@Param("grantId") grant:string,@Param("fileId") file:string,@Param("sessionId") id:string){
    res.set(headers);sameOrigin(req);
    const session=this.reader.credential(grant,file,id,cookie(req));
    const release=session.purpose==="preview"?this.previewSlots.acquire(session):this.slots.acquire(session.actor.userId,session.fileId);
    let endRead:(received:boolean)=>void;
    try{endRead=this.reader.beginRead(session,req.method==="GET");}catch(error){release();throw error;}
    let settled=false,ended=res.destroyed||res.writableFinished,released=false;
    const finish=()=>{ended=true;maybeRelease();};
    const maybeRelease=()=>{
      if(settled&&ended&&!released){
        released=true;res.off("finish",finish);res.off("close",finish);
        endRead(req.method==="GET"&&res.writableFinished&&res.headersSent&&(res.statusCode===200||res.statusCode===206));
        release();
      }
    };
    res.once("finish",finish);res.once("close",finish);
    try{
      if(ended)return;
      const started=performance.now();
      if(session.derivative!==undefined){
        await this.derivative(req,res,session,started);
        return;
      }
      // Narrow callback-only adapter. No owner identity, owner endpoint or
      // owner capability is supplied/issued: authorize inside the grant transaction.
      const source:Pick<FilesService,"withVisibleContentFile">={
        withVisibleContentFile:<T>(recipient:number,fileId:number,callback:Parameters<FilesService["withVisibleContentFile"]>[2])=>{
          if(recipient!==session.actor.userId||fileId!==session.fileId)throw new NotFoundException("Private read unavailable");
          return this.reader.withContent(session,callback) as Promise<T>;
        }
      };
      const scope={method:req.method,headers:req.headers,user:{userId:session.actor.userId}};
      if(session.purpose==="download"){
        await streamOriginalDownload(source,this.storage,scope,file,res,undefined,{
          expectedETag:'"'+session.identity+'"',
          admit:async()=>undefined,
        });
      }else{
        await streamOriginalDownload(source,this.storage,scope,file,res,{
          admit:async(file,_manager,fd)=>{
            this.reader.verify(session,file,fd);
            return {mimeType:session.mimeType,verify:()=>this.reader.verify(session,file,fd)};
          },
          assertConnected:()=>assertViewerLease(started),
          monitor:response=>monitorViewerStream(response,started,assertLive=>this.reader.recheck(session,assertLive)),
        });
      }
    }catch(error){
      // A refused admission cannot own a live file stream. Release its slot
      // now; successful native streams keep it until finish/close even if
      // their first asynchronous read has not yet sent HTTP headers.
      ended=true;throw error;
    }finally{settled=true;ended||=res.destroyed||res.writableFinished;maybeRelease();}
  }
  private async derivative(req:Request,res:Response,session:PrivateReadSession,started:number){
    const content=session.derivative!;
    await this.reader.recheck(session,()=>{assertViewerLease(started);if(res.destroyed)throw new NotFoundException("Private read unavailable");});
    if(res.destroyed)return;
    const range=parseDownloadRange(req.headers.range,content.length);
    res.set({"Content-Type":session.mimeType==="text/plain"?"text/plain; charset=utf-8":"application/pdf","Content-Disposition":attachmentContentDisposition(session.name),"Accept-Ranges":"bytes"});
    if(range.type==="unsatisfiable"){res.status(416).set("Content-Range",`bytes */${content.length}`).end();return;}
    const bytes=range.type==="none"?content:content.subarray(range.start,range.end+1);
    if(range.type!=="none")res.status(206).set("Content-Range",`bytes ${range.start}-${range.end}/${content.length}`);
    res.set("Content-Length",String(bytes.length));
    if(req.method==="HEAD")res.end();else{monitorViewerStream(res,started,assertLive=>this.reader.recheck(session,assertLive));res.end(bytes);}
  }
  @Post(":sessionId/renew")
  @UseGuards(JwtGuard)
  @HttpCode(200)
  async renew(@Req() req:Request & {user:UserInfo},@Res({passthrough:true}) res:Response,@Param("grantId") grant:string,@Param("fileId") file:string,@Param("sessionId") id:string){
    res.set(headers);sameOrigin(req);
    const token=cookie(req),session=this.reader.credential(grant,file,id,token);
    const ttl=await this.reader.renew(session,req.user);
    res.cookie(COOKIE,token!,{...this.options(grant,session.fileId,id),maxAge:ttl});
    return {expiresInSeconds:ttl/1000};
  }
  @Delete(":sessionId/session")
  @UseGuards(JwtGuard)
  @HttpCode(204)
  async end(@Req() req:Request & {user:UserInfo},@Res({passthrough:true}) res:Response,@Param("grantId") grant:string,@Param("fileId") file:string,@Param("sessionId") id:string){
    res.set(headers);sameOrigin(req);
    const session=this.reader.credential(grant,file,id,cookie(req));
    await this.reader.close(session,req.user);
    res.clearCookie(COOKIE,this.options(grant,session.fileId,id));
  }
}
