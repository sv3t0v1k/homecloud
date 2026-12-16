import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import { createLibraryTables, SqlLibrarySnapshotStore } from "./library-store";
import { readNavigation } from "./library-navigation";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const describePostgres = url ? describe : describe.skip;
describePostgres("authenticated external library navigation", () => {
  const schema = `navigate_${randomUUID().replace(/-/g, "")}`;
  const id = randomUUID();
  let db: DataSource;
  let privateId: string;
  beforeAll(async () => {
    db = new DataSource({
      type: "postgres",
      url,
      extra: { options: `-c search_path=${schema}` },
    });
    await db.initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.transaction(createLibraryTables);
    await db.query(
      "INSERT INTO external_libraries(id, name, source_identity) VALUES ($1,'Library','source')",
      [id],
    );
    await new SqlLibrarySnapshotStore(db, {
      id,
      revision: "0",
      generation: null,
    }).publish(id, {
      sourceIdentity: "source",
      entries: [
        { path: ["Private"], kind: "folder", identity: "folder" },
        {
          path: ["Private", "secret.pdf"],
          kind: "file",
          identity: "file",
          size: 5,
        },
        {
          path: ["Root only.txt"],
          kind: "file",
          identity: "root-file",
          size: 5,
        },
        { path: ["Other"], kind: "folder", identity: "other-folder" },
      ],
    });
    const [folder] = await db.query(
      `SELECT encode(path_key,'hex') AS id FROM external_library_nodes WHERE node_path = ARRAY['Private']`,
    );
    privateId = folder.id;
    await db.query(`
      INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,read_users)
      SELECT library_id,path_key,identity,'users',ARRAY[42] FROM external_library_nodes WHERE node_path = ARRAY['Private']`);
  });
  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA "${schema}" CASCADE`);
      await db.destroy();
    }
  });

  it("only exposes explicitly accessible entry points under a private root", async () => {
    const chosen = await readNavigation(db, id, "42", null);
    expect(chosen?.entries).toEqual([
      { id: privateId, name: "Private", kind: "folder", bytes: null },
    ]);
    expect(await readNavigation(db, id, "43", null)).toBeUndefined();
  });

  it("allows navigation to granted files, but neither a sibling nor a direct request from another user", async () => {
    const allowed = await readNavigation(db, id, "42", privateId);
    expect(allowed?.entries).toEqual([
      { id: expect.any(String), name: "secret.pdf", kind: "file", bytes: "5" },
    ]);
    expect(await readNavigation(db, id, "43", privateId)).toBeUndefined();
  });
});
