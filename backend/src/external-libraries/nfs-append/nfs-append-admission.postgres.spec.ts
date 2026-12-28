import { createHash, randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import { UserEntity } from "../../entities/user.entity";
import { RefreshTokenEntity } from "../../entities/refresh-token.entity";
import { FileEntity } from "../../entities/file.entity";
import { FolderEntity } from "../../entities/folder.entity";
import { ShareLinkEntity } from "../../entities/share-link.entity";
import { StorageLocationEntity } from "../../entities/storage-location.entity";
import { UploadWorkspaceEntity } from "../../entities/upload-workspace.entity";
import { UploadSessionEntity } from "../../entities/upload-session.entity";
import { UploadChunkEntity } from "../../entities/upload-chunk.entity";
import { CreateNfsAppendOperations1792833400000 } from "../../migrations/1792833400000-CreateNfsAppendOperations";
import { AddNfsResumableCapture1792834500000 } from "../../migrations/1792834500000-AddNfsResumableCapture";
import { createLibraryTables } from "../library-store";
import { libraryPathKey } from "../library-store";
import { parseNfsAppendProfile } from "./nfs-append-profile";
import { createNfsAppendAdmission } from "./nfs-append-admission";
import { AppendOperationRepository } from "./nfs-append-operations";
import { prepareAppend, createAppendPublishIntent } from "./nfs-append-intent";
import { SSD_UPDATE_ADMISSION_LOCK_KEY } from "../../uploads/ssd-update-admission";
const socket = process.env.HOMECLOUD_NFS_APPEND_TEST_PG_SOCKET;
const pg = socket ? describe : describe.skip;
const p = parseNfsAppendProfile({
  version: 3,
  kind: "nfs4-appendonly",
  key: "nas",
  server: "10.77.0.1",
  exportPath: "/",
  filesystemRoot: "/",
  minor: 2,
  security: "sys",
  rootHandleSha256: "1".repeat(64),
  markerHandleSha256: "2".repeat(64),
  markerSha256: "3".repeat(64),
  stagingHandleSha256: "4".repeat(64),
  uploadDirectory: "inbox",
  uploadHandleSha256: "5".repeat(64),
});
const hash = (x: string) => createHash("sha256").update(x).digest("hex");
const folderIdentity = `nfs-append-node-v1:${p.uploadHandleSha256}:${hash(JSON.stringify(["nfs-append-node-v1", p.identity, "directory", p.uploadHandleSha256]))}`;
const folderKey = libraryPathKey([p.uploadDirectory]);
const actor = {
  userId: 1,
  email: "fixture@example.test",
  sessionVersion: "1",
  authFamilyId: randomUUID(),
};
const library = randomUUID(),
  generation = randomUUID();
const data = (size = "3") => ({
  operationId: randomUUID(),
  finalName: "new.txt",
  sha256: hash("abc"),
  size,
});
pg("actual product NFS append owner/ACL/admission PG", () => {
  let db: DataSource;
  const admission = () => createNfsAppendAdmission(p, actor, library);
  const reserve = (r = data()) => {
    const a = admission();
    return new AppendOperationRepository(
      db,
      undefined,
      a.stage,
      a.reserve,
    ).reserve(p, "1", r);
  };
  beforeAll(async () => {
    if (
      !/^\/tmp\/hc110-nfs-append-ops-pg\.[A-Za-z0-9]+\/socket$/.test(
        socket ?? "",
      )
    )
      throw Error("refusing non-fixture database");
    db = await new DataSource({
      type: "postgres",
      host: socket,
      port: 55439,
      username: "fixture",
      database: "postgres",
      entities: [
        UserEntity,
        RefreshTokenEntity,
        FileEntity,
        FolderEntity,
        ShareLinkEntity,
        StorageLocationEntity,
        UploadWorkspaceEntity,
        UploadSessionEntity,
        UploadChunkEntity,
      ],
    }).initialize();
    await db.query(`CREATE TABLE users(id INTEGER PRIMARY KEY,"isActive" boolean NOT NULL,"sessionVersion" bigint NOT NULL,"legacyAccessRevoked" boolean NOT NULL,role text NOT NULL);
      CREATE TABLE refresh_tokens(id serial PRIMARY KEY,user_id int NOT NULL,"authFamilyId" uuid,revoked boolean NOT NULL,expires_at timestamp NOT NULL);
      CREATE TABLE upload_admission_settings(id int PRIMARY KEY,manual_paused boolean NOT NULL); INSERT INTO upload_admission_settings VALUES(1,false)`);
    await createLibraryTables(db.manager);
    const runner = db.createQueryRunner();
    try {
      await new CreateNfsAppendOperations1792833400000().up(runner);
      await new AddNfsResumableCapture1792834500000().up(runner);
    } finally {
      await runner.release();
    }
  });
  beforeEach(async () => {
    await db.query(
      `TRUNCATE external_library_replacement_captures,external_library_management_refusals,external_library_management_operations,nfs_append_operations,external_library_acl,external_library_nodes,external_libraries,refresh_tokens,users; UPDATE upload_admission_settings SET manual_paused=false; INSERT INTO users VALUES(1,true,1,false,'USER'),(2,true,1,false,'USER')`,
    );
    await db.query(
      "INSERT INTO refresh_tokens(user_id,\"authFamilyId\",revoked,expires_at) VALUES(1,$1,false,now()+interval '1 hour')",
      [actor.authFamilyId],
    );
    await db.query(
      "INSERT INTO external_libraries(id,name,source_identity,generation) VALUES($1,'test',$2,$3)",
      [library, p.identity, generation],
    );
    await db.query(
      "INSERT INTO external_library_nodes VALUES($1,$2,decode($3,'hex'),decode($4,'hex'),$5,'folder',$6,NULL)",
      [
        library,
        generation,
        folderKey,
        libraryPathKey([]),
        [p.uploadDirectory],
        folderIdentity,
      ],
    );
    await db.query(
      "INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,upload_users) VALUES($1,decode($2,'hex'),$3,'all',ARRAY[1])",
      [library, folderKey, folderIdentity],
    );
  });
  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query(
        "DROP TABLE IF EXISTS external_library_replacement_captures,external_library_management_refusals,external_library_management_operations,nfs_append_operations,external_library_acl,external_library_nodes,external_libraries,refresh_tokens,users,upload_admission_settings",
      );
      await db.destroy();
    }
  });
  it("large capture admission is separate from main quota and legacy daily budget, bounded by active reservations", async () => {
    const a = createNfsAppendAdmission(
      p,
      actor,
      library,
      "append-resumable-v1",
    );
    const repo = new AppendOperationRepository(
      db,
      undefined,
      a.stage,
      a.reserve,
      "append-resumable-v1",
    );
    const big = data(String(12 * 1024 ** 3));
    const o = await repo.reserve(p, "1", big);
    expect(o.capture?.cursor.size).toBe(big.size);
    for (let i = 0; i < 3; i++)
      await repo.reserve(p, "1", data(String(12 * 1024 ** 3)));
    await expect(
      repo.reserve(p, "1", data(String(12 * 1024 ** 3))),
    ).rejects.toThrow();
    await expect(repo.reserve(p, "1", big)).resolves.toMatchObject({
      revision: o.revision,
    });
    await expect(reserve()).resolves.toMatchObject({ phase: "reserved" });
    const ref = { operationId: big.operationId, ownerId: "1" };
    await db.query("UPDATE upload_admission_settings SET manual_paused=true");
    await expect(
      repo.claimCapture(p, ref, o.revision, randomUUID(), "capture-create"),
    ).rejects.toThrow();
    await db.query(
      "UPDATE upload_admission_settings SET manual_paused=false; UPDATE external_library_acl SET upload_users=ARRAY[2]",
    );
    await expect(
      repo.claimCapture(p, ref, o.revision, randomUUID(), "capture-create"),
    ).rejects.toThrow();
    await db.query("UPDATE external_library_acl SET upload_users=ARRAY[1]");
    await expect(
      repo.claimCapture(p, ref, o.revision, randomUUID(), "capture-create"),
    ).resolves.toMatchObject({ claim: { action: "capture-create" } });
  });
  it("denies new reserve under manual pause or held exclusive update admission; existing stage can drain", async () => {
    const o = await reserve();
    await db.query("UPDATE upload_admission_settings SET manual_paused=true");
    await expect(reserve()).rejects.toThrow();
    const a = admission(),
      repo = new AppendOperationRepository(db, undefined, a.stage, a.reserve);
    const lock = db.createQueryRunner();
    await lock.connect();
    try {
      await lock.query("SELECT pg_advisory_lock($1::bigint)", [
        SSD_UPDATE_ADMISSION_LOCK_KEY,
      ]);
      await db.query(
        "UPDATE upload_admission_settings SET manual_paused=false",
      );
      await expect(reserve()).rejects.toThrow();
      await expect(
        repo.claim(
          p,
          { operationId: o.reservation.operationId, ownerId: "1" },
          o.revision,
          randomUUID(),
          "stage",
        ),
      ).resolves.toMatchObject({ stageAllowed: false });
    } finally {
      await lock.query("SELECT pg_advisory_unlock($1::bigint)", [
        SSD_UPDATE_ADMISSION_LOCK_KEY,
      ]);
      await lock.release();
    }
  });
  it("rejects revoked family, wrong physical target identity, and ACL revoked before stage/publish; does not drop owner history", async () => {
    const o = await reserve(),
      a = admission(),
      ref = { operationId: o.reservation.operationId, ownerId: "1" };
    await db.query("UPDATE external_library_acl SET upload_users=ARRAY[2]");
    const repo = new AppendOperationRepository(
      db,
      undefined,
      a.stage,
      a.reserve,
    );
    await expect(
      repo.claim(p, ref, o.revision, randomUUID(), "stage"),
    ).rejects.toThrow();
    await expect(db.transaction((m) => a.publish(m, o))).rejects.toThrow();
    await db.query("UPDATE external_library_acl SET upload_users=ARRAY[1]");
    await db.query("UPDATE refresh_tokens SET revoked=true");
    await expect(reserve()).rejects.toThrow();
    await expect(db.transaction((m) => a.publish(m, o))).rejects.toThrow();
    await db.query(
      "UPDATE refresh_tokens SET revoked=false; UPDATE external_library_nodes SET identity='foreign'",
    );
    await expect(reserve()).rejects.toThrow();
    await db.query("DELETE FROM users WHERE id=1");
    expect(await repo.load(p, ref)).toEqual(o);
    await expect(db.transaction((m) => a.publish(m, o))).rejects.toThrow();
    const runner = db.createQueryRunner();
    try {
      await runner.startTransaction();
      await expect(
        new CreateNfsAppendOperations1792833400000().down(runner),
      ).rejects.toThrow();
      await runner.rollbackTransaction();
    } finally {
      await runner.release();
    }
  });
  it("v3 owner requires explicit exact target grant, not inherited upload ACL", async () => {
    await db.query("UPDATE external_library_acl SET upload_users=NULL");
    await db.query(
      "INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,upload_users) VALUES($1,decode($2,'hex'),$3,'all',ARRAY[1])",
      [library, libraryPathKey([]), p.identity],
    );
    await expect(reserve()).rejects.toThrow();
    await db.query(
      "UPDATE external_library_acl SET upload_users=ARRAY[1] WHERE path_key=decode($1,'hex')",
      [folderKey],
    );
    await expect(reserve()).resolves.toMatchObject({ phase: "reserved" });
  });
  it("serializes same-owner budget reservations and preserves existing operation idempotence; rejects > 1GiB", async () => {
    await expect(reserve(data(String(1024 ** 3 + 1)))).rejects.toThrow();
    const full = Array.from({ length: 10 }, () => data(String(1024 ** 3)));
    await Promise.all(full.slice(0, 9).map((r) => reserve(r)));
    const two = await Promise.allSettled([
      reserve(full[9]),
      reserve(data(String(1024 ** 3))),
    ]);
    expect(two.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const same = await reserve(full[0]);
    expect(same.reservation.operationId).toBe(full[0].operationId);
  });
  it("counts proven staged conflict-discard tombstones for 24h but releases empty cancellation budget", async () => {
    // Synthetic durable metadata only: no 1GiB fixture files or NFS writes.
    const full = String(1024 ** 3),
      rows = [];
    for (let i = 0; i < 10; i++) rows.push(await reserve(data(full)));
    const o = rows[0],
      a = { authorizationId: randomUUID(), accessRevision: "1" };
    const prep = prepareAppend(p, o.reservation, {
      kind: "file",
      handleSha256: "6".repeat(64),
      nlink: 1,
      size: full,
      sha256: o.reservation.sha256,
    });
    const intent = createAppendPublishIntent(p, prep, a);
    await db.query(
      `UPDATE nfs_append_operations SET phase='cancelled',stage_allowed=false,prepared=$2::jsonb,intent=$3::jsonb,admission=$4::jsonb,
      conflict_final_handle_sha256=$5,conflict_discard_approved=true WHERE operation_id=$1`,
      [
        o.reservation.operationId,
        JSON.stringify(prep),
        JSON.stringify(intent),
        JSON.stringify({ ...a, generationId: randomUUID() }),
        "9".repeat(64),
      ],
    );
    await expect(reserve(data(full))).rejects.toThrow();
    const empty = rows[1],
      guard = admission(),
      repo = new AppendOperationRepository(
        db,
        undefined,
        guard.stage,
        guard.reserve,
      );
    await repo.cancelReserved(
      p,
      { operationId: empty.reservation.operationId, ownerId: "1" },
      empty.revision,
      guard.cancel,
    );
    await expect(reserve(data(full))).resolves.toMatchObject({
      phase: "reserved",
    });
    await db.query(
      "UPDATE nfs_append_operations SET created_at=now()-interval '25 hours' WHERE operation_id=$1",
      [o.reservation.operationId],
    );
    await expect(reserve(data(full))).resolves.toMatchObject({
      phase: "reserved",
    });
  });
});
