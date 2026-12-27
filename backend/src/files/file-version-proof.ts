import { assertVersionRequestActive } from "./file-version-request";
import { ConflictException } from "@nestjs/common";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type { StorageService } from "../storage/storage.service";
import { MAX_STORAGE_BYTES } from "../storage/storage-accounting";
import { LEGACY_STORAGE_ID, validateObjectKey } from "../storage/storage-placement";

export interface VersionObjectPlacement {
  storageLocationId:string;
  relativeObjectKey:string;
  storagePath:string;
  size:string;
}
export interface VerifiedVersionProof extends Omit<VersionObjectPlacement,"size"> {
  size:bigint;
  sha256:string;
  /** Reopen via the same pinned root and compare the exact descriptor identity.
   * Called under the owner/file lock immediately before metadata publication. */
  assertCurrent():void;
}
export interface VersionProofLease extends VerifiedVersionProof { device:string; inode:string; removeOwned():Promise<void>; close():void }
type SecureStorage=Pick<StorageService,"resolveFilePath"|"openReadOnlyFileSecure"> & Partial<Pick<StorageService,"removeVersionOwned">>;
const hex=/^[0-9a-f]{64}$/;
function integrity():never { throw new ConflictException({code:"FILE_VERSION_INTEGRITY",message:"File version integrity could not be verified"}); }
function safeOwnedStat(stat:fs.BigIntStats):boolean {
  const owner=process.geteuid?.();
  // Match native historical removal: old 0644 files are valid, but
  // non-owner write/execute, special bits and aliases never become history.
  return owner!==undefined && stat.isFile() && stat.uid===BigInt(owner) &&
    stat.nlink===1n && (stat.mode&0o7033n)===0n;
}
function same(a:fs.BigIntStats,b:fs.BigIntStats):boolean {
  return safeOwnedStat(a) && safeOwnedStat(b) && a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mode===b.mode && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs;
}
/** Hashing is outside any database transaction. Never trust a client digest,
 * unverified historical checksum, pathname alone or size alone. Native access
 * is supplied by StorageService's pinned openat2 boundary; no portable fallback. */
export async function acquireVersionProof(storage:SecureStorage,placement:VersionObjectPlacement,expectedSha256?:string,signal?:AbortSignal):Promise<VersionProofLease> {
  let fd:number|undefined;
  try {
    assertVersionRequestActive(signal);
    if(placement.storageLocationId!==LEGACY_STORAGE_ID || !/^(0|[1-9][0-9]*)$/.test(placement.size) || (expectedSha256!==undefined && !hex.test(expectedSha256))) integrity();
    validateObjectKey(placement.relativeObjectKey);
    const size=BigInt(placement.size);
    if(size>MAX_STORAGE_BYTES) integrity();
    const absolute=storage.resolveFilePath(placement);
    fd=storage.openReadOnlyFileSecure(absolute);
    assertVersionRequestActive(signal);
    const before=fs.fstatSync(fd,{bigint:true});
    if(!safeOwnedStat(before) || before.size!==size) integrity();
    const hash=createHash("sha256");
    const buffer=Buffer.alloc(1024*1024);
    let offset=0n;
    for(;;) {
      assertVersionRequestActive(signal);
      const remaining=size-offset+1n;
      const wanted=Number(remaining>BigInt(buffer.length)?BigInt(buffer.length):remaining);
      if(wanted<=0) integrity();
      const count=await new Promise<number>((resolve,reject)=>fs.read(fd!,buffer,0,wanted,Number(offset),(error,n)=>error?reject(error):resolve(n)));
      assertVersionRequestActive(signal);
      if(!count) break;
      offset+=BigInt(count);
      if(offset>size) integrity();
      hash.update(buffer.subarray(0,count));
    }
    assertVersionRequestActive(signal);
    const digest=hash.digest("hex");
    if(offset!==size || !same(before,fs.fstatSync(fd,{bigint:true})) || (expectedSha256!==undefined && digest!==expectedSha256)) integrity();
    const held=fd;fd=undefined;
    let closed=false;
    const assertCurrent=()=>{
      assertVersionRequestActive(signal);
      if(closed) integrity();
      let reopened:number|undefined;
      try {
        if(!same(before,fs.fstatSync(held,{bigint:true}))) integrity();
        const currentPath=storage.resolveFilePath(placement);
        if(currentPath!==absolute) integrity();
        reopened=storage.openReadOnlyFileSecure(currentPath);
        if(!same(before,fs.fstatSync(reopened,{bigint:true}))) integrity();
        assertVersionRequestActive(signal);
      } catch {assertVersionRequestActive(signal);integrity();}
      finally {if(reopened!==undefined) fs.closeSync(reopened);}
    };
    return {storageLocationId:placement.storageLocationId,relativeObjectKey:placement.relativeObjectKey,storagePath:placement.storagePath,
      size,sha256:digest,device:before.dev.toString(),inode:before.ino.toString(),assertCurrent,removeOwned:async()=>{assertCurrent();if(!storage.removeVersionOwned) integrity();await storage.removeVersionOwned(placement,held);},close:()=>{if(!closed){closed=true;fs.closeSync(held);}}};
  } catch { assertVersionRequestActive(signal);return integrity(); }
  finally {if(fd!==undefined) fs.closeSync(fd);}
}
