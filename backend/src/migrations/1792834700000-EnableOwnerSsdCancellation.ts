import { MigrationInterface, QueryRunner } from "typeorm";

// Exact prior guards from EnableSsdVersionPublication. The old migration is
// immutable; this append-only migration admits only an exact owner journal with
// a durable cancellation request. The public/version predicates stay unchanged.
const cancellationBody = `
      DECLARE eligible boolean;
      BEGIN
        IF OLD."fileId" IS NOT NULL OR OLD."cleanupState"<>'pending'
          OR (to_jsonb(NEW)-ARRAY['state','cleanupState','updatedAt','cancellationBytes']) IS DISTINCT FROM
             (to_jsonb(OLD)-ARRAY['state','cleanupState','updatedAt','cancellationBytes'])
          THEN RAISE EXCEPTION 'Invalid SSD cancellation mutation'; END IF;

        SELECT s."expiresAt"<=clock_timestamp() OR NOT l."isActive" OR l."expiresAt"<=clock_timestamp()
          INTO eligible
          FROM upload_sessions s JOIN share_links l ON l.id=s."shareLinkId" AND l."userId"=s."userId"
          WHERE s.id=OLD."sessionId" AND s.origin='public' AND s."workspaceId"='99ca4521-b94d-4d54-94a8-7c207af52202'
            AND s.status IN ('pending','uploading') AND s."userId"=OLD."userId" AND s."uploadId"=OLD."uploadId"
            AND s."expectedSha256"=OLD."expectedSha256" AND s."tempPath"=OLD.binding->>'sourcePath'
            AND s."workspaceId"::text=OLD.binding->>'sourceWorkspaceId'
            AND OLD.binding->>'targetStorageId'='f2f5c4b0-8d57-4c49-9f8c-0d095b344601'
            AND OLD.binding->>'relativeObjectKey'=OLD."userId"::text || '/' || OLD.id::text || '.ssd-finalized'
            AND OLD.binding->>'storagePath'=(OLD.binding->>'targetRoot') || '/' || (OLD.binding->>'relativeObjectKey')
            AND OLD.binding->>'temporaryPath'=(OLD.binding->>'targetRoot') || '/' || OLD."userId"::text || '/.' || OLD.id::text || '.assembling'
          FOR UPDATE OF s,l;
        IF NOT FOUND OR EXISTS (
          SELECT 1 FROM files f WHERE (f."userId"=OLD."userId" AND f."uploadId"=OLD."uploadId")
            OR f."storagePath" IN (OLD.binding->>'storagePath',OLD.binding->>'temporaryPath')
            OR f."relativeObjectKey" IN (OLD.binding->>'relativeObjectKey',OLD."userId"::text || '/.' || OLD.id::text || '.assembling')
        ) THEN RAISE EXCEPTION 'SSD cancellation requires an uncommitted public session'; END IF;

        IF OLD.state IN ('assembling','verified','publishing','published') AND NEW.state='cancelling' AND NEW."cleanupState"='pending'
          AND (OLD.state='assembling' OR NEW."cancellationBytes"=OLD."totalSize")
          AND eligible IS TRUE THEN
          NEW."cancellationTransaction" := pg_current_xact_id();
          RETURN NEW;
        END IF;
        IF OLD.state='cancelling' AND NEW.state='cancelled' AND NEW."cleanupState"='cleaned'
          AND OLD."cancellationBytes" IS NOT DISTINCT FROM NEW."cancellationBytes"
          AND OLD."cancellationTransaction"<>pg_current_xact_id() THEN RETURN NEW; END IF;
        RAISE EXCEPTION 'Invalid SSD cancellation transition';
      END `;
const cancellationCheckBody = `
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM upload_sessions WHERE id=NEW."sessionId" AND status='aborted'
            AND "uploadId"=NEW."uploadId" AND "userId"=NEW."userId"
            AND origin='public' AND "workspaceId"='99ca4521-b94d-4d54-94a8-7c207af52202'
        ) OR EXISTS (
          SELECT 1 FROM files WHERE "userId"=NEW."userId" AND "uploadId"=NEW."uploadId"
        ) THEN RAISE EXCEPTION 'Incomplete SSD cancellation'; END IF;
        RETURN NEW;
      END `;
const cancellationVersionBody = cancellationBody.replace('FOR UPDATE OF s,l;\n        IF NOT FOUND OR EXISTS (', `FOR UPDATE OF s,l;
        IF NOT FOUND THEN
          SELECT v."cancelRequested" OR s."expiresAt"<=clock_timestamp() OR NOT u."isActive"
          INTO eligible FROM upload_sessions s JOIN file_version_operations v ON v."sessionId"=s.id
            JOIN users u ON u.id=s."userId"
          WHERE s.id=OLD."sessionId" AND s.origin='owner' AND s."workspaceId"='99ca4521-b94d-4d54-94a8-7c207af52202'
            AND v.kind='replace' AND v.state='reserved' AND v."userId"=s."userId"
            AND s.status IN ('pending','uploading') AND s."userId"=OLD."userId" AND s."uploadId"=OLD."uploadId"
            AND s."expectedSha256"=OLD."expectedSha256" AND s."tempPath"=OLD.binding->>'sourcePath'
            AND s."workspaceId"::text=OLD.binding->>'sourceWorkspaceId'
            AND OLD.binding->>'targetStorageId'='f2f5c4b0-8d57-4c49-9f8c-0d095b344601'
            AND OLD.binding->>'relativeObjectKey'=OLD."userId"::text || '/' || OLD.id::text || '.ssd-finalized'
            AND OLD.binding->>'storagePath'=(OLD.binding->>'targetRoot') || '/' || (OLD.binding->>'relativeObjectKey')
            AND OLD.binding->>'temporaryPath'=(OLD.binding->>'targetRoot') || '/' || OLD."userId"::text || '/.' || OLD.id::text || '.assembling'
          FOR UPDATE OF s,v,u;
        END IF;
        IF NOT FOUND OR EXISTS (`).replace(") THEN RAISE EXCEPTION 'SSD cancellation requires an uncommitted public session';", `) OR EXISTS(SELECT 1 FROM file_versions h WHERE h."storageLocationId"::text=OLD.binding->>'targetStorageId' AND h."relativeObjectKey" IN (OLD.binding->>'relativeObjectKey',OLD."userId"::text || '/.' || OLD.id::text || '.assembling'))
          OR EXISTS(SELECT 1 FROM file_version_cleanup c WHERE c."storageLocationId"::text=OLD.binding->>'targetStorageId' AND c."relativeObjectKey" IN (OLD.binding->>'relativeObjectKey',OLD."userId"::text || '/.' || OLD.id::text || '.assembling'))
          THEN RAISE EXCEPTION 'SSD cancellation requires an uncommitted public or exact owner version session';`);
const cancellationCheckVersionBody = cancellationCheckBody.replace("AND origin='public' AND", `AND (origin='public' OR (origin='owner' AND EXISTS(SELECT 1 FROM file_version_operations v WHERE v."sessionId"=NEW."sessionId" AND v."userId"=NEW."userId" AND v.kind='replace' AND v.state='cancelled'))) AND`);


const ordinaryOwnerGuard = `FOR UPDATE OF s,v,u;
        IF NOT FOUND THEN
          SELECT true INTO eligible FROM upload_sessions s
            JOIN ssd_owner_cancellation_requests c ON c."operationId"=OLD.id
              AND c."sessionId"=s.id AND c."userId"=s."userId"
          WHERE s.id=OLD."sessionId" AND s.origin='owner' AND s."workspaceId"='99ca4521-b94d-4d54-94a8-7c207af52202'
            AND NOT EXISTS (SELECT 1 FROM file_version_operations v WHERE v."sessionId"=s.id)
            AND s.status IN ('pending','uploading') AND s."userId"=OLD."userId" AND s."uploadId"=OLD."uploadId"
            AND s."expectedSha256"=OLD."expectedSha256" AND s."tempPath"=OLD.binding->>'sourcePath'
            AND s."workspaceId"::text=OLD.binding->>'sourceWorkspaceId'
            AND OLD.binding->>'targetStorageId'='f2f5c4b0-8d57-4c49-9f8c-0d095b344601'
            AND OLD.binding->>'relativeObjectKey'=OLD."userId"::text || '/' || OLD.id::text || '.ssd-finalized'
            AND OLD.binding->>'storagePath'=(OLD.binding->>'targetRoot') || '/' || (OLD.binding->>'relativeObjectKey')
            AND OLD.binding->>'temporaryPath'=(OLD.binding->>'targetRoot') || '/' || OLD."userId"::text || '/.' || OLD.id::text || '.assembling'
          FOR UPDATE OF s,c;
        END IF;
        IF NOT FOUND OR EXISTS (`;
const cancellationOwnerBody = cancellationVersionBody.replace(
  'FOR UPDATE OF s,v,u;\n        END IF;\n        IF NOT FOUND OR EXISTS (',
  ordinaryOwnerGuard.replace('FOR UPDATE OF s,v,u;','FOR UPDATE OF s,v,u;\n        END IF;'),
);
const cancellationCheckOwnerBody = cancellationCheckVersionBody.replace(
  "AND (origin='public' OR (origin='owner' AND EXISTS(SELECT 1 FROM file_version_operations v WHERE v.\"sessionId\"=NEW.\"sessionId\" AND v.\"userId\"=NEW.\"userId\" AND v.kind='replace' AND v.state='cancelled'))) AND",
  `AND (origin='public' OR (origin='owner' AND (
    EXISTS(SELECT 1 FROM file_version_operations v WHERE v."sessionId"=NEW."sessionId" AND v."userId"=NEW."userId" AND v.kind='replace' AND v.state='cancelled')
    OR EXISTS(SELECT 1 FROM ssd_owner_cancellation_requests c WHERE c."operationId"=NEW.id AND c."sessionId"=NEW."sessionId" AND c."userId"=NEW."userId"
      AND NOT EXISTS (SELECT 1 FROM file_version_operations v WHERE v."sessionId"=NEW."sessionId"))
  ))) AND`,
);

export class EnableOwnerSsdCancellation1792834700000 implements MigrationInterface {
  name = "EnableOwnerSsdCancellation1792834700000";
  private async replace(runner: QueryRunner, up: boolean) {
    if (!runner.isTransactionActive) throw new Error("Owner SSD cancellation requires transaction");
    await runner.query(`LOCK TABLE upload_sessions, ssd_finalization_operations IN ACCESS EXCLUSIVE MODE`);
    for (const [name, oldBody, newBody] of [
      ["guard_ssd_cancellation", cancellationVersionBody, cancellationOwnerBody],
      ["check_ssd_cancellation", cancellationCheckVersionBody, cancellationCheckOwnerBody],
    ] as const) {
      const [row] = await runner.query(`SELECT p.prosrc AS body FROM pg_proc p WHERE p.pronamespace=current_schema()::regnamespace
        AND p.proname=$1 AND p.pronargs=0 AND p.prorettype='trigger'::regtype AND NOT p.prosecdef AND p.proconfig IS NULL`, [name]);
      if(oldBody===newBody || row?.body !== (up ? oldBody : newBody)) throw new Error("Unexpected SSD cancellation guard identity");
      await runner.query(`CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $hc_owner_cancel$${up?newBody:oldBody}$hc_owner_cancel$`);
    }
  }

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`CREATE TABLE ssd_owner_cancellation_requests (
      "operationId" uuid PRIMARY KEY REFERENCES ssd_finalization_operations(id),
      "sessionId" integer NOT NULL,
      "userId" integer NOT NULL
    )`);
    await this.replace(runner, true);
    await runner.query(`CREATE FUNCTION guard_ssd_owner_cancel_request() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'Owner SSD cancellation request is immutable'; END IF;
        IF NOT EXISTS (
          SELECT 1 FROM ssd_finalization_operations j JOIN upload_sessions s ON s.id=j."sessionId"
          WHERE j.id=NEW."operationId" AND j."sessionId"=NEW."sessionId" AND j."userId"=NEW."userId"
            AND j.state IN ('assembling','verified','publishing','published','cancelling') AND j."cleanupState"='pending'
            AND j."fileId" IS NULL AND s."userId"=j."userId" AND s."uploadId"=j."uploadId"
            AND s.origin='owner' AND s."workspaceId"='99ca4521-b94d-4d54-94a8-7c207af52202'
            AND s.status IN ('pending','uploading') AND s."expectedSha256"=j."expectedSha256"
            AND s."tempPath"=j.binding->>'sourcePath'
            AND NOT EXISTS (SELECT 1 FROM file_version_operations v WHERE v."sessionId"=s.id)
            AND NOT EXISTS (SELECT 1 FROM files f WHERE f."userId"=j."userId" AND f."uploadId"=j."uploadId")
          FOR UPDATE OF j,s
        ) THEN RAISE EXCEPTION 'Owner SSD cancellation requires exact pending ordinary operation'; END IF;
        RETURN NEW;
      END $$`);
    await runner.query(`CREATE TRIGGER hc_ssd_owner_cancel_request BEFORE INSERT OR UPDATE OR DELETE
      ON ssd_owner_cancellation_requests FOR EACH ROW EXECUTE FUNCTION guard_ssd_owner_cancel_request()`);
    await runner.query(`CREATE FUNCTION guard_ssd_owner_cancel_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS(SELECT 1 FROM ssd_owner_cancellation_requests WHERE "operationId"=NEW.id)
          THEN RAISE EXCEPTION 'Upload cancellation requested'; END IF;
        RETURN NEW;
      END $$`);
    await runner.query(`CREATE TRIGGER hc_ssd_owner_cancel_commit BEFORE UPDATE ON ssd_finalization_operations
      FOR EACH ROW WHEN (NEW.state='committed' AND OLD.state<>'committed') EXECUTE FUNCTION guard_ssd_owner_cancel_commit()`);
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`LOCK TABLE ssd_owner_cancellation_requests IN ACCESS EXCLUSIVE MODE`);
    if ((await runner.query(`SELECT 1 FROM ssd_owner_cancellation_requests LIMIT 1`)).length)
      throw new Error("Owner SSD cancellation receipts prevent rollback");
    await this.replace(runner,false);
    await runner.query(`DROP TRIGGER hc_ssd_owner_cancel_commit ON ssd_finalization_operations;
      DROP TRIGGER hc_ssd_owner_cancel_request ON ssd_owner_cancellation_requests;
      DROP FUNCTION guard_ssd_owner_cancel_commit(), guard_ssd_owner_cancel_request();
      DROP TABLE ssd_owner_cancellation_requests`);
  }
}
