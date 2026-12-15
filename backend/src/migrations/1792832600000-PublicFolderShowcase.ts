import { MigrationInterface, QueryRunner } from "typeorm";

export class PublicFolderShowcase1792832600000 implements MigrationInterface {
  name = "PublicFolderShowcase1792832600000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE public_folder_showcase (
        "shareId" integer PRIMARY KEY REFERENCES share_links(id) ON DELETE CASCADE,
        intro character varying(280),
        "featuredFileId" integer CHECK ("featuredFileId" > 0)
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("DROP TABLE public_folder_showcase");
  }
}
