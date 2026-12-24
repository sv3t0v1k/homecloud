import type { MigrationInterface, QueryRunner } from "typeorm";
import { createNfsAppendOperationsSchema } from "../external-libraries/nfs-append/nfs-append-schema";

/** Durable NFS append journal, including operations of removed owners. */
export class CreateNfsAppendOperations1792833400000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await createNfsAppendOperationsSchema(queryRunner.manager);
  }
  async down(queryRunner: QueryRunner): Promise<void> {
    // Never discard even terminal identities or replay history silently.
    await queryRunner.query(
      "LOCK TABLE nfs_append_operations IN ACCESS EXCLUSIVE MODE",
    );
    const rows = await queryRunner.query(
      "SELECT 1 FROM nfs_append_operations LIMIT 1",
    );
    if (rows.length) throw Error("Cannot discard NFS append operation history");
    await queryRunner.query("DROP TABLE nfs_append_operations");
  }
}
