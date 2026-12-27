import { MigrationInterface, QueryRunner } from "typeorm";

/** A durable owner/source binding for private resumable replacement capture. */
export class ExternalLibraryReplacementCapture1792834200000 implements MigrationInterface {
  name = "ExternalLibraryReplacementCapture1792834200000";

  async up(runner: QueryRunner) {
    await runner.query(`CREATE TABLE external_library_replacement_captures (
      operation_id uuid PRIMARY KEY,
      library_id uuid NOT NULL REFERENCES external_libraries(id) ON DELETE RESTRICT,
      owner_id integer NOT NULL CHECK (owner_id>0),
      source_identity varchar(240) NOT NULL,
      client_input jsonb NOT NULL CHECK (jsonb_typeof(client_input)='object'),
      request jsonb NOT NULL CHECK (jsonb_typeof(request)='object'),
      authority_fingerprint varchar(64) NOT NULL CHECK (authority_fingerprint ~ '^[0-9a-f]{64}$'),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      phase text NOT NULL DEFAULT 'active' CHECK (phase IN ('active','cancelled','finished'))
    )`);
    await runner.query("CREATE INDEX external_library_capture_owner_idx ON external_library_replacement_captures(owner_id,phase,updated_at)");
    await runner.query("CREATE INDEX external_library_capture_source_idx ON external_library_replacement_captures(library_id,phase,updated_at)");
  }

  async down(runner: QueryRunner) {
    await runner.query("LOCK TABLE external_library_replacement_captures IN ACCESS EXCLUSIVE MODE");
    const rows = await runner.query("SELECT 1 FROM external_library_replacement_captures LIMIT 1");
    if (rows.length) throw Error("Replacement capture journal cannot be discarded");
    await runner.query("DROP TABLE external_library_replacement_captures");
  }
}
