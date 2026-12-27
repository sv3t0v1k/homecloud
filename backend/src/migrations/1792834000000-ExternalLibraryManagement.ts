import { MigrationInterface, QueryRunner } from "typeorm";

/** Never grant management on a pre-existing source or ACL. */
export class ExternalLibraryManagement1792834000000 implements MigrationInterface {
  name = "ExternalLibraryManagement1792834000000";
  async up(runner: QueryRunner) {
    await runner.query(
      "ALTER TABLE external_libraries ADD COLUMN management_enabled boolean NOT NULL DEFAULT false, ADD COLUMN management_pending uuid",
    );
    await runner.query(
      "ALTER TABLE external_library_acl ADD COLUMN manage_users integer[] CHECK (manage_users IS NULL OR (0 < ALL(manage_users) AND array_position(manage_users,NULL) IS NULL))",
    );
    await runner.query(`CREATE TABLE external_library_management_operations (
      operation_id uuid PRIMARY KEY,
      library_id uuid NOT NULL REFERENCES external_libraries(id) ON DELETE RESTRICT,
      source_identity varchar(240) NOT NULL,
      owner_id integer NOT NULL CHECK (owner_id>0),
      generation uuid NOT NULL,
      revision bigint NOT NULL CHECK (revision>=0),
      operation text NOT NULL CHECK (operation IN ('mkdir','move','trash','restore')),
      request jsonb NOT NULL CHECK (jsonb_typeof(request)='object'),
      client_input jsonb NOT NULL CHECK (jsonb_typeof(client_input)='object'),
      source_catalogue_identity varchar(240),
      source_parent_catalogue_identity varchar(240),
      source_catalogue_snapshot jsonb CHECK(source_catalogue_snapshot IS NULL OR jsonb_typeof(source_catalogue_snapshot)='array'),
      phase text NOT NULL DEFAULT 'reserved' CHECK (phase IN ('reserved','ambiguous','reconciled','rejected')),
      result_identity text,
      receipt jsonb CHECK (receipt IS NULL OR jsonb_typeof(receipt)='object'),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      completed_at timestamptz,
      UNIQUE(library_id,operation_id),
      CHECK ((phase IN ('reconciled','rejected')) = (completed_at IS NOT NULL)),
      CHECK (phase <> 'reconciled' OR (receipt IS NOT NULL AND result_identity IS NOT NULL)),
      CHECK (phase <> 'rejected' OR receipt IS NOT NULL)
    )`);
    await runner.query(`CREATE TABLE external_library_management_refusals (
      operation_id uuid PRIMARY KEY,
      library_id uuid NOT NULL REFERENCES external_libraries(id) ON DELETE RESTRICT,
      owner_id integer NOT NULL CHECK (owner_id>0),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
    await runner.query(
      "CREATE UNIQUE INDEX external_library_management_pending_idx ON external_library_management_operations(library_id) WHERE phase IN ('reserved','ambiguous')",
    );
    await runner.query(
      "ALTER TABLE external_libraries ADD CONSTRAINT external_libraries_management_pending_fk FOREIGN KEY(id,management_pending) REFERENCES external_library_management_operations(library_id,operation_id) DEFERRABLE INITIALLY DEFERRED",
    );
  }
  async down(runner: QueryRunner) {
    await runner.query(
      "LOCK TABLE external_libraries,external_library_management_operations,external_library_management_refusals IN ACCESS EXCLUSIVE MODE",
    );
    const rows = await runner.query(
      "SELECT 1 FROM external_library_management_operations UNION ALL SELECT 1 FROM external_library_management_refusals UNION ALL SELECT 1 FROM external_libraries WHERE management_enabled OR management_pending IS NOT NULL UNION ALL SELECT 1 FROM external_library_acl WHERE manage_users IS NOT NULL LIMIT 1",
    );
    if (rows.length) throw Error("Management journal cannot be discarded");
    await runner.query(
      "ALTER TABLE external_libraries DROP CONSTRAINT external_libraries_management_pending_fk",
    );
    await runner.query("DROP TABLE external_library_management_refusals");
    await runner.query("DROP TABLE external_library_management_operations");
    await runner.query(
      "ALTER TABLE external_library_acl DROP COLUMN manage_users",
    );
    await runner.query(
      "ALTER TABLE external_libraries DROP COLUMN management_pending,DROP COLUMN management_enabled",
    );
  }
}
