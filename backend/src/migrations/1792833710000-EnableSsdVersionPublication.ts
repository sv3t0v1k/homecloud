import { MigrationInterface, QueryRunner } from "typeorm";

// Exact historical bodies. Never persist or execute an arbitrary catalog function.
const reservedBody = `
      DECLARE op ssd_finalization_operations%ROWTYPE;
      BEGIN
        IF TG_OP <> 'INSERT' THEN
          PERFORM id FROM upload_sessions WHERE "uploadId"=OLD."uploadId" AND "userId"=OLD."userId" FOR UPDATE;
          IF EXISTS (SELECT 1 FROM ssd_finalization_operations WHERE "cleanupState"='pending' AND
            ("fileId"=OLD.id OR ("uploadId"=OLD."uploadId" AND "userId"=OLD."userId")))
            THEN RAISE EXCEPTION 'File upload reserved by finalization'; END IF;
        END IF;
        IF TG_OP='DELETE' THEN RETURN OLD; END IF;
        PERFORM id FROM upload_sessions WHERE "uploadId"=NEW."uploadId" AND "userId"=NEW."userId" FOR UPDATE;
        SELECT * INTO op FROM ssd_finalization_operations WHERE "cleanupState"='pending' AND
          ("fileId"=NEW.id OR ("uploadId"=NEW."uploadId" AND "userId"=NEW."userId"));
        IF NOT FOUND THEN RETURN NEW; END IF;
        IF TG_OP='INSERT' AND op.state='committed' AND NEW.id=op."fileId" AND NEW.name=op.filename AND NEW.size=op."totalSize" AND
          NEW."parentId" IS NOT DISTINCT FROM op."parentId" AND NOT NEW."isFolder" AND NOT NEW."isDeleted" AND
          NEW.checksum=op."expectedSha256" AND NEW."storageLocationId"::text=op.binding->>'targetStorageId' AND
          NEW."relativeObjectKey"=op.binding->>'relativeObjectKey' AND NEW."storagePath"=op.binding->>'storagePath' THEN RETURN NEW; END IF;
        RAISE EXCEPTION 'File upload reserved by finalization';
      END `;
const assignmentBody = `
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
      END `;
const previewBody = `
      BEGIN
        IF (OLD."storagePath", OLD."storageLocationId", OLD."relativeObjectKey", OLD.size, OLD.checksum)
          IS DISTINCT FROM
          (NEW."storagePath", NEW."storageLocationId", NEW."relativeObjectKey", NEW.size, NEW.checksum) THEN
          NEW."contentGeneration" := gen_random_uuid();
          NEW."contentSha256" := NULL;
          NEW."contentSize" := NULL;
          NEW."previewBinding" := NULL;
          UPDATE users SET "previewVisibilityVersion"="previewVisibilityVersion"+1 WHERE id=OLD."userId";
        END IF;
        RETURN NEW;
      END `;

const reservedVersionBody = reservedBody.replace(
  'BEGIN\n        IF TG_OP',
  "BEGIN\n        IF TG_OP='UPDATE' AND exact_ssd_version_reassignment(OLD,NEW) THEN RETURN NEW; END IF;\n        IF TG_OP",
);
const assignmentVersionBody = assignmentBody.replace(
  "BEGIN\n        IF TG_OP='UPDATE'",
  "BEGIN\n        IF TG_OP='UPDATE' AND (exact_ssd_version_reassignment(OLD,NEW) OR exact_ssd_version_restore(OLD,NEW)) THEN RETURN NEW; END IF;\n        IF TG_OP='UPDATE'",
);
const previewVersionBody = previewBody.replace('BEGIN\n        IF', 'DECLARE replacement boolean;\n      BEGIN\n        IF').replace(
  'NEW."contentGeneration" := gen_random_uuid();\n          NEW."contentSha256" := NULL;\n          NEW."contentSize" := NULL;',
  'replacement := exact_ssd_version_reassignment(OLD,NEW);\n          NEW."contentGeneration" := gen_random_uuid();\n          NEW."contentSha256" := CASE WHEN replacement THEN NEW.checksum ELSE NULL END;\n          NEW."contentSize" := CASE WHEN replacement THEN NEW.size ELSE NULL END;',
);
const guards = [
  ["guard_ssd_reserved_file", reservedBody, reservedVersionBody],
  ["guard_ssd_file_assignment", assignmentBody, assignmentVersionBody],
  ["preview_file_generation", previewBody, previewVersionBody],
] as const;

export class EnableSsdVersionPublication1792833710000 implements MigrationInterface {
  name = "EnableSsdVersionPublication1792833710000";
  private async lockAndCheck(runner: QueryRunner, up: boolean) {
    if (!runner.isTransactionActive) throw new Error("Version publication requires transaction");
    await runner.query(`LOCK TABLE files, upload_sessions, ssd_finalization_operations, file_versions, file_version_operations IN ACCESS EXCLUSIVE MODE`);
    for (const [name,oldBody,newBody] of guards) {
      const [row]=await runner.query(`SELECT p.prosrc AS body FROM pg_proc p WHERE p.pronamespace=current_schema()::regnamespace
        AND p.proname=$1 AND p.pronargs=0 AND p.prorettype='trigger'::regtype AND NOT p.prosecdef AND p.proconfig IS NULL`,[name]);
      if (oldBody===newBody || row?.body !== (up ? oldBody : newBody)) throw new Error("Unexpected SSD version guard identity");
    }
  }
  private async install(runner: QueryRunner,up:boolean) {
    for (const [name,oldBody,newBody] of guards)
      await runner.query(`CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $hc_version_guard$${up?newBody:oldBody}$hc_version_guard$`);
  }
  async up(runner: QueryRunner): Promise<void> {
    await this.lockAndCheck(runner,true);
    if ((await runner.query(`SELECT 1 FROM ssd_finalization_operations WHERE "cleanupState"='pending' LIMIT 1`)).length)
      throw new Error("Unfinished SSD publication prevents version guard migration");
    await runner.query(`ALTER TABLE ssd_finalization_operations DROP CONSTRAINT "ssd_finalization_operations_fileId_key"`);
    await runner.query(`CREATE UNIQUE INDEX "UQ_ssd_finalization_pending_file" ON ssd_finalization_operations("fileId") WHERE "cleanupState"='pending' AND "fileId" IS NOT NULL`);
    // These predicates are not a generic bypass. Exact same logical owner/file,
    // frozen request/old generation, old immutable history and verified journal
    // must all agree. Every unexplained placement remains rejected.
    await runner.query(`CREATE FUNCTION exact_version_old_placement(old_file files) RETURNS boolean LANGUAGE sql STABLE AS $$
      SELECT EXISTS(SELECT 1 FROM file_versions v WHERE v."fileId"=old_file.id
        AND (v."storageLocationId",v."relativeObjectKey",v."storagePath",v.size,v."mimeType",v.checksum,v."contentGeneration",v."contentSha256",v."contentSize")
        IS NOT DISTINCT FROM (old_file."storageLocationId",old_file."relativeObjectKey",old_file."storagePath",old_file.size,old_file."mimeType",old_file.checksum,old_file."contentGeneration",old_file."contentSha256",old_file."contentSize")) $$`);
    await runner.query(`CREATE FUNCTION exact_version_same_target(old_file files,new_file files) RETURNS boolean LANGUAGE sql STABLE AS $$
      SELECT NOT old_file."isFolder" AND NOT old_file."isDeleted" AND
        (to_jsonb(old_file)-ARRAY['storageLocationId','relativeObjectKey','storagePath','size','mimeType','checksum','uploadId','updatedAt']) IS NOT DISTINCT FROM
        (to_jsonb(new_file)-ARRAY['storageLocationId','relativeObjectKey','storagePath','size','mimeType','checksum','uploadId','updatedAt']) $$`);
    await runner.query(`CREATE FUNCTION exact_ssd_version_reassignment(old_file files,new_file files) RETURNS boolean LANGUAGE sql STABLE AS $$
      SELECT exact_version_same_target(old_file,new_file) AND exact_version_old_placement(old_file) AND EXISTS(
        SELECT 1 FROM file_version_operations v JOIN ssd_finalization_operations j ON j."sessionId"=v."sessionId"
        WHERE v.kind='replace' AND v.state='reserved' AND v."fileId"=old_file.id AND v."userId"=old_file."userId"
          AND v."expectedGeneration"=old_file."contentGeneration" AND j."fileId"=new_file.id
          AND j."userId"=new_file."userId" AND j.state='committed' AND j."cleanupState"='pending'
          AND j."mimeTypeCheckpointed" AND j."uploadId"=new_file."uploadId"
          AND new_file.name=j.filename AND new_file."parentId" IS NOT DISTINCT FROM j."parentId"
          AND new_file.size=j."totalSize" AND new_file."mimeType"=j."mimeType" AND new_file.checksum=j."expectedSha256"
          AND new_file."storageLocationId"::text=j.binding->>'targetStorageId'
          AND new_file."relativeObjectKey"=j.binding->>'relativeObjectKey' AND new_file."storagePath"=j.binding->>'storagePath') $$`);
    await runner.query(`CREATE FUNCTION exact_version_history_restore(old_file files,new_file files) RETURNS boolean LANGUAGE sql STABLE AS $$
      SELECT exact_version_same_target(old_file,new_file) AND exact_version_old_placement(old_file) AND new_file."uploadId" IS NULL AND EXISTS(
        SELECT 1 FROM file_version_operations v JOIN file_versions h ON h.id=v."sourceVersionId" AND h."fileId"=v."fileId"
        WHERE v.kind='restore' AND v.state='reserved' AND v."fileId"=old_file.id AND v."userId"=old_file."userId"
          AND v."expectedGeneration"=old_file."contentGeneration" AND
          (h."storageLocationId",h."relativeObjectKey",h."storagePath",h.size,h."mimeType",h.checksum) IS NOT DISTINCT FROM
          (new_file."storageLocationId",new_file."relativeObjectKey",new_file."storagePath",new_file.size,new_file."mimeType",new_file.checksum)) $$`);
    await runner.query(`CREATE FUNCTION exact_ssd_version_restore(old_file files,new_file files) RETURNS boolean LANGUAGE sql STABLE AS $$
      SELECT exact_version_history_restore(old_file,new_file) AND EXISTS(
        SELECT 1 FROM ssd_finalization_operations j WHERE j."fileId"=old_file.id AND j."userId"=old_file."userId"
          AND j.state='committed' AND j."cleanupState"='cleaned' AND j."totalSize"=new_file.size AND j."expectedSha256"=new_file.checksum
          AND j.binding->>'targetStorageId'=new_file."storageLocationId"::text
          AND j.binding->>'relativeObjectKey'=new_file."relativeObjectKey" AND j.binding->>'storagePath'=new_file."storagePath") $$`);
    await this.install(runner,true);
    await runner.query(`CREATE FUNCTION guard_file_version_target_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NOT EXISTS(SELECT 1 FROM file_version_operations WHERE "fileId"=OLD.id AND state='reserved') THEN
          IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
        END IF;
        IF TG_OP='UPDATE' THEN
          IF (to_jsonb(OLD)-ARRAY['isStarred','updatedAt','previewBinding','contentSha256','contentSize']) IS NOT DISTINCT FROM
             (to_jsonb(NEW)-ARRAY['isStarred','updatedAt','previewBinding','contentSha256','contentSize']) THEN RETURN NEW; END IF;
          IF exact_ssd_version_reassignment(OLD,NEW) OR exact_version_history_restore(OLD,NEW) THEN RETURN NEW; END IF;
        END IF;
        RAISE EXCEPTION 'File version target reserved';
      END $$`);
    await runner.query(`CREATE TRIGGER "TR_00_file_version_target" BEFORE UPDATE OR DELETE ON files FOR EACH ROW EXECUTE FUNCTION guard_file_version_target_mutation()`);
    await runner.query(`CREATE FUNCTION guard_file_version_folder_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP='UPDATE' AND (OLD.name,OLD."parentId",OLD."userId",OLD."isDeleted") IS NOT DISTINCT FROM
          (NEW.name,NEW."parentId",NEW."userId",NEW."isDeleted") THEN RETURN NEW; END IF;
        IF EXISTS(WITH RECURSIVE descendants(id) AS (SELECT OLD.id UNION SELECT child.id FROM folders child JOIN descendants d ON child."parentId"=d.id WHERE child."userId"=OLD."userId")
          SELECT 1 FROM descendants d JOIN files f ON f."parentId"=d.id JOIN file_version_operations v ON v."fileId"=f.id WHERE v.state='reserved')
          THEN RAISE EXCEPTION 'File version ancestor reserved'; END IF;
        IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
      END $$`);
    await runner.query(`CREATE TRIGGER file_version_ancestor_reserved BEFORE UPDATE OR DELETE ON folders FOR EACH ROW EXECUTE FUNCTION guard_file_version_folder_mutation()`);
    await runner.query(`CREATE FUNCTION check_version_session_terminal() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.status='completed' AND EXISTS(SELECT 1 FROM file_version_operations v WHERE v."sessionId"=NEW.id AND NOT EXISTS(
          SELECT 1 FROM files f WHERE f.id=v."fileId" AND f."userId"=v."userId" AND f."uploadId"=NEW."uploadId"
            AND f."contentGeneration"=v."resultGeneration" AND v.state='committed')) THEN RAISE EXCEPTION 'Incomplete file version publication'; END IF;
        RETURN NULL;
      END $$`);
    await runner.query(`CREATE CONSTRAINT TRIGGER file_version_session_completed AFTER UPDATE ON upload_sessions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
      WHEN (NEW.status='completed' AND OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION check_version_session_terminal()`);
    await runner.query(`CREATE FUNCTION release_aborted_version_session() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE file_version_operations SET state='cancelled',"updatedAt"=now() WHERE "sessionId"=NEW.id AND state='reserved';
        RETURN NULL;
      END $$`);
    await runner.query(`CREATE TRIGGER file_version_session_aborted AFTER UPDATE ON upload_sessions FOR EACH ROW
      WHEN (NEW.status='aborted' AND OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION release_aborted_version_session()`);
  }
  async down(runner: QueryRunner): Promise<void> {
    await this.lockAndCheck(runner,false);
    const [row]=await runner.query(`SELECT EXISTS(SELECT 1 FROM file_versions) OR EXISTS(SELECT 1 FROM file_version_operations) OR EXISTS(SELECT 1 FROM file_version_cleanup)
      OR EXISTS(SELECT "fileId" FROM ssd_finalization_operations WHERE "fileId" IS NOT NULL GROUP BY "fileId" HAVING count(*)>1) AS occupied`);
    if (row.occupied!==false) throw new Error("Cannot revert nonempty file version state");
    await runner.query(`DROP TRIGGER "TR_00_file_version_target" ON files; DROP TRIGGER file_version_ancestor_reserved ON folders;
      DROP TRIGGER file_version_session_completed ON upload_sessions; DROP TRIGGER file_version_session_aborted ON upload_sessions`);
    await this.install(runner,false);
    await runner.query(`DROP FUNCTION guard_file_version_target_mutation(),guard_file_version_folder_mutation(),check_version_session_terminal(),release_aborted_version_session(),exact_ssd_version_restore(files,files),exact_version_history_restore(files,files),exact_ssd_version_reassignment(files,files),exact_version_same_target(files,files),exact_version_old_placement(files)`);
    await runner.query(`DROP INDEX "UQ_ssd_finalization_pending_file"; ALTER TABLE ssd_finalization_operations ADD CONSTRAINT "ssd_finalization_operations_fileId_key" UNIQUE("fileId")`);
  }
}
