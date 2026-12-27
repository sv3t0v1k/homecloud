import { assertVersionRequestActive } from "./file-version-request";
import { parseDatabaseSize } from "../common/database-size";
import { ownerAdmissionOperation } from "../uploads/owner-admission-replay";
import { BadRequestException, ConflictException, Injectable, NotFoundException, HttpException, HttpStatus, UnauthorizedException } from "@nestjs/common";
import type { UserInfo } from "../auth/jwt.strategy";
import { DataSource, EntityManager } from "typeorm";
import { StorageService } from "../storage/storage.service";
import { LEGACY_STORAGE_ID } from "../storage/storage-placement";
import { assertVisibleAncestors } from "./file-visibility";
import { acquireVersionProof, VersionObjectPlacement, VersionProofLease } from "./file-version-proof";
import { committedRestoreReceipt, enqueueHistoricalDeletion, restoreHistoricalPlacement, requireVersionActor, type RestoreRequest } from "./file-version-store";
import { FileVersionCleanupService } from "./file-version-cleanup.service";

interface Current extends VersionObjectPlacement {id:number;name:string;parentId:number|null;contentGeneration:string|null;contentSha256:string|null;contentSize:string|null;fileVersionLimit:number}
interface History extends VersionObjectPlacement {id:string;contentSha256:string|null;contentSize:string|null;createdAt:Date}
const hex=/^[0-9a-f]{64}$/;
@Injectable()
export class FileVersionsService {
  private activeProofs=0;
  constructor(private readonly db:DataSource,private readonly storage:StorageService,private readonly cleanup:FileVersionCleanupService) {}
  private async proof(placement:VersionObjectPlacement,expected?:string,signal?:AbortSignal):Promise<VersionProofLease> {
    if(this.activeProofs>=4) throw new HttpException("Version verification is busy",HttpStatus.TOO_MANY_REQUESTS);
    this.activeProofs++;
    try {
      const lease=await acquireVersionProof(this.storage,placement,expected,signal);
      let closed=false;
      return {...lease,close:()=>{if(!closed){closed=true;try{lease.close();}finally{this.activeProofs--;}}}};
    } catch(error){this.activeProofs--;throw error;}
  }
  private async current(manager:EntityManager,userId:number,fileId:number):Promise<Current> {
    if(!Number.isSafeInteger(fileId)||fileId<=0||fileId>2147483647) throw new BadRequestException("Invalid file ID");
    const [file]:Current[]=await manager.query(`SELECT f.id,f.name,f."parentId",f.size,f."storageLocationId",f."relativeObjectKey",f."storagePath",f."contentGeneration",f."contentSha256",f."contentSize",u."fileVersionLimit"
      FROM files f JOIN users u ON u.id=f."userId" WHERE f.id=$1 AND f."userId"=$2 AND u."isActive" AND NOT f."isFolder" AND NOT f."isDeleted"`,[fileId,userId]);
    if(!file || file.storageLocationId!==LEGACY_STORAGE_ID) throw new NotFoundException("File not found");
    await assertVisibleAncestors(manager,userId,file.parentId);
    return file;
  }
  private async history(manager:EntityManager,fileId:number,versionId:string):Promise<History> {
    const [row]:History[]=await manager.query(`SELECT id,size,"storageLocationId","relativeObjectKey","storagePath","contentSha256","contentSize","createdAt" FROM file_versions WHERE "fileId"=$1 AND id=$2`,[fileId,versionId]);
    if(!row || row.storageLocationId!==LEGACY_STORAGE_ID) throw new NotFoundException("File version not found");
    if(!hex.test(row.contentSha256??"")||row.contentSize!==row.size) throw new ConflictException({code:"FILE_VERSION_INTEGRITY",message:"Historical file identity is unverified"});
    return row;
  }
  async list(actor:UserInfo,fileId:number) {
    const userId=actor.userId;
    return this.db.transaction(async manager=>{
      await requireVersionActor(manager,userId,actor,false);
      const current=await this.current(manager,userId,fileId);
      const rows:{id:string;size:string;createdAt:Date;contentSha256:string|null;contentSize:string|null}[]=await manager.query(`SELECT id,size,"createdAt","contentSha256","contentSize" FROM file_versions WHERE "fileId"=$1 ORDER BY "createdAt" DESC,id LIMIT 100`,[fileId]);
      const [busy]=await manager.query(`SELECT EXISTS(SELECT 1 FROM file_version_operations WHERE "fileId"=$1 AND state='reserved') OR
        EXISTS(SELECT 1 FROM ssd_finalization_operations WHERE "fileId"=$1 AND "cleanupState"='pending') AS busy`,[fileId]);
      return {fileId:current.id,name:current.name,parentId:current.parentId,generation:current.contentGeneration,size:parseDatabaseSize(current.size,"Invalid file size"),limit:current.fileVersionLimit,busy:busy.busy===true,
        versions:rows.map(row=>({id:row.id,size:parseDatabaseSize(row.size,"Invalid historical file size"),createdAt:row.createdAt,verified:hex.test(row.contentSha256??"")&&row.contentSize===row.size}))};
    });
  }
  /** Always verify exact existing physical bytes for new replacement admissions.
   * Prior owner admission receipts are resolved in UploadsService itself: no
   * unnecessary read or stale-generation rejection on an exact lost ACK retry. */
  async prepareReplacement(actor:UserInfo,fileId:number,expectedGeneration:string|null,requestKey:string,signal?:AbortSignal):Promise<VersionProofLease|undefined> {
    assertVersionRequestActive(signal);
    const userId=actor.userId;
    ownerAdmissionOperation(userId,"session",requestKey,[]); // validate expiry before hashing
    const file=await this.db.transaction(async manager=>{
      await requireVersionActor(manager,userId,actor,false);
      const [prior]=await manager.query(`SELECT 1 FROM owner_admission_receipts WHERE "ownerId"=$1 AND kind='session' AND key=$2`,[userId,requestKey]);
      if(prior) return undefined;
      const row=await this.current(manager,userId,fileId);
      if(row.contentGeneration!==expectedGeneration) throw new ConflictException({code:"FILE_VERSION_CHANGED",message:"File content changed; reopen its history"});
      return row;
    });
    return file ? this.proof(file,hex.test(file.contentSha256??"")&&file.contentSize===file.size?file.contentSha256!:undefined,signal) : undefined;
  }
  async restore(request:RestoreRequest & {actor:UserInfo}) {
    if(!request.actor) throw new UnauthorizedException();
    const prepared=await this.db.transaction(async manager=>{
      const prior=await committedRestoreReceipt(manager,request);
      if(prior) return {prior};
      const current=await this.current(manager,request.userId,request.fileId);
      const historical=await this.history(manager,request.fileId,request.versionId);
      if(!hex.test(current.contentSha256??"")||current.contentSize!==current.size) throw new ConflictException({code:"FILE_VERSION_INTEGRITY",message:"Current file identity is unverified"});
      return {current,historical};
    });
    if(prepared.prior) return prepared.prior;
    const historical=await this.proof(prepared.historical!,prepared.historical!.contentSha256!,request.signal);
    try {
      const current=await this.proof(prepared.current!,prepared.current!.contentSha256!,request.signal);
      try{return await this.db.transaction(manager=>restoreHistoricalPlacement(manager,request,historical,current));}
      finally{current.close();}
    } finally{historical.close();}
  }
  async delete(request:RestoreRequest & {actor:UserInfo}):Promise<{cleanupPending:boolean}> {
    if(!request.actor) throw new UnauthorizedException();
    const result=await this.db.transaction(manager=>enqueueHistoricalDeletion(manager,request));
    if(!result.cleanupId) return {cleanupPending:false};
    try{return {cleanupPending:!(await this.cleanup.cleanup(result.cleanupId))};}
    catch{return {cleanupPending:true};}
  }
  async setLimit(actor:UserInfo,limit:number) {
    const userId=actor.userId;
    if(!Number.isInteger(limit)||limit<1||limit>100) throw new BadRequestException("Version limit must be between 1 and 100");
    await this.db.transaction(async manager=>{
      await requireVersionActor(manager,userId,actor);
      const [busy]=await manager.query(`SELECT EXISTS(SELECT 1 FROM file_version_operations WHERE "userId"=$1 AND state='reserved') AS busy`,[userId]);
      if(busy.busy) throw new ConflictException({code:"FILE_VERSION_BUSY",message:"File version operation is already in progress"});
      await manager.query(`UPDATE users SET "fileVersionLimit"=$2 WHERE id=$1`,[userId,limit]);
    });
    return {limit};
  }
}
