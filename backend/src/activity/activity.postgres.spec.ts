import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import { UserInfo } from "../auth/jwt.strategy";
import { CreateFileActivity1792833600000 } from "../migrations/1792833600000-CreateFileActivity";
import { ActivityService } from "./activity.service";
import {
  recordFileActivity,
  recordRecentFile,
  pruneExpiredActivity,
} from "./activity-store";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = url ? describe : describe.skip;
const actor = (userId: number): UserInfo => ({
  userId,
  email: "fixture@example.test",
  sessionVersion: "1",
});
postgres("Приватная активность в PostgreSQL", () => {
  const schema = "activity_" + randomUUID().replace(/-/g, "");
  let admin: DataSource, db: DataSource, service: ActivityService;
  beforeAll(async () => {
    admin = await new DataSource({ type: "postgres", url }).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = await new DataSource({
      type: "postgres",
      url,
      extra: { options: `-c search_path=${schema}` },
    }).initialize();
    await db.query(`
      CREATE TABLE users(id integer PRIMARY KEY,"isActive" boolean NOT NULL,"sessionVersion" bigint NOT NULL,
        "legacyAccessRevoked" boolean NOT NULL DEFAULT false, role text NOT NULL);
      CREATE TABLE folders(id integer PRIMARY KEY,"userId" int,"parentId" int,"isDeleted" bool,name text);
      CREATE TABLE files(id integer PRIMARY KEY,"userId" int,"parentId" int,"folderId" int,"isFolder" bool,"isDeleted" bool,
        name text, size bigint, "mimeType" text, "updatedAt" timestamp);
    `);
    const runner = db.createQueryRunner();
    await new CreateFileActivity1792833600000().up(runner);
    await runner.release();
    service = new ActivityService(db);
  });
  beforeEach(async () => {
    await db.query(`TRUNCATE users,files,folders CASCADE;
      INSERT INTO users VALUES (1,true,1,false,'USER'),(2,true,1,false,'ADMIN');
      INSERT INTO folders VALUES(10,1,NULL,false,'Folder');
      INSERT INTO files VALUES (100,1,NULL,10,true,false,'Folder',0,NULL,NOW()),
      (101,1,10,NULL,false,false,'Own.txt',12,'text/plain',NOW()),
      (102,1,NULL,NULL,false,false,'Other.txt',3,'text/plain',NOW()),
      (201,2,NULL,NULL,false,false,'Foreign.txt',2,'text/plain',NOW());`);
  });
  afterAll(async () => {
    await db?.destroy();
    await admin?.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin?.destroy();
  });
  async function record(
    user: number,
    file: number,
    kind: Parameters<typeof recordFileActivity>[3],
    key?: string,
  ) {
    return db.transaction((manager) =>
      recordFileActivity(manager, user, file, kind, key),
    );
  }
  it("counts only committed unique operations and distinguishes guest uploads", async () => {
    await expect(
      db.transaction(async (manager) => {
        await recordFileActivity(manager, 1, 101, "upload", "upload:101");
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect((await service.history(actor(1), 0)).items).toEqual([]);
    await record(1, 101, "upload", "upload:101");
    await record(1, 101, "upload", "upload:101");
    await record(1, 102, "public-upload", "upload:102");
    const result = await service.history(actor(1), 0);
    expect(result.items.map((item) => item.kind)).toEqual([
      "public-upload",
      "upload",
    ]);
    expect(result.items.map((item) => item.name)).toEqual([
      "Other.txt",
      "Own.txt",
    ]);
    expect(result.items[0].id).toMatch(/^[a-f0-9-]{36}$/);
  });
  it("never exposes another owner or historical names, and hides an inaccessible ancestor", async () => {
    await record(1, 101, "move");
    await record(2, 201, "share-create", "share:17");
    expect(
      (await service.history(actor(2), 0)).items.map((item) => item.name),
    ).toEqual(["Foreign.txt"]);
    await db.query(`UPDATE files SET name='New.txt' WHERE id=101`);
    expect(
      (await service.history(actor(1), 0)).items.map((item) => item.name),
    ).toEqual(["New.txt"]);
    await db.query(`UPDATE folders SET "isDeleted"=true WHERE id=10`);
    expect((await service.history(actor(1), 0)).items).toEqual([]);
    await db.query(`UPDATE users SET "legacyAccessRevoked"=true WHERE id=1`);
    await expect(service.history(actor(1), 0)).rejects.toThrow();
  });
  it("admin gets aggregates only and ordinary user cannot obtain them", async () => {
    await record(1, 101, "upload", "upload:101");
    await record(1, 100, "share-create", "share:1");
    await expect(service.summary(actor(1))).rejects.toThrow();
    const counts = await service.summary(actor(2));
    expect(counts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "upload", count: 1 }),
      ]),
    );
    expect(JSON.stringify(counts)).not.toMatch(
      /Own\.txt|Folder|fileId|userId|share:1/,
    );
  });
  it("recent unique files coalesce, exclude inaccessible and are isolated", async () => {
    await db.transaction((manager) => recordRecentFile(manager, 1, 101));
    await db.transaction((manager) => recordRecentFile(manager, 1, 101));
    await db.transaction((manager) => recordRecentFile(manager, 2, 201));
    const result = await service.recent(actor(1), 0);
    expect(result.items.map((item) => item.name)).toEqual(["Own.txt"]);
    await db.query(`UPDATE files SET "isDeleted"=true WHERE id=100`);
    expect((await service.recent(actor(1), 0)).items).toEqual([]);
  });
  it("caps recent rows, cascades permanent deletion and keeps role checks live", async () => {
    await db.query(`INSERT INTO files(id,"userId","isFolder","isDeleted",name,size,"mimeType","updatedAt")
      SELECT n,1,false,false,'fixture',1,'text/plain',NOW() FROM generate_series(1000,1110) n;
      INSERT INTO recent_files(user_id,file_id,opened_at)
       SELECT 1,n,clock_timestamp()-interval '10 minutes' FROM generate_series(1000,1110) n;`);
    await db.transaction((manager) => recordRecentFile(manager, 1, 101));
    expect(
      (
        await db.query(
          "SELECT COUNT(*)::int AS n FROM recent_files WHERE user_id=1",
        )
      )[0].n,
    ).toBe(100);
    expect((await service.recent(actor(1), 0)).items[0].fileId).toBe(101);
    await record(1, 101, "upload", "upload:101");
    await db.query("DELETE FROM files WHERE id=101");
    expect(
      await db.query("SELECT file_id FROM file_activity WHERE file_id=101"),
    ).toEqual([]);
    expect(
      await db.query("SELECT file_id FROM recent_files WHERE file_id=101"),
    ).toEqual([]);
    await db.query("UPDATE users SET role='USER' WHERE id=2");
    await expect(service.summary(actor(2))).rejects.toThrow();
  });
  it("caps activity, paginates at 50 and removes expired rows", async () => {
    await db.query(`INSERT INTO file_activity(user_id,file_id,kind,happened_at)
      SELECT 1,101,'move',clock_timestamp()-interval '31 days' FROM generate_series(1,3);
      INSERT INTO file_activity(user_id,file_id,kind) SELECT 1,101,'move' FROM generate_series(1,1000);`);
    await record(1, 102, "move");
    expect(
      (
        await db.query(
          "SELECT COUNT(*)::int AS n FROM file_activity WHERE user_id=1",
        )
      )[0].n,
    ).toBe(1000);
    const first = await service.history(actor(1), 0);
    expect(first.items).toHaveLength(50);
    expect(first.hasMore).toBe(true);
    await db.query(
      `UPDATE file_activity SET happened_at=clock_timestamp()-interval '31 days'`,
    );
    expect((await service.history(actor(1), 0)).items).toEqual([]);
    await pruneExpiredActivity(db.manager);
    await pruneExpiredActivity(db.manager);
    expect(
      (await db.query("SELECT COUNT(*)::int AS n FROM file_activity"))[0].n,
    ).toBe(0);
  });
});
