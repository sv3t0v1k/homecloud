import type { EntityManager, QueryRunner } from "typeorm";
import { CreateNfsAppendOperations1792833400000 } from "../../migrations/1792833400000-CreateNfsAppendOperations";
import { AddNfsResumableCapture1792834500000 } from "../../migrations/1792834500000-AddNfsResumableCapture";
export const NFS_APPEND_OPERATIONS_TABLE = "nfs_append_operations";
// Test fixture only. Shipping migration DDL is immutable in its own hashed file.
export async function createNfsAppendOperationsSchema(
  db: Pick<EntityManager, "query">,
): Promise<void> {
  await new CreateNfsAppendOperations1792833400000().up({
    query: db.query.bind(db),
  } as unknown as QueryRunner);
  await new AddNfsResumableCapture1792834500000().up({
    query: db.query.bind(db),
  } as unknown as QueryRunner);
}
