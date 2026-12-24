import { MigrationInterface, QueryRunner } from "typeorm";

/** Переход не переносит краткоживущие разрешения между версиями/восстановлениями. */
export class NativeDownloadContinuation1792833100000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DELETE FROM "download_capabilities"');
    await queryRunner.query(`ALTER TABLE "download_capabilities"
      ADD COLUMN "authFamilyId" uuid,
      ADD COLUMN "sessionVersion" bigint,
      ADD COLUMN "resumeETag" varchar(66),
      ADD CONSTRAINT native_download_session_scope CHECK (
        ("authFamilyId" IS NULL AND "sessionVersion" IS NULL AND "resumeETag" IS NULL)
        OR ("authFamilyId" IS NOT NULL AND "sessionVersion" IS NOT NULL AND "sessionVersion" > 0
            AND ("resumeETag" IS NULL OR "resumeETag" ~ '^"[0-9a-f]{64}"$'))
      )`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive)
      throw new Error("Native download rollback requires a transaction");
    await queryRunner.query(
      "LOCK TABLE download_capabilities IN ACCESS EXCLUSIVE MODE",
    );
    await queryRunner.query(
      'DELETE FROM download_capabilities WHERE "authFamilyId" IS NOT NULL',
    );
    await queryRunner.query(`ALTER TABLE "download_capabilities"
      DROP CONSTRAINT native_download_session_scope,
      DROP COLUMN "resumeETag", DROP COLUMN "sessionVersion", DROP COLUMN "authFamilyId"`);
  }
}
