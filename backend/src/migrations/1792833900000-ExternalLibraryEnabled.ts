import { MigrationInterface, QueryRunner } from "typeorm";

export class ExternalLibraryEnabled1792833900000 implements MigrationInterface {
  name = "ExternalLibraryEnabled1792833900000";
  async up(runner: QueryRunner) {
    await runner.query(
      "ALTER TABLE external_libraries ADD COLUMN enabled boolean NOT NULL DEFAULT true",
    );
  }
  async down(runner: QueryRunner) {
    await runner.query("ALTER TABLE external_libraries DROP COLUMN enabled");
  }
}
