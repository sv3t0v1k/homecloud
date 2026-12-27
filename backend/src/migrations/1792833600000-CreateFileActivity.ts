import { MigrationInterface, QueryRunner } from "typeorm";

/** Только ссылки на объекты и категории операций; не снимки имён или путей. */
export class CreateFileActivity1792833600000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE file_activity (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        event_key uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
        user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        file_id integer NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        kind varchar(16) NOT NULL CHECK (kind IN ('upload','public-upload','move','share-create','share-revoke','replace','restore')),
        operation_key varchar(100) CHECK (operation_key IS NULL OR operation_key ~ '^[a-z0-9:-]+$'),
        happened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        UNIQUE (user_id,file_id,kind,operation_key)
      );
      CREATE INDEX file_activity_owner_order ON file_activity(user_id,happened_at DESC,id DESC);
      CREATE INDEX file_activity_expiry ON file_activity(happened_at,id);
      CREATE INDEX file_activity_file ON file_activity(file_id);
      CREATE TABLE recent_files (
        user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        file_id integer NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY(user_id,file_id)
      );
      CREATE INDEX recent_files_owner_order ON recent_files(user_id,opened_at DESC,file_id DESC);
      CREATE INDEX recent_files_expiry ON recent_files(opened_at);
      CREATE INDEX recent_files_file ON recent_files(file_id);
    `);
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      "DROP TABLE recent_files; DROP TABLE file_activity",
    );
  }
}
