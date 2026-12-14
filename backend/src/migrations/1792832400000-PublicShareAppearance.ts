import { MigrationInterface, QueryRunner } from "typeorm";

export class PublicShareAppearance1792832400000 implements MigrationInterface {
  name = "PublicShareAppearance1792832400000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE public_share_appearance (
        id integer PRIMARY KEY,
        "shareId" integer UNIQUE,
        preset text,
        cover bytea,
        CONSTRAINT "FK_public_share_appearance_share" FOREIGN KEY ("shareId")
          REFERENCES share_links(id) ON DELETE CASCADE,
        CONSTRAINT "CHK_public_share_appearance_kind" CHECK (
          (id = 0 AND "shareId" IS NULL AND preset IS NOT NULL
            AND preset IN ('bay', 'night-city', 'graphite') AND cover IS NULL)
          OR
          (id > 0 AND "shareId" IS NOT NULL AND "shareId" = id AND preset IS NULL
            AND cover IS NOT NULL AND octet_length(cover) BETWEEN 1 AND 1048576)
        )
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("DROP TABLE public_share_appearance");
  }
}
