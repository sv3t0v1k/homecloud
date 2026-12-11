import { MigrationInterface, QueryRunner } from "typeorm";

export class CreateViewerCapabilities1792831900000 implements MigrationInterface {
  name = "CreateViewerCapabilities1792831900000";

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE viewer_capabilities (
        id uuid PRIMARY KEY,
        "tokenHash" char(64) NOT NULL,
        "userId" integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        "fileId" integer NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        "sessionVersion" bigint NOT NULL CHECK ("sessionVersion" > 0),
        "visibilityVersion" bigint NOT NULL CHECK ("visibilityVersion" >= 0),
        epoch uuid NOT NULL,
        identity char(64) NOT NULL,
        "mimeType" text NOT NULL,
        "expiresAt" timestamptz NOT NULL
      )
    `);
    await runner.query('CREATE INDEX "IDX_viewer_capabilities_expiry" ON viewer_capabilities ("expiresAt")');
    await runner.query('CREATE INDEX "IDX_viewer_capabilities_user" ON viewer_capabilities ("userId")');
    await runner.query('CREATE INDEX "IDX_viewer_capabilities_file" ON viewer_capabilities ("fileId")');
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query("DROP TABLE viewer_capabilities");
  }
}
