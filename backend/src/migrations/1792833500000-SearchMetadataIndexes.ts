import { MigrationInterface, QueryRunner } from "typeorm";

export class SearchMetadataIndexes1792833500000 implements MigrationInterface {
  name = "SearchMetadataIndexes1792833500000";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('CREATE INDEX "idx_search_file_size" ON files ("userId", size DESC, id DESC) WHERE NOT "isDeleted" AND NOT "isFolder"');
    await queryRunner.query('CREATE INDEX "idx_search_file_modified" ON files ("userId", "updatedAt") WHERE NOT "isDeleted" AND NOT "isFolder"');
    await queryRunner.query(`CREATE INDEX "idx_search_file_extension" ON files ("userId", lower(substring(name from '^.+[.]([^.]+)$') COLLATE "C")) WHERE NOT "isDeleted" AND NOT "isFolder"`);
    await queryRunner.query('CREATE INDEX "idx_search_folder_modified" ON folders ("userId", "updatedAt") WHERE NOT "isDeleted"');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const index of ["idx_search_folder_modified", "idx_search_file_extension", "idx_search_file_modified", "idx_search_file_size"]) {
      await queryRunner.query(`DROP INDEX "${index}"`);
    }
  }
}
