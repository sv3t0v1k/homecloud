import type { MigrationInterface, QueryRunner } from "typeorm";

/** Assign an immutable identity to each individual move to the trash. */
export class AddTrashGeneration1792834600000 implements MigrationInterface {
  name = "AddTrashGeneration1792834600000";
  async up(queryRunner: QueryRunner): Promise<void> {
    for (const table of ["files", "folders"]) {
      await queryRunner.query(`ALTER TABLE ${table}
        ADD COLUMN "trashGeneration" uuid,
        ADD COLUMN "originalParentPath" jsonb`);
    }
    // Historical paths were not captured at deletion time. Do not invent them.
    await queryRunner.query(`UPDATE folders SET "trashGeneration"=gen_random_uuid()
      WHERE "isDeleted"`);
    await queryRunner.query(`UPDATE files SET "trashGeneration"=gen_random_uuid()
      WHERE "isDeleted" AND NOT "isFolder"`);
    await queryRunner.query(`UPDATE files m SET "trashGeneration"=f."trashGeneration"
      FROM folders f WHERE m."isFolder" AND m."isDeleted" AND f."isDeleted"
      AND m."folderId"=f.id AND m."userId"=f."userId"`);
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of ["files","folders"]) {
      await queryRunner.query(`ALTER TABLE ${table} DROP COLUMN "originalParentPath", DROP COLUMN "trashGeneration"`);
    }
  }
}
