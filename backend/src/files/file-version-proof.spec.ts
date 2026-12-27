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
  it("fails closed on symlink/missing object or wrong declared size",async()=>{
    await expect(acquireVersionProof(storage,{...placement(),size:"1"},digest)).rejects.toThrow();
    fs.unlinkSync(object);await expect(acquireVersionProof(storage,placement(),digest)).rejects.toThrow();
    fs.symlinkSync(`${object}.other`,object);await expect(acquireVersionProof(storage,placement(),digest)).rejects.toThrow();
  });
});
