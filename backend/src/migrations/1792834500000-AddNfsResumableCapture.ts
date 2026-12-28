import type { MigrationInterface, QueryRunner } from "typeorm";

/** An independent capture protocol in the existing publication journal. */
export class AddNfsResumableCapture1792834500000 implements MigrationInterface {
  name = "AddNfsResumableCapture1792834500000";
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE nfs_append_operations
      ADD COLUMN protocol text NOT NULL DEFAULT 'append-v3',
      ADD COLUMN capture jsonb,
      ADD CONSTRAINT nfs_append_capture_shape CHECK ((
        (protocol='append-v3' AND capture IS NULL AND (claim IS NULL OR claim->>'action' IN ('stage','inspect','link','reconcile','discard-conflict')))
        OR (protocol='append-resumable-v1' AND NOT stage_allowed
          AND jsonb_typeof(capture)='object'
          AND capture ?& ARRAY['stageHandleSha256','allocated','cursor','pendingPart','cancelRequested']
          AND capture - ARRAY['stageHandleSha256','allocated','cursor','pendingPart','cancelRequested'] = '{}'::jsonb
          AND (capture->'stageHandleSha256'='null'::jsonb OR capture->>'stageHandleSha256' ~ '^[0-9a-f]{64}$')
          AND jsonb_typeof(capture->'allocated')='boolean'
          AND jsonb_typeof(capture->'cancelRequested')='boolean'
          AND jsonb_typeof(capture->'cursor')='object'
          AND capture->'cursor' ?& ARRAY['size','offset','last']
          AND (capture->'cursor') - ARRAY['size','offset','last']='{}'::jsonb
          AND capture->'cursor'->>'size'=reservation->>'size'
          AND capture->'cursor'->>'size' ~ '^[1-9][0-9]{0,15}$'
          AND capture->'cursor'->>'offset' ~ '^(0|[1-9][0-9]{0,15})$'
          AND (capture->'cursor'->>'offset')::numeric <= (capture->'cursor'->>'size')::numeric
          AND (capture->'allocated'='false'::jsonb OR capture->'stageHandleSha256'<>'null'::jsonb)
          AND (capture->'allocated'='true'::jsonb OR (capture->'cursor'->>'offset'='0' AND capture->'cursor'->'last'='null'::jsonb AND capture->'pendingPart'='null'::jsonb))
          AND (capture->'pendingPart'='null'::jsonb OR (phase='reserved' AND jsonb_typeof(capture->'pendingPart')='object'))
          AND (prepared IS NULL OR (capture->'allocated'='true'::jsonb AND capture->'cursor'->>'offset'=reservation->>'size'
            AND capture->>'stageHandleSha256'=prepared->>'stageHandleSha256' AND capture->'pendingPart'='null'::jsonb AND capture->'cancelRequested'='false'::jsonb))
          AND (phase<>'cancelled' OR conflict_discard_approved OR capture->'cancelRequested'='true'::jsonb)
          AND (claim IS NULL OR (phase='reserved' AND claim->>'action' IN ('capture-create','capture-allocate','capture-chunk','capture-verify','capture-cancel'))
            OR (phase='publishing' AND claim->>'action' IN ('link','reconcile','discard-conflict')))
        )) IS TRUE)`);
    // Keep enrolled protocol and reservation immutable even under future SQL
    // callers. Binding a stage handle is one-way; never adopt a new stage.
    await queryRunner.query(`CREATE OR REPLACE FUNCTION hc_nfs_capture_identity() RETURNS trigger
      LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN
        IF NEW.protocol IS DISTINCT FROM OLD.protocol OR (OLD.protocol='append-resumable-v1' AND (
          NEW.operation_id IS DISTINCT FROM OLD.operation_id OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
          OR NEW.source_identity IS DISTINCT FROM OLD.source_identity OR NEW.stage_name IS DISTINCT FROM OLD.stage_name
          OR NEW.reservation IS DISTINCT FROM OLD.reservation
          OR (OLD.capture->>'stageHandleSha256' IS NOT NULL AND NEW.capture->>'stageHandleSha256' IS DISTINCT FROM OLD.capture->>'stageHandleSha256')
          OR (OLD.capture->'cancelRequested'='true'::jsonb AND NEW.capture->'cancelRequested' IS DISTINCT FROM OLD.capture->'cancelRequested')
        )) THEN RAISE EXCEPTION 'Immutable NFS capture identity'; END IF;
        RETURN NEW;
      END $$`);
    await queryRunner.query(`CREATE TRIGGER hc_nfs_capture_identity BEFORE UPDATE ON nfs_append_operations
      FOR EACH ROW EXECUTE FUNCTION hc_nfs_capture_identity()`);
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      "LOCK TABLE nfs_append_operations IN ACCESS EXCLUSIVE MODE",
    );
    const rows = await queryRunner.query(
      "SELECT 1 FROM nfs_append_operations WHERE protocol<>'append-v3' LIMIT 1",
    );
    if (rows.length)
      throw Error("Cannot discard NFS resumable capture history");
    await queryRunner.query(
      "DROP TRIGGER hc_nfs_capture_identity ON nfs_append_operations",
    );
    await queryRunner.query("DROP FUNCTION hc_nfs_capture_identity()");
    await queryRunner.query(
      "ALTER TABLE nfs_append_operations DROP CONSTRAINT nfs_append_capture_shape, DROP COLUMN capture, DROP COLUMN protocol",
    );
  }
}
