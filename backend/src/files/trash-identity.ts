import { ConflictException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { EntityManager } from "typeorm";

type Ancestor = {
  id: number;
  name: string;
  parentId: number | null;
  isDeleted: boolean;
  mirrorMatches: boolean;
};

/**
 * Resolve an owner-only chain under the caller's owner transaction.
 * Fail closed on cycles, missing/cross-owner parents, excessive depth, or
 * inconsistent folder/mirror records. Never expose a foreign path.
 */
export async function readTrashAncestorChain(
  manager: EntityManager,
  userId: number,
  parentId: number | null | undefined,
  excludeFolderId?: number,
): Promise<Ancestor[] | null> {
  if (parentId == null) return [];
  const rows: Ancestor[] = await manager.query(
    `WITH RECURSIVE ancestry AS (
       SELECT f.id, f.name, f."parentId", f."isDeleted", ARRAY[f.id]::int[] AS visited, 1 AS depth
       FROM folders f WHERE f.id=$2 AND f."userId"=$1
       UNION ALL
       SELECT f.id, f.name, f."parentId", f."isDeleted", a.visited || f.id, a.depth+1
       FROM folders f JOIN ancestry a ON f.id=a."parentId"
       WHERE f."userId"=$1 AND NOT f.id=ANY(a.visited) AND a.depth<256
     ) SELECT a.id, a.name, a."parentId", a."isDeleted",
       EXISTS (SELECT 1 FROM files m WHERE m."folderId"=a.id AND m."userId"=$1
          AND m."isFolder" AND m."isDeleted"=a."isDeleted"
          AND m."parentId" IS NOT DISTINCT FROM a."parentId") AS "mirrorMatches"
       FROM ancestry a ORDER BY a.depth DESC`,
    [userId, parentId],
  );
  if (!rows.length || rows[0].parentId !== null || rows.at(-1)?.id !== parentId ||
      rows.some(row => row.id === excludeFolderId)) return null;
  return rows;
}

/** Preserve the actual last known parent path; no reconstruction for legacy deletions. */
export async function captureOriginalParentPath(
  manager: EntityManager,
  userId: number,
  parentId: number | null | undefined,
  excludeFolderId?: number,
): Promise<string[] | null> {
  const chain = await readTrashAncestorChain(manager, userId, parentId, excludeFolderId);
  return chain && chain.every(item => item.mirrorMatches) ? chain.map(item => item.name) : null;
}

/** Pick the nearest root-reachable, active ancestor, falling back to root. */
export async function resolveRestoreDestination(
  manager: EntityManager,
  userId: number,
  parentId: number | null | undefined,
  excludeFolderId?: number,
  maxParentDepth = excludeFolderId === undefined ? 256 : 255,
): Promise<{ parentId: number | null; parentPath: string[] }> {
  const chain = await readTrashAncestorChain(manager, userId, parentId, excludeFolderId);
  const parentPath: string[] = [];
  let visibleId: number | null = null;
  for (const item of chain ?? []) {
    // A folder must itself remain within canonical 256-level visibility.
    if (item.isDeleted || !item.mirrorMatches ||
        parentPath.length >= maxParentDepth) break;
    visibleId = item.id;
    parentPath.push(item.name);
  }
  return { parentId: visibleId, parentPath };
}

type TrashEntry = { id: number; trashGeneration?: string | null };
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Tokens are identities, not access capabilities; authorization precedes validation. */
export function assertTrashGeneration(
  item: TrashEntry & { isDeleted: boolean },
  expected: unknown,
): void {
  if (!item.isDeleted || typeof expected !== "string" ||
      !UUID_V4.test(expected) || expected !== item.trashGeneration) {
    throw new ConflictException("Trash changed; refresh and confirm again");
  }
}

export function trashSnapshotToken(
  userId: number,
  files: readonly TrashEntry[],
  folders: readonly TrashEntry[],
): string {
  const identity = [
    ...files.map(item => ["file", item.id, item.trashGeneration]),
    ...folders.map(item => ["folder", item.id, item.trashGeneration]),
  ].map(item => JSON.stringify(item)).sort();
  return createHash("sha256").update(JSON.stringify([userId, identity])).digest("hex");
}

export function assertTrashSnapshot(
  expected: unknown,
  userId: number,
  files: readonly TrashEntry[],
  folders: readonly TrashEntry[],
): void {
  // Missing generations must not authorize deletion. A migration backfills all
  // old directly-trashed entries; malformed or unknown state requires repair.
  if (typeof expected !== "string" || !/^[0-9a-f]{64}$/.test(expected) ||
      [...files, ...folders].some(item => !item.trashGeneration || !UUID_V4.test(item.trashGeneration)) ||
      expected !== trashSnapshotToken(userId, files, folders)) {
    throw new ConflictException("Trash changed; refresh and confirm again");
  }
}
