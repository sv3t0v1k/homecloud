import { ConfigService } from "@nestjs/config";
import { SsdUploadsService } from "./ssd-uploads.service";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DataSource } from "typeorm";
import appDataSource from "../data-source";
import { SSD_UPLOAD_WORKSPACE, SSD_UPLOAD_WORKSPACE_ID } from "../entities/upload-workspace.entity";
import { LEGACY_STORAGE_ID } from "../storage/storage-placement";
import { findOwnerAdmissionReceipt, ownerAdmissionOperation, recordOwnerAdmissionReceipt } from "./owner-admission-replay";
import { PostgresSsdFinalizationStore } from "./ssd-finalization-store";
import { IsolatedSsdFinalizationFilesystem } from "./ssd-finalization-filesystem";
import { PreparedSsdWorkspace } from "./prepared-ssd-workspace";
import { SsdCrossFsFinalizer } from "./ssd-cross-fs-finalizer";
import { SsdFinalizationRecovery } from "./ssd-finalization-recovery";
import type { StorageService } from "../storage/storage.service";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = url ? describe : describe.skip;
const digest = "f".repeat(64);

postgres("Public SSD cancellation guards", () => {
  const priorRoot = process.env.STORAGE_PATH;
  const priorSsd = process.env.UPLOAD_SSD_PATH;
  let admin: DataSource, db: DataSource, root: string, ssd: string, schema: string;
  let operation: string, upload: string, session: number;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "hc-cancel-ssd-"));
    fs.mkdirSync(path.join(root, ".tmp"));
    process.env.STORAGE_PATH = root;
    ssd = fs.mkdtempSync(path.join(process.platform === "linux" && fs.existsSync("/dev/shm") ? "/dev/shm" : os.tmpdir(), "hc-owner-ssd-"));
    process.env.UPLOAD_SSD_PATH = ssd;
    schema = "cancel_ssd_" + randomUUID().replace(/-/g, "");
    admin = await new DataSource({ type: "postgres", url }).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = await new DataSource({
      type: "postgres", url, schema, migrations: appDataSource.options.migrations,
      extra: { options: `-c search_path=${schema} -c statement_timeout=5000` },
    }).initialize();
    await db.runMigrations();
    await db.query(`INSERT INTO users(id,email,password,"storageQuota") VALUES (1,'test@example.org','x',1000)`);
    await db.query(`INSERT INTO folders (id,name,"userId") VALUES (1,'shared',1)`);
    const [file] = await db.query(`INSERT INTO files(name,"userId","isFolder","folderId")
      VALUES ('shared',1,true,1) RETURNING id`);
    await db.query(`INSERT INTO share_links(id,token,"userId","fileId","isFolder","allowUpload")
      VALUES (1,'share-guard',1,$1,true,true)`, [file.id]);
  }, 30000);

  afterEach(async () => {
    if (priorRoot === undefined) delete process.env.STORAGE_PATH;
    else process.env.STORAGE_PATH = priorRoot;
    if (priorSsd === undefined) delete process.env.UPLOAD_SSD_PATH;
    else process.env.UPLOAD_SSD_PATH = priorSsd;
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.destroy();
    }
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (ssd) fs.rmSync(ssd, { recursive: true, force: true });
  });

  async function reserve(state = "assembling", owner = false, expired = false, parentId = 1, versioning = false, actualBytes?: Buffer, expiryInterval?: string) {
    operation = randomUUID();
    upload = randomUUID();
    const sessionDigest = actualBytes ? createHash("sha256").update(actualBytes).digest("hex") : digest;
    const [row] = await db.query(
      `INSERT INTO upload_sessions ("uploadId", filename, "totalSize","uploadedSize","chunkSize","totalChunks",
        "uploadedCount","accountingInitialized","tempPath","workspaceId",status,"expiresAt","userId",
        "expectedSha256",origin,"shareLinkId","shareRootFolderId","parentId")
       VALUES ($1,'test.bin',6,6,6,1,1,true,$2,$3,'uploading',clock_timestamp()+$7::interval,1,$4,$5,$6,$6,$8) RETURNING id`,
      [upload, path.join(ssd,upload), SSD_UPLOAD_WORKSPACE_ID, sessionDigest, owner ? "owner" : "public", owner ? null : 1, expiryInterval ?? (expired ? "-1 hour" : "1 hour"), parentId],
    );
    session = row.id;
    await db.query(`INSERT INTO upload_chunks ("sessionId","chunkIndex","byteSize",sha256) VALUES ($1,0,6,$2)`, [session, sessionDigest]);
    const base = new PostgresSsdFinalizationStore(db, "ssd", undefined, versioning);
    const store = owner ? base : base.withPublicAccess({
      userId: 1, shareLinkId: 1, shareRootFolderId: 1, authorize: async () => undefined,
    });
    if(actualBytes) {
      const sessionDir = path.join(ssd, upload);
      fs.mkdirSync(sessionDir,{mode:0o700});
      fs.writeFileSync(path.join(sessionDir,"0"),actualBytes,{mode:0o600});
      return store;
    }
    const relativeObjectKey = `1/${operation}.ssd-finalized`;
    await store.begin({
      id: operation, uploadId: upload, userId: 1, expectedSha256: digest,
      binding: {
        sourceRoot: ssd, sourcePath: path.join(ssd,upload), sourceWorkspaceId: SSD_UPLOAD_WORKSPACE_ID,
        sourceDevice: "1", sourceInode: "2", sourceDirectoryDevice: "1", sourceDirectoryInode: "3",
        targetRoot: root, targetStorageId: LEGACY_STORAGE_ID,
        targetDevice: "4", targetInode: "5", targetDirectoryDevice: "4", targetDirectoryInode: "6",
        temporaryPath: `${root}/1/.${operation}.assembling`,
        storagePath: root + "/" + relativeObjectKey, relativeObjectKey,
      },
    });
    if (state === "assembling") return store;
    await store.recordTarget(operation, { device: "4", inode: "7" });
    await store.transition(operation, "assembling", "verified");
    if (state === "verified") return store;
    await store.recordMimeType(operation, "text/plain");
    await store.transition(operation, "verified", "publishing");
    if (state === "publishing") return store;
    await store.transition(operation, "publishing", "published");
    return store;
  }

  async function nestedDestination() {
    await db.query(`INSERT INTO folders(id,name,"userId","parentId") VALUES (2,'child',1,1)`);
    await db.query(`INSERT INTO files(name,"userId","isFolder","folderId","parentId") VALUES ('child',1,true,2,1)`);
  }

  it("refuses owner SSD publication beneath a deleted ancestor, preserves receipt and quota, then safely retries after restore", async () => {
    await nestedDestination();
    const store = await reserve("published", true, false, 2, true);
    await db.query(`UPDATE folders SET "isDeleted"=true WHERE id=1`);
    await db.query(`UPDATE files SET "isDeleted"=true WHERE "folderId"=1`);
    const before = await db.query(`SELECT "storageUsed" FROM users WHERE id=1`);
    await expect(store.commit(operation)).rejects.toThrow("Finalization parent unavailable");
    expect(await db.query(`SELECT status FROM upload_sessions WHERE id=$1`, [session])).toEqual([{ status: "uploading" }]);
    expect(await db.query(`SELECT state,"fileId" FROM ssd_finalization_operations WHERE id=$1`, [operation])).toEqual([{state:"published",fileId:null}]);
    expect(await db.query(`SELECT id FROM files WHERE "uploadId"=$1`, [upload])).toEqual([]);
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual(before);
    expect(await db.query(`SELECT sha256 FROM upload_chunks WHERE "sessionId"=$1`, [session])).toEqual([{sha256:digest}]);
    await db.query(`UPDATE folders SET "isDeleted"=false WHERE id=1`);
    await db.query(`UPDATE files SET "isDeleted"=false WHERE "folderId"=1`);
    const file = await store.commit(operation);
    expect(file).toMatchObject({parentId:2,checksum:digest,size:6});
    expect((await store.commit(operation)).id).toBe(file.id);
    expect(await db.query(`SELECT status FROM upload_sessions WHERE id=$1`, [session])).toEqual([{status:"completed"}]);
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"6"}]);
  });

  it("refuses a new owner SSD journal if the destination has an invisible ancestor", async () => {
    await nestedDestination();
    await db.query(`UPDATE folders SET "isDeleted"=true WHERE id=1`);
    await db.query(`UPDATE files SET "isDeleted"=true WHERE "folderId"=1`);
    await expect(reserve("assembling", true, false, 2, true)).rejects.toThrow("Finalization parent unavailable");
    expect(await db.query(`SELECT id FROM ssd_finalization_operations`)).toEqual([]);
  });

  it("cancels the exact uncommitted ordinary owner journal durably, and never commits after cancellation intent", async () => {
    await nestedDestination();
    const store = await reserve("published", true, false, 2, true);
    await db.query(`UPDATE folders SET "isDeleted"=true WHERE id=1`);
    await db.query(`UPDATE files SET "isDeleted"=true WHERE "folderId"=1`);
    await expect(store.inspectCancellation(operation)).rejects.toThrow();
    expect(await store.requestVersionCancellation(2,session,false)).toBeUndefined();
    expect(await store.requestVersionCancellation(1,session,true)).toBeUndefined();
    expect(await store.requestVersionCancellation(1,session,false)).toBe(operation);
    expect(await store.requestVersionCancellation(1,session,false)).toBe(operation);
    const restarted = new PostgresSsdFinalizationStore(db,"ssd",undefined,true);
    expect(await restarted.versionCancellationCandidate()).toBe(operation);
    // Restore while the cancel intent is outstanding; completion must still fail.
    await db.query(`UPDATE folders SET "isDeleted"=false WHERE id=1`);
    await db.query(`UPDATE files SET "isDeleted"=false WHERE "folderId"=1`);
    await expect(restarted.commit(operation)).rejects.toThrow("cancel");
    const inspected = await restarted.inspectCancellation(operation);
    const checkpoint = await restarted.beginCancellation(inspected,6);
    await restarted.finishCancellation(checkpoint);
    expect(await db.query(`SELECT state,"cleanupState","fileId" FROM ssd_finalization_operations WHERE id=$1`,[operation])).toEqual([{state:"cancelled",cleanupState:"cleaned",fileId:null}]);
    expect(await db.query(`SELECT status FROM upload_sessions WHERE id=$1`, [session])).toEqual([{status:"aborted"}]);
    expect(await db.query(`SELECT "chunkIndex" FROM upload_chunks WHERE "sessionId"=$1`,[session])).toEqual([]);
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"0"}]);
    expect(await restarted.versionCancellationCandidate()).toBeUndefined();
    await reserve("assembling",true);
  });


  async function addBlockedExpiryBacklog() {
    await db.query(`INSERT INTO upload_sessions ("uploadId", filename, "totalSize","uploadedSize","chunkSize","totalChunks",
        "uploadedCount","accountingInitialized","tempPath","workspaceId",status,"expiresAt","userId",
        "expectedSha256",origin)
       SELECT t.id::text, 'blocked.bin', 1,1,1,1,1,true,$1 || '/' || t.id::text,$2,'uploading',
        clock_timestamp()-interval '1 hour',1,$3,'owner'
       FROM (SELECT gen_random_uuid() AS id FROM generate_series(1,128)) t`, [ssd,SSD_UPLOAD_WORKSPACE_ID,digest]);
  }

  async function waitForExactExpiry() {
    // The reserved session is immutable. Observe the actual database deadline
    // without holding a SQL statement open near its 5s statement_timeout.
    const stop = performance.now() + 10_000;
    for (;;) {
      const [row] = await db.query(`SELECT "expiresAt"<=clock_timestamp() AS expired
        FROM upload_sessions WHERE id=$1`, [session]);
      if (!row) throw new Error("Expiry fixture session disappeared");
      if (row.expired) return;
      if (performance.now() >= stop) throw new Error("Expiry fixture deadline was not reached");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  it("prioritizes the globally reserved expired ordinary journal ahead of an unrelated blocked backlog", async () => {
    await addBlockedExpiryBacklog();
    const store = await reserve("published", true, false, 1, true, undefined, "3 seconds");
    await waitForExactExpiry();
    expect((await db.query(`SELECT count(*)::int AS count FROM upload_sessions WHERE status='uploading' AND "expiresAt"<=clock_timestamp()`))[0].count).toBe(129);
    const restarted = new PostgresSsdFinalizationStore(db,"ssd",undefined,true);
    expect(await restarted.versionCancellationCandidate()).toBe(operation);
    expect(await db.query(`SELECT "operationId","sessionId","userId" FROM ssd_owner_cancellation_requests`)).toEqual([{operationId:operation,sessionId:session,userId:1}]);
    expect(await restarted.versionCancellationCandidate()).toBe(operation);
    // Selection commits only the exact immutable intent. It cannot itself
    // delete bytes or release quota; the trusted physical recovery must run.
    expect(await db.query(`SELECT state,"cleanupState","fileId" FROM ssd_finalization_operations WHERE id=$1`,[operation])).toEqual([{state:"published",cleanupState:"pending",fileId:null}]);
    expect(await db.query(`SELECT status FROM upload_sessions WHERE id=$1`,[session])).toEqual([{status:"uploading"}]);
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"0"}]);
    await expect(store.commit(operation)).rejects.toThrow();
  }, 15000);

  it("refuses publication of a genuinely expired ordinary journal before any maintenance receipt", async () => {
    const store = await reserve("published", true, false, 1, true, undefined, "3 seconds");
    await waitForExactExpiry();
    expect(await db.query("SELECT * FROM ssd_owner_cancellation_requests")).toEqual([]);
    await expect(store.commit(operation)).rejects.toThrow("expired");
    expect(await db.query(`SELECT status FROM upload_sessions WHERE id=$1`,[session])).toEqual([{status:"uploading"}]);
    expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"0"}]);
  }, 10000);

  it("does not reserve cancellation or interrupt an unexpired ordinary session", async () => {
    const store = await reserve("published", true, false, 1, true);
    expect(await store.versionCancellationCandidate()).toBeUndefined();
    expect(await db.query("SELECT * FROM ssd_owner_cancellation_requests")).toEqual([]);
    expect(await store.commit(operation)).toMatchObject({checksum:digest,size:6});
  });
  // Native descriptor/rename/hash/remove operations on two distinct Linux
  // filesystems. Mount enrollment itself is supplied by the isolated fixture;
  // this is not physical hardware qualification.
  // Both branches register Jest tests; the alias is conditional on native filesystem support.
  /* eslint-disable jest/no-standalone-expect */
  const nativeCase = process.platform === "linux" && fs.existsSync("/dev/shm") ? it : it.skip;
  nativeCase.each(["restore and resume","explicit cancel"] as const)("retains actual native SSD/HDD bytes after ancestor deletion: %s", async (action) => {
    await nestedDestination();
    const bytes=Buffer.from("abcdef");
    const store=await reserve("assembling",true,false,2,true,bytes);
    expect(fs.statSync(root).dev).not.toBe(fs.statSync(ssd).dev);
    const assertWithin=(base:string, target:string)=>{
      if (!(target===base || target.startsWith(base+path.sep))) throw new Error("Fixture path escaped");
      return target;
    };
    const storage={
      getPreparedSsdRoot:()=>ssd, getStoragePath:()=>root,
      assertPreparedSsdPath:(target:string)=>assertWithin(ssd,target),
      assertTrustedPath:(target:string)=>assertWithin(root,target),
      placementForPath:(target:string)=>({
        storageLocationId:LEGACY_STORAGE_ID,storagePath:assertWithin(root,target),relativeObjectKey:path.relative(root,target),
      }),
    } as unknown as StorageService;
    const prepared=new PreparedSsdWorkspace(storage);
    const adapter=()=>new IsolatedSsdFinalizationFilesystem(storage,prepared,SSD_UPLOAD_WORKSPACE);
    const whole=createHash("sha256").update(bytes).digest("hex");
    try {
      await expect(new SsdCrossFsFinalizer(store,adapter(),async(_fd,journal)=>{
        await store.recordMimeType(journal.id,"text/plain");
        await db.query(`UPDATE folders SET "isDeleted"=true WHERE id=1`);
        await db.query(`UPDATE files SET "isDeleted"=true WHERE "folderId"=1`);
      }).finalize({userId:1,uploadId:upload,expectedSha256:whole})).rejects.toThrow("Finalization parent unavailable");
      const [j]=await db.query(`SELECT id,binding,state FROM ssd_finalization_operations WHERE "uploadId"=$1`,[upload]);
      expect(j.state).toBe("published");
      expect(fs.readFileSync(j.binding.storagePath)).toEqual(bytes);
      expect(fs.readFileSync(path.join(ssd,upload,"0"))).toEqual(bytes);
      const foreign=path.join(root,"1","foreign.bin");fs.writeFileSync(foreign,"preserve");
      const foreignSource=path.join(ssd,upload,"foreign");fs.writeFileSync(foreignSource,"preserve-source");
      if (action === "restore and resume") {
        await db.query(`UPDATE folders SET "isDeleted"=false WHERE id=1`);
        await db.query(`UPDATE files SET "isDeleted"=false WHERE "folderId"=1`);
        const restarted=new PostgresSsdFinalizationStore(db,"ssd",undefined,true);
        const file=await new SsdFinalizationRecovery(restarted,adapter()).recover(j.id);
        expect(file).toMatchObject({parentId:2,checksum:whole,size:6});
        expect(fs.readFileSync(j.binding.storagePath)).toEqual(bytes);
        expect(fs.existsSync(path.join(ssd,upload,"0"))).toBe(false);
        expect(fs.readFileSync(foreign,"utf8")).toBe("preserve");
        expect(fs.readFileSync(foreignSource,"utf8")).toBe("preserve-source");
        expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"6"}]);
        expect((await restarted.lookup(j.id)).operation.cleanupState).toBe("cleaned");
        return;
      }
      expect(await store.requestVersionCancellation(1,session,false)).toBe(j.id);
      // Integrity failure refuses cancellation before deleting either target or source.
      fs.writeFileSync(j.binding.storagePath,"xxxxxx");
      await expect(SsdFinalizationRecovery.cancelPublic(j.id,store,adapter())).rejects.toThrow();
      expect(fs.readFileSync(j.binding.storagePath,"utf8")).toBe("xxxxxx");
      expect(fs.readFileSync(path.join(ssd,upload,"0"))).toEqual(bytes);
      expect(await db.query(`SELECT state FROM ssd_finalization_operations WHERE id=$1`,[j.id])).toEqual([{state:"published"}]);
      fs.writeFileSync(j.binding.storagePath,bytes);
      await SsdFinalizationRecovery.cancelPublic(j.id,new PostgresSsdFinalizationStore(db,"ssd",undefined,true),adapter());
      expect(fs.existsSync(j.binding.storagePath)).toBe(false);
      expect(fs.existsSync(path.join(ssd,upload,"0"))).toBe(false);
      expect(fs.readFileSync(foreign,"utf8")).toBe("preserve");
      expect(fs.readFileSync(foreignSource,"utf8")).toBe("preserve-source");
      expect(await db.query(`SELECT state,"cleanupState" FROM ssd_finalization_operations WHERE id=$1`,[j.id])).toEqual([{state:"cancelled",cleanupState:"cleaned"}]);
      expect(await db.query(`SELECT status FROM upload_sessions WHERE id=$1`,[session])).toEqual([{status:"aborted"}]);
      expect(await db.query(`SELECT "storageUsed" FROM users WHERE id=1`)).toEqual([{storageUsed:"0"}]);
    } finally { prepared.close(); }
  });


  nativeCase("startup clears exact expired ordinary target and chunk bytes before unrelated expired sessions", async () => {
    await addBlockedExpiryBacklog();
    const bytes=Buffer.from("abcdef");
    const store=await reserve("assembling",true,false,1,true,bytes,"5 seconds");
    const assertWithin=(base:string,target:string)=>{
      if (!(target===base || target.startsWith(base+path.sep))) throw new Error("Fixture path escaped");
      return target;
    };
    const storage={
      getPreparedSsdRoot:()=>ssd, getStoragePath:()=>root,
      assertPreparedSsdPath:(target:string)=>assertWithin(ssd,target),
      assertTrustedPath:(target:string)=>assertWithin(root,target),
      placementForPath:(target:string)=>({
        storageLocationId:LEGACY_STORAGE_ID,storagePath:assertWithin(root,target),relativeObjectKey:path.relative(root,target),
      }),
    } as unknown as StorageService;
    const prepared=new PreparedSsdWorkspace(storage);
    const interrupted=jest.spyOn(store,"commit").mockRejectedValueOnce(new Error("Fixture process stopped before metadata commit"));
    try {
      await expect(new SsdCrossFsFinalizer(store,new IsolatedSsdFinalizationFilesystem(storage,prepared,SSD_UPLOAD_WORKSPACE),
        async(_fd,journal)=>store.recordMimeType(journal.id,"text/plain"))
        .finalize({userId:1,uploadId:upload,expectedSha256:createHash("sha256").update(bytes).digest("hex")}))
        .rejects.toThrow("Fixture process stopped before metadata commit");
    } finally { interrupted.mockRestore(); prepared.close(); }
    const [journal]=await db.query('SELECT id,binding,state FROM ssd_finalization_operations WHERE "uploadId"=$1',[upload]);
    expect(journal.state).toBe("published");
    expect(fs.readFileSync(journal.binding.storagePath)).toEqual(bytes);
    expect(fs.readFileSync(path.join(ssd,upload,"0"))).toEqual(bytes);
    const unrelated = path.join(root,"1","unrelated.bin"); fs.writeFileSync(unrelated,"keep");
    await waitForExactExpiry();
    const restartedStore=new PostgresSsdFinalizationStore(db,"ssd",undefined,true);
    const restarted=new SsdUploadsService(db,storage,new ConfigService({UPLOAD_SSD_ENABLED:"true",UPLOAD_SSD_RECOVERY_MODE:"once"}),restartedStore);
    try {
      await restarted.onModuleInit();
      expect(await db.query('SELECT state,"cleanupState","fileId" FROM ssd_finalization_operations WHERE id=$1',[journal.id]))
        .toEqual([{state:"cancelled",cleanupState:"cleaned",fileId:null}]);
      expect(await db.query('SELECT status FROM upload_sessions WHERE id=$1',[session])).toEqual([{status:"aborted"}]);
      expect(await db.query(`SELECT count(*)::int AS count FROM upload_sessions WHERE status='uploading'`)).toEqual([{count:128}]);
      expect(await db.query('SELECT "storageUsed" FROM users WHERE id=1')).toEqual([{storageUsed:"0"}]);
      expect(fs.existsSync(journal.binding.storagePath)).toBe(false);
      expect(fs.existsSync(path.join(ssd,upload,"0"))).toBe(false);
      expect(fs.readFileSync(unrelated,"utf8")).toBe("keep");
      expect(await restartedStore.versionCancellationCandidate()).toBeUndefined();
    } finally { restarted.onModuleDestroy(); }
  },15000);
  /* eslint-enable jest/no-standalone-expect */
  it("chooses one durable owner SSD filename even when an existing file takes the name after publication", async () => {
    const store = await reserve("published", true);
    const requested = "test.bin";
    const finalName = "test (2).bin";
    const [existing] = await db.query(
      `INSERT INTO files(name,"userId","parentId","storagePath","storageLocationId","relativeObjectKey")
       VALUES ($1,1,1,$2,$3,'1/existing-object') RETURNING id`,
      [requested, path.join(root, "1/existing-object"), LEGACY_STORAGE_ID],
    );
    await db.query(`INSERT INTO folders(id,name,"userId","parentId") VALUES (2,'test (1).bin',1,1)`);
    const created = await store.commit(operation);
    expect(created.name).toBe(finalName);
    expect((await store.commit(operation)).id).toBe(created.id);
    expect((await store.lookup(operation)).file?.name).toBe(finalName);
    expect(await db.query('SELECT filename FROM upload_sessions WHERE id=$1', [session]))
      .toEqual([{ filename: requested }]);
    expect(await db.query('SELECT filename FROM ssd_finalization_operations WHERE id=$1', [operation]))
      .toEqual([{ filename: finalName }]);
    await expect(db.query(
      `UPDATE ssd_finalization_operations SET filename='renamed-later.bin' WHERE id=$1`,
      [operation],
    )).rejects.toThrow("Finalization bindings are immutable");
    await moveToOwnerFilenameRollbackBoundary();
    await expect(db.undoLastMigration()).rejects.toThrow("Pending renamed SSD finalizations prevent rollback");
    expect(await newestMigration()).toBe("FinalizeOwnerSsdFilename1792832500000");
    await store.finishCleanup(operation);
    const clean = await store.lookup(operation);
    expect(clean.operation.cleanupState).toBe("cleaned");
    expect(clean.file?.id).toBe(created.id);
    expect(await db.query('SELECT name FROM files WHERE id=$1', [existing.id])).toEqual([{ name: requested }]);
    expect(await db.query('SELECT "storageUsed" FROM users WHERE id=1'))
      .toEqual([{ storageUsed: "6" }]);
    const old = operation;
    await reserve("assembling", true);
    expect(operation).not.toBe(old);
  });

  it("keeps the journal name immutable on a public commit and outside an owner commit", async () => {
    await reserve("published", false);
    await expect(db.query(
      `UPDATE ssd_finalization_operations SET state='committed',"fileId"=999,filename='arbitrary.bin' WHERE id=$1`,
      [operation],
    )).rejects.toThrow("Finalization bindings are immutable");
    await expect(db.query(
      `UPDATE ssd_finalization_operations SET filename='arbitrary.bin' WHERE id=$1`,
      [operation],
    )).rejects.toThrow("Finalization bindings are immutable");
  });

  async function newestMigration(): Promise<string | undefined> {
    return (await db.query('SELECT name FROM migrations ORDER BY "timestamp" DESC LIMIT 1'))[0]?.name;
  }

  async function moveToOwnerAdmissionRollbackBoundary() {
    for (const migration of ["EnableOwnerSsdCancellation1792834700000", "AddTrashGeneration1792834600000", "AddNfsResumableCapture1792834500000", "CreatePrivateShareGrants1792834400000", "CreateStorageHistorySamples1792834300000", "ExternalLibraryReplacementCapture1792834200000", "ExternalLibraryReplacement1792834100000", "ExternalLibraryManagement1792834000000", "ExternalLibraryEnabled1792833900000", "StorageAnalyzerIndexes1792833800000", "EnableSsdVersionPublication1792833710000", "CreateFileVersions1792833700000", "CreateFileActivity1792833600000", "SearchMetadataIndexes1792833500000"]) {
      expect(await newestMigration()).toBe(migration);
      await db.undoLastMigration();
    }
    expect(await newestMigration()).toBe("CreateNfsAppendOperations1792833400000");
    await db.undoLastMigration();
    expect(await newestMigration()).toBe("CreateUserFavorites1792833300000");
    await db.undoLastMigration();
    expect((await db.query("SELECT to_regclass('user_favorites') AS favorites"))[0].favorites).toBeNull();
    expect(await newestMigration()).toBe("ActiveSessionManagement1792833200000");
    await db.undoLastMigration();
    expect(await newestMigration()).toBe("NativeDownloadContinuation1792833100000");
    await db.undoLastMigration();
    expect(await newestMigration()).toBe("UploadAdmissionSettings1792833000000");
    await db.undoLastMigration();
    expect((await db.query("SELECT to_regclass('upload_admission_settings') AS settings"))[0].settings).toBeNull();
    expect(await newestMigration()).toBe("OwnerAdmissionReceipts1792832900000");
  }

  async function moveToOwnerFilenameRollbackBoundary() {
    await moveToOwnerAdmissionRollbackBoundary();
    await db.undoLastMigration();
    expect((await db.query("SELECT to_regclass('owner_admission_receipts') AS receipts"))[0].receipts).toBeNull();
    expect(await newestMigration()).toBe("ExternalLibraryDeliveries1792832800000");
    await db.undoLastMigration();
    expect(await newestMigration()).toBe("CreateExternalLibraries1792832700000");
    await db.undoLastMigration();
    expect(await newestMigration()).toBe("PublicFolderShowcase1792832600000");
    await db.undoLastMigration();
    expect(await newestMigration()).toBe("FinalizeOwnerSsdFilename1792832500000");
  }

  it("replays live owner receipts, refuses downgrade while active, and reapplies from the previous schema after expiry", async () => {
    const key = `${Date.now()}.${randomUUID()}`;
    const operation = ownerAdmissionOperation(1, "folder", key, ["shared", null])!;
    const record = () => db.transaction(async manager => {
      await manager.query("SELECT id FROM users WHERE id=1 FOR UPDATE");
      await recordOwnerAdmissionReceipt(manager, operation, 1);
    });
    const replay = () => db.transaction(async manager => {
      await manager.query("SELECT id FROM users WHERE id=1 FOR UPDATE");
      return findOwnerAdmissionReceipt(manager, operation);
    });
    await moveToOwnerAdmissionRollbackBoundary();
    await record();
    await expect(replay()).resolves.toBe(1);
    await expect(db.undoLastMigration()).rejects.toThrow("Cannot drop live owner admission receipts");
    await expect(replay()).resolves.toBe(1);
    await db.query(
      `UPDATE owner_admission_receipts SET key=$1, "retainUntil"=clock_timestamp()-interval '1 hour' WHERE key=$2`,
      [`${Date.now() - 26 * 60 * 60 * 1000}.${randomUUID()}`, key],
    );
    await db.undoLastMigration();
    expect(await newestMigration()).toBe("ExternalLibraryDeliveries1792832800000");
    const applied = await db.runMigrations();
    expect(applied.map(migration => migration.name)).toEqual(["OwnerAdmissionReceipts1792832900000", "UploadAdmissionSettings1792833000000", "NativeDownloadContinuation1792833100000", "ActiveSessionManagement1792833200000", "CreateUserFavorites1792833300000", "CreateNfsAppendOperations1792833400000", "SearchMetadataIndexes1792833500000", "CreateFileActivity1792833600000", "CreateFileVersions1792833700000", "EnableSsdVersionPublication1792833710000", "StorageAnalyzerIndexes1792833800000", "ExternalLibraryEnabled1792833900000", "ExternalLibraryManagement1792834000000", "ExternalLibraryReplacement1792834100000", "ExternalLibraryReplacementCapture1792834200000", "CreateStorageHistorySamples1792834300000", "CreatePrivateShareGrants1792834400000", "AddNfsResumableCapture1792834500000", "AddTrashGeneration1792834600000", "EnableOwnerSsdCancellation1792834700000"]);
    await expect(replay()).resolves.toBeUndefined();
    await record();
    await expect(replay()).resolves.toBe(1);
  });

  async function moveToCancellationRollbackBoundary() {
    // Exercise TypeORM's real down() sequence until cancellation is latest.
    await moveToOwnerFilenameRollbackBoundary();
    await db.undoLastMigration();
    expect(await newestMigration()).toBe("PublicShareAppearance1792832400000");
    await db.undoLastMigration();
    expect(await newestMigration()).toBe("CancelPublicSsdFinalization1792832300000");
  }

  const revoke = () => db.query('UPDATE share_links SET "isActive"=false WHERE id=1');
  const checkpoint = `UPDATE ssd_finalization_operations SET state='cancelling',
    "cancellationBytes"=CASE WHEN "targetArtifactInode" IS NOT NULL THEN "totalSize" END WHERE id=$1`;
  const begin = () => db.query(checkpoint, [operation]);
  const finish = `UPDATE ssd_finalization_operations SET state='cancelled',"cleanupState"='cleaned' WHERE id=$1`;
  const terminal = () => db.transaction(async manager => {
    await manager.query(finish, [operation]);
    await manager.query(`UPDATE upload_sessions SET status='aborted' WHERE id=$1`, [session]);
    await manager.query('DELETE FROM upload_chunks WHERE "sessionId"=$1', [session]);
  });

  it.each(["assembling", "verified", "publishing", "published"])("cancels revoked %s only through two durable transitions", async state => {
    await reserve(state);
    await expect(begin()).rejects.toThrow("Invalid SSD cancellation transition");
    await revoke();
    await expect(db.query(finish, [operation])).rejects.toThrow("Invalid SSD cancellation transition");
    await expect(db.transaction(async manager => {
      await manager.query(checkpoint, [operation]);
      await manager.query(finish, [operation]);
    })).rejects.toThrow("Invalid SSD cancellation transition");
    await begin();
    await expect(db.query(`UPDATE ssd_finalization_operations SET state='published'`)).rejects.toThrow("Invalid SSD cancellation");
    await expect(db.query(`UPDATE upload_sessions SET status='aborted'`)).rejects.toThrow("reserved");
    await expect(db.query("DELETE FROM upload_chunks")).rejects.toThrow("reserved");
    await expect(db.transaction(async manager => {
      await manager.query(finish, [operation]);
      await manager.query("DELETE FROM upload_chunks");
    })).rejects.toThrow("Incomplete SSD cancellation");
    await moveToCancellationRollbackBoundary();
    await expect(db.undoLastMigration()).rejects.toThrow("prevent rollback");
    await db.query('UPDATE share_links SET "isActive"=true WHERE id=1');
    await terminal();
    expect(await db.query('SELECT state,"cleanupState","fileId" FROM ssd_finalization_operations'))
      .toEqual([{ state: "cancelled", cleanupState: "cleaned", fileId: null }]);
    expect(await db.query('SELECT "storageUsed" FROM users')).toEqual([{ storageUsed: "0" }]);
    await expect(db.undoLastMigration()).rejects.toThrow("prevent rollback");
    await reserve();
  });

  it("freezes the observed size of an interrupted assembling target", async () => {
    const store = await reserve();
    await store.recordTarget(operation, { device: "4", inode: "7" });
    await revoke();
    const update = `UPDATE ssd_finalization_operations SET state='cancelling',"cancellationBytes"=$1`;
    for (const size of [null, -1, 7]) {
      await expect(db.query(update, [size])).rejects.toThrow("CHK_ssd_cancellation_size");
    }
    await db.query(update, [3]);
    await expect(db.query(`UPDATE ssd_finalization_operations SET state='cancelled',
      "cleanupState"='cleaned',"cancellationBytes"=2`)).rejects.toThrow("Invalid SSD cancellation transition");
    await terminal();
    expect(await db.query('SELECT "cancellationBytes" FROM ssd_finalization_operations'))
      .toEqual([{ cancellationBytes: "3" }]);
  });

  it("refuses a truncated post-verification target", async () => {
    await reserve("verified");
    await revoke();
    await expect(db.query(`UPDATE ssd_finalization_operations SET state='cancelling',
      "cancellationBytes"=5`)).rejects.toThrow("Invalid SSD cancellation transition");
    await begin();
    await terminal();
    expect(await db.query('SELECT "cancellationBytes" FROM ssd_finalization_operations'))
      .toEqual([{ cancellationBytes: "6" }]);
  });

  it("accepts an expired session even while the public link remains active", async () => {
    // The application clock models the earlier reservation. PostgreSQL uses
    // its own clock to evaluate cancellation after the session deadline.
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now() - 7200000);
    try {
      await reserve("assembling", false, true);
    } finally {
      clock.mockRestore();
    }
    await begin();
    await terminal();
    expect(await db.query("SELECT status FROM upload_sessions")).toEqual([{ status: "aborted" }]);
  });

  it("allows expiration of the share but not read-only mode or modified bindings", async () => {
    await reserve();
    await db.query('UPDATE share_links SET "allowUpload"=false');
    await expect(begin()).rejects.toThrow("Invalid SSD cancellation");
    await db.query(`UPDATE share_links SET "expiresAt"=clock_timestamp()-interval '1 second'`);
    await expect(db.query(`UPDATE ssd_finalization_operations SET state='cancelling',filename='other'`)).rejects.toThrow("mutation");
    await begin();
    await terminal();
    expect(await db.query("SELECT status FROM upload_sessions")).toEqual([{ status: "aborted" }]);
  });

  it("rejects cancellation for private sessions", async () => {
    await reserve("published", true);
    await revoke();
    await expect(begin()).rejects.toThrow("SSD cancellation requires an uncommitted public or exact owner version session");
  });

  it("preserves commit, cleanup and normal File updates but never cancels a committed operation", async () => {
    const store = await reserve("published");
    const file = await store.commit(operation);
    await revoke();
    await expect(begin()).rejects.toThrow("Invalid SSD cancellation");
    await store.finishCleanup(operation);
    await db.query(`UPDATE files SET name='renamed.bin' WHERE id=$1`, [file.id]);
    await expect(begin()).rejects.toThrow("Invalid SSD cancellation");
    expect(await db.query(`SELECT "storageUsed" FROM users`)).toEqual([{ storageUsed: "6" }]);
  });

  it("prevents foreign File placement on both names during and after cancellation", async () => {
    await reserve("published");
    await revoke();
    await begin();
    const insert = (key: string) => db.query(
      `INSERT INTO files(name,"userId","storagePath","relativeObjectKey","storageLocationId",size,checksum)
       VALUES ('other.bin',1,$1,$2,$3,6,$4)`, [root + "/" + key, key, LEGACY_STORAGE_ID, digest]);
    await expect(insert(`1/${operation}.ssd-finalized`)).rejects.toThrow("Reserved SSD artifact");
    await expect(insert(`1/.${operation}.assembling`)).rejects.toThrow("Reserved SSD artifact");
    await terminal();
    await expect(insert(`1/${operation}.ssd-finalized`)).rejects.toThrow("Reserved SSD artifact");
    await insert("1/other.bin");
    await expect(db.query(`UPDATE files SET "relativeObjectKey"=$1,"storagePath"=$2 WHERE name='other.bin'`,
      [`1/${operation}.ssd-finalized`, `${root}/1/${operation}.ssd-finalized`])).rejects.toThrow("Reserved SSD artifact");
  });

  it("restores the original update trigger on rollback with no cancellations", async () => {
    await reserve();
    await moveToCancellationRollbackBoundary();
    await db.undoLastMigration();
    await expect(db.query(`UPDATE ssd_finalization_operations SET state='cancelling'`))
      .rejects.toThrow("Invalid finalization transition");
    await expect(db.runMigrations()).rejects.toThrow("Unfinished SSD publication prevents version guard migration");
    // The historical public cancellation guard is restored first; resolve the
    // exact pending session legitimately before reapplying version publication.
    const allMigrations = [...db.migrations];
    const historicalMigrations = allMigrations.filter(m => !["SearchMetadataIndexes1792833500000", "CreateFileActivity1792833600000", "CreateFileVersions1792833700000", "EnableSsdVersionPublication1792833710000", "StorageAnalyzerIndexes1792833800000", "ExternalLibraryEnabled1792833900000", "ExternalLibraryManagement1792834000000", "ExternalLibraryReplacement1792834100000", "ExternalLibraryReplacementCapture1792834200000", "CreateStorageHistorySamples1792834300000", "CreatePrivateShareGrants1792834400000", "AddNfsResumableCapture1792834500000", "AddTrashGeneration1792834600000", "EnableOwnerSsdCancellation1792834700000"].includes(m.name ?? m.constructor.name));
    db.migrations.splice(0, db.migrations.length, ...historicalMigrations);
    try {
      await db.runMigrations();
      expect(await newestMigration()).toBe("CreateNfsAppendOperations1792833400000");
      await revoke();
      await begin();
      await terminal();
      expect(await db.query("SELECT state FROM ssd_finalization_operations")).toEqual([{ state: "cancelled" }]);
    } finally {
      db.migrations.splice(0, db.migrations.length, ...allMigrations);
    }
    await db.runMigrations();
    expect(await newestMigration()).toBe("EnableOwnerSsdCancellation1792834700000");
    expect(await db.query("SELECT state FROM ssd_finalization_operations")).toEqual([{ state: "cancelled" }]);
  });
});
