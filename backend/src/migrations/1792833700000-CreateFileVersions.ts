import { MigrationInterface, QueryRunner } from "typeorm";

/** Internal schema only; lifecycle and access are enabled by the application separately. */
export class CreateFileVersions1792833700000 implements MigrationInterface {
  name = "CreateFileVersions1792833700000";

  async up(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error("File versions require transaction");
    await runner.query(`ALTER TABLE users ADD COLUMN "fileVersionLimit" integer NOT NULL DEFAULT 3
      CONSTRAINT "CHK_users_file_version_limit" CHECK ("fileVersionLimit" BETWEEN 1 AND 100)`);
    await runner.query(`CREATE TABLE file_versions (
      id uuid PRIMARY KEY,
      "fileId" integer NOT NULL REFERENCES files(id) ON DELETE RESTRICT,
      "storageLocationId" uuid NOT NULL REFERENCES storage_locations(id) ON DELETE RESTRICT,
      "relativeObjectKey" text NOT NULL,
      "storagePath" varchar(500) NOT NULL,
      size bigint NOT NULL CHECK (size BETWEEN 0 AND 9007199254740991),
      "mimeType" varchar(100),
      checksum text,
      "contentGeneration" uuid,
      "contentSha256" varchar(64),
      "contentSize" bigint,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "UQ_file_versions_placement" UNIQUE ("storageLocationId","relativeObjectKey"),
      CONSTRAINT "CHK_file_versions_key" CHECK (
        "relativeObjectKey" <> '' AND "relativeObjectKey" !~ '(^/|//|/$|(^|/)\\.\\.?(/|$))'
        AND right("storagePath",char_length("relativeObjectKey")+1)='/'||"relativeObjectKey"
        AND left("storagePath",1)='/'),
      CONSTRAINT "CHK_file_versions_identity" CHECK (
        ("contentSha256" IS NULL AND "contentSize" IS NULL) OR
        ("contentSha256" IS NOT NULL AND "contentSha256" ~ '^[0-9a-f]{64}$'
          AND "contentSize" IS NOT NULL AND "contentSize"=size AND "contentGeneration" IS NOT NULL))
    )`);
    await runner.query(`CREATE INDEX "IDX_file_versions_file_order" ON file_versions("fileId","createdAt" DESC,id)`);
    await runner.query(`CREATE FUNCTION reject_file_version_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'File version is immutable'; END $$`);
    await runner.query(`CREATE TRIGGER file_versions_immutable BEFORE UPDATE ON file_versions
      FOR EACH ROW EXECUTE FUNCTION reject_file_version_update()`);
    await runner.query(`ALTER TABLE files ADD CONSTRAINT "UQ_files_version_owner" UNIQUE(id,"userId")`);
    await runner.query(`CREATE TABLE file_version_operations (
      id uuid PRIMARY KEY,
      "userId" integer NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      "fileId" integer,
      kind varchar(7) NOT NULL CHECK (kind IN ('replace','restore','delete')),
      "requestDigest" varchar(64) NOT NULL CHECK ("requestDigest" ~ '^[0-9a-f]{64}$'),
      "expectedGeneration" uuid NOT NULL,
      "sourceVersionId" uuid,
      "sessionId" integer UNIQUE REFERENCES upload_sessions(id) ON DELETE SET NULL,
      state varchar(9) NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','committed','cancelled')),
      "resultGeneration" uuid,
      "cancelRequested" boolean NOT NULL DEFAULT false,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "FK_file_version_operation_owner" FOREIGN KEY ("fileId","userId") REFERENCES files(id,"userId") ON DELETE SET NULL ("fileId"),
      CONSTRAINT "CHK_file_version_operation_target" CHECK (state<>'reserved' OR "fileId" IS NOT NULL),
      CONSTRAINT "CHK_file_version_operation_result" CHECK ((state='committed')=("resultGeneration" IS NOT NULL) AND (state<>'committed' OR NOT "cancelRequested")),
      CONSTRAINT "CHK_file_version_operation_source" CHECK ((kind<>'replace')=("sourceVersionId" IS NOT NULL)),
      CONSTRAINT "CHK_file_version_operation_session" CHECK (kind='replace' OR "sessionId" IS NULL)
    )`);
    await runner.query(`CREATE FUNCTION guard_file_version_operation_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.state='reserved' AND NEW.state='reserved' AND OLD.kind='replace' AND NOT OLD."cancelRequested" AND NEW."cancelRequested"
          AND (to_jsonb(OLD)-ARRAY['cancelRequested','updatedAt']) IS NOT DISTINCT FROM
             (to_jsonb(NEW)-ARRAY['cancelRequested','updatedAt']) THEN RETURN NEW; END IF;
        IF OLD.state='reserved' AND NEW.state IN ('committed','cancelled')
          AND (to_jsonb(OLD)-ARRAY['state','resultGeneration','updatedAt']) IS NOT DISTINCT FROM
             (to_jsonb(NEW)-ARRAY['state','resultGeneration','updatedAt']) THEN RETURN NEW; END IF;
        IF OLD.state IN ('committed','cancelled') AND OLD."fileId" IS NOT NULL AND NEW."fileId" IS NULL
          AND (to_jsonb(OLD)-'fileId') IS NOT DISTINCT FROM (to_jsonb(NEW)-'fileId') THEN RETURN NEW; END IF;
        IF OLD.state IN ('committed','cancelled') AND OLD."sessionId" IS NOT NULL AND NEW."sessionId" IS NULL
          AND (to_jsonb(OLD)-'sessionId') IS NOT DISTINCT FROM (to_jsonb(NEW)-'sessionId') THEN RETURN NEW; END IF;
        RAISE EXCEPTION 'Immutable file version operation';
      END $$`);
    await runner.query(`CREATE TRIGGER file_version_operation_immutable BEFORE UPDATE ON file_version_operations
      FOR EACH ROW EXECUTE FUNCTION guard_file_version_operation_update()`);
    await runner.query(`CREATE UNIQUE INDEX "UQ_file_version_operation_active" ON file_version_operations("fileId") WHERE state='reserved'`);
    await runner.query(`CREATE INDEX "IDX_file_version_operation_user" ON file_version_operations("userId",id)`);
    await runner.query(`CREATE TABLE file_version_cleanup (
      id uuid PRIMARY KEY,
      "userId" integer NOT NULL CHECK ("userId">0),
      "storageLocationId" uuid NOT NULL REFERENCES storage_locations(id) ON DELETE RESTRICT,
      "relativeObjectKey" text NOT NULL,
      "storagePath" varchar(500) NOT NULL,
      size bigint NOT NULL CHECK (size BETWEEN 0 AND 9007199254740991),
      "quotaHeld" boolean NOT NULL,
      "contentSha256" varchar(64) NOT NULL CHECK ("contentSha256" ~ '^[0-9a-f]{64}$'),
      "artifactDevice" text,
      "artifactInode" text,
      CONSTRAINT "CHK_file_version_cleanup_identity" CHECK (("artifactDevice" IS NULL AND "artifactInode" IS NULL) OR
        ("artifactDevice" IS NOT NULL AND "artifactInode" IS NOT NULL AND "artifactDevice" ~ '^(0|[1-9][0-9]*)$' AND "artifactInode" ~ '^(0|[1-9][0-9]*)$')),
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "UQ_file_version_cleanup_placement" UNIQUE ("storageLocationId","relativeObjectKey"),
      CONSTRAINT "CHK_file_version_cleanup_key" CHECK (
        "relativeObjectKey" <> '' AND "relativeObjectKey" !~ '(^/|//|/$|(^|/)\\.\\.?(/|$))'
        AND right("storagePath",char_length("relativeObjectKey")+1)='/'||"relativeObjectKey"
        AND left("storagePath",1)='/')
    )`);
    await runner.query(`CREATE INDEX "IDX_file_version_cleanup_order" ON file_version_cleanup("createdAt",id)`);
    await runner.query(`CREATE INDEX "IDX_file_version_cleanup_owner" ON file_version_cleanup("userId")`);
    await runner.query(`CREATE FUNCTION guard_file_version_cleanup_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD."artifactDevice" IS NULL AND OLD."artifactInode" IS NULL AND NEW."artifactDevice" IS NOT NULL AND NEW."artifactInode" IS NOT NULL
          AND (to_jsonb(OLD)-ARRAY['artifactDevice','artifactInode']) IS NOT DISTINCT FROM (to_jsonb(NEW)-ARRAY['artifactDevice','artifactInode']) THEN RETURN NEW; END IF;
        IF OLD."quotaHeld" AND NOT NEW."quotaHeld" AND (to_jsonb(OLD)-'quotaHeld') IS NOT DISTINCT FROM (to_jsonb(NEW)-'quotaHeld') THEN RETURN NEW; END IF;
        IF OLD IS NOT DISTINCT FROM NEW THEN RETURN NEW; END IF;
        RAISE EXCEPTION 'Immutable file version cleanup';
      END $$`);
    await runner.query(`CREATE TRIGGER file_version_cleanup_immutable BEFORE UPDATE ON file_version_cleanup FOR EACH ROW EXECUTE FUNCTION guard_file_version_cleanup_update()`);
    // The logical object may change ownership between tables in one transaction.
    // All placement writers take the same key lock; a deferred check rejects a
    // committed alias, including a queued cleanup pointing at a live object.
    await runner.query(`CREATE FUNCTION lock_file_version_placement() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."storageLocationId" IS NULL OR NEW."relativeObjectKey" IS NULL THEN RETURN NEW; END IF;
        IF TG_OP='UPDATE' AND (OLD."storageLocationId",OLD."relativeObjectKey") IS NOT DISTINCT FROM
          (NEW."storageLocationId",NEW."relativeObjectKey") THEN RETURN NEW; END IF;
        PERFORM pg_advisory_xact_lock(hashtextextended(NEW."storageLocationId"::text||'/'||NEW."relativeObjectKey",3700000));
        RETURN NEW;
      END $$`);
    await runner.query(`CREATE FUNCTION check_file_version_placement() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE live boolean; historical boolean; cleanup boolean;
      BEGIN
        IF NEW."storageLocationId" IS NULL OR NEW."relativeObjectKey" IS NULL THEN RETURN NULL; END IF;
        IF TG_OP='UPDATE' AND (OLD."storageLocationId",OLD."relativeObjectKey") IS NOT DISTINCT FROM
          (NEW."storageLocationId",NEW."relativeObjectKey") THEN RETURN NULL; END IF;
        SELECT EXISTS(SELECT 1 FROM files WHERE "storageLocationId"=NEW."storageLocationId" AND "relativeObjectKey"=NEW."relativeObjectKey"),
          EXISTS(SELECT 1 FROM file_versions WHERE "storageLocationId"=NEW."storageLocationId" AND "relativeObjectKey"=NEW."relativeObjectKey"),
          EXISTS(SELECT 1 FROM file_version_cleanup WHERE "storageLocationId"=NEW."storageLocationId" AND "relativeObjectKey"=NEW."relativeObjectKey")
          INTO live,historical,cleanup;
        IF (live AND historical) OR (live AND cleanup) OR (historical AND cleanup) THEN
          RAISE EXCEPTION 'File version placement alias'; END IF;
        RETURN NULL;
      END $$`);
    for (const table of ["files", "file_versions", "file_version_cleanup"]) {
      await runner.query(`CREATE TRIGGER file_version_placement_lock BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION lock_file_version_placement()`);
      await runner.query(`CREATE CONSTRAINT TRIGGER file_version_placement_disjoint AFTER INSERT OR UPDATE ON ${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_file_version_placement()`);
    }
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error("File versions require transaction");
    const [row] = await runner.query(`SELECT EXISTS(SELECT 1 FROM file_versions)
      OR EXISTS(SELECT 1 FROM file_version_operations) OR EXISTS(SELECT 1 FROM file_version_cleanup)
      OR EXISTS(SELECT 1 FROM users WHERE "fileVersionLimit"<>3) AS occupied`);
    if (row.occupied !== false) throw new Error("Cannot revert nonempty file version state");
    await runner.query(`DROP TRIGGER file_version_placement_disjoint ON files`);
    await runner.query(`DROP TRIGGER file_version_placement_lock ON files`);
    await runner.query(`DROP TABLE file_version_cleanup, file_version_operations, file_versions`);
    await runner.query(`DROP FUNCTION reject_file_version_update(), guard_file_version_operation_update(), guard_file_version_cleanup_update(), lock_file_version_placement(), check_file_version_placement()`);
    await runner.query(`ALTER TABLE files DROP CONSTRAINT "UQ_files_version_owner"`);
    await runner.query(`ALTER TABLE users DROP COLUMN "fileVersionLimit"`);
  }
}
