import { MigrationInterface, QueryRunner } from "typeorm";

/** Закладки — ссылки на доступные объекты, не их копии и не источник авторизации. */
export class CreateUserFavorites1792833300000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE user_favorites (
      user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      target_key varchar(104) NOT NULL,
      file_id integer REFERENCES files(id) ON DELETE CASCADE,
      library_id uuid REFERENCES external_libraries(id) ON DELETE CASCADE,
      path_key bytea,
      external_identity text,
      CONSTRAINT user_favorites_pkey PRIMARY KEY (user_id,target_key),
      CONSTRAINT user_favorites_target CHECK (
        (file_id IS NOT NULL AND library_id IS NULL AND path_key IS NULL AND external_identity IS NULL
          AND target_key = 'f-' || file_id::text)
        OR (file_id IS NULL AND library_id IS NOT NULL AND path_key IS NOT NULL AND octet_length(path_key)=32
          AND external_identity IS NOT NULL AND length(external_identity) BETWEEN 1 AND 1024
          AND target_key = 'l-' || library_id::text || '-' || encode(path_key,'hex'))
      )
    )`);
    await queryRunner.query(
      "CREATE INDEX user_favorites_file ON user_favorites(file_id) WHERE file_id IS NOT NULL",
    );
    await queryRunner.query(
      "CREATE INDEX user_favorites_library ON user_favorites(library_id) WHERE library_id IS NOT NULL",
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // У старой версии нет способа показать эти предпочтения. Не стирать их молча.
    await queryRunner.query(
      "LOCK TABLE user_favorites IN ACCESS EXCLUSIVE MODE",
    );
    const rows = await queryRunner.query(
      "SELECT 1 FROM user_favorites LIMIT 1",
    );
    if (rows.length) throw new Error("Cannot discard saved user favorites");
    await queryRunner.query("DROP TABLE user_favorites");
  }
}
