import { findOwnerAdmissionReceipt, ownerAdmissionOperation } from "../uploads/owner-admission-replay";
import { assertVersionRequestActive } from "./file-version-request";
import { recordFileActivity } from "../activity/activity-store";
import type { VerifiedVersionProof } from "./file-version-proof";
import { createHash, randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, NotFoundException, UnauthorizedException } from "@nestjs/common";
import type { UserInfo } from "../auth/jwt.strategy";
import { sessionVersionMatches } from "../auth/session-token";
import type { EntityManager } from "typeorm";
import { LEGACY_UPLOAD_WORKSPACE_ID, SSD_UPLOAD_WORKSPACE_ID } from "../entities/upload-workspace.entity";
import { canAddStorageBytes, readStorageCommitments } from "../storage/storage-accounting";
import { LEGACY_STORAGE_ID, validateObjectKey } from "../storage/storage-placement";
import { assertVisibleAncestors } from "./file-visibility";

export interface ReplacementAdmission { fileId: number; expectedGeneration: string | null; currentProof?: VerifiedVersionProof; actor?: UserInfo; signal?:AbortSignal }
export const FILE_VERSION_PUBLICATION = Symbol("FILE_VERSION_PUBLICATION");

export interface VersionRequest {
  requestId: string;
  userId: number;
  fileId: number;
  expectedGeneration: string | null;
  signal?:AbortSignal;
  actor?: UserInfo;
}
interface ReplacementRequest extends VersionRequest { sessionId: number; currentProof?: VerifiedVersionProof }
export interface RestoreRequest extends VersionRequest { versionId: string }
interface OperationReceipt { id: string; state: "reserved" | "committed" | "cancelled"; resultGeneration: string | null }
interface ManagedFile {
  id: number;
  parentId: number | null;
  name: string;
  uploadId: string | null;
  storageLocationId: string;
  relativeObjectKey: string;
  storagePath: string;
  contentGeneration: string | null;
  size: string;
  contentSha256: string | null;
  contentSize: string | null;
}
interface HistoricalRow {
  storageLocationId: string;
  relativeObjectKey: string;
  storagePath: string;
  size: string;
  mimeType: string | null;
  checksum: string | null;
  contentSha256: string | null;
  contentSize: string | null;
}
/** Internal metadata boundary, not a DTO. The caller must independently verify
 * the exact object through a pinned, no-follow storage lease retained until
 * transaction resolution. Never construct this proof from request or old checksum.
 * No routes are registered until the secure filesystem/SSD lifecycle integration. */

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha256 = /^[a-f0-9]{64}$/;
function conflict(code: string, message: string): never { throw new ConflictException({ code, message }); }
function positiveId(id: number): boolean { return Number.isSafeInteger(id) && id > 0 && id <= 2147483647; }
function validRequest(manager: EntityManager, request: VersionRequest) {
  assertVersionRequestActive(request.signal);
  if (!manager.queryRunner?.isTransactionActive) throw new Error("File version mutation requires transaction");
  if (!uuid.test(request.requestId) || !positiveId(request.userId) || !positiveId(request.fileId) ||
    (request.expectedGeneration !== null && !uuid.test(request.expectedGeneration)))
    throw new BadRequestException("Invalid file version request");
}
function digest(request: VersionRequest, kind: string, target: string | number): string {
  return createHash("sha256").update(JSON.stringify([kind,request.userId,request.fileId,request.expectedGeneration,target])).digest("hex");
}
/** Revalidate the captured JWT authority inside the owner-lock transaction.
 * Login, refresh, logout and account revocation serialize on this same row.
 * Raw SQL uses the canonical auth-family columns and does not rely on an
 * entity instance captured before a potentially long native proof. */
export async function requireVersionActor(manager:EntityManager,userId:number,actor:UserInfo,update=true):Promise<void> {
  if(!manager.queryRunner?.isTransactionActive || !actor || actor.userId!==userId || !positiveId(userId) ||
    (actor.authFamilyId!==undefined && !uuid.test(actor.authFamilyId))) throw new UnauthorizedException();
  const [owner]=await manager.query(`SELECT "isActive","sessionVersion","legacyAccessRevoked" FROM users WHERE id=$1 FOR ${update?'UPDATE':'SHARE'}`,[userId]);
  if(!owner?.isActive || !sessionVersionMatches(actor.sessionVersion,owner.sessionVersion)) throw new UnauthorizedException();
  if(actor.authFamilyId) {
    const [active]=await manager.query(`SELECT EXISTS(SELECT 1 FROM refresh_tokens WHERE user_id=$1 AND "authFamilyId"=$2 AND NOT revoked AND expires_at>clock_timestamp()) AS valid`,[userId,actor.authFamilyId]);
    if(active?.valid!==true) throw new UnauthorizedException();
  } else if(owner.legacyAccessRevoked) throw new UnauthorizedException();
}
async function lockTarget(manager: EntityManager, request: VersionRequest): Promise<{ file: ManagedFile; limit: number }> {
  if(request.actor) await requireVersionActor(manager,request.userId,request.actor);
  const [owner] = await manager.query(`SELECT "fileVersionLimit" FROM users WHERE id=$1 AND "isActive" FOR UPDATE`,[request.userId]);
  if (!owner) throw new NotFoundException("File not found");
  const [file]: ManagedFile[] = await manager.query(`SELECT id,"parentId",name,"uploadId","storageLocationId","relativeObjectKey","storagePath","contentGeneration",size,"contentSha256","contentSize" FROM files
    WHERE id=$1 AND "userId"=$2 AND NOT "isDeleted" AND NOT "isFolder" FOR UPDATE`,[request.fileId,request.userId]);
  if (!file || file.storageLocationId!==LEGACY_STORAGE_ID) throw new NotFoundException("File not found");
  await assertVisibleAncestors(manager,request.userId,file.parentId);
  validateObjectKey(file.relativeObjectKey);
  return { file, limit: owner.fileVersionLimit };
}
async function priorReceipt(manager: EntityManager, request: VersionRequest, kind: string, inputDigest: string): Promise<OperationReceipt | undefined> {
  const [prior] = await manager.query(`SELECT id,state,"resultGeneration","userId","fileId",kind,"requestDigest" FROM file_version_operations WHERE id=$1`,[request.requestId]);
  if (!prior) return undefined;
  if (prior.userId!==request.userId || prior.fileId!==request.fileId || prior.kind!==kind || prior.requestDigest!==inputDigest)
    conflict("FILE_VERSION_CONFLICT","File version request is already in use");
  return {id:prior.id,state:prior.state,resultGeneration:prior.resultGeneration};
}
async function guardTargetMutation(manager: EntityManager, request: VersionRequest, file: ManagedFile) {
  if (file.contentGeneration!==request.expectedGeneration) conflict("FILE_VERSION_CHANGED","File content changed; reopen its history");
  const [busy] = await manager.query(`SELECT EXISTS(SELECT 1 FROM file_version_operations WHERE "fileId"=$1 AND state='reserved') OR
    EXISTS(SELECT 1 FROM ssd_finalization_operations WHERE "cleanupState"='pending' AND ("fileId"=$1 OR ("userId"=$2 AND "uploadId"=$3))) AS busy`,[file.id,request.userId,file.uploadId]);
  if (busy.busy) conflict("FILE_VERSION_BUSY","File content operation is already in progress");
}
async function generation(manager: EntityManager,file: ManagedFile): Promise<string> {
  if (file.contentGeneration!==null) return file.contentGeneration;
  // Assign an identity to legacy metadata, not an attestation of unknown bytes.
  const [row] = await manager.query(`WITH changed AS (UPDATE files SET "contentGeneration"=gen_random_uuid() WHERE id=$1 AND "contentGeneration" IS NULL RETURNING "contentGeneration") SELECT * FROM changed`,[file.id]);
  if (!row?.contentGeneration) conflict("FILE_VERSION_CHANGED","File content changed; reopen its history");
  return row.contentGeneration;
}
function hasAttestation(file:ManagedFile):boolean {
  return file.contentGeneration!==null && sha256.test(file.contentSha256 ?? "") && file.contentSize===file.size;
}
async function attestCurrentBeforeRetention(manager:EntityManager,file:ManagedFile,proof?:VerifiedVersionProof):Promise<string> {
  if(proof) {
    if(proof.storageLocationId!==file.storageLocationId || proof.relativeObjectKey!==file.relativeObjectKey || proof.storagePath!==file.storagePath ||
      proof.size!==BigInt(file.size) || !sha256.test(proof.sha256) || (hasAttestation(file) && proof.sha256!==file.contentSha256))
      conflict("FILE_VERSION_INTEGRITY","Current file integrity could not be verified");
    proof.assertCurrent();
  }
  if(!hasAttestation(file) && !proof) conflict("FILE_VERSION_UNATTESTED","Current file must be verified before retaining a version");
  const expected=await generation(manager,file);
  if(!hasAttestation(file)) {
    const [row]=await manager.query(`WITH changed AS (UPDATE files SET "contentSha256"=$2,"contentSize"=size,"previewBinding"=NULL WHERE id=$1 AND "contentGeneration"=$3 RETURNING "contentGeneration") SELECT * FROM changed`,[file.id,proof!.sha256,expected]);
    if(row?.contentGeneration!==expected) conflict("FILE_VERSION_CHANGED","File content changed; reopen its history");
  }
  return expected;
}

/** Admission primitive called only inside the transaction that creates the owner
 * ordinary upload session and reserves its entire byte size. Never reserve a foreign session,
 * and never evict history implicitly. Lifecycle hooks must be wired before use. */
export async function reserveFileReplacement(manager: EntityManager, request: ReplacementRequest): Promise<OperationReceipt> {
  validRequest(manager,request);
  if (!positiveId(request.sessionId)) throw new BadRequestException("Invalid replacement session");
  const {file,limit}=await lockTarget(manager,request);
  const inputDigest=digest(request,"replace",request.sessionId);
  const prior=await priorReceipt(manager,request,"replace",inputDigest);
  if (prior) return prior;
  await guardTargetMutation(manager,request,file);
  const [session] = await manager.query(`SELECT id,filename,"parentId",origin,"workspaceId",status,"expectedSha256" FROM upload_sessions WHERE id=$1 AND "userId"=$2`,[request.sessionId,request.userId]);
  if (!session || session.origin!=="owner" || ![SSD_UPLOAD_WORKSPACE_ID,LEGACY_UPLOAD_WORKSPACE_ID].includes(session.workspaceId) ||
    !["pending","uploading"].includes(session.status) || session.filename!==file.name || session.parentId!==file.parentId || !sha256.test(session.expectedSha256 ?? ""))
    throw new NotFoundException("Replacement upload unavailable");
  const [history] = await manager.query(`SELECT count(*)::text AS count FROM file_versions WHERE "fileId"=$1`,[file.id]);
  if (BigInt(history.count)>=BigInt(limit-1)) conflict("FILE_VERSION_LIMIT","File version limit reached; remove a previous version first");
  // The pending upload already reserves full bytes. No discount for current/history.
  if (!canAddStorageBytes(await readStorageCommitments(manager,request.userId),0n)) conflict("FILE_VERSION_QUOTA","Not enough quota for the new version");
  const expected=await attestCurrentBeforeRetention(manager,file,request.currentProof);
  assertVersionRequestActive(request.signal);
  await manager.query(`INSERT INTO file_version_operations(id,"userId","fileId",kind,"requestDigest","expectedGeneration","sessionId") VALUES($1,$2,$3,'replace',$4,$5,$6)`,[request.requestId,request.userId,file.id,inputDigest,expected,request.sessionId]);
  assertVersionRequestActive(request.signal);
  return {id:request.requestId,state:"reserved",resultGeneration:null};
}
/** Closed metadata switch, exercising the real preview trigger. SSD assignment
 * guard changes and physical proof/cleanup are prerequisites to exposing this. */
export async function restoreHistoricalPlacement(manager: EntityManager, request: RestoreRequest, proof: VerifiedVersionProof,currentProof?:VerifiedVersionProof): Promise<{ id: string; generation: string }> {
  validRequest(manager,request);
  if (!uuid.test(request.versionId)) throw new BadRequestException("Invalid historical version");
  const {file}=await lockTarget(manager,request);
  const inputDigest=digest(request,"restore",request.versionId);
  const prior=await priorReceipt(manager,request,"restore",inputDigest);
  if (prior) {
    if (prior.state!=="committed" || !prior.resultGeneration) conflict("FILE_VERSION_BUSY","File version operation is in progress");
    return {id:prior.id,generation:prior.resultGeneration};
  }
  await guardTargetMutation(manager,request,file);
  const [historical]:HistoricalRow[]=await manager.query(`SELECT "storageLocationId","relativeObjectKey","storagePath",size,"mimeType",checksum,"contentSha256","contentSize" FROM file_versions WHERE id=$1 AND "fileId"=$2 FOR UPDATE`,[request.versionId,file.id]);
  if (!historical || historical.storageLocationId!==LEGACY_STORAGE_ID) throw new NotFoundException("File version not found");
  validateObjectKey(historical.relativeObjectKey);
  if (!hasAttestation(file) || !sha256.test(historical.contentSha256 ?? "") || historical.contentSize!==historical.size ||
    historical.storageLocationId!==proof.storageLocationId || historical.relativeObjectKey!==proof.relativeObjectKey || historical.storagePath!==proof.storagePath ||
    BigInt(historical.size)!==proof.size || !sha256.test(proof.sha256) ||
    historical.contentSha256!==proof.sha256)
    conflict("FILE_VERSION_INTEGRITY","Historical file integrity could not be verified");
  proof.assertCurrent();
  assertVersionRequestActive(request.signal);
  const [alias] = await manager.query(`SELECT EXISTS(SELECT 1 FROM files WHERE "storageLocationId"=$1 AND "relativeObjectKey"=$2) OR
    EXISTS(SELECT 1 FROM file_version_cleanup WHERE "storageLocationId"=$1 AND "relativeObjectKey"=$2) AS found`,[historical.storageLocationId,historical.relativeObjectKey]);
  if(alias.found) conflict("FILE_VERSION_INTEGRITY","Historical file placement is unavailable");
  const expected=await attestCurrentBeforeRetention(manager,file,currentProof);
  assertVersionRequestActive(request.signal);
  await manager.query(`INSERT INTO file_version_operations(id,"userId","fileId",kind,"requestDigest","expectedGeneration","sourceVersionId") VALUES($1,$2,$3,'restore',$4,$5,$6)`,[request.requestId,request.userId,file.id,inputDigest,expected,request.versionId]);
  await manager.query(`INSERT INTO file_versions(id,"fileId","storageLocationId","relativeObjectKey","storagePath",size,"mimeType",checksum,"contentGeneration","contentSha256","contentSize")
    SELECT $1,id,"storageLocationId","relativeObjectKey","storagePath",size,"mimeType",checksum,"contentGeneration","contentSha256","contentSize" FROM files WHERE id=$2`,[randomUUID(),file.id]);
  const [updated] = await manager.query(`WITH changed AS (UPDATE files SET "storageLocationId"=$2,"relativeObjectKey"=$3,"storagePath"=$4,size=$5,"mimeType"=$6,checksum=$7,"uploadId"=NULL,"updatedAt"=now()
    WHERE id=$1 RETURNING "contentGeneration") SELECT * FROM changed`,[file.id,historical.storageLocationId,historical.relativeObjectKey,historical.storagePath,historical.size,historical.mimeType,historical.checksum]);
  if (!updated?.contentGeneration || updated.contentGeneration===expected) throw new Error("Missing content generation transition");
  // The historical preview trigger deliberately clears attestation on placement
  // changes. Reattest only after the new generation is assigned, within this
  // same locked transaction; the second UPDATE does not mutate placement.
  const [attested]=await manager.query(`WITH changed AS (UPDATE files SET "contentSha256"=$2,"contentSize"=$3,"previewBinding"=NULL WHERE id=$1 AND "contentGeneration"=$4 RETURNING "contentGeneration") SELECT * FROM changed`,[file.id,proof.sha256,historical.size,updated.contentGeneration]);
  if(attested?.contentGeneration!==updated.contentGeneration) throw new Error("Lost content generation transition");
  await manager.query(`DELETE FROM file_versions WHERE id=$1 AND "fileId"=$2`,[request.versionId,file.id]);
  await manager.query(`UPDATE file_version_operations SET state='committed',"resultGeneration"=$2,"updatedAt"=now() WHERE id=$1`,[request.requestId,updated.contentGeneration]);
  await recordFileActivity(manager,request.userId,file.id,"restore",`restore:${request.requestId}`);
  assertVersionRequestActive(request.signal);
  return {id:request.requestId,generation:updated.contentGeneration};
}

interface ReplacementTarget extends ManagedFile { operationId: string; expectedGeneration: string }
interface ReplacementPublication {
  storageLocationId: string;
  relativeObjectKey: string;
  storagePath: string;
  size: string;
  mimeType: string;
  sha256: string;
  uploadId: string;
}
/** Called only under the existing owning session/user transaction at the
 * managed reservation and publication boundaries. Nothing is visible before commit. */
export async function lockedReplacementTarget(manager: EntityManager, session: {
  id: number; userId: number; parentId: number | null; filename: string; origin: string;
}): Promise<ReplacementTarget | undefined> {
  if (!manager.queryRunner?.isTransactionActive) throw new Error("Version publication requires transaction");
  const [intent]=await manager.query(`SELECT id,"userId","fileId",kind,state,"expectedGeneration","cancelRequested" FROM file_version_operations WHERE "sessionId"=$1 FOR UPDATE`,[session.id]);
  if (!intent) return undefined;
  if (intent.userId!==session.userId || intent.kind!=="replace" || intent.state!=="reserved" || intent.cancelRequested || session.origin!=="owner")
    conflict("FILE_VERSION_CONFLICT","Replacement upload is no longer available");
  const {file}=await lockTarget(manager,{requestId:intent.id,userId:session.userId,fileId:intent.fileId,expectedGeneration:intent.expectedGeneration});
  if (!hasAttestation(file) || file.contentGeneration!==intent.expectedGeneration || file.name!==session.filename || file.parentId!==session.parentId)
    conflict("FILE_VERSION_CHANGED","File content changed; reopen its history");
  const [pending]=await manager.query(`SELECT EXISTS(SELECT 1 FROM ssd_finalization_operations WHERE "cleanupState"='pending' AND ("fileId"=$1 OR "uploadId"=$2)) AS busy`,[file.id,file.uploadId]);
  if(pending.busy) conflict("FILE_VERSION_BUSY","Previous file publication cleanup is pending");
  return {...file,operationId:intent.id,expectedGeneration:intent.expectedGeneration};
}

/** The verified new object is already durable (legacy hard link or SSD journal)
 * and the exact owner upload is bound to this intent. SQL guards check the
 * matching session/journal and old generation; no arbitrary placement update. */
export async function publishVerifiedReplacement(manager: EntityManager,target: ReplacementTarget,publication: ReplacementPublication): Promise<Record<string,unknown>> {
  if(!manager.queryRunner?.isTransactionActive) throw new Error("Version publication requires transaction");
  await manager.query(`INSERT INTO file_versions(id,"fileId","storageLocationId","relativeObjectKey","storagePath",size,"mimeType",checksum,"contentGeneration","contentSha256","contentSize")
    SELECT $1,id,"storageLocationId","relativeObjectKey","storagePath",size,"mimeType",checksum,"contentGeneration","contentSha256","contentSize" FROM files WHERE id=$2`,[randomUUID(),target.id]);
  const [file]=await manager.query(`WITH changed AS (UPDATE files SET "storageLocationId"=$2,"relativeObjectKey"=$3,"storagePath"=$4,size=$5,"mimeType"=$6,checksum=$7,"uploadId"=$8,"updatedAt"=now()
    WHERE id=$1 AND "contentGeneration"=$9 RETURNING *) SELECT * FROM changed`,[target.id,publication.storageLocationId,publication.relativeObjectKey,publication.storagePath,publication.size,publication.mimeType,publication.sha256,publication.uploadId,target.expectedGeneration]);
  if (!file || file.contentGeneration===target.expectedGeneration || !file.contentGeneration || file.contentSha256!==publication.sha256 || file.contentSize!==publication.size)
    throw new Error("Missing verified file version publication");
  await manager.query(`UPDATE file_version_operations SET state='committed',"resultGeneration"=$2,"updatedAt"=now() WHERE id=$1`,[target.operationId,file.contentGeneration]);
  return file;
}

/** Permanently discard an explicitly selected historical version. Logical
 * removal and cleanup intent are atomic; quota stays charged until verified
 * native unlink+fsync completes. The request never names a physical path. */
export async function enqueueHistoricalDeletion(manager:EntityManager,request:RestoreRequest):Promise<{id:string;cleanupId:string|null}> {
  validRequest(manager,request);
  if(!uuid.test(request.versionId)) throw new BadRequestException("Invalid historical version");
  const {file}=await lockTarget(manager,request);
  const inputDigest=digest(request,"delete",request.versionId);
  const prior=await priorReceipt(manager,request,"delete",inputDigest);
  if(prior) {
    if(prior.state!=="committed") conflict("FILE_VERSION_BUSY","File version operation is in progress");
    return {id:prior.id,cleanupId:prior.id};
  }
  await guardTargetMutation(manager,request,file);
  const [version]=await manager.query(`SELECT id,size,"contentSha256","contentSize" FROM file_versions WHERE id=$1 AND "fileId"=$2 FOR UPDATE`,[request.versionId,file.id]);
  if(!version) throw new NotFoundException("File version not found");
  if(!hasAttestation(file) || !sha256.test(version.contentSha256 ?? "") || version.contentSize!==version.size)
    conflict("FILE_VERSION_INTEGRITY","Historical file identity is unverified");
  await manager.query(`INSERT INTO file_version_operations(id,"userId","fileId",kind,"requestDigest","expectedGeneration","sourceVersionId") VALUES($1,$2,$3,'delete',$4,$5,$6)`,[request.requestId,request.userId,file.id,inputDigest,file.contentGeneration,request.versionId]);
  const cleanupId=request.requestId;
  await manager.query(`INSERT INTO file_version_cleanup(id,"userId","storageLocationId","relativeObjectKey","storagePath",size,"quotaHeld","contentSha256")
    SELECT $1,$2,"storageLocationId","relativeObjectKey","storagePath",size,true,"contentSha256" FROM file_versions WHERE id=$3 AND "fileId"=$4`,[cleanupId,request.userId,request.versionId,file.id]);
  await manager.query(`DELETE FROM file_versions WHERE id=$1 AND "fileId"=$2`,[request.versionId,file.id]);
  await manager.query(`UPDATE file_version_operations SET state='committed',"resultGeneration"=$2,"updatedAt"=now() WHERE id=$1`,[request.requestId,file.contentGeneration]);
  return {id:request.requestId,cleanupId};
}

/** Permanent file/folder/trash/account purge. Called inside existing owner
 * locked transaction, before deleting logical rows. Returned IDs must be
 * excluded from legacy immediate unlink and immediate quota decrement. */
export async function queueVersionedFilesForDeletion(manager:EntityManager,userId:number,fileIds:number[],quotaHeld=true):Promise<Set<number>> {
  if(!manager.queryRunner?.isTransactionActive) throw new Error("Version purge requires transaction");
  if(!fileIds.length) return new Set();
  const targets: {id:number;size:string;contentSha256:string|null;contentSize:string|null;contentGeneration:string|null}[]=await manager.query(`SELECT f.id,f.size,f."contentSha256",f."contentSize",f."contentGeneration" FROM files f
    WHERE f.id=ANY($1::integer[]) AND f."userId"=$2 AND NOT f."isFolder" AND
      (EXISTS(SELECT 1 FROM file_versions h WHERE h."fileId"=f.id) OR EXISTS(SELECT 1 FROM file_version_operations v WHERE v."fileId"=f.id)) FOR UPDATE`,[fileIds,userId]);
  if(!targets.length) return new Set();
  const ids=targets.map(f=>f.id);
  const [busy]=await manager.query(`SELECT EXISTS(SELECT 1 FROM file_version_operations WHERE "fileId"=ANY($1::integer[]) AND state='reserved') OR
      EXISTS(SELECT 1 FROM ssd_finalization_operations WHERE "fileId"=ANY($1::integer[]) AND "cleanupState"='pending') AS busy`,[ids]);
  if(busy.busy) conflict("FILE_VERSION_BUSY","File version operation is already in progress");
  const [unknown]=await manager.query(`SELECT EXISTS(SELECT 1 FROM file_versions WHERE "fileId"=ANY($1::integer[]) AND ("contentSha256" IS NULL OR "contentSize" IS DISTINCT FROM size)) AS unknown`,[ids]);
  if(unknown.unknown || targets.some(f=>!f.contentGeneration || !sha256.test(f.contentSha256??"") || f.contentSize!==f.size))
    conflict("FILE_VERSION_INTEGRITY","File version identity is unverified");
  await manager.query(`INSERT INTO file_version_cleanup(id,"userId","storageLocationId","relativeObjectKey","storagePath",size,"quotaHeld","contentSha256")
    SELECT gen_random_uuid(),$2::int,"storageLocationId","relativeObjectKey","storagePath",size,$3::boolean,"contentSha256" FROM files WHERE id=ANY($1::integer[])
    UNION ALL SELECT gen_random_uuid(),$2::int,"storageLocationId","relativeObjectKey","storagePath",size,$3::boolean,"contentSha256" FROM file_versions WHERE "fileId"=ANY($1::integer[])`,[ids,userId,quotaHeld]);
  await manager.query(`DELETE FROM file_versions WHERE "fileId"=ANY($1::integer[])`,[ids]);
  await manager.query(`DELETE FROM file_version_operations v WHERE v."fileId"=ANY($1::integer[]) AND v.state IN ('committed','cancelled')
    AND NOT EXISTS(SELECT 1 FROM ssd_finalization_operations j WHERE j."sessionId"=v."sessionId")`,[ids]);
  return new Set(ids);
}

/** Replay needs no physical read once the exact original request committed. */
export async function committedRestoreReceipt(manager:EntityManager,request:RestoreRequest):Promise<{id:string;generation:string}|undefined> {
  validRequest(manager,request);
  if(!uuid.test(request.versionId)) throw new BadRequestException("Invalid historical version");
  await lockTarget(manager,request);
  const prior=await priorReceipt(manager,request,"restore",digest(request,"restore",request.versionId));
  if(!prior) return undefined;
  if(prior.state!=="committed" || !prior.resultGeneration) conflict("FILE_VERSION_BUSY","File version operation is in progress");
  return {id:prior.id,generation:prior.resultGeneration};
}

export interface ReplacementReceiptLookup { filename:string;totalSize:number;chunkSize:number;parentId?:number;expectedSha256:string;requestKey:string;replacementFileId:number;replacementGeneration:string|null }
/** Read-only exact receipt resolution under owner lock. No admission, no hash,
 * no new session on the cancellation path. Unknown never means cancelled. */
export async function lookupReplacementAdmissionReceipt(manager:EntityManager,actor:UserInfo,input:ReplacementReceiptLookup) {
  const operation=ownerAdmissionOperation(actor.userId,"session",input.requestKey,[input.filename,input.totalSize,input.chunkSize,input.parentId??null,input.expectedSha256,"replace",input.replacementFileId,input.replacementGeneration]);
  if(!operation) throw new BadRequestException("Invalid replacement receipt");
  await requireVersionActor(manager,actor.userId,actor);
  const id=await findOwnerAdmissionReceipt(manager,operation);
  if(id===undefined) return {found:false as const};
  const [session]=await manager.query(`SELECT s."uploadId",s.status,s.filename,s."totalSize",s."chunkSize",s."parentId",s."expectedSha256" FROM upload_sessions s JOIN file_version_operations v ON v."sessionId"=s.id
    WHERE s.id=$1 AND s."userId"=$2 AND s.origin='owner' AND v."userId"=$2 AND v.kind='replace' AND v.id=$3`,[id,actor.userId,input.requestKey.slice(14)]);
  if(!session) return {found:false as const};
  if(session.filename!==input.filename || String(session.totalSize)!==String(input.totalSize) || Number(session.chunkSize)!==input.chunkSize || (session.parentId??null)!==(input.parentId??null) || session.expectedSha256!==input.expectedSha256 || !["pending","uploading","aborted","completed"].includes(session.status))
    throw new ConflictException("Replacement receipt does not match admission");
  return {found:true as const,uploadId:session.uploadId,status:session.status};
}
