import { MigrationInterface, QueryRunner } from "typeorm";

export class PreviewContentIdentity1792831800000 implements MigrationInterface {
  name = "PreviewContentIdentity1792831800000";

  async up(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error("Preview identity requires transaction");
    // Nullable legacy: обновление не хэширует файлы и не доверяет старому checksum.
    await runner.query(`ALTER TABLE files
      ADD COLUMN "contentGeneration" uuid,
      ADD COLUMN "contentSha256" varchar(64),
      ADD COLUMN "contentSize" bigint,
      ADD COLUMN "previewBinding" text`);
    await runner.query(`ALTER TABLE users ADD COLUMN "previewVisibilityVersion" bigint NOT NULL DEFAULT 0`);
    await runner.query(`CREATE FUNCTION preview_file_generation() RETURNS trigger LANGUAGE plpgsql AS $$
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
      END $$`);
    await runner.query(`CREATE TRIGGER preview_file_generation BEFORE UPDATE ON files
      FOR EACH ROW EXECUTE FUNCTION preview_file_generation()`);
    // Отзыв включён в ту же транзакцию, что и изменение объекта/предка.
    await runner.query(`CREATE FUNCTION preview_object_visibility() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE users SET "previewVisibilityVersion"="previewVisibilityVersion"+1 WHERE id=OLD."userId";
        IF TG_OP='UPDATE' AND NEW."userId" IS DISTINCT FROM OLD."userId" THEN
          UPDATE users SET "previewVisibilityVersion"="previewVisibilityVersion"+1 WHERE id=NEW."userId";
        END IF;
        RETURN NULL;
      END $$`);
    for (const table of ["files", "folders"]) {
      await runner.query(`CREATE TRIGGER preview_${table}_visibility_update
        AFTER UPDATE ON ${table} FOR EACH ROW
        WHEN ((OLD."userId",OLD."parentId",OLD."isDeleted") IS DISTINCT FROM
              (NEW."userId",NEW."parentId",NEW."isDeleted")) EXECUTE FUNCTION preview_object_visibility()`);
      await runner.query(`CREATE TRIGGER preview_${table}_visibility_delete AFTER DELETE ON ${table}
        FOR EACH ROW EXECUTE FUNCTION preview_object_visibility()`);
    }
    await runner.query(`CREATE FUNCTION preview_user_visibility() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD."isActive" IS DISTINCT FROM NEW."isActive" THEN
          NEW."previewVisibilityVersion" := OLD."previewVisibilityVersion"+1;
        END IF;
        RETURN NEW;
      END $$`);
    await runner.query(`CREATE TRIGGER preview_user_visibility BEFORE UPDATE ON users
      FOR EACH ROW EXECUTE FUNCTION preview_user_visibility()`);
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive) throw new Error("Preview identity requires transaction");
    for (const table of ["files", "folders"]) {
      await runner.query(`DROP TRIGGER preview_${table}_visibility_delete ON ${table}`);
      await runner.query(`DROP TRIGGER preview_${table}_visibility_update ON ${table}`);
    }
    await runner.query(`DROP TRIGGER preview_file_generation ON files`);
    await runner.query(`DROP TRIGGER preview_user_visibility ON users`);
    await runner.query(`DROP FUNCTION preview_file_generation(), preview_object_visibility(), preview_user_visibility()`);
    await runner.query(`ALTER TABLE users DROP COLUMN "previewVisibilityVersion"`);
    await runner.query(`ALTER TABLE files DROP COLUMN "contentGeneration", DROP COLUMN "contentSha256",
      DROP COLUMN "contentSize", DROP COLUMN "previewBinding"`);
  }
}
