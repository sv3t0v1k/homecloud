import { EntityManager } from "typeorm";

export type ActivityKind =
  | "upload"
  | "public-upload"
  | "move"
  | "share-create"
  | "share-revoke"
  | "replace"
  | "restore";
export const FILE_ACTIVITY_RECORDING = Symbol("FILE_ACTIVITY_RECORDING");
export const EVENT_LIMIT = 1000;
export const RECENT_LIMIT = 100;

/** Call within the actual mutation transaction, after its authoritative write.
 * Never pass user supplied text, token, filename or path as an operation key.
 * Existing owner/resource locks must be held before taking the ledger lock. */
export async function recordFileActivity(
  manager: EntityManager,
  userId: number,
  fileId: number,
  kind: ActivityKind,
  operationKey?: string,
): Promise<void> {
  if (!manager.queryRunner?.isTransactionActive)
    throw new Error("Activity requires the mutation transaction");
  await manager.query("SELECT pg_advisory_xact_lock(1792833600,$1::integer)", [
    userId,
  ]);
  await manager.query(
    `
    INSERT INTO file_activity(user_id,file_id,kind,operation_key)
    SELECT $1,id,$3,$4 FROM files WHERE id=$2 AND "userId"=$1
    ON CONFLICT (user_id,file_id,kind,operation_key) DO NOTHING
  `,
    [userId, fileId, kind, operationKey ?? null],
  );
  await manager.query(
    `
    DELETE FROM file_activity WHERE user_id=$1 AND (
      happened_at < clock_timestamp()-interval '30 days' OR id IN (
        SELECT id FROM file_activity WHERE user_id=$1 ORDER BY happened_at DESC,id DESC OFFSET $2
      )
    )
  `,
    [userId, EVENT_LIMIT],
  );
}

/** Caller has freshly authorized the user and visible content. A competing
 * preview can drop this best-effort write without waiting on the ledger. */
export async function recordRecentFile(
  manager: EntityManager,
  userId: number,
  fileId: number,
): Promise<void> {
  if (!manager.queryRunner?.isTransactionActive)
    throw new Error("Recent view requires a transaction");
  const [lock] = await manager.query(
    "SELECT pg_try_advisory_xact_lock(1792833601,$1::integer) AS acquired",
    [userId],
  );
  if (!lock?.acquired) return;
  await manager.query(
    `
    INSERT INTO recent_files(user_id,file_id)
    SELECT $1,id FROM files WHERE id=$2 AND "userId"=$1 AND NOT "isDeleted" AND NOT "isFolder"
    ON CONFLICT (user_id,file_id) DO UPDATE SET opened_at=EXCLUDED.opened_at
    WHERE recent_files.opened_at < EXCLUDED.opened_at-interval '30 seconds'
  `,
    [userId, fileId],
  );
  await manager.query(
    `
    DELETE FROM recent_files WHERE user_id=$1 AND (
      opened_at < clock_timestamp()-interval '30 days' OR file_id IN (
        SELECT file_id FROM recent_files WHERE user_id=$1 ORDER BY opened_at DESC,file_id DESC OFFSET $2
      )
    )
  `,
    [userId, RECENT_LIMIT],
  );
}

/** Fixed-size batches keep expiry maintenance from locking a large table. */
export async function pruneExpiredActivity(
  manager: EntityManager,
): Promise<void> {
  await manager.query(`
    DELETE FROM file_activity WHERE id IN (SELECT id FROM file_activity
      WHERE happened_at < clock_timestamp()-interval '30 days' ORDER BY happened_at,id LIMIT 500 FOR UPDATE SKIP LOCKED)
  `);
  await manager.query(`
    DELETE FROM recent_files WHERE (user_id,file_id) IN (SELECT user_id,file_id FROM recent_files
      WHERE opened_at < clock_timestamp()-interval '30 days' ORDER BY opened_at LIMIT 500 FOR UPDATE SKIP LOCKED)
  `);
}
