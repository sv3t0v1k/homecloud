import { MigrationInterface, QueryRunner } from "typeorm";

export class BindViewerAuthFamilies1792832000000 implements MigrationInterface {
  name = "BindViewerAuthFamilies1792832000000";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query('ALTER TABLE refresh_tokens ADD COLUMN "authFamilyId" uuid');
    await runner.query(`
      CREATE UNIQUE INDEX "IDX_refresh_tokens_active_auth_family"
      ON refresh_tokens ("authFamilyId")
      WHERE "authFamilyId" IS NOT NULL AND revoked = false
    `);

    // Old grants have no trustworthy association with a login.
    await runner.query("DELETE FROM viewer_capabilities");
    await runner.query('ALTER TABLE viewer_capabilities ADD COLUMN "authFamilyId" uuid NOT NULL');
    await runner.query(`
      CREATE INDEX "IDX_viewer_capabilities_auth_family"
      ON viewer_capabilities ("authFamilyId")
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query("DELETE FROM viewer_capabilities");
    await runner.query('ALTER TABLE viewer_capabilities DROP COLUMN "authFamilyId"');
    await runner.query('ALTER TABLE refresh_tokens DROP COLUMN "authFamilyId"');
  }
}
