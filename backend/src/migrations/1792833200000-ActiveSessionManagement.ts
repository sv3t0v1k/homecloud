import { MigrationInterface, QueryRunner } from "typeorm";

export class ActiveSessionManagement1792833200000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE refresh_tokens ADD COLUMN "deviceLabel" varchar(64)');
    // Legacy JWTs have no family identifier. Preserve their existing validity
    // until the user explicitly closes all other logins; never mint new legacy JWTs.
    await queryRunner.query('ALTER TABLE users ADD COLUMN "legacyAccessRevoked" boolean NOT NULL DEFAULT false');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) throw new Error("Active session downgrade requires a transaction");
    // The prior access guard did not enforce closed families. A downgrade must
    // never revive a previously revoked still-valid access JWT. Re-login is
    // therefore required only on downgrade; forward migration does not revoke.
    await queryRunner.query('LOCK TABLE users, refresh_tokens IN ACCESS EXCLUSIVE MODE');
    await queryRunner.query('UPDATE users SET "sessionVersion" = "sessionVersion" + 1');
    await queryRunner.query('UPDATE refresh_tokens SET revoked=true, revoked_at=clock_timestamp() WHERE NOT revoked');
    await queryRunner.query('ALTER TABLE refresh_tokens DROP COLUMN "deviceLabel"');
    await queryRunner.query('ALTER TABLE users DROP COLUMN "legacyAccessRevoked"');
  }
}
