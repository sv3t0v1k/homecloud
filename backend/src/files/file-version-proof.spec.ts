import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireVersionProof } from "./file-version-proof";
import { LEGACY_STORAGE_ID } from "../storage/storage-placement";

describe("Version object physical evidence",()=>{
  let root:string, object:string;
  const bytes=Buffer.from("verified-version");
  const digest=createHash("sha256").update(bytes).digest("hex");
  const placement=()=>({storageLocationId:LEGACY_STORAGE_ID,relativeObjectKey:"1/object",storagePath:object,size:String(bytes.length)});
  // Portable fixture only. Production uses StorageService's pinned native openat2.
  const storage={resolveFilePath:(value:{storagePath?:string|null})=>value.storagePath!,openReadOnlyFileSecure:(value:string)=>fs.openSync(value,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)};
  beforeEach(()=>{root=fs.mkdtempSync(path.join(os.tmpdir(),"hc-version-proof-"));fs.mkdirSync(path.join(root,"1"));object=path.join(root,"1/object");fs.writeFileSync(object,bytes);});
  afterEach(()=>fs.rmSync(root,{recursive:true,force:true}));
  it("hashes exact bytes and keeps the original descriptor through placement revalidation",async()=>{
    const proof=await acquireVersionProof(storage,placement(),digest);
    try {expect(proof.sha256).toBe(digest);expect(proof.size).toBe(BigInt(bytes.length));expect(()=>proof.assertCurrent()).not.toThrow();}
    finally{proof.close();}
    expect(()=>proof.assertCurrent()).toThrow();
  });
  it("rejects mismatch and same-sized path replacement after hashing",async()=>{
    await expect(acquireVersionProof(storage,placement(),"a".repeat(64))).rejects.toMatchObject({response:{code:"FILE_VERSION_INTEGRITY"}});
    const proof=await acquireVersionProof(storage,placement(),digest);
    try{fs.renameSync(object,`${object}.old`);fs.writeFileSync(object,bytes);expect(()=>proof.assertCurrent()).toThrow();}
    finally{proof.close();}
  });
  it.each([0o600,0o644])("accepts private or historical read-only mode %i",async mode=>{
    fs.chmodSync(object,mode);
    const proof=await acquireVersionProof(storage,placement(),digest);
    try{expect(proof.sha256).toBe(digest);expect(()=>proof.assertCurrent()).not.toThrow();}
    finally{proof.close();}
  });
  it.each([0o664,0o646,0o654,0o645,0o4644,0o2644,0o1644])("rejects unsafe permissions %i before streaming",async mode=>{
    fs.chmodSync(object,mode);
    const read=jest.spyOn(jest.requireActual<typeof fs>("node:fs"),"read");
    try{
      const pending=acquireVersionProof(storage,placement(),digest).then(proof=>{proof.close();return proof;});
      await expect(pending).rejects.toMatchObject({response:{code:"FILE_VERSION_INTEGRITY"}});
      expect(read).not.toHaveBeenCalled();
    }finally{read.mockRestore();}
  });
  it("rejects hardlinks before streaming and after attestation",async()=>{
    fs.linkSync(object,object+".alias");
    const pending=acquireVersionProof(storage,placement(),digest).then(proof=>{proof.close();return proof;});
    await expect(pending).rejects.toMatchObject({response:{code:"FILE_VERSION_INTEGRITY"}});
    fs.unlinkSync(object+".alias");
    const proof=await acquireVersionProof(storage,placement(),digest);
    try{fs.linkSync(object,object+".alias");expect(()=>proof.assertCurrent()).toThrow();}
    finally{proof.close();}
  });
  it("fails closed on symlink/missing object or wrong declared size",async()=>{
    await expect(acquireVersionProof(storage,{...placement(),size:"1"},digest)).rejects.toThrow();
    fs.unlinkSync(object);await expect(acquireVersionProof(storage,placement(),digest)).rejects.toThrow();
    fs.symlinkSync(`${object}.other`,object);await expect(acquireVersionProof(storage,placement(),digest)).rejects.toThrow();
  });
  it("stops before opening, during proof acquisition and before revalidation on abort",async()=>{
    const before=new AbortController();before.abort();const open=jest.spyOn(storage,"openReadOnlyFileSecure");
    await expect(acquireVersionProof(storage,placement(),digest,before.signal)).rejects.toMatchObject({response:{code:"FILE_VERSION_REQUEST_ABORTED"}});
    expect(open).not.toHaveBeenCalled();open.mockRestore();
    const during=new AbortController();
    const opening={...storage,openReadOnlyFileSecure:(value:string)=>{const fd=storage.openReadOnlyFileSecure(value);during.abort();return fd;}};
    await expect(acquireVersionProof(opening,placement(),digest,during.signal)).rejects.toMatchObject({response:{code:"FILE_VERSION_REQUEST_ABORTED"}});
    const after=new AbortController();const proof=await acquireVersionProof(storage,placement(),digest,after.signal);
    try{after.abort();expect(()=>proof.assertCurrent()).toThrow();}finally{proof.close();}
  });

});
