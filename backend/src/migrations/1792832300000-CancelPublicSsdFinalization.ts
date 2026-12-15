import { MigrationInterface, QueryRunner } from "typeorm";
import { SSD_UPLOAD_WORKSPACE_ID } from "../entities/upload-workspace.entity";
import { LEGACY_STORAGE_ID } from "../storage/storage-placement";

const artifactId = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const activeStates = "'assembling','verified','publishing','published'";
const cancellation = "OLD.state IN ('cancelling','cancelled') OR NEW.state IN ('cancelling','cancelled')";

/** A separate, irreversible path for uncommitted public SSD operations.
 * Keep the original operation guard for every ordinary journal mutation.
 * The pending index and existing session/chunk fences stay in effect until
 * the caller durably removes owned artifacts and commits the terminal state.
 */
export class CancelPublicSsdFinalization1792832300000 implements MigrationInterface {
  name = "CancelPublicSsdFinalization1792832300000";

  private async lock(runner: QueryRunner) {
    if (!runner.isTransactionActive)
      throw new Error("SSD cancellation migration requires a transaction");
    await runner.query(`LOCK TABLE ssd_finalization_operations, upload_sessions, upload_chunks, files IN ACCESS EXCLUSIVE MODE`);
  }

  async up(runner: QueryRunner): Promise<void> {
    await this.lock(runner);
    const guard = await runner.query(`
      SELECT 1 FROM pg_trigger t JOIN pg_proc p ON p.oid=t.tgfoid
      WHERE t.tgrelid='ssd_finalization_operations'::regclass
        AND t.tgname='TR_ssd_finalization_operation' AND t.tgenabled='O'
        AND t.tgtype=31 AND t.tgqual IS NULL AND t.tgattr=''::int2vector AND t.tgnargs=0
        AND p.oid='guard_ssd_finalization_operation()'::regprocedure
        AND p.pronamespace=current_schema()::regnamespace
        AND NOT p.prosecdef AND p.proconfig IS NULL`);
    if (guard.length !== 1) throw new Error("Missing or altered SSD journal trigger");

    await runner.query(`ALTER TABLE ssd_finalization_operations
      ADD COLUMN "cancellationTransaction" xid8,
      ADD COLUMN "cancellationBytes" bigint,
      ADD CONSTRAINT "CHK_ssd_cancellation_size" CHECK (
        CASE WHEN state IN ('cancelling','cancelled') AND "targetArtifactInode" IS NOT NULL
          THEN "cancellationBytes" IS NOT NULL AND "cancellationBytes" BETWEEN 0 AND "totalSize"
          ELSE "cancellationBytes" IS NULL END),
      DROP CONSTRAINT ssd_finalization_operations_state_check,
      DROP CONSTRAINT "CHK_ssd_cleanup_state",
      ADD CONSTRAINT ssd_finalization_operations_state_check CHECK (
        state IN (${activeStates},'committed','cancelling','cancelled') AND
        (state IN ('cancelling','cancelled')) = ("cancellationTransaction" IS NOT NULL)),
      ADD CONSTRAINT "CHK_ssd_cleanup_state" CHECK (
        ("cleanupState"='pending' AND state<>'cancelled') OR
        ("cleanupState"='cleaned' AND state IN ('committed','cancelled')))`);

    // Avoid a race with a different upload publishing a File with the same
    // target during cleanup. Neither name may ever be newly assigned outside
    // the original journal commit, even if a snapshot cannot yet see its row.
    await runner.query(`CREATE FUNCTION guard_ssd_file_assignment() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF TG_OP='UPDATE' AND NEW."storagePath" IS NOT DISTINCT FROM OLD."storagePath"
          AND NEW."relativeObjectKey" IS NOT DISTINCT FROM OLD."relativeObjectKey"
          AND NEW."storageLocationId" IS NOT DISTINCT FROM OLD."storageLocationId"
          THEN RETURN NEW; END IF;
        IF TG_OP='INSERT' AND EXISTS (
          SELECT 1 FROM ssd_finalization_operations op
          WHERE op."fileId"=NEW.id AND op.state='committed' AND op."cleanupState"='pending'
            AND op."userId"=NEW."userId" AND op."uploadId"=NEW."uploadId"
            AND NEW."relativeObjectKey"=op."userId"::text || '/' || op.id::text || '.ssd-finalized'
            AND NEW."relativeObjectKey"=op.binding->>'relativeObjectKey'
            AND NEW."storagePath"=op.binding->>'storagePath'
            AND NEW."storageLocationId"::text=op.binding->>'targetStorageId'
        ) THEN RETURN NEW; END IF;
        RAISE EXCEPTION 'Reserved SSD artifact placement';
      END $body$`);
    await runner.query(`CREATE TRIGGER "TR_ssd_file_assignment"
      BEFORE INSERT OR UPDATE OF "storagePath","relativeObjectKey","storageLocationId" ON files
      FOR EACH ROW WHEN (
        (NEW."relativeObjectKey" LIKE '%.ssd-finalized' AND NEW."relativeObjectKey" ~ '^[0-9]+/${artifactId}[.]ssd-finalized$')
        OR (NEW."relativeObjectKey" LIKE '%.assembling' AND NEW."relativeObjectKey" ~ '^[0-9]+/[.]${artifactId}[.]assembling$'))
      EXECUTE FUNCTION guard_ssd_file_assignment()`);

    await runner.query(`CREATE FUNCTION guard_ssd_cancellation() RETURNS trigger LANGUAGE plpgsql AS $body$
      DECLARE eligible boolean;
      BEGIN
        IF OLD."fileId" IS NOT NULL OR OLD."cleanupState"<>'pending'
          OR (to_jsonb(NEW)-ARRAY['state','cleanupState','updatedAt','cancellationBytes']) IS DISTINCT FROM
             (to_jsonb(OLD)-ARRAY['state','cleanupState','updatedAt','cancellationBytes'])
          THEN RAISE EXCEPTION 'Invalid SSD cancellation mutation'; END IF;

        SELECT s."expiresAt"<=clock_timestamp() OR NOT l."isActive" OR l."expiresAt"<=clock_timestamp()
          INTO eligible
          FROM upload_sessions s JOIN share_links l ON l.id=s."shareLinkId" AND l."userId"=s."userId"
          WHERE s.id=OLD."sessionId" AND s.origin='public' AND s."workspaceId"='${SSD_UPLOAD_WORKSPACE_ID}'
            AND s.status IN ('pending','uploading') AND s."userId"=OLD."userId" AND s."uploadId"=OLD."uploadId"
            AND s."expectedSha256"=OLD."expectedSha256" AND s."tempPath"=OLD.binding->>'sourcePath'
            AND s."workspaceId"::text=OLD.binding->>'sourceWorkspaceId'
            AND OLD.binding->>'targetStorageId'='${LEGACY_STORAGE_ID}'
            AND OLD.binding->>'relativeObjectKey'=OLD."userId"::text || '/' || OLD.id::text || '.ssd-finalized'
            AND OLD.binding->>'storagePath'=(OLD.binding->>'targetRoot') || '/' || (OLD.binding->>'relativeObjectKey')
            AND OLD.binding->>'temporaryPath'=(OLD.binding->>'targetRoot') || '/' || OLD."userId"::text || '/.' || OLD.id::text || '.assembling'
          FOR UPDATE OF s,l;
        IF NOT FOUND OR EXISTS (
          SELECT 1 FROM files f WHERE (f."userId"=OLD."userId" AND f."uploadId"=OLD."uploadId")
            OR f."storagePath" IN (OLD.binding->>'storagePath',OLD.binding->>'temporaryPath')
            OR f."relativeObjectKey" IN (OLD.binding->>'relativeObjectKey',OLD."userId"::text || '/.' || OLD.id::text || '.assembling')
        ) THEN RAISE EXCEPTION 'SSD cancellation requires an uncommitted public session'; END IF;

        IF OLD.state IN (${activeStates}) AND NEW.state='cancelling' AND NEW."cleanupState"='pending'
          AND (OLD.state='assembling' OR NEW."cancellationBytes"=OLD."totalSize")
          AND eligible IS TRUE THEN
          NEW."cancellationTransaction" := pg_current_xact_id();
          RETURN NEW;
        END IF;
        IF OLD.state='cancelling' AND NEW.state='cancelled' AND NEW."cleanupState"='cleaned'
          AND OLD."cancellationBytes" IS NOT DISTINCT FROM NEW."cancellationBytes"
          AND OLD."cancellationTransaction"<>pg_current_xact_id() THEN RETURN NEW; END IF;
        RAISE EXCEPTION 'Invalid SSD cancellation transition';
      END $body$`);
    await runner.query(`DROP TRIGGER "TR_ssd_finalization_operation" ON ssd_finalization_operations`);
    await runner.query(`CREATE TRIGGER "TR_ssd_finalization_operation" BEFORE INSERT OR DELETE ON ssd_finalization_operations
      FOR EACH ROW EXECUTE FUNCTION guard_ssd_finalization_operation()`);
    await runner.query(`CREATE TRIGGER "TR_ssd_finalization_update" BEFORE UPDATE ON ssd_finalization_operations
      FOR EACH ROW WHEN (NOT (${cancellation})) EXECUTE FUNCTION guard_ssd_finalization_operation()`);
    await runner.query(`CREATE TRIGGER "TR_ssd_cancellation" BEFORE UPDATE ON ssd_finalization_operations
      FOR EACH ROW WHEN (${cancellation}) EXECUTE FUNCTION guard_ssd_cancellation()`);

    // The existing deferred cleanup constraint already verifies upload_chunks.
    await runner.query(`CREATE FUNCTION check_ssd_cancellation() RETURNS trigger LANGUAGE plpgsql AS $body$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM upload_sessions WHERE id=NEW."sessionId" AND status='aborted'
            AND "uploadId"=NEW."uploadId" AND "userId"=NEW."userId"
            AND origin='public' AND "workspaceId"='${SSD_UPLOAD_WORKSPACE_ID}'
        ) OR EXISTS (
          SELECT 1 FROM files WHERE "userId"=NEW."userId" AND "uploadId"=NEW."uploadId"
        ) THEN RAISE EXCEPTION 'Incomplete SSD cancellation'; END IF;
        RETURN NEW;
      END $body$`);
    await runner.query(`CREATE CONSTRAINT TRIGGER "TR_ssd_cancellation_complete" AFTER UPDATE ON ssd_finalization_operations
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.state='cancelled')
      EXECUTE FUNCTION check_ssd_cancellation()`);
  }

  async down(runner: QueryRunner): Promise<void> {
    await this.lock(runner);
    if ((await runner.query(`SELECT 1 FROM ssd_finalization_operations WHERE state IN ('cancelling','cancelled') LIMIT 1`)).length)
      throw new Error("Retained SSD cancellations prevent rollback");
    await runner.query(`DROP TRIGGER "TR_ssd_cancellation_complete" ON ssd_finalization_operations`);
    await runner.query(`DROP TRIGGER "TR_ssd_cancellation" ON ssd_finalization_operations`);
    await runner.query(`DROP TRIGGER "TR_ssd_finalization_update" ON ssd_finalization_operations`);
    await runner.query(`DROP TRIGGER "TR_ssd_finalization_operation" ON ssd_finalization_operations`);
    await runner.query(`DROP TRIGGER "TR_ssd_file_assignment" ON files`);
    await runner.query(`DROP FUNCTION check_ssd_cancellation(), guard_ssd_cancellation(), guard_ssd_file_assignment()`);
    await runner.query(`ALTER TABLE ssd_finalization_operations
      DROP CONSTRAINT ssd_finalization_operations_state_check,
      DROP CONSTRAINT "CHK_ssd_cleanup_state",
      DROP CONSTRAINT "CHK_ssd_cancellation_size",
      DROP COLUMN "cancellationBytes",
      DROP COLUMN "cancellationTransaction",
      ADD CONSTRAINT ssd_finalization_operations_state_check CHECK (state IN (${activeStates},'committed')),
      ADD CONSTRAINT "CHK_ssd_cleanup_state" CHECK ("cleanupState" IN ('pending','cleaned') AND ("cleanupState"<>'cleaned' OR state='committed'))`);
    await runner.query(`CREATE TRIGGER "TR_ssd_finalization_operation" BEFORE INSERT OR UPDATE OR DELETE
      ON ssd_finalization_operations FOR EACH ROW EXECUTE FUNCTION guard_ssd_finalization_operation()`);
  }
}
