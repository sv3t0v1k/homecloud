import type { MigrationInterface, QueryRunner } from "typeorm";

/** Durable NFS append journal, including operations of removed owners. */
export class CreateNfsAppendOperations1792833400000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE nfs_append_operations (
    operation_id uuid PRIMARY KEY,
    owner_id integer NOT NULL CHECK (owner_id > 0),
    source_identity text NOT NULL CHECK (source_identity ~ '^nfs-append-v1:[0-9a-f]{64}$'),
    stage_name text NOT NULL CHECK (stage_name ~ '^hc-[0-9a-f]{32}$'),
    reservation jsonb NOT NULL,
    prepared jsonb,
    intent jsonb,
    claim jsonb,
    phase text NOT NULL DEFAULT 'reserved' CHECK (phase IN ('reserved','prepared','publishing','done','cancelled')),
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    stage_allowed boolean NOT NULL DEFAULT true,
    link_allowed boolean NOT NULL DEFAULT false,
    hold_reason text CHECK (hold_reason IN ('partial-stage','conflict','uncertain')),
    recovery text CHECK (recovery IN ('retry-exact-intent','conflict-keep-stage','uncertain')),
    admission jsonb,
    conflict_final_handle_sha256 text CHECK (conflict_final_handle_sha256 ~ '^[0-9a-f]{64}$'),
    conflict_discard_approved boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (source_identity,stage_name),
    CHECK (jsonb_typeof(reservation) = 'object'
      AND reservation->>'operationId' IS NOT DISTINCT FROM operation_id::text
      AND reservation->>'ownerId' IS NOT DISTINCT FROM owner_id::text
      AND reservation->>'sourceIdentity' IS NOT DISTINCT FROM source_identity
      AND reservation->>'stageName' IS NOT DISTINCT FROM stage_name),
    CHECK (((phase='reserved' OR (phase='cancelled' AND NOT conflict_discard_approved)) AND prepared IS NULL AND intent IS NULL AND admission IS NULL)
        OR (phase='prepared' AND prepared IS NOT NULL AND intent IS NULL AND admission IS NULL)
        OR ((phase IN ('publishing','done') OR (phase='cancelled' AND conflict_discard_approved)) AND prepared IS NOT NULL AND intent IS NOT NULL AND admission IS NOT NULL)),
    CHECK (prepared IS NULL OR (jsonb_typeof(prepared)='object' AND prepared->'reservation' IS NOT DISTINCT FROM reservation)),
    CHECK (intent IS NULL OR (jsonb_typeof(intent)='object' AND intent->'prepared' IS NOT DISTINCT FROM prepared)),
    CHECK (claim IS NULL OR (jsonb_typeof(claim)='object'
      AND claim->>'operationId' IS NOT DISTINCT FROM operation_id::text
      AND claim->>'ownerId' IS NOT DISTINCT FROM owner_id::text
      AND claim->>'sourceIdentity' IS NOT DISTINCT FROM source_identity
      AND claim->>'revision' IS NOT DISTINCT FROM revision::text)),
    CHECK (NOT stage_allowed OR (phase='reserved' AND claim IS NULL AND hold_reason IS NULL)),
    CHECK (NOT link_allowed OR (phase='publishing' AND claim IS NULL AND hold_reason IS NULL)),
    CHECK (conflict_final_handle_sha256 IS NULL OR (prepared IS NOT NULL AND intent IS NOT NULL
      AND conflict_final_handle_sha256 IS DISTINCT FROM prepared->>'stageHandleSha256'
      AND (phase='publishing' OR (phase='cancelled' AND conflict_discard_approved)))),
    CHECK (NOT conflict_discard_approved OR (phase IN ('publishing','cancelled') AND conflict_final_handle_sha256 IS NOT NULL
      AND NOT stage_allowed AND NOT link_allowed AND (claim IS NULL OR claim->>'action' IS NOT DISTINCT FROM 'discard-conflict'))),
    CHECK (conflict_discard_approved OR conflict_final_handle_sha256 IS NULL OR
      (phase='publishing' AND claim IS NULL AND hold_reason IS NOT DISTINCT FROM 'conflict' AND recovery IS NOT DISTINCT FROM 'conflict-keep-stage')),
    CHECK (phase NOT IN ('done','cancelled') OR (claim IS NULL AND hold_reason IS NULL AND recovery IS NULL AND NOT stage_allowed AND NOT link_allowed))
  )`);
    await queryRunner.query(`CREATE INDEX nfs_append_operations_pending
      ON nfs_append_operations(source_identity) WHERE phase NOT IN ('done','cancelled')`);
    await queryRunner.query(`CREATE INDEX nfs_append_operations_budget
      ON nfs_append_operations(source_identity,owner_id,created_at)`);
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    // Never discard even terminal identities or replay history silently.
    await queryRunner.query(
      "LOCK TABLE nfs_append_operations IN ACCESS EXCLUSIVE MODE",
    );
    const rows = await queryRunner.query(
      "SELECT 1 FROM nfs_append_operations LIMIT 1",
    );
    if (rows.length) throw Error("Cannot discard NFS append operation history");
    await queryRunner.query("DROP TABLE nfs_append_operations");
  }
}
