import { MigrationInterface, QueryRunner } from "typeorm";

export class CreatePrivateShareGrants1792834400000 implements MigrationInterface {
  name = "CreatePrivateShareGrants1792834400000";
  async up(runner: QueryRunner) {
    await runner.query(`CREATE TABLE private_share_grants (
      id uuid PRIMARY KEY,
      "ownerUserId" integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      "recipientUserId" integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      "targetFileId" integer NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
      "revokedAt" timestamptz,
      CHECK ("ownerUserId" <> "recipientUserId"),
      CHECK ("revokedAt" IS NULL OR "revokedAt" >= "createdAt")
    )`);
    await runner.query('CREATE UNIQUE INDEX private_share_grants_active_unique ON private_share_grants ("ownerUserId","recipientUserId","targetFileId") WHERE "revokedAt" IS NULL');
    await runner.query('CREATE INDEX private_share_grants_owner_idx ON private_share_grants ("ownerUserId",id)');
    await runner.query('CREATE INDEX private_share_grants_recipient_idx ON private_share_grants ("recipientUserId",id)');
    await runner.query('CREATE INDEX private_share_grants_target_idx ON private_share_grants ("targetFileId")');
  }
  async down(runner: QueryRunner) {
    const [row] = await runner.query("SELECT EXISTS(SELECT 1 FROM private_share_grants) AS populated");
    if (row.populated) throw new Error("Cannot downgrade nonempty private grants");
    await runner.query("DROP TABLE private_share_grants");
  }
}
