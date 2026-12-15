import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DataSource, MigrationInterface } from "typeorm";
import {
  LEGACY_UPLOAD_WORKSPACE_ID as legacy,
  SSD_UPLOAD_WORKSPACE_ID as ssd,
} from "../entities/upload-workspace.entity";
import { EnablePublicSsdUploadBinding1792832200000 } from "../migrations/1792832200000-EnablePublicSsdUploadBinding";
import { EnableSsdUploadBinding1792832100000 } from "../migrations/1792832100000-EnableSsdUploadBinding";
import { DurableUploadWholeSha2561746825200000 } from "../migrations/1746825200000-DurableUploadWholeSha256";
import { LEGACY_STORAGE_ID } from "../storage/storage-placement";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = url ? describe : describe.skip;
const digest = "a".repeat(64);

postgres("SSD admission after the 1.0.0 migration history", () => {
  const migration = new EnableSsdUploadBinding1792832100000();
  const oldRoot = process.env.STORAGE_PATH;
  const oldSsd = process.env.UPLOAD_SSD_PATH;
  let admin: DataSource, db: DataSource, schema: string, root: string;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "hc-ssd-guard-"));
    fs.mkdirSync(path.join(root, ".tmp"));
    process.env.STORAGE_PATH = root;
    delete process.env.UPLOAD_SSD_PATH;
    schema = "ssd_guard_" + randomUUID().replace(/-/g, "");
    admin = await new DataSource({ type: "postgres", url }).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    const directory = path.join(__dirname, "../migrations");
    const files = fs.readdirSync(directory).filter(name =>
      /^\d{13}-.*\.ts$/.test(name) && Number(name.slice(0, 13)) < 1792832100000,
    ).sort();
    const migrations = await Promise.all(files.map(async name =>
      Object.values(await import(path.join(directory, name))).find(value =>
        typeof value === "function" && typeof value.prototype?.up === "function",
      ) as new () => MigrationInterface,
    ));
    db = await new DataSource({
      type: "postgres", url, schema, migrations,
      extra: { options: `-c search_path=${schema}` },
    }).initialize();
  }, 30000);

  afterEach(async () => {
    if (oldRoot === undefined) delete process.env.STORAGE_PATH;
    else process.env.STORAGE_PATH = oldRoot;
    if (oldSsd === undefined) delete process.env.UPLOAD_SSD_PATH;
    else process.env.UPLOAD_SSD_PATH = oldSsd;
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.destroy();
    }
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  async function baseline(custom?: string) {
    if (custom) process.env.UPLOAD_SSD_PATH = custom;
    expect(await db.runMigrations()).toHaveLength(38);
    await db.query(`INSERT INTO users (id,email,password) VALUES (1,'guard@example.test','hash')`);
    return guard();
  }

  async function guard() {
    const [row] = await db.query(`SELECT prosrc FROM pg_proc WHERE oid='guard_upload_session_binding()'::regprocedure`);
    return row.prosrc;
  }

  function change(direction: "up" | "down" = "up") {
    return db.transaction(manager => migration[direction](manager.queryRunner!));
  }

  function publicChange(direction: "up" | "down" = "up") {
    const next = new EnablePublicSsdUploadBinding1792832200000();
    return db.transaction(manager => next[direction](manager.queryRunner!));
  }

  async function insert(workspace = ssd, base = "/ssd", sha: string | null = digest, isPublic = false) {
    const id = randomUUID();
    const [session] = await db.query(`
      INSERT INTO upload_sessions ("uploadId", filename, "totalSize", "chunkSize", "totalChunks",
        "tempPath", "workspaceId", "userId", "expectedSha256", origin, "shareLinkId", "shareRootFolderId", "parentId")
      VALUES ($1,'test.bin',4,4,1,$2,$3,1,$4,$5,$6,$6,$6) RETURNING *`,
      [id, base + "/" + id, workspace, sha, isPublic ? "public" : "owner", isPublic ? 1 : null]);
    return session;
  }

  it("preserves legacy rows and restores the original function on a clean rollback", async () => {
    const original = await baseline();
    const row = await insert(legacy, root + "/.tmp", null);
    await expect(insert()).rejects.toThrow("workspace binding");
    await change();
    await change();
    expect(await db.query("SELECT * FROM upload_sessions")).toEqual([row]);
    await expect(insert(legacy, "/ssd")).rejects.toThrow("workspace binding");
    await expect(insert(ssd, root + "/.tmp")).rejects.toThrow("workspace binding");
    await expect(insert(ssd, "/ssd", null)).rejects.toThrow("workspace binding");
    await expect(insert(ssd, "/ssd", "A".repeat(64))).rejects.toThrow("expectedSha256");
    await change("down");
    expect(await guard()).toBe(original);
    await expect(insert()).rejects.toThrow("workspace binding");
  });

  it("locks owner SSD path and checksum and refuses rollback even after abort", async () => {
    await baseline();
    await change();
    const row = await insert();
    await expect(db.query(`UPDATE upload_sessions SET "tempPath"='/changed'`)).rejects.toThrow("immutable");
    await expect(db.query(`UPDATE upload_sessions SET "expectedSha256"=$1`, ["b".repeat(64)])).rejects.toThrow("immutable");
    await db.query("UPDATE upload_sessions SET status='aborted'");
    await expect(change("down")).rejects.toThrow("retained SSD");
    expect(await db.query(`SELECT "tempPath" FROM upload_sessions`)).toEqual([{ tempPath: row.tempPath }]);
    await change();
  });

  async function share() {
    await db.query(`INSERT INTO folders (id,name,"userId") VALUES (1,'root',1)`);
    await db.query(`INSERT INTO files (id,name,"userId","isFolder","folderId") VALUES (1,'root',1,true,1)`);
    await db.query(`INSERT INTO share_links (id,token,"userId","fileId","isFolder","allowUpload")
      VALUES (1,'test',1,1,true,true)`);
  }

  it("keeps SSD owner-only until migration 40 and restores that guard on rollback", async () => {
    await baseline();
    await change();
    await share();
    const before = await guard();
    await insert();
    await insert(legacy, root + "/.tmp", digest, true);
    await expect(insert(ssd, "/ssd", digest, true)).rejects.toThrow("workspace binding");
    await publicChange();
    await publicChange("down");
    expect(await guard()).toBe(before);
    await expect(insert(ssd, "/ssd", digest, true)).rejects.toThrow("workspace binding");
  });

  it.each([undefined, "/custom/operator's-ssd"])("checks SSD public scope, invalidation and rollback at %s", async custom => {
    await baseline(custom);
    delete process.env.UPLOAD_SSD_PATH;
    await change();
    await share();
    await publicChange();
    const base = custom ?? "/ssd";
    const row = await insert(ssd, base, digest, true);
    await expect(insert(ssd, base, null, true)).rejects.toThrow("workspace binding");
    await expect(insert(ssd, "/wrong", digest, true)).rejects.toThrow("workspace binding");
    await expect(db.query(`UPDATE upload_sessions SET "parentId"=NULL`)).rejects.toThrow("immutable");
    await expect(db.query(`UPDATE upload_sessions SET origin='owner'`)).rejects.toThrow("immutable");
    await db.query(`UPDATE share_links SET "allowUpload"=false`);
    await expect(insert(ssd, base, digest, true)).rejects.toThrow("Invalid public upload");
    await db.query("DELETE FROM share_links");
    await db.query("DELETE FROM files");
    await db.query("DELETE FROM folders");
    await db.query("UPDATE upload_sessions SET status='aborted'");
    await publicChange();
    await expect(publicChange("down")).rejects.toThrow("retained public SSD");
    expect(await db.query('SELECT * FROM upload_sessions')).toMatchObject([{
      id: row.id, origin: "public", parentId: null, shareLinkId: null, shareRootFolderId: null,
    }]);
  });

  it.each([
    'ALTER TABLE upload_sessions DISABLE TRIGGER "TR_public_upload_binding"',
    'ALTER TABLE upload_sessions DISABLE TRIGGER "TR_upload_session_binding"',
    'CREATE OR REPLACE FUNCTION guard_public_upload_binding() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$',
  ])("rejects untrusted guards before public SSD admission: %s", async sql => {
    await baseline();
    await change();
    const before = await guard();
    await db.query(sql);
    await expect(publicChange()).rejects.toThrow("guard");
    expect(await guard()).toBe(before);
  });

  it.each(["/ssd", "/custom/operator's-ssd"])("keeps an existing mapping %s across upgrade and rollback", async custom => {
    const before = await baseline(custom);
    delete process.env.UPLOAD_SSD_PATH;
    await change();
    await change("down");
    expect(await guard()).toBe(before);
    const session = await insert(ssd, custom);
    await change();
    expect(await db.query("SELECT * FROM upload_sessions")).toEqual([session]);
    await expect(insert(ssd, custom === "/ssd" ? "/other" : "/ssd")).rejects.toThrow("workspace binding");
  });

  it("refuses contradictory operator paths and disabled guards without rewriting the function", async () => {
    const before = await baseline("/custom");
    process.env.UPLOAD_SSD_PATH = "/ssd";
    await expect(change()).rejects.toThrow("Conflicting SSD workspace mapping");
    process.env.UPLOAD_SSD_PATH = "/custom";
    process.env.STORAGE_PATH = root + "-changed";
    await expect(change()).rejects.toThrow("legacy root");
    process.env.STORAGE_PATH = root;
    await db.query(`ALTER TABLE upload_sessions DISABLE TRIGGER "TR_upload_session_binding"`);
    await expect(change()).rejects.toThrow("disabled upload binding guard");
    expect(await guard()).toBe(before);
  });

  it.each(["/ssd", "/ssd/storage"])("leaves legacy-only %s unchanged when the default would overlap", async legacyRoot => {
    await baseline();
    // Reproduce the exact historical definition without provisioning host /ssd.
    const historical = new DurableUploadWholeSha2561746825200000();
    await db.transaction(manager => historical.down(manager.queryRunner!));
    process.env.STORAGE_PATH = legacyRoot;
    await db.transaction(manager => historical.up(manager.queryRunner!));
    const before = await guard();
    await insert(legacy, legacyRoot + "/.tmp", null);
    await change();
    await publicChange();
    await publicChange("down");
    expect(await guard()).toBe(before);
    await expect(insert()).rejects.toThrow("workspace binding");
    await change("down");
    expect(await guard()).toBe(before);
    process.env.UPLOAD_SSD_PATH = "/ssd";
    await expect(change()).rejects.toThrow("Conflicting SSD workspace mapping");
  });

  it.each([
    'DROP TRIGGER "TR_upload_session_binding" ON upload_sessions; CREATE TRIGGER "TR_upload_session_binding" BEFORE INSERT OR UPDATE OF filename ON upload_sessions FOR EACH ROW EXECUTE FUNCTION guard_upload_session_binding()',
    'DROP TRIGGER "TR_upload_session_binding" ON upload_sessions; CREATE TRIGGER "TR_upload_session_binding" BEFORE INSERT OR UPDATE ON upload_sessions FOR EACH ROW EXECUTE FUNCTION guard_upload_session_binding(1)',
    'ALTER FUNCTION guard_upload_session_binding() SECURITY DEFINER',
    'ALTER FUNCTION guard_upload_session_binding() SET search_path TO pg_catalog',
  ])("rejects altered guard semantics: %s", async sql => {
    const before = await baseline();
    await db.query(sql);
    await expect(change()).rejects.toThrow("disabled upload binding guard");
    expect(await guard()).toBe(before);
  });

  it.each(["sourceRoot", "targetRoot", "targetStorageId", "uploadId", "userId"])("refuses a conflicting journal %s on replay", async field => {
    await baseline();
    await change();
    const before = await guard();
    const row = await insert();
    await db.query(`INSERT INTO users (id,email,password) VALUES (2,'second@example.test','hash')`);
    const binding = {
      sourceWorkspaceId: ssd, sourceRoot: "/ssd", sourcePath: row.tempPath,
      targetRoot: root, targetStorageId: LEGACY_STORAGE_ID,
    };
    if (field === "sourceRoot" || field === "targetRoot" || field === "targetStorageId")
      binding[field] = "/other";
    await db.query(`INSERT INTO ssd_finalization_operations
      (id,"sessionId","userId","uploadId",filename,"totalSize","chunkSize","totalChunks","expectedSha256",binding)
      VALUES ($1,$2,$3,$4,'test.bin',4,4,1,$5,$6)`,
      [randomUUID(), row.id, field === "userId" ? 2 : 1, field === "uploadId" ? randomUUID() : row.uploadId, digest, binding]);
    await expect(change()).rejects.toThrow("Conflicting SSD finalization binding");
    expect(await guard()).toBe(before);
  });

  it("requires a transaction in both directions", async () => {
    const runner = db.createQueryRunner();
    try {
      await expect(migration.up(runner)).rejects.toThrow("requires a transaction");
      await expect(migration.down(runner)).rejects.toThrow("requires a transaction");
    } finally {
      await runner.release();
    }
  });
});
