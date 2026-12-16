import type { MigrationInterface, QueryRunner } from "typeorm";
import { createExternalDeliverySchema } from "../external-libraries/library-delivery-schema-v1";

export class ExternalLibraryDeliveries1792832800000 implements MigrationInterface {
  name = "ExternalLibraryDeliveries1792832800000";
  async up(queryRunner: QueryRunner): Promise<void> {
    await createExternalDeliverySchema(queryRunner.manager);
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      "LOCK TABLE external_library_links, external_library_uploads IN ACCESS EXCLUSIVE MODE",
    );
    const [existing] = await queryRunner.query(
      "SELECT EXISTS(SELECT 1 FROM external_library_links) OR EXISTS(SELECT 1 FROM external_library_uploads) AS populated",
    );
    if (existing?.populated !== false)
      throw new Error("Cannot drop active external library delivery history");
    await queryRunner.query(
      "DROP TABLE external_library_uploads, external_library_links",
    );
  }
}
