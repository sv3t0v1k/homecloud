import { BadRequestException, NotFoundException } from "@nestjs/common";

export async function assertVisibleAncestors(
  manager: import("typeorm").EntityManager,
  userId: number,
  parentId: number | null,
  requiredAncestorId?: number,
  maxDepth?: number,
): Promise<void> {
  if (parentId === null && requiredAncestorId === undefined) return;
  if (parentId === null || !Number.isSafeInteger(parentId) || parentId <= 0) {
    throw new NotFoundException("File not found");
  }

  const rows: Array<{ visible: boolean; depth: number }> = await manager.query(
    `
    WITH RECURSIVE ancestor_chain AS (
      SELECT folder.id, folder."parentId", folder."isDeleted",
             ARRAY[folder.id]::integer[] AS visited,
             FALSE AS cycle
      FROM folders folder
      WHERE folder.id = $2 AND folder."userId" = $1

      UNION ALL

      SELECT parent.id, parent."parentId", parent."isDeleted",
             chain.visited || parent.id,
             parent.id = ANY(chain.visited)
      FROM folders parent
      JOIN ancestor_chain chain ON parent.id = chain."parentId"
      WHERE parent."userId" = $1
        AND NOT chain.cycle
        AND cardinality(chain.visited) < 256
    )
    SELECT (
      COALESCE(bool_and(
        NOT chain."isDeleted"
        AND NOT chain.cycle
        AND EXISTS (
          SELECT 1 FROM files mirror
          WHERE mirror."folderId" = chain.id
            AND mirror."userId" = $1
            AND mirror."isFolder"
            AND NOT mirror."isDeleted"
            AND mirror."parentId"
                IS NOT DISTINCT FROM chain."parentId"
        )
      ), FALSE)
      AND COALESCE(bool_or(chain."parentId" IS NULL), FALSE)
      ${requiredAncestorId === undefined ? "" : "AND COALESCE(bool_or(chain.id = $3), FALSE)"}
    ) AS visible, count(*)::int AS depth
    FROM ancestor_chain chain
    `,
    requiredAncestorId === undefined ? [userId, parentId] : [userId, parentId, requiredAncestorId],
  );

  if (rows.length !== 1 || rows[0].visible !== true) {
    throw new NotFoundException("File not found");
  }
  if (maxDepth !== undefined && (!Number.isInteger(rows[0].depth) || rows[0].depth > maxDepth)) {
    throw new BadRequestException("Folder nesting limit exceeded");
  }
}

/** Called under the owner's namespace lock; include directly trashed descendants
 * so moving an ancestor never strands their later restoration. */
export async function folderSubtreeDepth(
  manager: import("typeorm").EntityManager,
  userId: number,
  folderId: number,
): Promise<number> {
  const [row] = await manager.query(`
    WITH RECURSIVE subtree AS (
      SELECT id, 1 AS depth FROM folders WHERE id=$2 AND "userId"=$1
      UNION ALL
      SELECT child.id, subtree.depth+1 FROM folders child
      JOIN subtree ON subtree.id=child."parentId"
      WHERE child."userId"=$1 AND subtree.depth < 257
    ) SELECT max(depth)::int AS depth FROM subtree`, [userId, folderId]);
  if (!row || !Number.isInteger(row.depth) || row.depth < 1 || row.depth > 256)
    throw new BadRequestException("Folder nesting limit exceeded");
  return row.depth;
}
