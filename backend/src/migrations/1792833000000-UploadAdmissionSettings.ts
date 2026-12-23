import { MigrationInterface, QueryRunner } from "typeorm";

/** A database-owned admission policy, independent of the host updater's inhibit. */
export class UploadAdmissionSettings1792833000000 implements MigrationInterface {
  name = "UploadAdmissionSettings1792833000000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE upload_admission_settings (
      id smallint PRIMARY KEY CONSTRAINT upload_admission_settings_singleton CHECK (id = 1),
      manual_paused boolean NOT NULL
    )`);
    await queryRunner.query("INSERT INTO upload_admission_settings (id, manual_paused) VALUES (1, false)");
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) throw new Error("Upload admission rollback requires a transaction");
    await queryRunner.query("LOCK TABLE upload_admission_settings IN ACCESS EXCLUSIVE MODE");
    const rows = await queryRunner.query("SELECT manual_paused FROM upload_admission_settings WHERE id = 1");
    if (rows.length !== 1 || rows[0]?.manual_paused !== false)
      throw new Error("Confirm upload admission is open before rollback");
    await queryRunner.query("DROP TABLE upload_admission_settings");
  }
}
