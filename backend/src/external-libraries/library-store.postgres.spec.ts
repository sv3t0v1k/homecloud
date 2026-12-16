import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import {
  createLibraryTables,
  SqlLibrarySnapshotStore,
  readLibraryAccess,
} from "./library-store";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const describePostgres = url ? describe : describe.skip;

describePostgres("PostgreSQL external library snapshots", () => {
  const schema = "external_" + randomUUID().replace(/-/g, "");
  const id = randomUUID();
  let db: DataSource;

  beforeAll(async () => {
    db = new DataSource({
      type: "postgres",
      url,
      extra: { options: `-c search_path=${schema}` },
    });
    await db.initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.transaction(createLibraryTables);
  });

  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA "${schema}" CASCADE`);
      await db.destroy();
    }
  });

  beforeEach(async () => {
    await db.query("TRUNCATE external_libraries CASCADE");
    await db.query(
      "INSERT INTO external_libraries(id, name, source_identity) VALUES ($1, $2, $3)",
      [id, "Archive", "enrolled-volume"],
    );
  });

  function store(generation: string | null = null) {
    return new SqlLibrarySnapshotStore(db, { id, revision: "0", generation });
  }

  const original = {
    sourceIdentity: "enrolled-volume",
    entries: [
      { path: ["Photos"], kind: "folder" as const, identity: "folder-a" },
      {
        path: ["Photos", "a.jpg"],
        kind: "file" as const,
        identity: "file-a",
        size: 15,
      },
    ],
  };

  it("atomically replaces a complete generation without dropping folder ACL", async () => {
    await store().publish(id, original);
    const [library] = await db.query(
      "SELECT generation FROM external_libraries WHERE id = $1",
      [id],
    );
    await db.query(
      "INSERT INTO external_library_acl(library_id, path_key, folder_identity, upload_users) SELECT library_id, path_key, identity, ARRAY[1] FROM external_library_nodes WHERE kind = 'folder'",
    );
    await store(library.generation).publish(id, {
      ...original,
      entries: [original.entries[0]!],
    });
    expect(
      await db.query("SELECT node_path FROM external_library_nodes"),
    ).toEqual([{ node_path: ["Photos"] }]);
    expect(
      await db.query(
        "SELECT upload_users, folder_identity FROM external_library_acl",
      ),
    ).toEqual([{ upload_users: [1], folder_identity: "folder-a" }]);
  });

  it("does not reuse a stored grant when the directory at the same path changes", async () => {
    await store().publish(id, original);
    const [library] = await db.query(
      "SELECT generation FROM external_libraries WHERE id = $1",
      [id],
    );
    const [folder] = await db.query(
      "SELECT encode(path_key, 'hex') AS id FROM external_library_nodes WHERE kind = 'folder'",
    );
    await db.query(
      "INSERT INTO external_library_acl(library_id, path_key, folder_identity, read_mode, read_users, upload_users) SELECT library_id, path_key, identity, 'users', ARRAY[1], ARRAY[1] FROM external_library_nodes WHERE kind = 'folder'",
    );
    const before = await readLibraryAccess(db, id);
    expect(before?.entryPoints("1")).toEqual([folder.id]);
    expect(before?.canUpload(folder.id, "1")).toBe(true);
    await store(library.generation).publish(id, {
      ...original,
      entries: [{ path: ["Photos"], kind: "folder", identity: "replacement" }],
    });
    const after = await readLibraryAccess(db, id);
    expect(after?.entryPoints("1")).toEqual([]);
    expect(after?.canUpload(folder.id, "1")).toBe(false);
  });

  it("keeps the previous generation when a store write fails mid-transaction", async () => {
    await store().publish(id, original);
    const [prior] = await db.query(
      "SELECT generation FROM external_libraries WHERE id = $1",
      [id],
    );
    await expect(
      store(prior.generation).publish(id, {
        ...original,
        entries: [original.entries[0]!, original.entries[0]!],
      }),
    ).rejects.toThrow();
    expect(
      await db.query(
        "SELECT generation FROM external_libraries WHERE id = $1",
        [id],
      ),
    ).toEqual([prior]);
    expect(
      await db.query(
        "SELECT identity FROM external_library_nodes ORDER BY identity",
      ),
    ).toEqual([{ identity: "file-a" }, { identity: "folder-a" }]);
  });

  it("allows only one publisher for the same scan baseline", async () => {
    const results = await Promise.allSettled([
      store().publish(id, original),
      store().publish(id, original),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(
      await db.query("SELECT count(*)::int AS n FROM external_library_nodes"),
    ).toEqual([{ n: 2 }]);
  });

  it("rejects a stale configuration and a different source without creating an index", async () => {
    await expect(
      store().publish(id, { ...original, sourceIdentity: "different-volume" }),
    ).rejects.toThrow();
    await db.query("UPDATE external_libraries SET revision = 1 WHERE id = $1", [
      id,
    ]);
    await expect(store().publish(id, original)).rejects.toThrow();
    expect(
      await db.query(
        "SELECT generation FROM external_libraries WHERE id = $1",
        [id],
      ),
    ).toEqual([{ generation: null }]);
    expect(
      await db.query("SELECT identity FROM external_library_nodes"),
    ).toEqual([]);
  });
});
