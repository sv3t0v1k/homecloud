import type { MigrationInterface, QueryRunner } from "typeorm";
export class OwnerAdmissionReceipts1792832900000 implements MigrationInterface {
  name = "OwnerAdmissionReceipts1792832900000";
  async up(queryRunner: QueryRunner) {
    await queryRunner.query(`
      CREATE TABLE owner_admission_receipts (
        "ownerId" integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind varchar(7) NOT NULL CHECK (kind IN ('folder','session')),
        key varchar(50) NOT NULL,
        input jsonb NOT NULL,
        "resultId" integer NOT NULL CHECK ("resultId" > 0),
        "retainUntil" timestamptz NOT NULL,
        PRIMARY KEY ("ownerId",kind,key)
      );
      CREATE INDEX owner_admission_receipts_retention
        ON owner_admission_receipts ("ownerId","retainUntil")
    `);
  }
  async down(queryRunner: QueryRunner) {
    await queryRunner.query("LOCK TABLE owner_admission_receipts IN ACCESS EXCLUSIVE MODE");
    const [existing] = await queryRunner.query(
      'SELECT EXISTS(SELECT 1 FROM owner_admission_receipts WHERE "retainUntil">clock_timestamp()) AS populated',
    );
    if (existing?.populated !== false) throw new Error("Cannot drop live owner admission receipts");
    await queryRunner.query("DROP TABLE owner_admission_receipts");
  }
}
