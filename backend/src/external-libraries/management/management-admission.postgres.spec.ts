import { randomUUID } from "node:crypto";
import { DataSource, type QueryRunner } from "typeorm";
import { ExternalLibraryReplacement1792834100000 } from "../../migrations/1792834100000-ExternalLibraryReplacement";
import {
  createLibraryTables,
  libraryPathKey,
  readLibraryAccess,
  SqlLibrarySnapshotStore,
} from "../library-store";
import { createExternalDeliverySchema } from "../library-delivery-schema-v1";
import { createNfsAppendOperationsSchema } from "../nfs-append/nfs-append-schema";
import { resolveDeliveryTarget } from "../library-delivery-target";
import {
  ManagementAdmission,
  VerifiedManagementCapability,
} from "./management-admission";
import { SSD_UPDATE_ADMISSION_LOCK_KEY } from "../../uploads/ssd-update-admission";
const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const pg = url ? describe : describe.skip;
const actor = { userId: 1, email: "admin@example.test", sessionVersion: "1" };
const root = libraryPathKey([]);
pg("actual PostgreSQL management admission/fence", () => {
  const schema = "management_" + randomUUID().replace(/-/g, ""),
    id = randomUUID(),
    identity = "local-fixture";
  let db: DataSource, admission: ManagementAdmission;
  const snapshot = {
    sourceIdentity: identity,
    entries: [
      { path: ["a"], kind: "folder" as const, identity: "a" },
      {
        path: ["a", "report"],
        kind: "file" as const,
        identity: "file",
        size: 3,
      },
      { path: ["b"], kind: "folder" as const, identity: "b" },
    ],
  };
  const nativeOf = (s: string) =>
    "native-v1:8:1:" +
    ({ [identity]: 1, a: 2, b: 3, file: 4, new: 5 }[s] ?? 6) +
    ":12345";
  async function cap(): Promise<VerifiedManagementCapability> {
    const [row] = await db.query(
      "SELECT revision::text,generation FROM external_libraries WHERE id=$1",
      [id],
    );
    return {
      libraryId: id,
      sourceIdentity: identity,
      revision: row.revision,
      generation: row.generation,
      verifiedAt: Date.now(),
      exclusive: true,
      nativeIdentity: (_p, c) =>
        nativeOf(c.startsWith("100:200:") ? "file" : c),
    };
  }
  async function configure() {
    const c = await cap();
    await admission.configure(
      actor,
      id,
      {
        enabled: true,
        expectedRevision: c.revision,
        expectedGeneration: c.generation,
      },
      c,
    );
    const d = await cap();
    await admission.setManagePolicy(
      actor,
      id,
      root,
      {
        expectedIdentity: identity,
        expectedRevision: d.revision,
        expectedGeneration: d.generation,
        manageUsers: [1],
      },
      d,
    );
  }
  beforeAll(async () => {
    db = await new DataSource({
      type: "postgres",
      url,
      extra: { options: `-c search_path=${schema}` },
    }).initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.query(
      "CREATE TABLE users(id int PRIMARY KEY,email text,\"isActive\" bool,\"sessionVersion\" bigint,\"legacyAccessRevoked\" bool,role text);INSERT INTO users VALUES(1,'admin@example.test',true,1,false,'ADMIN'),(2,'user@example.test',true,1,false,'USER')",
    );
    await db.query(
      "CREATE TABLE upload_admission_settings(id int PRIMARY KEY,manual_paused bool);INSERT INTO upload_admission_settings VALUES(1,false)",
    );
    await db.transaction(async (m) => {
      await createLibraryTables(m);
      await createExternalDeliverySchema(m);
      await createNfsAppendOperationsSchema(m);
    });
    admission = new ManagementAdmission(db);
  });
  beforeEach(async () => {
    await db.query(
      "TRUNCATE external_library_management_operations,external_libraries CASCADE",
    );
    await db.query(
      "INSERT INTO external_libraries(id,name,source_identity) VALUES($1,'Library',$2)",
      [id, identity],
    );
    await new SqlLibrarySnapshotStore(db, {
      id,
      generation: null,
      revision: "0",
    }).publish(id, snapshot);
    await db.query(
      "INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,upload_users,publish_users) VALUES($1,decode($2,'hex'),$3,'all',ARRAY[1],ARRAY[1])",
      [id, root, identity],
    );
  });
  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA "${schema}" CASCADE`);
      await db.destroy();
    }
  });
  const mkdir = (generation: string) => ({
    operationId: randomUUID(),
    operation: "mkdir",
    expectedGeneration: generation,
    destinationFolderId: root,
    name: "folder",
  });
  it("allows explicit verified file replacement only, fences old links, and exposes the displaced original in trash", async () => {
    await configure();
    const base = await cap();
    const input = {
      operationId: randomUUID(),
      operation: "replace",
      expectedGeneration: base.generation,
      sourceId: libraryPathKey(["a", "report"]),
      contentBytes: 7,
      contentSha256: "a".repeat(64),
    };
    await expect(admission.reserve(actor, id, input, base)).rejects.toThrow();
    const proof = { ...base, replacementSupported: true as const };
    const reserved = await admission.reserve(actor, id, input, proof);
    expect(reserved.request).toMatchObject({
      operation: "replace",
      source: ["a", "report"],
      destination: ["a", "report"],
      expectedSource: nativeOf("file"),
      contentBytes: 7,
      contentSha256: "a".repeat(64),
    });
    const replacement = {
      sourceIdentity: identity,
      entries: snapshot.entries.map((n) =>
        n.kind === "file" ? { ...n, identity: "new", size: 7 } : n,
      ),
    };
    await expect(
      admission.reconcile(
        id,
        {
          operationId: input.operationId,
          state: "done",
          identity: nativeOf("file"),
        },
        replacement,
        proof,
      ),
    ).rejects.toThrow();
    await admission.reconcile(
      id,
      {
        operationId: input.operationId,
        state: "done",
        identity: nativeOf("new"),
      },
      replacement,
      proof,
    );
    const latest = await cap();
    await expect(
      db.transaction((m) =>
        new ExternalLibraryReplacement1792834100000().down(
          m as unknown as QueryRunner,
        ),
      ),
    ).rejects.toThrow("Replacement journal cannot be discarded");
    expect((await admission.listTrash(actor, id, latest)).entries).toEqual([
      expect.objectContaining({ trashId: input.operationId, name: "report" }),
    ]);
    const restore = {
      operationId: randomUUID(),
      operation: "restore",
      expectedGeneration: latest.generation,
      trashId: input.operationId,
      destinationFolderId: libraryPathKey(["a"]),
      name: "older",
    };
    expect(
      (await admission.reserve(actor, id, restore, latest)).request
        ?.expectedSource,
    ).toBe(nativeOf("file"));
  });
  it("denies replacement for folders and users without management grants", async () => {
    await configure();
    const base = await cap(),
      proof = { ...base, replacementSupported: true as const };
    const input = {
      operationId: randomUUID(),
      operation: "replace",
      expectedGeneration: base.generation,
      sourceId: libraryPathKey(["a"]),
      contentBytes: 7,
      contentSha256: "a".repeat(64),
    };
    await expect(admission.reserve(actor, id, input, proof)).rejects.toThrow();
    await expect(
      admission.reserve(
        { ...actor, userId: 2 },
        id,
        { ...input, sourceId: libraryPathKey(["a", "report"]) },
        proof,
      ),
    ).rejects.toThrow();
  });
  it("upgrade is disabled; admin and old write grants do not grant management", async () => {
    expect(
      (
        await db.query(
          "SELECT management_enabled,management_pending FROM external_libraries",
        )
      )[0],
    ).toEqual({ management_enabled: false, management_pending: null });
    expect((await readLibraryAccess(db, id))?.canManage(root, "1")).toBe(false);
    const c = await cap();
    await expect(
      admission.reserve(actor, id, mkdir(c.generation), c),
    ).rejects.toThrow();
    await expect(
      admission.configure(actor, id, {
        enabled: true,
        expectedRevision: c.revision,
        expectedGeneration: c.generation,
      }),
    ).rejects.toThrow();
    await admission.configure(
      actor,
      id,
      {
        enabled: true,
        expectedRevision: c.revision,
        expectedGeneration: c.generation,
      },
      c,
    );
    const d = await cap();
    await expect(
      admission.reserve(actor, id, mkdir(d.generation), d),
    ).rejects.toThrow();
  });
  it("atomically reserves, fences stale browse/upload/index, and only releases after exact durable proof", async () => {
    await configure();
    const c = await cap(),
      input = mkdir(c.generation);
    const candidates = await admission.preflight(actor, id, input);
    expect(candidates.candidates).toEqual([
      { path: [], catalogueIdentity: identity, kind: "folder" },
    ]);
    const started = await admission.reserve(actor, id, input, c);
    expect(started.request).toMatchObject({
      operation: "mkdir",
      source: null,
      destination: ["folder"],
      expectedDestinationParent: nativeOf(identity),
    });
    expect(await readLibraryAccess(db, id)).toBeUndefined();
    await expect(
      db.transaction((m) => resolveDeliveryTarget(m, id, root, true)),
    ).rejects.toThrow();
    await expect(
      new SqlLibrarySnapshotStore(db, {
        id,
        revision: c.revision,
        generation: c.generation,
      }).publish(id, snapshot),
    ).rejects.toThrow();
    expect((await admission.reserve(actor, id, input, c)).request).toBeNull();
    expect((await admission.preflight(actor, id, input)).alreadyReserved).toBe(
      true,
    );
    expect(await admission.status(actor, id, input.operationId)).toEqual({
      operationId: input.operationId,
      state: "reserved",
    });
    await expect(
      admission.status({ ...actor, userId: 2 }, id, input.operationId),
    ).rejects.toThrow();
    await expect(
      admission.reserve(actor, id, mkdir(c.generation), c),
    ).rejects.toThrow();
    await expect(
      admission.reconcile(
        id,
        {
          operationId: input.operationId,
          state: "done",
          identity: nativeOf("new"),
        },
        snapshot,
        c,
      ),
    ).rejects.toThrow();
    const next = {
      ...snapshot,
      entries: [
        ...snapshot.entries,
        { path: ["folder"], kind: "folder" as const, identity: "new" },
      ],
    };
    expect(
      (
        await admission.reconciliationCandidates(
          id,
          {
            operationId: input.operationId,
            state: "done",
            identity: nativeOf("new"),
          },
          next,
        )
      ).candidates.map((x) => x.path),
    ).toEqual([[], ["folder"]]);
    expect(
      await admission.reconcile(
        id,
        {
          operationId: input.operationId,
          state: "done",
          identity: nativeOf("new"),
        },
        next,
        c,
      ),
    ).toEqual({ state: "reconciled" });
    expect((await readLibraryAccess(db, id))?.canManage(root, "1")).toBe(true);
    expect(
      (await db.query("SELECT management_pending FROM external_libraries"))[0]
        .management_pending,
    ).toBeNull();
  });
  it("denies updater lock, unauthorised user, stale generation and a closed moved descendant", async () => {
    await configure();
    let c = await cap();
    await expect(
      admission.reserve({ ...actor, userId: 2 }, id, mkdir(c.generation), c),
    ).rejects.toThrow();
    await expect(
      admission.reserve(actor, id, mkdir(randomUUID()), c),
    ).rejects.toThrow();
    const conn = db.createQueryRunner();
    await conn.connect();
    try {
      await conn.query("SELECT pg_advisory_lock($1::bigint)", [
        SSD_UPDATE_ADMISSION_LOCK_KEY,
      ]);
      await expect(
        admission.reserve(actor, id, mkdir(c.generation), c),
      ).rejects.toThrow();
    } finally {
      await conn.query("SELECT pg_advisory_unlock($1::bigint)", [
        SSD_UPDATE_ADMISSION_LOCK_KEY,
      ]);
      await conn.release();
    }
    await db.query(
      "INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode) VALUES($1,decode($2,'hex'),'a','closed')",
      [id, libraryPathKey(["a"])],
    );
    c = await cap();
    await expect(
      admission.reserve(
        actor,
        id,
        {
          operationId: randomUUID(),
          operation: "move",
          expectedGeneration: c.generation,
          sourceId: libraryPathKey(["a"]),
          destinationFolderId: libraryPathKey(["b"]),
          name: "moved",
        },
        c,
      ),
    ).rejects.toThrow();
  });
  it("permits a native-bound rename with ctime change but not mtime or content-size change", async () => {
    await configure();
    await db.query(
      "UPDATE external_library_nodes SET identity='100:200:300:400:3' WHERE kind='file'",
    );
    const c = await cap(),
      op = {
        operationId: randomUUID(),
        operation: "move",
        expectedGeneration: c.generation,
        sourceId: libraryPathKey(["a", "report"]),
        destinationFolderId: libraryPathKey(["b"]),
        name: "moved",
      };
    expect(
      (await admission.preflight(actor, id, op)).candidates.map((x) => x.path),
    ).toEqual([["a", "report"], ["a"], ["b"]]);
    await admission.reserve(actor, id, op, c);
    const bad = {
      ...snapshot,
      entries: [
        ...snapshot.entries.filter((e) => e.kind !== "file"),
        {
          path: ["b", "moved"],
          kind: "file" as const,
          identity: "100:200:301:401:3",
          size: 3,
        },
      ],
    };
    const receipt = {
      operationId: op.operationId,
      state: "done" as const,
      identity: nativeOf("file"),
    };
    await expect(admission.reconcile(id, receipt, bad, c)).rejects.toThrow();
    const good = {
      ...bad,
      entries: bad.entries.map((e) =>
        e.kind === "file" ? { ...e, identity: "100:200:301:400:3" } : e,
      ),
    };
    expect(await admission.reconcile(id, receipt, good, c)).toEqual({
      state: "reconciled",
    });
  });
  it("trash and restore use exact native identity, original parent and immutable stored subtree; conflict keeps original", async () => {
    await configure();
    let c = await cap();
    const trashId = randomUUID();
    await admission.reserve(
      actor,
      id,
      {
        operationId: trashId,
        operation: "trash",
        expectedGeneration: c.generation,
        sourceId: libraryPathKey(["a"]),
      },
      c,
    );
    const after = {
      ...snapshot,
      entries: snapshot.entries.filter((e) => e.path[0] !== "a"),
    };
    expect(
      await admission.reconcile(
        id,
        { operationId: trashId, state: "done", identity: nativeOf("a") },
        after,
        c,
      ),
    ).toMatchObject({ state: "reconciled" });
    c = await cap();
    expect(
      (await admission.trashCandidates(actor, id)).candidates.map(
        (x) => x.path,
      ),
    ).toEqual([[]]);
    expect(await admission.listTrash(actor, id, c)).toEqual({
      nextOffset: null,
      entries: [expect.objectContaining({ trashId, name: "a", path: ["a"] })],
    });
    const restoreId = randomUUID();
    const input = {
      operationId: restoreId,
      operation: "restore",
      expectedGeneration: c.generation,
      trashId,
      destinationFolderId: root,
      name: "a",
    };
    expect(
      (await admission.reserve(actor, id, input, c)).request,
    ).toMatchObject({
      source: null,
      destination: ["a"],
      expectedSource: nativeOf("a"),
      trashId,
    });
    await admission.reconcile(
      id,
      { operationId: restoreId, state: "done", identity: nativeOf("a") },
      snapshot,
      c,
    );
    c = await cap();
    await expect(
      admission.reserve(
        actor,
        id,
        {
          ...input,
          operationId: randomUUID(),
          expectedGeneration: c.generation,
          name: "copy",
        },
        c,
      ),
    ).rejects.toThrow();
  });
  it("pages only authorized journal rows, including older entries behind 101+ inaccessible records", async () => {
    await configure();
    const c = await cap();
    const b = libraryPathKey(["b"]);
    await admission.setManagePolicy(
      actor,
      id,
      b,
      {
        expectedIdentity: "b",
        expectedRevision: c.revision,
        expectedGeneration: c.generation,
        manageUsers: [],
      },
      c,
    );
    const current = await cap();
    await db.query(
      `INSERT INTO external_library_management_operations(operation_id,library_id,source_identity,owner_id,generation,revision,operation,request,client_input,source_parent_catalogue_identity,phase,result_identity,receipt,completed_at)
      SELECT gen_random_uuid(),$1,$2,1,$3,$4,'trash',jsonb_build_object('source',jsonb_build_array('visible-'||i),'expectedSourceParent',$5::text),'{}',$2,'reconciled',$5,'{}',now()-i*interval '1 second' FROM generate_series(1,105)i`,
      [id, identity, current.generation, current.revision, nativeOf(identity)],
    );
    await db.query(
      `INSERT INTO external_library_management_operations(operation_id,library_id,source_identity,owner_id,generation,revision,operation,request,client_input,source_parent_catalogue_identity,phase,result_identity,receipt,completed_at)
      SELECT gen_random_uuid(),$1,$2,1,$3,$4,'trash',jsonb_build_object('source',jsonb_build_array('b','hidden-'||i),'expectedSourceParent',$5::text),'{}','b','reconciled',$5,'{}',now()+i*interval '1 second' FROM generate_series(1,120)i`,
      [id, identity, current.generation, current.revision, nativeOf("b")],
    );
    const first = await admission.listTrash(actor, id, current, 0),
      second = await admission.listTrash(actor, id, current, 100);
    expect(first.entries).toHaveLength(100);
    expect(first.nextOffset).toBe(100);
    expect(second.entries).toHaveLength(5);
    expect(second.nextOffset).toBeNull();
    expect([...first.entries, ...second.entries].map((e) => e.name)).toEqual(
      Array.from({ length: 105 }, (_, i) => `visible-${i + 1}`),
    );
  });
  it("serializes unknown status with an admitted request across the preflight/bind gap", async () => {
    await configure();
    const c = await cap();
    const op = {
      operationId: randomUUID(),
      operation: "mkdir",
      expectedGeneration: c.generation,
      destinationFolderId: root,
      name: "Delayed",
    };
    const pre = await admission.preflight(actor, id, op);
    expect(pre.alreadyReserved).toBe(false);
    expect(await admission.status(actor, id, op.operationId)).toEqual({
      operationId: op.operationId,
      state: "rejected",
    });
    expect((await admission.reserve(actor, id, op, c)).request).toBeNull();
    expect((await admission.preflight(actor, id, op)).alreadyReserved).toBe(
      true,
    );
    expect(
      await db.query(
        "SELECT operation_id FROM external_library_management_operations WHERE operation_id=$1",
        [op.operationId],
      ),
    ).toEqual([]);
    const race = { ...op, operationId: randomUUID(), name: "Race" };
    const [reserved, status] = await Promise.all([
      admission.reserve(actor, id, race, c),
      admission.status(actor, id, race.operationId),
    ]);
    const [counts] = await db.query(
      `SELECT (SELECT count(*)::int FROM external_library_management_operations WHERE operation_id=$1) AS operations,(SELECT count(*)::int FROM external_library_management_refusals WHERE operation_id=$1) AS refusals`,
      [race.operationId],
    );
    expect(counts.operations + counts.refusals).toBe(1);
    expect(Boolean(reserved.request)).toBe(counts.operations === 1);
    expect(status.state).toBe(
      counts.operations === 1 ? "reserved" : "rejected",
    );
  });
});
