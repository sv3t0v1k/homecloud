import { createHash, randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import type { EntityManager } from "typeorm";
import { LEGACY_UPLOAD_WORKSPACE_ID, SSD_UPLOAD_WORKSPACE_ID } from "../entities/upload-workspace.entity";
import { canAddStorageBytes, readStorageCommitments } from "../storage/storage-accounting";
import { LEGACY_STORAGE_ID, validateObjectKey } from "../storage/storage-placement";
import { assertVisibleAncestors } from "./file-visibility";

export interface ReplacementAdmission { fileId: number; expectedGeneration: string | null }
export const FILE_VERSION_PUBLICATION = Symbol("FILE_VERSION_PUBLICATION");

interface VersionRequest {
  requestId: string;
  userId: number;
  fileId: number;
  expectedGeneration: string | null;
}
interface ReplacementRequest extends VersionRequest { sessionId: number }
interface RestoreRequest extends VersionRequest { versionId: string }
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
interface VerifiedHistoricalPlacement {
  storageLocationId: string;
  relativeObjectKey: string;
  storagePath: string;
  size: bigint;
  sha256: string;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha256 = /^[a-f0-9]{64}$/;
function conflict(code: string, message: string): never { throw new ConflictException({ code, message }); }
function positiveId(id: number): boolean { return Number.isSafeInteger(id) && id > 0 && id <= 2147483647; }
function validRequest(manager: EntityManager, request: VersionRequest) {
  if (!manager.queryRunner?.isTransactionActive) throw new Error("File version mutation requires transaction");
  if (!uuid.test(request.requestId) || !positiveId(request.userId) || !positiveId(request.fileId) ||
    (request.expectedGeneration !== null && !uuid.test(request.expectedGeneration)))
    throw new BadRequestException("Invalid file version request");
}
function digest(request: VersionRequest, kind: string, target: string | number): string {
  return createHash("sha256").update(JSON.stringify([kind,request.userId,request.fileId,request.expectedGeneration,target])).digest("hex");
}
async function lockTarget(manager: EntityManager, request: VersionRequest): Promise<{ file: ManagedFile; limit: number }> {
  const [owner] = await manager.query(`SELECT "fileVersionLimit" FROM users WHERE id=$1 AND "isActive" FOR UPDATE`,[request.userId]);
  if (!owner) throw new NotFoundException("File not found");
  const [file]: ManagedFile[] = await manager.query(`SELECT id,"parentId",name,"uploadId","storageLocationId","relativeObjectKey","storagePath","contentGeneration" FROM files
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
  const expected=await generation(manager,file);
  await manager.query(`INSERT INTO file_version_operations(id,"userId","fileId",kind,"requestDigest","expectedGeneration","sessionId") VALUES($1,$2,$3,'replace',$4,$5,$6)`,[request.requestId,request.userId,file.id,inputDigest,expected,request.sessionId]);
  return {id:request.requestId,state:"reserved",resultGeneration:null};
}
/** Closed metadata switch, exercising the real preview trigger. SSD assignment
 * guard changes and physical proof/cleanup are prerequisites to exposing this. */
export async function restoreHistoricalPlacement(manager: EntityManager, request: RestoreRequest, proof: VerifiedHistoricalPlacement): Promise<{ id: string; generation: string }> {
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
  if (historical.storageLocationId!==proof.storageLocationId || historical.relativeObjectKey!==proof.relativeObjectKey || historical.storagePath!==proof.storagePath ||
    BigInt(historical.size)!==proof.size || !sha256.test(proof.sha256) ||
    (historical.contentSha256!==null && (historical.contentSha256!==proof.sha256 || historical.contentSize!==historical.size)))
    conflict("FILE_VERSION_INTEGRITY","Historical file integrity could not be verified");
  const [alias] = await manager.query(`SELECT EXISTS(SELECT 1 FROM files WHERE "storageLocationId"=$1 AND "relativeObjectKey"=$2) OR
    EXISTS(SELECT 1 FROM file_version_cleanup WHERE "storageLocationId"=$1 AND "relativeObjectKey"=$2) AS found`,[historical.storageLocationId,historical.relativeObjectKey]);
  if(alias.found) conflict("FILE_VERSION_INTEGRITY","Historical file placement is unavailable");
  const expected=await generation(manager,file);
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
  if (file.contentGeneration!==intent.expectedGeneration || file.name!==session.filename || file.parentId!==session.parentId)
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
