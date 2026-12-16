import type { MigrationInterface, QueryRunner } from "typeorm";
import { createExternalLibrarySchema } from "../external-libraries/library-schema-v1";

export class CreateExternalLibraries1792832700000 implements MigrationInterface {
  name = "CreateExternalLibraries1792832700000";
  async up(queryRunner: QueryRunner): Promise<void> {
    await createExternalLibrarySchema(queryRunner.manager);
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      "LOCK TABLE external_libraries, external_library_nodes, external_library_acl IN ACCESS EXCLUSIVE MODE",
    );
    const [existing] = await queryRunner.query(`
      SELECT EXISTS(SELECT 1 FROM external_libraries) OR EXISTS(SELECT 1 FROM external_library_nodes)
        OR EXISTS(SELECT 1 FROM external_library_acl) AS populated
    `);
    if (existing?.populated !== false)
      throw new Error("Cannot drop a populated external library catalogue");
    await queryRunner.query(
      "DROP TABLE external_library_acl, external_library_nodes, external_libraries",
    );
  }
}
