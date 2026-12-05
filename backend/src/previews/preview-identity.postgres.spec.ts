import { DataSource } from "typeorm";
import { PreviewContentIdentity1792831800000 } from "../migrations/1792831800000-PreviewContentIdentity";

const databaseUrl = process.env.HOMECLOUD_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres("Поколение содержимого и отзыв предпросмотра — PostgreSQL", () => {
  let db: DataSource;
  const schema = `preview_identity_${process.pid}`;
  beforeAll(async () => {
    db = new DataSource({ type: "postgres", url: databaseUrl, extra: { options: `-c search_path=${schema}` } });
    await db.initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.query(`CREATE TABLE users (id integer PRIMARY KEY, "isActive" boolean NOT NULL DEFAULT true)`);
    await db.query(`CREATE TABLE files (id integer PRIMARY KEY, "userId" integer NOT NULL REFERENCES users(id), "parentId" integer, "isDeleted" boolean DEFAULT false, "storagePath" text, "storageLocationId" uuid, "relativeObjectKey" text, size bigint, checksum text)`);
    await db.query(`CREATE TABLE folders (id integer PRIMARY KEY, "userId" integer NOT NULL REFERENCES users(id), "parentId" integer, "isDeleted" boolean DEFAULT false)`);
    const runner = db.createQueryRunner();
    await runner.startTransaction();
    try { await new PreviewContentIdentity1792831800000().up(runner); await runner.commitTransaction(); }
    catch (error) { await runner.rollbackTransaction(); throw error; }
    finally { await runner.release(); }
  });
  afterAll(async () => {
    if (db?.isInitialized) { await db.query(`DROP SCHEMA "${schema}" CASCADE`); await db.destroy(); }
  });
  beforeEach(async () => {
    await db.query('TRUNCATE files, folders, users CASCADE');
    await db.query('INSERT INTO users (id) VALUES (1),(2)');
    await db.query(`INSERT INTO files (id, "userId", "storagePath", size) VALUES (10, 1, '/storage/file', 100)`);
    await db.query('INSERT INTO folders (id, "userId") VALUES (20, 1)');
  });
  const epoch = async (id = 1) => (await db.query('SELECT "previewVisibilityVersion" FROM users WHERE id=$1', [id]))[0].previewVisibilityVersion;
  it('не выдумывает SHA и поколение legacy файла', async () => {
    const [row] = await db.query('SELECT "contentGeneration", "contentSha256", "contentSize", "previewBinding" FROM files WHERE id=10');
    expect(row).toEqual({ contentGeneration: null, contentSha256: null, contentSize: null, previewBinding: null });
  });
  it('смена пути создаёт новое поколение и сбрасывает старую привязку', async () => {
    await db.query(`UPDATE files SET "contentGeneration"=gen_random_uuid(), "contentSha256"=$1, "contentSize"=100, "previewBinding"='old' WHERE id=10`, ['a'.repeat(64)]);
    const [before] = await db.query('SELECT "contentGeneration" FROM files WHERE id=10');
    await db.query(`UPDATE files SET "storagePath"='/storage/replacement' WHERE id=10`);
    const [after] = await db.query('SELECT "contentGeneration", "contentSha256", "contentSize", "previewBinding" FROM files WHERE id=10');
    expect(after.contentGeneration).not.toBe(before.contentGeneration);
    expect(after.contentSha256).toBeNull(); expect(after.contentSize).toBeNull(); expect(after.previewBinding).toBeNull();
    expect(await epoch()).toBe('1');
  });
  it.each([
    `UPDATE files SET "isDeleted"=true WHERE id=10`,
    `UPDATE files SET "parentId"=20 WHERE id=10`,
    `DELETE FROM files WHERE id=10`,
    `UPDATE folders SET "isDeleted"=true WHERE id=20`,
    `UPDATE folders SET "parentId"=21 WHERE id=20`,
    `DELETE FROM folders WHERE id=20`,
    `UPDATE users SET "isActive"=false WHERE id=1`,
  ])('повышает версию видимости при %s', async sql => {
    await db.query(sql); expect(await epoch()).toBe('1'); expect(await epoch(2)).toBe('0');
  });
  it('перенос между владельцами отзывает кеш обоих владельцев', async () => {
    await db.query('UPDATE files SET "userId"=2 WHERE id=10');
    expect(await epoch()).toBe('1'); expect(await epoch(2)).toBe('1');
  });
  it('регистрация SHA не аннулирует видимость других файлов', async () => {
    await db.query(`UPDATE files SET "contentGeneration"=gen_random_uuid(), "contentSha256"=$1, "contentSize"=100, "previewBinding"='new' WHERE id=10`, ['b'.repeat(64)]);
    expect(await epoch()).toBe('0');
  });
});
