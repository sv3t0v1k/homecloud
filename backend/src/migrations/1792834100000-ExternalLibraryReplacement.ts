import { MigrationInterface, QueryRunner } from "typeorm";
/** Extend only the operation vocabulary; never retrofit the historical 59th migration. */
export class ExternalLibraryReplacement1792834100000 implements MigrationInterface {
  name = "ExternalLibraryReplacement1792834100000";
  async up(runner: QueryRunner) {
    await runner.query(
      "ALTER TABLE external_library_management_operations DROP CONSTRAINT external_library_management_operations_operation_check, ADD CONSTRAINT external_library_management_operations_operation_check CHECK (operation IN ('mkdir','move','trash','restore','replace'))",
    );
  }
  async down(runner: QueryRunner) {
    await runner.query(
      "LOCK TABLE external_library_management_operations IN ACCESS EXCLUSIVE MODE",
    );
    const rows = await runner.query(
      "SELECT 1 FROM external_library_management_operations WHERE operation='replace' LIMIT 1",
    );
    if (rows.length) throw Error("Replacement journal cannot be discarded");
    await runner.query(
      "ALTER TABLE external_library_management_operations DROP CONSTRAINT external_library_management_operations_operation_check, ADD CONSTRAINT external_library_management_operations_operation_check CHECK (operation IN ('mkdir','move','trash','restore'))",
    );
  }
}
