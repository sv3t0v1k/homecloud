import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import {
  createLibraryTables,
  libraryPathKey,
  SqlLibrarySnapshotStore,
} from "./library-store";
import { readNavigation } from "./library-navigation";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const describePostgres = url ? describe : describe.skip;
describePostgres("authenticated external library navigation", () => {
  const schema = `navigate_${randomUUID().replace(/-/g, "")}`;
  const id = randomUUID();
  const root = libraryPathKey([]);
  let db: DataSource;
  let privateId: string;
  const grantRoot = () =>
    db.query(
      `INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,upload_users,publish_users)
       VALUES ($1,decode($2,'hex'),'source','all',ARRAY[42],ARRAY[42])`,
      [id, root],
    );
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
          path: ["Private", "Visible grant"],
          kind: "folder",
          identity: "granted-folder",
        },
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
  });
  beforeEach(async () => {
    await db.query("DELETE FROM external_library_acl");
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
      {
        id: privateId,
        name: "Private",
        kind: "folder",
        bytes: null,
        canPublish: false,
        canUpload: false,
      },
    ]);
    expect(chosen).not.toHaveProperty("openRoot");
    expect(await readNavigation(db, id, "43", null)).toBeUndefined();
  });

  it("allows navigation to granted files, but neither a sibling nor a direct request from another user", async () => {
    const allowed = await readNavigation(db, id, "42", privateId);
    expect(allowed?.folderName).toBe("Private");
    expect(allowed?.entries.find((entry) => entry.kind === "file")).toEqual({
      id: expect.any(String),
      name: "secret.pdf",
      kind: "file",
      bytes: "5",
    });
    expect(await readNavigation(db, id, "43", privateId)).toBeUndefined();
  });

  it("exposes a direct folder basename to authenticated users, not guest scope or virtual shelf", async () => {
    await grantRoot();
    expect((await readNavigation(db, id, "42", root))?.folderName).toBe(
      "Library",
    );
    expect(await readNavigation(db, id, "42", null)).not.toHaveProperty(
      "folderName",
    );
    expect(
      await readNavigation(db, id, "42", root, 0, 100, root),
    ).not.toHaveProperty("folderName");
    const nested = libraryPathKey(["Private", "Visible grant"]);
    expect((await readNavigation(db, id, "42", nested))?.folderName).toBe(
      "Visible grant",
    );
    expect(await readNavigation(db, id, "43", nested)).toBeUndefined();
  });

  it("only hints opening the sole true root at offset zero on the virtual index", async () => {
    await grantRoot();
    expect(await readNavigation(db, id, "42", null)).toMatchObject({
      openRoot: root,
      entries: [
        {
          id: root,
          name: "Library",
          kind: "folder",
          bytes: null,
          canPublish: true,
          canUpload: true,
        },
      ],
    });
    expect(await readNavigation(db, id, "42", null, 1)).not.toHaveProperty(
      "openRoot",
    );
    expect(await readNavigation(db, id, "42", root)).not.toHaveProperty(
      "openRoot",
    );
  });

  it("keeps a disconnected grant reachable even when the true root is readable and the index page is limited", async () => {
    await grantRoot();
    await db.query(`
      UPDATE external_library_acl SET read_mode='closed', read_users=NULL WHERE folder_identity='folder';
      INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,read_users)
      SELECT library_id,path_key,identity,'users',ARRAY[42] FROM external_library_nodes WHERE node_path = ARRAY['Private','Visible grant']`);
    const first = await readNavigation(db, id, "42", null, 0, 1);
    expect(first?.entries.map((entry) => entry.id)).toEqual([root]);
    expect(first?.nextOffset).toBe(1);
    expect(first).not.toHaveProperty("openRoot");
    const second = await readNavigation(db, id, "42", null, 1, 1);
    expect(second?.entries.map((entry) => entry.name)).toEqual([
      "Visible grant",
    ]);
    expect(
      (await readNavigation(db, id, "42", root))?.entries.map(
        (entry) => entry.name,
      ),
    ).toEqual(["Other", "Root only.txt"]);
  });

  it("reports each readable folder's independent current publish and upload permissions", async () => {
    await grantRoot();
    await db.query(`
      UPDATE external_library_acl SET publish_users='{}', upload_users='{}' WHERE folder_identity='folder';
      INSERT INTO external_library_acl(library_id,path_key,folder_identity,upload_users)
      SELECT library_id,path_key,identity,'{}' FROM external_library_nodes WHERE node_path = ARRAY['Other']`);
    const chosen = await readNavigation(db, id, "42", root);
    expect(chosen?.entries).toEqual([
      {
        id: expect.any(String),
        name: "Other",
        kind: "folder",
        bytes: null,
        canPublish: true,
        canUpload: false,
      },
      {
        id: privateId,
        name: "Private",
        kind: "folder",
        bytes: null,
        canPublish: false,
        canUpload: false,
      },
      {
        id: expect.any(String),
        name: "Root only.txt",
        kind: "file",
        bytes: "5",
      },
    ]);
  });

  it("does not add per-entry or openRoot hints to guest-scoped navigation", async () => {
    await grantRoot();
    expect(await readNavigation(db, id, "42", root, 0, 100, root)).toEqual({
      name: "Library",
      canPublish: true,
      canUpload: true,
      nextOffset: null,
      entries: [
        { id: expect.any(String), name: "Other", kind: "folder", bytes: null },
        { id: privateId, name: "Private", kind: "folder", bytes: null },
        {
          id: expect.any(String),
          name: "Root only.txt",
          kind: "file",
          bytes: "5",
        },
      ],
    });
  });
});
