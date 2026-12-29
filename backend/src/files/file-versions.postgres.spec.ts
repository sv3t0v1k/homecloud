import { ownerAdmissionOperation, recordOwnerAdmissionReceipt } from "../uploads/owner-admission-replay";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { acquireVersionProof } from "./file-version-proof";
import { FileVersionsService } from "./file-versions.service";
import { FileVersionCleanupService } from "./file-version-cleanup.service";
import type { StorageService } from "../storage/storage.service";
import { enqueueHistoricalDeletion, lookupReplacementAdmissionReceipt, lockedReplacementTarget, publishVerifiedReplacement, queueVersionedFilesForDeletion, reserveFileReplacement, restoreHistoricalPlacement } from "./file-version-store";
import { PostgresSsdFinalizationStore } from "../uploads/ssd-finalization-store";
import { LEGACY_UPLOAD_WORKSPACE_ID, SSD_UPLOAD_WORKSPACE_ID } from "../entities/upload-workspace.entity";
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DataSource, MigrationInterface } from "typeorm";
import { LEGACY_STORAGE_ID } from "../storage/storage-placement";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = url ? describe : describe.skip;
postgres("File version persistence boundaries", () => {
  let admin: DataSource, db: DataSource, schema: string, root: string;
  let oldRoot: string | undefined, oldSsd: string | undefined;
  beforeEach(async () => {
    root = mkdtempSync(path.join(os.tmpdir(), "hc-versions-"));
    mkdirSync(path.join(root, ".tmp"));
    oldRoot = process.env.STORAGE_PATH;
    oldSsd = process.env.UPLOAD_SSD_PATH;
    process.env.STORAGE_PATH = root;
    process.env.UPLOAD_SSD_PATH = `${root}-ssd`;
    schema = `hc_versions_${randomUUID().replace(/-/g, "")}`;
    admin = await new DataSource({ type: "postgres", url }).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const migrations = await Promise.all(readdirSync(path.join(__dirname, "../migrations"))
      .filter((name) => /^\d{13}-.*\.ts$/.test(name) && (Number(name.slice(0,13)) <= 1792833710000 || name.startsWith("1792834700000-")))
      .sort().map(async (name) => Object.values(await import(path.join(__dirname, "../migrations", name)))
        .find((value: unknown) => typeof value === "function" && typeof value.prototype?.up === "function") as new () => MigrationInterface));
    db = await new DataSource({ type: "postgres", url, schema, migrations, extra: { options: `-c search_path=${schema}` } }).initialize();
    await db.runMigrations();
    await db.query(`INSERT INTO users (id,email,password,"storageQuota","storageUsed") VALUES (1,'versions@example.test','hash',1000,12)`);
    await db.query(`INSERT INTO files(id,name,"userId","storagePath","storageLocationId","relativeObjectKey",size,"contentGeneration","contentSha256","contentSize") VALUES (1,'current.bin',1,$1,$2,'1/current',12,$3,$4,12)`, [path.join(root,"1/current"),LEGACY_STORAGE_ID,randomUUID(),"e".repeat(64)]);
  },30000);
  afterEach(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) { await admin.query(`DROP SCHEMA "${schema}" CASCADE`); await admin.destroy(); }
    if (root) rmSync(root,{recursive:true,force:true});
    if (oldRoot === undefined) delete process.env.STORAGE_PATH; else process.env.STORAGE_PATH = oldRoot;
    if (oldSsd === undefined) delete process.env.UPLOAD_SSD_PATH; else process.env.UPLOAD_SSD_PATH = oldSsd;
  });
  const history = async (placement = "1/old", size = 5, sha: string | null = null, contentSize: number | null = null) => {
    const id = randomUUID();
    await db.query(`INSERT INTO file_versions(id,"fileId","storageLocationId","relativeObjectKey","storagePath",size,"contentGeneration","contentSha256","contentSize") VALUES($1,1,$2,$3,$4,$5,$6,$7,$8)`,[id,LEGACY_STORAGE_ID,placement,path.join(root,placement),size,randomUUID(),sha,contentSize]);
    return id;
  };
  it("sets exactly three versions including current by default and bounds explicit limits", async () => {
    expect(await db.query(`SELECT "fileVersionLimit" FROM users WHERE id=1`)).toEqual([{fileVersionLimit:3}]);
    await expect(db.query(`UPDATE users SET "fileVersionLimit"=0 WHERE id=1`)).rejects.toMatchObject({code:"23514"});
    await expect(db.query(`UPDATE users SET "fileVersionLimit"=101 WHERE id=1`)).rejects.toMatchObject({code:"23514"});
    await db.query(`UPDATE users SET "fileVersionLimit"=2 WHERE id=1`);
    expect(await db.query(`SELECT "fileVersionLimit" FROM users WHERE id=1`)).toEqual([{fileVersionLimit:2}]);
  });
  it("reverts only an empty version schema without touching existing current files", async () => {
    await db.undoLastMigration(); // ordinary owner cancellation extension
    await db.undoLastMigration();
    await db.undoLastMigration();
    expect(await db.query(`SELECT name,size FROM files WHERE id=1`)).toEqual([{name:"current.bin",size:"12"}]);
    expect(await db.query(`SELECT to_regclass('file_versions') AS version_table`)).toEqual([{version_table:null}]);
    await db.runMigrations();
    expect(await db.query(`SELECT "fileVersionLimit" FROM users WHERE id=1`)).toEqual([{fileVersionLimit:3}]);
  });
  it("rejects duplicate immutable history and partial or mismatched content attestation", async () => {
    const versionId = await history();
    await expect(history()).rejects.toMatchObject({code:"23505"});
    await expect(history("1/negative",-1)).rejects.toMatchObject({code:"23514"});
    await expect(history("1/partial",5,"a".repeat(64),null)).rejects.toMatchObject({code:"23514"});
    await expect(history("1/mismatch",5,"a".repeat(64),4)).rejects.toMatchObject({code:"23514"});
    await expect(db.query(`UPDATE file_versions SET size=9 WHERE id=$1`,[versionId])).rejects.toThrow("immutable");
    await expect(db.query(`DELETE FROM files WHERE id=1`)).rejects.toMatchObject({code:"23503"});
    await db.undoLastMigration(); // ordinary owner cancellation extension
    await expect(db.undoLastMigration()).rejects.toThrow("nonempty file version state");
  });
  it("reserves one active replacement per target and associates terminal receipts with a generation", async () => {
    const [file] = await db.query(`SELECT "contentGeneration" FROM files WHERE id=1`);
    const begin = async () => {
      const id = randomUUID();
      await db.query(`INSERT INTO file_version_operations(id,"userId","fileId",kind,"requestDigest","expectedGeneration") VALUES($1,1,1,'replace',$2,$3)`,[id,"a".repeat(64),file.contentGeneration]);
      return id;
    };
    const id = await begin();
    await expect(begin()).rejects.toMatchObject({code:"23505"});
    await expect(db.query(`UPDATE file_version_operations SET state='committed' WHERE id=$1`,[id])).rejects.toMatchObject({code:"23514"});
    await db.query(`UPDATE file_version_operations SET state='committed',"resultGeneration"=$2 WHERE id=$1`,[id,randomUUID()]);
    await begin();
  });
  it("retains cleanup identity independently of file/account deletion", async () => {
    const id = randomUUID();
    await db.query(`INSERT INTO file_version_cleanup(id,"userId","storageLocationId","relativeObjectKey","storagePath",size,"quotaHeld","contentSha256") VALUES($1,1,$2,'1/deleted',$3,5,true,repeat('a',64))`,[id,LEGACY_STORAGE_ID,path.join(root,"1/deleted")]);
    await db.query(`DELETE FROM users WHERE id=1`);
    expect(await db.query(`SELECT id,"userId",size,"quotaHeld" FROM file_version_cleanup`)).toEqual([{id,userId:1,size:"5",quotaHeld:true}]);
  });
  it("rejects one physical placement referenced as both current and history or queued for deletion", async () => {
    await expect(history("1/current",12)).rejects.toThrow("File version placement alias");
    const id=await history("1/retained");
    await expect(db.query(`INSERT INTO file_version_cleanup(id,"userId","storageLocationId","relativeObjectKey","storagePath",size,"quotaHeld","contentSha256") VALUES($1,1,$2,'1/retained',$3,5,true,repeat('a',64))`,[randomUUID(),LEGACY_STORAGE_ID,path.join(root,"1/retained")])).rejects.toThrow("File version placement alias");
    await db.transaction(async manager => {
      await manager.query(`INSERT INTO file_version_cleanup(id,"userId","storageLocationId","relativeObjectKey","storagePath",size,"quotaHeld","contentSha256") VALUES($1,1,$2,'1/retained',$3,5,true,repeat('a',64))`,[randomUUID(),LEGACY_STORAGE_ID,path.join(root,"1/retained")]);
      await manager.query(`DELETE FROM file_versions WHERE id=$1`,[id]);
    });
    expect(await db.query(`SELECT "relativeObjectKey" FROM file_version_cleanup`)).toEqual([{relativeObjectKey:"1/retained"}]);
  });
  it("rejects foreign operation owners and mutation of the committed receipt", async () => {
    await db.query(`INSERT INTO users (id,email,password,"storageQuota","storageUsed") VALUES (2,'foreign@example.test','hash',1000,0)`);
    const [file]=await db.query(`SELECT "contentGeneration" FROM files WHERE id=1`);
    const id=randomUUID();
    await expect(db.query(`INSERT INTO file_version_operations(id,"userId","fileId",kind,"requestDigest","expectedGeneration") VALUES($1,2,1,'replace',$2,$3)`,[id,"a".repeat(64),file.contentGeneration])).rejects.toMatchObject({code:"23503"});
    await db.query(`INSERT INTO file_version_operations(id,"userId","fileId",kind,"requestDigest","expectedGeneration") VALUES($1,1,1,'replace',$2,$3)`,[id,"a".repeat(64),file.contentGeneration]);
    await expect(db.query(`UPDATE file_version_operations SET "requestDigest"=$2 WHERE id=$1`,[id,"b".repeat(64)])).rejects.toThrow("Immutable file version operation");
    await db.query(`UPDATE file_version_operations SET state='committed',"resultGeneration"=$2 WHERE id=$1`,[id,randomUUID()]);
    await expect(db.query(`UPDATE file_version_operations SET state='reserved',"resultGeneration"=NULL WHERE id=$1`,[id])).rejects.toThrow("Immutable file version operation");
  });
  it("reserves entire new bytes and refuses a third historical version without deleting anything", async () => {
    const [file] = await db.query(`SELECT "contentGeneration" FROM files WHERE id=1`);
    const uploadId=randomUUID();
    const [session] = await db.query(`INSERT INTO upload_sessions("uploadId",filename,"totalSize","chunkSize","totalChunks","tempPath","workspaceId",status,"userId","expectedSha256") VALUES($1,'current.bin',8,8,1,$2,$3,'pending',1,$4) RETURNING id`,[uploadId,path.join(`${root}-ssd`,uploadId),SSD_UPLOAD_WORKSPACE_ID,"b".repeat(64)]);
    await history("1/old-1");
    await history("1/old-2");
    await db.query(`UPDATE users SET "storageUsed"=22 WHERE id=1`);
    const input={requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:file.contentGeneration,sessionId:session.id};
    await expect(db.transaction(manager=>reserveFileReplacement(manager,input))).rejects.toMatchObject({response:{code:"FILE_VERSION_LIMIT"}});
    expect(await db.query(`SELECT count(*)::int AS count FROM file_versions`)).toEqual([{count:2}]);
    await db.query(`UPDATE users SET "fileVersionLimit"=4,"storageQuota"=25 WHERE id=1`);
    await expect(db.transaction(manager=>reserveFileReplacement(manager,input))).rejects.toMatchObject({response:{code:"FILE_VERSION_QUOTA"}});
    await db.query(`UPDATE users SET "storageQuota"=1000 WHERE id=1`);
    expect(await db.transaction(manager=>reserveFileReplacement(manager,input))).toMatchObject({id:input.requestId,state:"reserved"});
    expect(await db.transaction(manager=>reserveFileReplacement(manager,input))).toMatchObject({id:input.requestId,state:"reserved"});
    await expect(db.transaction(manager=>reserveFileReplacement(manager,{...input,requestId:randomUUID()}))).rejects.toMatchObject({response:{code:"FILE_VERSION_BUSY"}});
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"22"}]);
  });
  it("rotates legacy metadata without adding quota or losing attestation, and invalidates the old generation", async () => {
    const digest="a".repeat(64), oldDigest="b".repeat(64);
    await db.query(`UPDATE files SET "contentSha256"=$1,"contentSize"=size,"previewBinding"='old-binding',"uploadId"='old-upload' WHERE id=1`,[oldDigest]);
    const [before] = await db.query(`SELECT "contentGeneration" FROM files WHERE id=1`);
    const source=await history("1/older",5,digest,5);
    await db.query(`UPDATE users SET "storageUsed"=17,"fileVersionLimit"=2 WHERE id=1`);
    const input={requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:before.contentGeneration,versionId:source};
    const proof={storageLocationId:LEGACY_STORAGE_ID,relativeObjectKey:"1/older",storagePath:path.join(root,"1/older"),size:5n,sha256:digest,assertCurrent:()=>undefined};
    await expect(db.transaction(manager=>restoreHistoricalPlacement(manager,input,{...proof,sha256:oldDigest}))).rejects.toMatchObject({response:{code:"FILE_VERSION_INTEGRITY"}});
    const result=await db.transaction(manager=>restoreHistoricalPlacement(manager,input,proof));
    expect(result.generation).not.toBe(before.contentGeneration);
    expect(await db.query(`SELECT id,name,size,"contentSha256","contentSize","contentGeneration","previewBinding","uploadId" FROM files WHERE id=1`)).toEqual([{id:1,name:"current.bin",size:"5",contentSha256:digest,contentSize:"5",contentGeneration:result.generation,previewBinding:null,uploadId:null}]);
    expect(await db.query(`SELECT "relativeObjectKey",size,"contentSha256","contentSize" FROM file_versions`)).toEqual([{relativeObjectKey:"1/current",size:"12",contentSha256:oldDigest,contentSize:"12"}]);
    expect(await db.query(`SELECT "storageUsed" FROM users`)).toEqual([{storageUsed:"17"}]);
    expect(await db.transaction(manager=>restoreHistoricalPlacement(manager,input,proof))).toEqual(result);
    expect(await db.query(`SELECT kind,count(*)::int AS count FROM file_activity GROUP BY kind`)).toEqual([{kind:"restore",count:1}]);
    expect(await db.query(`SELECT count(*)::int AS count FROM file_versions`)).toEqual([{count:1}]);
  });

  it("publishes two explicit SSD replacements at one logical id with independent durable receipts", async () => {
    await db.query(`SELECT setval(pg_get_serial_sequence('files','id'),1)`);
    const store=new PostgresSsdFinalizationStore(db,"ssd",undefined,true,true);
    const replace=async (size:number,digest:string) => {
      const [current]=await db.query(`SELECT "contentGeneration" FROM files WHERE id=1`);
      const uploadId=randomUUID();
      const [session]=await db.query(`INSERT INTO upload_sessions("uploadId",filename,"totalSize","chunkSize","totalChunks","uploadedSize","uploadedCount","accountingInitialized","tempPath","workspaceId",status,"userId","expectedSha256") VALUES($1,'current.bin',$2::bigint,$2::bigint,1,$2::bigint,1,true,$3,$4,'uploading',1,$5) RETURNING id`,[uploadId,size,path.join(`${root}-ssd`,uploadId),SSD_UPLOAD_WORKSPACE_ID,digest]);
      await db.query(`INSERT INTO upload_chunks("sessionId","chunkIndex","byteSize",sha256) VALUES($1,0,$2,$3)`,[session.id,size,digest]);
      await db.transaction(manager=>reserveFileReplacement(manager,{requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:current.contentGeneration,sessionId:session.id}));
      const id=randomUUID();
      const binding={sourceWorkspaceId:SSD_UPLOAD_WORKSPACE_ID,sourceRoot:`${root}-ssd`,sourcePath:path.join(`${root}-ssd`,uploadId),sourceDevice:"1",sourceInode:"2",sourceDirectoryDevice:"1",sourceDirectoryInode:"3",targetStorageId:LEGACY_STORAGE_ID,targetRoot:root,targetDevice:"4",targetInode:"5",targetDirectoryDevice:"4",targetDirectoryInode:"6",temporaryPath:path.join(root,"1",`.${id}.assembling`),storagePath:path.join(root,"1",`${id}.ssd-finalized`),relativeObjectKey:`1/${id}.ssd-finalized`};
      await store.begin({id,userId:1,uploadId,expectedSha256:digest,binding});
      await store.recordTarget(id,{device:"4",inode:"42"});
      await store.transition(id,"assembling","verified");
      await store.recordMimeType(id,"application/octet-stream");
      await store.transition(id,"verified","publishing");
      await store.transition(id,"publishing","published");
      const result=await store.commit(id);
      expect(result.id).toBe(1);
      expect(result.name).toBe("current.bin");
      expect(result.contentSha256).toBe(digest);
      expect(result.contentGeneration).not.toBe(current.contentGeneration);
      expect((await store.commit(id)).id).toBe(1);
      await store.finishCleanup(id);
      return {id,result,binding,uploadId};
    };
    const first=await replace(8,"a".repeat(64));
    const second=await replace(9,"b".repeat(64));
    expect(first.result.contentGeneration).not.toBe(second.result.contentGeneration);
    expect(await db.query(`SELECT kind,count(*)::int AS count FROM file_activity GROUP BY kind`)).toEqual([{kind:"replace",count:2}]);
    expect(await db.query(`SELECT id,name,size,"contentSha256" FROM files`)).toEqual([{id:1,name:"current.bin",size:"9",contentSha256:"b".repeat(64)}]);
    expect(await db.query(`SELECT "relativeObjectKey",size FROM file_versions ORDER BY size`)).toEqual([{relativeObjectKey:first.binding.relativeObjectKey,size:"8"},{relativeObjectKey:"1/current",size:"12"}]);
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"29"}]);
    expect((await store.lookup(first.id)).file).toBeNull();
    expect((await store.lookup(second.id)).file?.contentGeneration).toBe(second.result.contentGeneration);
    expect(await db.query(`SELECT state,"cleanupState","fileId" FROM ssd_finalization_operations ORDER BY "createdAt"`)).toEqual([{state:"committed",cleanupState:"cleaned",fileId:1},{state:"committed",cleanupState:"cleaned",fileId:1}]);
    // Restoring an old journal-owned SSD placement cannot resurrect that receipt.
    const [old]=await db.query(`SELECT id FROM file_versions WHERE "relativeObjectKey"=$1`,[first.binding.relativeObjectKey]);
    const restored=await db.transaction(manager=>restoreHistoricalPlacement(manager,{requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:second.result.contentGeneration!,versionId:old.id},{storageLocationId:LEGACY_STORAGE_ID,relativeObjectKey:first.binding.relativeObjectKey,storagePath:first.binding.storagePath,size:8n,sha256:"a".repeat(64),assertCurrent:()=>undefined}));
    expect(restored.generation).not.toBe(first.result.contentGeneration);
    expect(await db.query(`SELECT id,name,size,"contentSha256","contentGeneration","uploadId" FROM files`)).toEqual([{id:1,name:"current.bin",size:"8",contentSha256:"a".repeat(64),contentGeneration:restored.generation,uploadId:null}]);
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"29"}]);
    expect((await store.lookup(first.id)).file).toBeNull();
    expect((await store.lookup(second.id)).file).toBeNull();
  });

  it("blocks target mutations during a replacement and releases the intent on the same aborted-session transition", async () => {
    const [file]=await db.query(`SELECT "contentGeneration" FROM files WHERE id=1`);
    const uploadId=randomUUID();
    const [session]=await db.query(`INSERT INTO upload_sessions("uploadId",filename,"totalSize","chunkSize","totalChunks","tempPath","workspaceId",status,"userId","expectedSha256") VALUES($1,'current.bin',8,8,1,$2,$3,'pending',1,$4) RETURNING id`,[uploadId,path.join(`${root}-ssd`,uploadId),SSD_UPLOAD_WORKSPACE_ID,"b".repeat(64)]);
    await db.transaction(manager=>reserveFileReplacement(manager,{requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:file.contentGeneration,sessionId:session.id}));
    await expect(db.query(`UPDATE files SET name='renamed' WHERE id=1`)).rejects.toThrow("File version target reserved");
    await expect(db.query(`DELETE FROM files WHERE id=1`)).rejects.toThrow("File version target reserved");
    await db.query(`UPDATE upload_sessions SET status='aborted' WHERE id=$1`,[session.id]);
    expect(await db.query(`SELECT state FROM file_version_operations`)).toEqual([{state:"cancelled"}]);
    await db.query(`UPDATE files SET name='renamed' WHERE id=1`);
    expect(await db.query(`SELECT name FROM files WHERE id=1`)).toEqual([{name:"renamed"}]);
  });

  it("publishes a durable legacy HDD replacement only from the exact owner upload session", async () => {
    const [current]=await db.query(`SELECT "contentGeneration" FROM files WHERE id=1`);
    const uploadId=randomUUID();
    const [session]=await db.query(`INSERT INTO upload_sessions("uploadId",filename,"totalSize","chunkSize","totalChunks","tempPath","workspaceId",status,"userId","expectedSha256") VALUES($1,'current.bin',8,8,1,$2,$3,'uploading',1,$4) RETURNING id,"userId","parentId",filename,origin`,[uploadId,path.join(root,".tmp",uploadId),LEGACY_UPLOAD_WORKSPACE_ID,"c".repeat(64)]);
    await db.transaction(manager=>reserveFileReplacement(manager,{requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:current.contentGeneration,sessionId:session.id}));
    const relativeObjectKey=`1/current_${uploadId}.${randomUUID()}.bin`;
    await db.transaction(async manager => {
      const target=await lockedReplacementTarget(manager,session);
      expect(target).toBeDefined();
      const file=await publishVerifiedReplacement(manager,target!,{storageLocationId:LEGACY_STORAGE_ID,relativeObjectKey,storagePath:path.join(root,relativeObjectKey),size:"8",mimeType:"text/plain",sha256:"c".repeat(64),uploadId});
      expect(file.id).toBe(1);
      expect(file.contentGeneration).not.toBe(current.contentGeneration);
      await manager.query(`UPDATE users SET "storageUsed"="storageUsed"+8 WHERE id=1`);
      await manager.query(`UPDATE upload_sessions SET status='completed' WHERE id=$1`,[session.id]);
    });
    expect(await db.query(`SELECT id,name,size,"contentSha256" FROM files`)).toEqual([{id:1,name:"current.bin",size:"8",contentSha256:"c".repeat(64)}]);
    expect(await db.query(`SELECT "relativeObjectKey",size FROM file_versions`)).toEqual([{relativeObjectKey:"1/current",size:"12"}]);
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"20"}]);
  });

  it("cancels a published owner replacement with a durable explicit intent, retaining the current file and quota", async () => {
    const [current]=await db.query(`SELECT "contentGeneration" FROM files WHERE id=1`);
    const uploadId=randomUUID(),digest="d".repeat(64),id=randomUUID();
    const [session]=await db.query(`INSERT INTO upload_sessions("uploadId",filename,"totalSize","chunkSize","totalChunks","uploadedSize","uploadedCount","accountingInitialized","tempPath","workspaceId",status,"userId","expectedSha256") VALUES($1,'current.bin',8,8,1,8,1,true,$2,$3,'uploading',1,$4) RETURNING id`,[uploadId,path.join(`${root}-ssd`,uploadId),SSD_UPLOAD_WORKSPACE_ID,digest]);
    await db.query(`INSERT INTO upload_chunks("sessionId","chunkIndex","byteSize",sha256) VALUES($1,0,8,$2)`,[session.id,digest]);
    await db.transaction(manager=>reserveFileReplacement(manager,{requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:current.contentGeneration,sessionId:session.id}));
    const store=new PostgresSsdFinalizationStore(db,"ssd",undefined,true);
    await store.begin({id,userId:1,uploadId,expectedSha256:digest,binding:{sourceWorkspaceId:SSD_UPLOAD_WORKSPACE_ID,sourceRoot:`${root}-ssd`,sourcePath:path.join(`${root}-ssd`,uploadId),sourceDevice:"1",sourceInode:"2",sourceDirectoryDevice:"1",sourceDirectoryInode:"3",targetStorageId:LEGACY_STORAGE_ID,targetRoot:root,targetDevice:"4",targetInode:"5",targetDirectoryDevice:"4",targetDirectoryInode:"6",temporaryPath:path.join(root,"1",`.${id}.assembling`),storagePath:path.join(root,"1",`${id}.ssd-finalized`),relativeObjectKey:`1/${id}.ssd-finalized`}});
    await store.recordTarget(id,{device:"4",inode:"42"});
    await store.transition(id,"assembling","verified");
    await store.recordMimeType(id,"application/octet-stream");
    await store.transition(id,"verified","publishing");
    await store.transition(id,"publishing","published");
    await expect(store.inspectCancellation(id)).rejects.toThrow();
    expect(await store.requestVersionCancellation(2,session.id,false)).toBeUndefined();
    expect(await store.requestVersionCancellation(1,session.id,false)).toBe(id);
    expect(await store.requestVersionCancellation(1,session.id,false)).toBe(id);
    expect(await store.versionCancellationCandidate()).toBe(id);
    await expect(store.commit(id)).rejects.toMatchObject({response:{code:"FILE_VERSION_CONFLICT"}});
    const operation=await store.inspectCancellation(id);
    const checkpoint=await store.beginCancellation(operation,8);
    await store.finishCancellation(checkpoint);
    expect(await db.query(`SELECT state,"cleanupState","fileId" FROM ssd_finalization_operations`)).toEqual([{state:"cancelled",cleanupState:"cleaned",fileId:null}]);
    expect(await db.query(`SELECT state,"cancelRequested" FROM file_version_operations`)).toEqual([{state:"cancelled",cancelRequested:true}]);
    expect(await db.query(`SELECT status FROM upload_sessions`)).toEqual([{status:"aborted"}]);
    expect(await db.query(`SELECT id,size,"contentGeneration" FROM files`)).toEqual([{id:1,size:"12",contentGeneration:current.contentGeneration}]);
    expect(await db.query(`SELECT * FROM file_versions`)).toEqual([]);
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"12"}]);
    // Permanent logical removal must retain the exact canceled SSD receipt for backup validation.
    await db.transaction(async manager=>{
      await queueVersionedFilesForDeletion(manager,1,[1]);
      await manager.query(`DELETE FROM files WHERE id=1`);
    });
    expect(await db.query(`SELECT "fileId","sessionId",state FROM file_version_operations`)).toEqual([{fileId:null,sessionId:session.id,state:"cancelled"}]);
  });

  it("attests old legacy content with null generation/hash before admitting replacement", async () => {
    await db.query(`UPDATE files SET "contentGeneration"=NULL,"contentSha256"=NULL,"contentSize"=NULL WHERE id=1`);
    fs.mkdirSync(path.join(root,"1"));const payload=Buffer.from("twelve bytes");fs.writeFileSync(path.join(root,"1/current"),payload);
    const uploadId=randomUUID();
    const [session]=await db.query(`INSERT INTO upload_sessions("uploadId",filename,"totalSize","chunkSize","totalChunks","tempPath","workspaceId",status,"userId","expectedSha256") VALUES($1,'current.bin',8,8,1,$2,$3,'pending',1,$4) RETURNING id`,[uploadId,path.join(root,".tmp",uploadId),LEGACY_UPLOAD_WORKSPACE_ID,"b".repeat(64)]);
    const request={requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:null,sessionId:session.id};
    await expect(db.transaction(manager=>reserveFileReplacement(manager,request))).rejects.toMatchObject({response:{code:"FILE_VERSION_UNATTESTED"}});
    const storage={resolveFilePath:(value:{storagePath?:string|null})=>value.storagePath!,openReadOnlyFileSecure:(value:string)=>fs.openSync(value,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)};
    const proof=await acquireVersionProof(storage,{storageLocationId:LEGACY_STORAGE_ID,relativeObjectKey:"1/current",storagePath:path.join(root,"1/current"),size:"12"});
    try{await db.transaction(manager=>reserveFileReplacement(manager,{...request,currentProof:proof}));}finally{proof.close();}
    expect(await db.query(`SELECT "contentGeneration","contentSha256","contentSize" FROM files WHERE id=1`)).toEqual([{contentGeneration:expect.stringMatching(/^[0-9a-f-]{36}$/),contentSha256:createHash("sha256").update(payload).digest("hex"),contentSize:"12"}]);
  });
  it("does not release quota until exact historical object is durably removed, then retries once", async () => {
    fs.mkdirSync(path.join(root,"1"));const payload=Buffer.from("older");const key="1/old";const object=path.join(root,key);fs.writeFileSync(object,payload);
    const digest=createHash("sha256").update(payload).digest("hex"),version=await history(key,5,digest,5);
    await db.query(`UPDATE users SET "storageUsed"=17 WHERE id=1`);
    const [current]=await db.query(`SELECT "contentGeneration" FROM files WHERE id=1`);
    const result=await db.transaction(manager=>enqueueHistoricalDeletion(manager,{requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:current.contentGeneration,versionId:version}));
    expect(result.cleanupId).not.toBeNull();
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"17"}]);
    fs.writeFileSync(object,"wrong");
    const storage={resolveFilePath:(value:{storagePath?:string|null})=>value.storagePath!,openReadOnlyFileSecure:(value:string)=>fs.openSync(value,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW),
      removeVersionOwned:async (value:{storagePath:string},fd:number)=>{expect(fs.fstatSync(fd).ino).toBe(fs.statSync(value.storagePath).ino);fs.unlinkSync(value.storagePath);},
      confirmCopyDestinationAbsent:(value:string)=>{if(fs.existsSync(value))throw new Error("exists");}} as unknown as StorageService;
    const worker=new FileVersionCleanupService(db,storage);
    await expect(worker.cleanup(result.cleanupId!)).rejects.toThrow();
    expect(fs.readFileSync(object,"utf8")).toBe("wrong");
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"17"}]);
    fs.writeFileSync(object,payload);
    expect(await worker.cleanup(result.cleanupId!)).toBe(true);
    expect(fs.existsSync(object)).toBe(false);
    expect(await worker.cleanup(result.cleanupId!)).toBe(true);
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"12"}]);
    expect(await db.query(`SELECT * FROM file_version_cleanup`)).toEqual([]);
  });
  it("queues all retained placements when deleting a versioned logical file",async()=>{
    await history("1/older",5,"a".repeat(64),5);
    await db.query(`UPDATE users SET "storageUsed"=17 WHERE id=1`);
    await db.transaction(async manager=>{
      const queued=await queueVersionedFilesForDeletion(manager,1,[1]);expect([...queued]).toEqual([1]);
      await manager.query(`DELETE FROM files WHERE id=1`);
    });
    expect(await db.query(`SELECT "relativeObjectKey",size,"quotaHeld" FROM file_version_cleanup ORDER BY size`)).toEqual([{relativeObjectKey:"1/older",size:"5",quotaHeld:true},{relativeObjectKey:"1/current",size:"12",quotaHeld:true}]);
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"17"}]);
  });

  it("owner service performs verified physical restore, redacts identity fields and replays its exact receipt",async()=>{
    fs.mkdirSync(path.join(root,"1"));const currentBytes=Buffer.from("twelve bytes"),oldBytes=Buffer.from("older");
    fs.writeFileSync(path.join(root,"1/current"),currentBytes);fs.writeFileSync(path.join(root,"1/old"),oldBytes);
    const currentSha=createHash("sha256").update(currentBytes).digest("hex"),oldSha=createHash("sha256").update(oldBytes).digest("hex");
    await db.query(`UPDATE files SET "contentSha256"=$1 WHERE id=1`,[currentSha]);
    const version=await history("1/old",5,oldSha,5);await db.query(`UPDATE users SET "storageUsed"=17 WHERE id=1`);
    const storage={resolveFilePath:(value:{storagePath?:string|null})=>value.storagePath!,openReadOnlyFileSecure:(value:string)=>fs.openSync(value,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)} as unknown as StorageService;
    const service=new FileVersionsService(db,storage,new FileVersionCleanupService(db,storage));
    const [owner]=await db.query(`SELECT email,"sessionVersion" FROM users WHERE id=1`);
    const [foreign]=await db.query(`INSERT INTO users(id,email,password,"storageQuota","storageUsed") VALUES(2,'foreign-service@example.test','hash',1000,0) RETURNING email,"sessionVersion"`);
    const actor={userId:1,...owner};
    await expect(service.list({userId:2,...foreign},1)).rejects.toMatchObject({status:404});
    const listed=await service.list(actor,1);expect(listed.versions[0]).toMatchObject({id:version,verified:true,size:5});expect(JSON.stringify(listed)).not.toContain(root);expect(JSON.stringify(listed)).not.toContain(oldSha);
    // Real byte proof still must not authorize a revoked auth family. Pause at
    // the proof boundary, revoke it, then let the transaction attempt restore.
    const family=randomUUID();
    await db.query(`INSERT INTO refresh_tokens(token_hash,user_id,"authFamilyId",expires_at,revoked) VALUES($1,1,$2,now()+interval '1 hour',false)`,[randomUUID(),family]);
    const internals=service as unknown as {proof:(placement:import('./file-version-proof').VersionObjectPlacement,expected?:string)=>Promise<import('./file-version-proof').VersionProofLease>};
    const proof=internals.proof.bind(internals);
    const spy=jest.spyOn(internals,'proof').mockImplementation(async (placement,expected)=>{
      const lease=await proof(placement,expected);
      await db.query(`UPDATE refresh_tokens SET revoked=true WHERE "authFamilyId"=$1`,[family]);
      return lease;
    });
    const request={requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:listed.generation,versionId:version,actor};
    try{await expect(service.restore({...request,actor:{...actor,authFamilyId:family}})).rejects.toMatchObject({status:401});}
    finally{spy.mockRestore();}
    expect(await db.query(`SELECT count(*)::int AS count FROM file_version_operations`)).toEqual([{count:0}]);
    const restored=await service.restore(request);expect(restored.generation).not.toBe(listed.generation);
    expect(await service.restore(request)).toEqual(restored);
    expect(fs.readFileSync(path.join(root,"1/current"))).toEqual(currentBytes);
    expect(fs.readFileSync(path.join(root,"1/old"))).toEqual(oldBytes);
    expect(await db.query(`SELECT "relativeObjectKey",size,"contentSha256" FROM files WHERE id=1`)).toEqual([{relativeObjectKey:"1/old",size:"5",contentSha256:oldSha}]);
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"17"}]);
  });
  it("recovers after unlink before quota finalization without deleting or charging twice",async()=>{
    fs.mkdirSync(path.join(root,"1"));const payload=Buffer.from("older");const key="1/old";const object=path.join(root,key);fs.writeFileSync(object,payload);
    const digest=createHash("sha256").update(payload).digest("hex"),version=await history(key,5,digest,5);
    await db.query(`UPDATE users SET "storageUsed"=17 WHERE id=1`);
    const [current]=await db.query(`SELECT "contentGeneration" FROM files WHERE id=1`);
    const result=await db.transaction(manager=>enqueueHistoricalDeletion(manager,{requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:current.contentGeneration,versionId:version}));
    const storage={resolveFilePath:(value:{storagePath?:string|null})=>value.storagePath!,openReadOnlyFileSecure:(value:string)=>fs.openSync(value,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW),
      removeVersionOwned:async (value:{storagePath:string})=>{fs.unlinkSync(value.storagePath);throw new Error("lost cleanup ACK");},
      confirmCopyDestinationAbsent:(value:string)=>{if(fs.existsSync(value))throw new Error("exists");}} as unknown as StorageService;
    const worker=new FileVersionCleanupService(db,storage);
    await expect(worker.cleanup(result.cleanupId!)).rejects.toThrow("lost cleanup ACK");
    expect(fs.existsSync(object)).toBe(false);
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"17"}]);
    expect((await db.query(`SELECT "artifactDevice","artifactInode" FROM file_version_cleanup`))[0]).toEqual({artifactDevice:expect.stringMatching(/^\d+$/),artifactInode:expect.stringMatching(/^\d+$/)});
    await expect(worker.cleanup(result.cleanupId!)).resolves.toBe(true);
    await expect(worker.cleanup(result.cleanupId!)).resolves.toBe(true);
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"12"}]);
  });

  it("lookup-only cancellation resolves exact owner admission receipt and never creates a session",async()=>{
    const [owner]=await db.query(`SELECT email,"sessionVersion" FROM users WHERE id=1`);
    const [foreign]=await db.query(`INSERT INTO users(id,email,password,"storageQuota","storageUsed") VALUES(2,'receipt-foreign@example.test','hash',1000,0) RETURNING email,"sessionVersion"`);
    const actor={userId:1,...owner},requestId=randomUUID(),requestKey=`${Date.now()}.${requestId}`,uploadId=randomUUID();
    const [current]=await db.query(`SELECT "contentGeneration" FROM files WHERE id=1`);
    const input={filename:"current.bin",totalSize:8,chunkSize:8,expectedSha256:"a".repeat(64),requestKey,replacementFileId:1,replacementGeneration:current.contentGeneration};
    expect(await db.transaction(manager=>lookupReplacementAdmissionReceipt(manager,actor,input))).toEqual({found:false});
    expect(await db.query(`SELECT * FROM upload_sessions`)).toEqual([]);
    const [session]=await db.query(`INSERT INTO upload_sessions("uploadId",filename,"totalSize","chunkSize","totalChunks","tempPath","workspaceId",status,"userId","expectedSha256") VALUES($1,'current.bin',8,8,1,$2,$3,'pending',1,$4) RETURNING id`,[uploadId,path.join(root,".tmp",uploadId),LEGACY_UPLOAD_WORKSPACE_ID,input.expectedSha256]);
    await db.transaction(async manager=>{
      await reserveFileReplacement(manager,{requestId,userId:1,fileId:1,expectedGeneration:current.contentGeneration,sessionId:session.id,actor});
      await recordOwnerAdmissionReceipt(manager,ownerAdmissionOperation(1,"session",requestKey,[input.filename,input.totalSize,input.chunkSize,null,input.expectedSha256,"replace",input.replacementFileId,input.replacementGeneration]),session.id);
    });
    expect(await db.transaction(manager=>lookupReplacementAdmissionReceipt(manager,actor,input))).toEqual({found:true,uploadId,status:"pending"});
    await expect(db.transaction(manager=>lookupReplacementAdmissionReceipt(manager,actor,{...input,totalSize:9}))).rejects.toMatchObject({status:409});
    expect(await db.transaction(manager=>lookupReplacementAdmissionReceipt(manager,{userId:2,...foreign},input))).toEqual({found:false});
    expect(await db.query(`SELECT count(*)::int AS count FROM upload_sessions`)).toEqual([{count:1}]);
  });
  it("an aborted proof under the owner lock cannot reserve or restore a file version",async()=>{
    const [current]=await db.query(`SELECT "contentGeneration" FROM files WHERE id=1`);
    const [owner]=await db.query(`SELECT email,"sessionVersion" FROM users WHERE id=1`);const actor={userId:1,...owner};
    const uploadId=randomUUID();
    const [session]=await db.query(`INSERT INTO upload_sessions("uploadId",filename,"totalSize","chunkSize","totalChunks","tempPath","workspaceId",status,"userId","expectedSha256") VALUES($1,'current.bin',8,8,1,$2,$3,'pending',1,$4) RETURNING id`,[uploadId,path.join(root,".tmp",uploadId),LEGACY_UPLOAD_WORKSPACE_ID,"a".repeat(64)]);
    const stopped=new AbortController();const proof={storageLocationId:LEGACY_STORAGE_ID,relativeObjectKey:"1/current",storagePath:path.join(root,"1/current"),size:12n,sha256:"e".repeat(64),assertCurrent:()=>stopped.abort()};
    await expect(db.transaction(manager=>reserveFileReplacement(manager,{requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:current.contentGeneration,sessionId:session.id,currentProof:proof,actor,signal:stopped.signal}))).rejects.toMatchObject({response:{code:"FILE_VERSION_REQUEST_ABORTED"}});
    const selected=await history("1/old",5,"a".repeat(64),5);await db.query(`UPDATE users SET "storageUsed"=17 WHERE id=1`);
    const stopRestore=new AbortController();
    await expect(db.transaction(manager=>restoreHistoricalPlacement(manager,{requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:current.contentGeneration,versionId:selected,actor,signal:stopRestore.signal},{storageLocationId:LEGACY_STORAGE_ID,relativeObjectKey:"1/old",storagePath:path.join(root,"1/old"),size:5n,sha256:"a".repeat(64),assertCurrent:()=>stopRestore.abort()}))).rejects.toMatchObject({response:{code:"FILE_VERSION_REQUEST_ABORTED"}});
    expect(await db.query(`SELECT * FROM file_version_operations`)).toEqual([]);
    expect(await db.query(`SELECT "contentGeneration",size FROM files WHERE id=1`)).toEqual([{contentGeneration:current.contentGeneration,size:"12"}]);
    expect(await db.query(`SELECT id FROM file_versions`)).toEqual([{id:selected}]);
  });

});
