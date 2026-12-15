import { DataSource, QueryRunner } from "typeorm";
import { requireSsdUpdateAdmission, SSD_UPDATE_ADMISSION_LOCK_KEY } from "./ssd-update-admission";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = url ? describe : describe.skip;
const key = [SSD_UPDATE_ADMISSION_LOCK_KEY];

postgres("SSD update admission on separate PostgreSQL connections", () => {
  let uploadDb: DataSource;
  let updater: DataSource;
  let uploader: QueryRunner;

  beforeEach(async () => {
    const database = () => new DataSource({
      type: "postgres", url, extra: { max: 1, statement_timeout: 3000 },
    });
    uploadDb = await database().initialize();
    updater = await database().initialize();
    uploader = uploadDb.createQueryRunner();
    await uploader.connect();
  });

  afterEach(async () => {
    if (uploader && !uploader.isReleased) await uploader.release();
    if (uploadDb?.isInitialized) await uploadDb.destroy();
    if (updater?.isInitialized) await updater.destroy();
  });

  const admission = () => requireSsdUpdateAdmission(uploader.manager);

  it("does not interrupt a transaction which already holds admission", async () => {
    await uploader.query("BEGIN");
    await admission();
    const held = await updater.query("SELECT pg_try_advisory_lock($1::bigint) AS acquired", key);
    expect(held).toEqual([{ acquired: false }]);
    await uploader.query("COMMIT");
    const free = await updater.query("SELECT pg_try_advisory_lock($1::bigint) AS acquired", key);
    expect(free).toEqual([{ acquired: true }]);
  });

  it("defers new admission without waiting and resumes after the updater disconnects", async () => {
    await updater.query("SELECT pg_advisory_lock($1::bigint)", key);
    await uploader.query("BEGIN");
    await expect(admission()).rejects.toMatchObject({
      status: 503,
      response: { code: "SSD_UPLOAD_ADMISSION_PAUSED" },
    });
    await uploader.query("ROLLBACK");
    await updater.destroy();
    await uploader.query("BEGIN");
    await expect(admission()).resolves.toBeUndefined();
    await uploader.query("COMMIT");
  });
});
