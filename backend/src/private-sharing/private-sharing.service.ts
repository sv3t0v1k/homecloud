import { BadRequestException, ConflictException, HttpException, Injectable, NotFoundException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { DataSource, EntityManager } from "typeorm";
import { UserInfo } from "../auth/jwt.strategy";
import { hasActiveAuthFamily } from "../auth/auth-family";
import { assertVisibleAncestors } from "../files/file-visibility";
import { officeKind, OFFICE_INPUT_LIMIT } from "../previews/isolated-preview/office-contract";
import { normalizeUserEmail } from "../users/user-email";

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const unavailable=()=>new NotFoundException("Private share unavailable");
export function privateGrantId(id:unknown):string { if(typeof id!=="string"||!UUID.test(id))throw unavailable();return id; }
export function privateFileId(id:unknown):number {
  if(typeof id!=="number"&&typeof id!=="string")throw new BadRequestException("Invalid file ID");
  if(!/^[1-9]\d{0,9}$/.test(String(id))||Number(id)>2147483647)throw new BadRequestException("Invalid file ID");
  return Number(id);
}
type FileRow={id:number;userId:number;name:string;size:string;mimeType:string|null;isFolder:boolean;isDeleted:boolean;folderId:number|null;parentId:number|null;updatedAt:Date;storagePath:string|null;storageLocationId:string|null;relativeObjectKey:string|null;contentGeneration:string|null};
type Grant={id:string;ownerUserId:number;recipientUserId:number;targetFileId:number;createdAt:Date;revokedAt:Date|null;ownerName:string;recipientName:string;recipientEmail:string;ownerActive:boolean;recipientActive:boolean};
type LockedUser={id:number;isActive:boolean;sessionVersion:string;legacyAccessRevoked:boolean;email:string};
const SAFE_MIMES=new Set(["image/jpeg","image/png","image/webp","image/gif","application/pdf","video/mp4","video/webm","video/ogg","audio/mp4","audio/webm","audio/ogg","audio/mpeg","audio/wav","audio/flac"]);
export const isPrivatePreviewMime=(mime:unknown)=>typeof mime==="string"&&SAFE_MIMES.has(mime);
export function privatePreviewKind(file:Pick<FileRow,"name"|"mimeType"|"size">):"native"|"text"|"office"|null {
  const office=officeKind(file.name);
  if(office)return Number(file.size)>0&&Number(file.size)<=OFFICE_INPUT_LIMIT?"office":null;
  if(isPrivatePreviewMime(file.mimeType))return "native";
  const mime=file.mimeType?.split(";",1)[0].trim().toLowerCase()??"";
  // Text is delivered only as inert UTF-8 text/plain, never rendered HTML.
  if(mime==="text/html"||mime==="application/xhtml+xml"||mime==="image/svg+xml")return null;
  if(mime.startsWith("text/")||["application/json","application/javascript","application/xml"].includes(mime))return "text";
  return null;
}

function pageInput(raw:Record<string,unknown>,kind:"grant"|"children"|"outgoing") {
  const keys=["cursor","query","limit",...(kind==="children"?["folderId"]:kind==="outgoing"?["fileId"]:[])];
  if(Object.keys(raw).some(key=>!keys.includes(key)))throw new BadRequestException("Invalid private share query");
  const limit=raw.limit??"25",query=raw.query??"";
  if(typeof limit!=="string"||!/^([1-9]|[1-4][0-9]|50)$/.test(limit)||typeof query!=="string"||query.length>200||[...query].some(ch=>ch.charCodeAt(0)<32))throw new BadRequestException("Invalid private share query");
  const cursor=raw.cursor===undefined?null:kind==="children"?privateFileId(raw.cursor):privateGrantId(raw.cursor);
  return {limit:Number(limit),query:query.trim(),cursor,fileId:kind==="outgoing"&&raw.fileId!==undefined?privateFileId(raw.fileId):null,folderId:kind==="children"?privateFileId(raw.folderId):null};
}
const fileColumns='f.id,f."userId",f.name,f.size::text AS size,f."mimeType",f."isFolder",f."isDeleted",f."folderId",f."parentId",f."updatedAt"';
const grantSelect=`SELECT g.*,o.name AS "ownerName",r.name AS "recipientName",r.email AS "recipientEmail",o."isActive" AS "ownerActive",r."isActive" AS "recipientActive" FROM private_share_grants g JOIN users o ON o.id=g."ownerUserId" JOIN users r ON r.id=g."recipientUserId"`;

@Injectable()
export class PrivateSharingService {
  private readonly attempts=new Map<number,{count:number;until:number}>();
  constructor(private readonly db:DataSource){}
  private chargeAttempt(id:number) {
    const now=Date.now();
    for(const [key,value] of this.attempts)if(value.until<=now)this.attempts.delete(key);
    const rate=this.attempts.get(id);
    if((rate&&rate.count>=30)||(!rate&&this.attempts.size>=4096))throw new HttpException("Too many private sharing attempts",429);
    if(rate)rate.count++;else this.attempts.set(id,{count:1,until:now+60_000});
  }
  async transact<T>(callback:(manager:EntityManager)=>Promise<T>):Promise<T> {
    try{return await this.db.transaction(async manager=>{
      await manager.query("SET LOCAL lock_timeout='1500ms'");
      await manager.query("SET LOCAL statement_timeout='2500ms'");
      return callback(manager);
    });}catch(error){
      const dbError=error as {code?:string;driverError?:{code?:string}};
      if(["55P03","57014","40P01"].includes(dbError?.driverError?.code??dbError?.code??""))throw new ServiceUnavailableException("Private shares temporarily unavailable");
      throw error;
    }
  }
  private async lockUsers(manager:EntityManager,ids:number[],write=false):Promise<Map<number,LockedUser>>{
    const rows:LockedUser[]=await manager.query(`SELECT id,"isActive","sessionVersion","legacyAccessRevoked",email FROM users WHERE id=ANY($1::int[]) ORDER BY id FOR ${write?"UPDATE":"SHARE"}`,[[...new Set(ids)].sort((a,b)=>a-b)]);
    return new Map(rows.map(row=>[row.id,row]));
  }
  private async assertActor(manager:EntityManager,user:UserInfo,locked:LockedUser|undefined){
    if(!locked||!locked.isActive||String(locked.sessionVersion)!==user.sessionVersion||
      (user.authFamilyId?!await hasActiveAuthFamily(manager,user.userId,user.authFamilyId):locked.legacyAccessRevoked))throw new UnauthorizedException();
  }
  private async findFile(manager:EntityManager,owner:number,id:number,content=false):Promise<FileRow>{
    const [file]:FileRow[]=await manager.query(`SELECT ${fileColumns}${content?',f."storagePath",f."storageLocationId",f."relativeObjectKey",f."contentGeneration"':''} FROM files f WHERE f.id=$1 AND f."userId"=$2 AND NOT f."isDeleted"`,[id,owner]);
    if(!file)throw unavailable();
    return file;
  }
  private async visible(manager:EntityManager,file:FileRow,ancestor?:number){
    if(file.isFolder){
      if(file.folderId===null)throw unavailable();
      const [mirror]=await manager.query('SELECT id FROM folders WHERE id=$1 AND "userId"=$2 AND NOT "isDeleted" AND "parentId" IS NOT DISTINCT FROM $3::int',[file.folderId,file.userId,file.parentId]);
      if(!mirror)throw unavailable();
      // A folder must be its unique consistent active mirror, not an alias.
      const [count]=await manager.query('SELECT count(*)::int AS n FROM files WHERE "folderId"=$1 AND "userId"=$2 AND "isFolder" AND NOT "isDeleted"',[file.folderId,file.userId]);
      if(count.n!==1)throw unavailable();
      await assertVisibleAncestors(manager,file.userId,file.folderId,ancestor);
    }else{
      if(file.folderId!==null)throw unavailable();
      await assertVisibleAncestors(manager,file.userId,file.parentId,ancestor);
    }
  }
  private async getGrant(manager:EntityManager,id:string):Promise<Grant>{
    const [row]:Grant[]=await manager.query(grantSelect+' WHERE g.id=$1',[id]);if(!row)throw unavailable();return row;
  }
  private row(grant:Grant,file:FileRow,outgoing=false){
    return {id:grant.id,ownerName:grant.ownerName,fileId:file.id,folderId:file.folderId,name:file.name,isFolder:file.isFolder,mimeType:file.mimeType,size:file.size,updatedAt:file.updatedAt,createdAt:grant.createdAt,revokedAt:grant.revokedAt,canPreview:!file.isFolder&&privatePreviewKind(file)!==null,...(outgoing?{recipientName:grant.recipientName,recipientEmail:grant.recipientEmail}:{})};
  }
  async create(user:UserInfo,raw:Record<string,unknown>){
    if(!raw||Object.keys(raw).some(key=>!["fileId","recipientEmail"].includes(key))||typeof raw.fileId!=="number"||typeof raw.recipientEmail!=="string"||raw.recipientEmail.length>512)throw new BadRequestException("Invalid private share request");
    const id=privateFileId(raw.fileId);
    this.chargeAttempt(user.userId);
    return this.transact(async manager=>{
      const email=await normalizeUserEmail(manager,raw.recipientEmail as string);
      const [recipient]=await manager.query('SELECT id FROM users WHERE email=$1',[email]);
      // The exact email is resolved once, then checked under sorted locks.
      const locks=await this.lockUsers(manager,[user.userId,...(recipient?[recipient.id]:[])],true);
      await this.assertActor(manager,user,locks.get(user.userId));
      const file=await this.findFile(manager,user.userId,id);
      await this.visible(manager,file);
      const selected=recipient?locks.get(recipient.id):undefined;
      if(!selected||!selected.isActive||selected.id===user.userId||selected.email!==email)throw new BadRequestException("Recipient unavailable");
      const [existing]=await manager.query('SELECT id FROM private_share_grants WHERE "ownerUserId"=$1 AND "recipientUserId"=$2 AND "targetFileId"=$3 AND "revokedAt" IS NULL',[user.userId,selected.id,id]);
      if(existing)return this.row(await this.getGrant(manager,existing.id),file,true);
      const [count]=await manager.query('SELECT count(*)::int AS total,count(*) FILTER(WHERE "revokedAt" IS NULL)::int AS active FROM private_share_grants WHERE "ownerUserId"=$1',[user.userId]);
      if(count.active>=1000||count.total>=10000)throw new ConflictException("Private share limit reached");
      const grantId=randomUUID();
      await manager.query('INSERT INTO private_share_grants(id,"ownerUserId","recipientUserId","targetFileId") VALUES($1,$2,$3,$4)',[grantId,user.userId,selected.id,id]);
      return this.row(await this.getGrant(manager,grantId),file,true);
    });
  }
  async revoke(user:UserInfo,rawId:unknown){
    const id=privateGrantId(rawId);
    return this.transact(async manager=>{
      const locks=await this.lockUsers(manager,[user.userId],true);
      await this.assertActor(manager,user,locks.get(user.userId));
      const [row]=await manager.query('SELECT id FROM private_share_grants WHERE id=$1 AND "ownerUserId"=$2 FOR UPDATE',[id,user.userId]);
      if(!row)throw unavailable();
      await manager.query('UPDATE private_share_grants SET "revokedAt"=GREATEST(clock_timestamp(),"createdAt") WHERE id=$1 AND "revokedAt" IS NULL',[id]);
      return {revoked:true};
    });
  }
  async authorize(manager:EntityManager,user:UserInfo,rawGrant:unknown,rawFile:unknown,content=false){
    const id=privateGrantId(rawGrant),fileId=privateFileId(rawFile);
    // Initial grant lookup is recipient scoped; owner is never caller supplied.
    const [binding]=await manager.query('SELECT "ownerUserId" FROM private_share_grants WHERE id=$1 AND "recipientUserId"=$2',[id,user.userId]);
    if(!binding)throw unavailable();
    const locks=await this.lockUsers(manager,[binding.ownerUserId,user.userId]);
    await this.assertActor(manager,user,locks.get(user.userId));
    if(!locks.get(binding.ownerUserId)?.isActive)throw unavailable();
    const grant=await this.getGrant(manager,id);
    if(grant.revokedAt||grant.ownerUserId!==binding.ownerUserId||grant.recipientUserId!==user.userId)throw unavailable();
    const root=await this.findFile(manager,grant.ownerUserId,grant.targetFileId);
    await this.visible(manager,root);
    const file=await this.findFile(manager,grant.ownerUserId,fileId,content);
    if(file.id!==root.id){
      if(!root.isFolder||root.folderId===null)throw unavailable();
      await this.visible(manager,file,root.folderId);
    }
    return {grant,root,file};
  }
  async outgoing(user:UserInfo,raw:Record<string,unknown>){
    const page=pageInput(raw,"outgoing");
    return this.transact(async manager=>{
      await this.assertActor(manager,user,(await this.lockUsers(manager,[user.userId])).get(user.userId));
      const grants:Grant[]=await manager.query(grantSelect+' JOIN files f ON f.id=g."targetFileId" AND f."userId"=g."ownerUserId" WHERE g."ownerUserId"=$1 AND ($2::uuid IS NULL OR g.id>$2) AND ($3::int IS NULL OR g."targetFileId"=$3) AND ($4=\'\' OR strpos(lower(f.name),lower($4))>0 OR strpos(lower(r.email),lower($4))>0) ORDER BY g.id LIMIT $5',[user.userId,page.cursor,page.fileId,page.query,page.limit+1]);
      const items=await Promise.all(grants.slice(0,page.limit).map(async grant=>{
        // Owner can still revoke grants on soft-deleted objects.
        const [file]:FileRow[]=await manager.query('SELECT '+fileColumns+' FROM files f WHERE f.id=$1 AND f."userId"=$2',[grant.targetFileId,user.userId]);
        return this.row(grant,file,true);
      }));
      return {items,nextCursor:grants.length>page.limit?grants[page.limit-1].id:null};
    });
  }
  async incoming(user:UserInfo,raw:Record<string,unknown>){
    const page=pageInput(raw,"grant");
    // Bounded candidate snapshot; every item independently re-authorized after all row locks.
    return this.transact(async manager=>{
      const grants:Grant[]=await manager.query(grantSelect+' JOIN files f ON f.id=g."targetFileId" AND f."userId"=g."ownerUserId" WHERE g."recipientUserId"=$1 AND g."revokedAt" IS NULL AND ($2::uuid IS NULL OR g.id>$2) AND ($3=\'\' OR strpos(lower(f.name),lower($3))>0) ORDER BY g.id LIMIT $4',[user.userId,page.cursor,page.query,page.limit+1]);
      const locks=await this.lockUsers(manager,[user.userId,...grants.map(grant=>grant.ownerUserId)]);
      await this.assertActor(manager,user,locks.get(user.userId));
      const items=[];
      for(const candidate of grants.slice(0,page.limit)){
        try {
          const grant=await this.getGrant(manager,candidate.id);
          if(grant.revokedAt||grant.recipientUserId!==user.userId||grant.ownerUserId!==candidate.ownerUserId||!locks.get(grant.ownerUserId)?.isActive)continue;
          const file=await this.findFile(manager,grant.ownerUserId,grant.targetFileId);
          await this.visible(manager,file);
          if(page.query&&!file.name.toLowerCase().includes(page.query.toLowerCase()))continue;
          items.push(this.row(grant,file));
        }catch(error){if(!(error instanceof NotFoundException))throw error;}
      }
      return {items,nextCursor:grants.length>page.limit?grants[page.limit-1].id:null};
    });
  }
  async children(user:UserInfo,rawId:unknown,raw:Record<string,unknown>){
    const id=privateGrantId(rawId),page=pageInput(raw,"children");
    return this.transact(async manager=>{
      // Resolve folder mirror from grant-scoped owner; never accept arbitrary path.
      const [candidate]=await manager.query('SELECT f.id FROM private_share_grants g JOIN files f ON f."userId"=g."ownerUserId" WHERE g.id=$1 AND g."recipientUserId"=$2 AND f."folderId"=$3 AND f."isFolder" AND NOT f."isDeleted" LIMIT 1',[id,user.userId,page.folderId]);
      if(!candidate)throw unavailable();
      const {grant,file,root}=await this.authorize(manager,user,id,candidate.id);
      if(!file.isFolder||file.folderId!==page.folderId)throw unavailable();
      const files:FileRow[]=await manager.query('SELECT '+fileColumns+' FROM files f WHERE f."userId"=$1 AND f."parentId"=$2 AND NOT f."isDeleted" AND ($3::int IS NULL OR f.id>$3) AND ($4=\'\' OR strpos(lower(f.name),lower($4))>0) ORDER BY f.id LIMIT $5',[grant.ownerUserId,file.folderId,page.cursor,page.query,page.limit+1]);
      const items=[];
      for(const child of files.slice(0,page.limit)){
        try{await this.visible(manager,child,file.folderId!);items.push(this.row(grant,child));}catch(error){if(!(error instanceof NotFoundException))throw error;}
      }
      return {items,nextCursor:files.length>page.limit?String(files[page.limit-1].id):null,currentFolder:this.row(grant,file),parentFolderId:file.id===root.id?null:file.parentId};
    });
  }
}
