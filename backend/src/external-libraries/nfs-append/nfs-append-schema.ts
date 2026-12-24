import type { EntityManager } from "typeorm";
export const NFS_APPEND_OPERATIONS_TABLE = "nfs_append_operations";
const TABLE = NFS_APPEND_OPERATIONS_TABLE;
// Immutable schema for migration 1792833400000. Do not edit after release.
export async function createNfsAppendOperationsSchema(
  db: Pick<EntityManager, "query">,
): Promise<void> {
  await db.query(`CREATE TABLE ${TABLE} (
    operation_id uuid PRIMARY KEY,
    owner_id integer NOT NULL CHECK (owner_id > 0),
    source_identity text NOT NULL CHECK (source_identity ~ '^nfs-append-v1:[0-9a-f]{64}$'),
    stage_name text NOT NULL CHECK (stage_name ~ '^hc-[0-9a-f]{32}$'),
    reservation jsonb NOT NULL,
    prepared jsonb,
    intent jsonb,
    claim jsonb,
    phase text NOT NULL DEFAULT 'reserved' CHECK (phase IN ('reserved','prepared','publishing','done')),
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    stage_allowed boolean NOT NULL DEFAULT true,
    link_allowed boolean NOT NULL DEFAULT false,
    hold_reason text CHECK (hold_reason IN ('partial-stage','conflict','uncertain')),
    recovery text CHECK (recovery IN ('retry-exact-intent','conflict-keep-stage','uncertain')),
    admission jsonb,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (source_identity,stage_name),
    CHECK (jsonb_typeof(reservation) = 'object'
      AND reservation->>'operationId' IS NOT DISTINCT FROM operation_id::text
      AND reservation->>'ownerId' IS NOT DISTINCT FROM owner_id::text
      AND reservation->>'sourceIdentity' IS NOT DISTINCT FROM source_identity
      AND reservation->>'stageName' IS NOT DISTINCT FROM stage_name),
    CHECK ((phase='reserved' AND prepared IS NULL AND intent IS NULL AND admission IS NULL)
        OR (phase='prepared' AND prepared IS NOT NULL AND intent IS NULL AND admission IS NULL)
        OR (phase IN ('publishing','done') AND prepared IS NOT NULL AND intent IS NOT NULL AND admission IS NOT NULL)),
    CHECK (prepared IS NULL OR (jsonb_typeof(prepared)='object' AND prepared->'reservation' IS NOT DISTINCT FROM reservation)),
    CHECK (intent IS NULL OR (jsonb_typeof(intent)='object' AND intent->'prepared' IS NOT DISTINCT FROM prepared)),
    CHECK (claim IS NULL OR (jsonb_typeof(claim)='object'
      AND claim->>'operationId' IS NOT DISTINCT FROM operation_id::text
      AND claim->>'ownerId' IS NOT DISTINCT FROM owner_id::text
      AND claim->>'sourceIdentity' IS NOT DISTINCT FROM source_identity
      AND claim->>'revision' IS NOT DISTINCT FROM revision::text)),
    CHECK (NOT stage_allowed OR (phase='reserved' AND claim IS NULL AND hold_reason IS NULL)),
    CHECK (NOT link_allowed OR (phase='publishing' AND claim IS NULL AND hold_reason IS NULL)),
    CHECK (phase<>'done' OR (claim IS NULL AND hold_reason IS NULL AND recovery IS NULL AND NOT stage_allowed AND NOT link_allowed))
  )`);
  await db.query(`CREATE INDEX nfs_append_operations_pending
      ON ${TABLE}(source_identity) WHERE phase<>'done'`);
  await db.query(`CREATE INDEX nfs_append_operations_budget
      ON ${TABLE}(source_identity,owner_id,created_at)`);
}
