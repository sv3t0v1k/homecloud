import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import { createLibraryTables } from "../library-store";
import { libraryPathKey } from "../library-store";
import { NfsLibraryRegistry } from "../nfs/nfs-library-adapter";
import {
  appendFixture,
  appendFixtureMount,
  appendFixtureSha as sha,
  appendFixtureSource as p,
  rawAppend,
} from "../nfs/nfs-append-reader.fixture";
import { NfsAppendCatalogue } from "./nfs-append-catalogue";
import { nfsAppendDirectoryIdentity } from "./nfs-append-directory-identity";
import { createNfsAppendOperationsSchema } from "./nfs-append-schema";
import {
  reserveAppend,
  prepareAppend,
  createAppendPublishIntent,
} from "./nfs-append-intent";
import { AppendOperationRepository } from "./nfs-append-operations";
const socket = process.env.HOMECLOUD_NFS_APPEND_TEST_PG_SOCKET,
  pg = socket ? describe : describe.skip;
const library = randomUUID(),
  generation = randomUUID(),
  folder = libraryPathKey(["inbox"]),
  root = libraryPathKey([]),
  target = libraryPathKey(["inbox", "pending.txt"]),
  identity = nfsAppendDirectoryIdentity(p, p.uploadHandleSha256);
const actor = { userId: 1, email: "fixture@example.test", sessionVersion: "1" };
pg(
  "exact done-file catalogue publication (isolated PG and synthetic reader)",
  () => {
    let db: DataSource,
      cat: NfsAppendCatalogue,
      reader: ReturnType<typeof appendFixture>;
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
        entities: [],
      }).initialize();
      await db.query(
        'CREATE TABLE users(id INTEGER PRIMARY KEY,"isActive" boolean NOT NULL,"sessionVersion" bigint NOT NULL,"legacyAccessRevoked" boolean NOT NULL,role text NOT NULL)',
      );
      await createLibraryTables(db.manager);
      await createNfsAppendOperationsSchema(db.manager);
    });
    beforeEach(async () => {
      await db.query(
        `TRUNCATE external_library_replacement_captures,external_library_management_refusals,external_library_management_operations,nfs_append_operations,external_library_acl,external_library_nodes,external_libraries,users; INSERT INTO users VALUES(1,true,1,false,'USER'),(2,true,1,false,'USER')`,
      );
      await db.query(
        "INSERT INTO external_libraries(id,name,source_identity,generation) VALUES($1,'test',$2,$3)",
        [library, p.identity, generation],
      );
      await db.query(
        "INSERT INTO external_library_nodes VALUES($1,$2,decode($3,'hex'),decode($4,'hex'),$5,'folder',$6,NULL)",
        [library, generation, folder, root, ["inbox"], identity],
      );
      await db.query(
        "INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,upload_users) VALUES($1,decode($2,'hex'),$3,'all',ARRAY[1,2])",
        [library, folder, identity],
      );
      reader = appendFixture();
      const registry = new NfsLibraryRegistry(
        undefined,
        new Set(),
        () => appendFixtureMount,
        JSON.stringify([rawAppend]),
        new AppendOperationRepository(db),
      );
      jest.spyOn(registry, "client").mockImplementation(() => reader.client());
      cat = new NfsAppendCatalogue(db, registry);
      const old = await reader
          .client()
          .inspect(["inbox", "report.txt"], "file"),
        oldPath = ["inbox", "report.txt"];
      await db.query(
        "INSERT INTO external_library_nodes VALUES($1,$2,decode($3,'hex'),decode($4,'hex'),$5,'file',$6,5)",
        [
          library,
          generation,
          libraryPathKey(oldPath),
          folder,
          oldPath,
          old.identity,
        ],
      );
    });
    afterAll(async () => {
      if (db?.isInitialized) {
        await db.query(
          "DROP TABLE IF EXISTS external_library_replacement_captures,external_library_management_refusals,external_library_management_operations,nfs_append_operations,external_library_acl,external_library_nodes,external_libraries,users",
        );
        await db.destroy();
      }
    });
    const rows = async () =>
      db.query(
        "SELECT generation,node_path,identity,kind,bytes::text FROM external_library_nodes ORDER BY node_path",
      );
    async function done(
      fh = sha("pending"),
      owner = "1",
      phase: "done" | "prepared" = "done",
    ) {
      const r = reserveAppend(p, {
        operationId: randomUUID(),
        ownerId: owner,
        finalName: "pending.txt",
        size: "5",
        sha256: sha("hello"),
      });
      const prepared = prepareAppend(p, r, {
        kind: "file",
        nlink: 1,
        handleSha256: fh,
        size: r.size,
        sha256: r.sha256,
      });
      const admission = { authorizationId: randomUUID(), accessRevision: "0" },
        intent = createAppendPublishIntent(p, prepared, admission);
      await db.query(
        `INSERT INTO nfs_append_operations(operation_id,owner_id,source_identity,stage_name,reservation,prepared,intent,admission,phase,stage_allowed)
      VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb,$9,false)`,
        [
          r.operationId,
          owner,
          p.identity,
          r.stageName,
          JSON.stringify(r),
          JSON.stringify(prepared),
          phase === "done" ? JSON.stringify(intent) : null,
          phase === "done"
            ? JSON.stringify({ ...admission, generationId: randomUUID() })
            : null,
          phase,
        ],
      );
      return r.operationId;
    }
    async function assertUnlocked() {
      await db.transaction(async (manager) => {
        await manager.query("SET LOCAL lock_timeout='100ms'");
        await manager.query(
          "SELECT id FROM users WHERE id=1 FOR UPDATE NOWAIT",
        );
        await manager.query(
          "SELECT id FROM external_libraries WHERE id=$1 FOR UPDATE NOWAIT",
          [library],
        );
      });
    }
    it("only exact enrolled target, signed binding, fresh explicit ACL; no lock during proof", async () => {
      reader.setHook(() => assertUnlocked());
      expect((await cat.resolve(actor, library, folder)).identity).toBe(
        p.identity,
      );
      await expect(cat.resolve(actor, library, root)).rejects.toThrow();
      await db.query("UPDATE external_library_acl SET upload_users=NULL");
      await db.query(
        "INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,upload_users) VALUES($1,decode($2,'hex'),$3,'all',ARRAY[1])",
        [library, root, p.identity],
      );
      await expect(cat.resolve(actor, library, folder)).rejects.toThrow();
    });
    it("positive visible indexed same name only: no absence assumption or disclosure of hidden pending", async () => {
      expect(
        await cat.knownExisting(actor, library, folder, p, "report.txt"),
      ).toBe(true);
      expect(
        await cat.knownExisting(actor, library, folder, p, "unknown.txt"),
      ).toBe(false);
      const pending = await reader
          .client()
          .inspect(["inbox", "pending.txt"], "file"),
        path = ["inbox", "pending.txt"];
      await db.query(
        "INSERT INTO external_library_nodes VALUES($1,$2,decode($3,'hex'),decode($4,'hex'),$5,'file',$6,5)",
        [library, generation, target, folder, path, pending.identity],
      );
      await done(sha("pending"), "1", "prepared");
      expect(
        await cat.knownExisting(actor, library, folder, p, "pending.txt"),
      ).toBe(false);
      await db.query("UPDATE external_library_acl SET upload_users=ARRAY[2]");
      await expect(
        cat.knownExisting(actor, library, folder, p, "report.txt"),
      ).rejects.toThrow();
    });
    it("known-name precheck cannot distinguish an unreadable child folder from an absent name", async () => {
      const path = ["inbox", "private"],
        key = libraryPathKey(path);
      const childIdentity = nfsAppendDirectoryIdentity(p, sha("private"));
      await db.query(
        "INSERT INTO external_library_nodes VALUES($1,$2,decode($3,'hex'),decode($4,'hex'),$5,'folder',$6,NULL)",
        [library, generation, key, folder, path, childIdentity],
      );
      await db.query(
        "INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode) VALUES($1,decode($2,'hex'),$3,'closed')",
        [library, key, childIdentity],
      );
      expect(
        await cat.knownExisting(actor, library, folder, p, "private"),
      ).toBe(false);
      await db.query(
        "UPDATE external_library_acl SET read_mode='all' WHERE path_key=decode($1,'hex')",
        [key],
      );
      await db.query(
        "UPDATE external_libraries SET revision=revision+1 WHERE id=$1",
        [library],
      );
      expect(
        await cat.knownExisting(actor, library, folder, p, "private"),
      ).toBe(true);
    });
    it("copies existing generation unchanged and adds exactly the freshly proven durable done FH; repeated attempt idempotent", async () => {
      const operation = await done(),
        before = await rows();
      reader.setHook(() => assertUnlocked());
      expect(
        await cat.refreshAfterDone(actor, library, folder, operation),
      ).toBe(true);
      const after = await rows();
      expect(after).toHaveLength(3);
      const next = after[0].generation;
      expect(next).not.toBe(generation);
      expect(
        after.every((e: { generation: string }) => e.generation === next),
      ).toBe(true);
      expect(
        after.filter(
          (e: { node_path: string[] }) =>
            e.node_path.join("/") !== "inbox/pending.txt",
        ),
      ).toEqual(
        before.map((r: { generation: string }) => ({ ...r, generation: next })),
      );
      const newRow = after.find(
        (e: { node_path: string[] }) =>
          e.node_path.join("/") === "inbox/pending.txt",
      );
      expect(newRow.kind).toBe("file");
      expect(newRow.bytes).toBe("5");
      expect(
        await cat.refreshAfterDone(actor, library, folder, operation),
      ).toBe(true);
      expect(await rows()).toEqual(after);
    });
    it("foreign owner, not DONE, wrong FH, stale conflict path, unresolved alias and protected target never publish", async () => {
      const original = await rows();
      expect(
        await cat.refreshAfterDone(
          actor,
          library,
          folder,
          await done(sha("pending"), "2"),
        ),
      ).toBe(false);
      expect(
        await cat.refreshAfterDone(
          actor,
          library,
          folder,
          await done(sha("not-the-file")),
        ),
      ).toBe(false);
      expect(
        await cat.refreshAfterDone(
          actor,
          library,
          folder,
          await done(sha("pending"), "1", "prepared"),
        ),
      ).toBe(false);
      const good = await done();
      expect(await cat.refreshAfterDone(actor, library, folder, good)).toBe(
        false,
      ); // pending alias
      expect(await rows()).toEqual(original);
      await db.query(
        "DELETE FROM nfs_append_operations WHERE phase='prepared'",
      );
      await db.query(
        "INSERT INTO external_library_nodes VALUES($1,$2,decode($3,'hex'),decode($4,'hex'),$5,'file','old-stale',9)",
        [library, generation, target, folder, ["inbox", "pending.txt"]],
      );
      const conflict = await rows();
      expect(await cat.refreshAfterDone(actor, library, folder, good)).toBe(
        false,
      );
      expect(await rows()).toEqual(conflict);
    });
    it("fresh ACL withdrawal or generation change during remote inspect fails closed, no old index overwritten", async () => {
      const op = await done(),
        before = await rows();
      let marked = false;
      reader.setHook(async (action) => {
        if (action === "inspect" && !marked) {
          marked = true;
          await assertUnlocked();
          await db.query(
            "UPDATE external_library_acl SET upload_users=ARRAY[2]",
          );
          await db.query("UPDATE external_libraries SET revision=revision+1");
        }
      });
      expect(await cat.refreshAfterDone(actor, library, folder, op)).toBe(
        false,
      );
      expect(marked).toBe(true);
      expect(await rows()).toEqual(before);
      await expect(cat.resolve(actor, library, folder)).rejects.toThrow();
    });
  },
);
