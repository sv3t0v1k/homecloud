import { UploadAdmissionSettings1792833000000 } from "../migrations/1792833000000-UploadAdmissionSettings";
import { randomUUID } from "node:crypto";
import { DataSource, QueryRunner } from "typeorm";
import { requireSsdUpdateAdmission, SSD_UPDATE_ADMISSION_LOCK_KEY } from "./ssd-update-admission";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = url ? describe : describe.skip;
const key = [SSD_UPDATE_ADMISSION_LOCK_KEY];

postgres("SSD update admission on separate PostgreSQL connections", () => {
  const schema = "maintenance_" + randomUUID().replace(/-/g, "");
  let uploadDb: DataSource;
  let updater: DataSource;
  let uploader: QueryRunner;

  beforeEach(async () => {
    const database = () => new DataSource({
      type: "postgres", url, extra: { max: 1, statement_timeout: 3000, options: `-c search_path=${schema}` },
    });
    uploadDb = await database().initialize();
    updater = await database().initialize();
    uploader = uploadDb.createQueryRunner();
    await uploader.connect();
    await uploader.query(`CREATE SCHEMA "${schema}"`);
    await uploader.startTransaction();
    await new UploadAdmissionSettings1792833000000().up(uploader);
    await uploader.commitTransaction();
  });

  afterEach(async () => {
    if (uploader && !uploader.isReleased) {
      if (uploader.isTransactionActive) await uploader.rollbackTransaction();
      else await uploader.query("ROLLBACK");
      await uploader.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await uploader.release();
    }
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

  it("sees a committed manual pause on another connection and fails closed if policy is absent", async () => {
    await updater.transaction(async m => {
      await m.query("SELECT pg_advisory_xact_lock($1::bigint)", key);
      await m.query("UPDATE upload_admission_settings SET manual_paused=true WHERE id=1");
    });
    await uploader.startTransaction();
    await expect(admission()).rejects.toMatchObject({ response: { code: "UPLOAD_MAINTENANCE_PAUSED" } });
    await uploader.rollbackTransaction();
    await uploader.startTransaction();
    await expect(new UploadAdmissionSettings1792833000000().down(uploader)).rejects.toThrow("before rollback");
    await uploader.rollbackTransaction();
    await updater.query("DELETE FROM upload_admission_settings");
    await uploader.startTransaction();
    await expect(admission()).rejects.toMatchObject({ response: { code: "SSD_UPLOAD_ADMISSION_UNAVAILABLE" } });
    await uploader.rollbackTransaction();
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
