import type { DataSource, EntityManager } from "typeorm";
import { libraryPathKey, readLibraryAccess } from "./library-store";

const rootKey = libraryPathKey([]);
const folderKey = /^[0-9a-f]{64}$/;
export const externalLibraryId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface LibraryNavigationEntry {
  readonly id: string;
  readonly name: string;
  readonly kind: "file" | "folder";
  readonly bytes: string | null;
  readonly canPublish?: boolean;
  readonly canUpload?: boolean;
  readonly canManage?: boolean;
}

export interface LibraryNavigation {
  readonly name: string;
  readonly folderName?: string;
  readonly canUpload: boolean;
  readonly canManage?: boolean;
  readonly canPublish: boolean;
  readonly entries: readonly LibraryNavigationEntry[];
  readonly nextOffset: number | null;
  readonly openRoot?: string;
}

export async function readNavigation(
  db: DataSource,
  id: string,
  userId: string,
  parent: string | null,
  offset = 0,
  limit = 100,
  scopeRoot?: string,
): Promise<LibraryNavigation | undefined> {
  return db.transaction("REPEATABLE READ", (manager) =>
    readNavigationSnapshot(
      manager,
      id,
      userId,
      parent,
      offset,
      limit,
      scopeRoot,
    ),
  );
}

export async function readNavigationSnapshot(
  manager: EntityManager,
  id: string,
  userId: string,
  parent: string | null,
  offset = 0,
  limit = 100,
  scopeRoot?: string,
): Promise<LibraryNavigation | undefined> {
  if (
    !externalLibraryId.test(id) ||
    (parent !== null && !folderKey.test(parent)) ||
    !userId ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 50_000 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    return undefined;

  const access = await readLibraryAccess(manager, id);
  if (!access || (parent !== null && !access.canRead(parent, userId)))
    return undefined;

  if (
    scopeRoot !== undefined &&
    (parent === null || !access.canPublishInside(scopeRoot, parent, userId))
  )
    return undefined;

  const visibleFolders =
    parent === null
      ? access.entryPoints(userId)
      : access.visibleChildren(parent, userId);
  const guestVisibleFolders =
    scopeRoot === undefined
      ? visibleFolders
      : visibleFolders.filter((child) =>
          access.canPublishInside(scopeRoot, child, userId),
        );
  if (parent === null && visibleFolders.length === 0) return undefined;
  const rootVisible = visibleFolders.includes(rootKey);
  const [library] = await manager.query<{ name: string }[]>(
    "SELECT name FROM external_libraries WHERE id = $1::uuid",
    [id],
  );
  if (!library) return undefined;
  // Direct authenticated navigation exposes only this selected authorized
  // folder's basename from the same generation snapshot, never ancestors.
  let folderName: string | undefined;
  if (scopeRoot === undefined && parent !== null) {
    if (parent === rootKey) folderName = library.name;
    else {
      const [node] = await manager.query<{ name: string }[]>(
        `SELECT n.node_path[cardinality(n.node_path)] AS name
         FROM external_library_nodes n JOIN external_libraries l
           ON n.library_id=l.id AND n.generation=l.generation
         WHERE l.id=$1::uuid AND n.path_key=decode($2,'hex') AND n.kind='folder'`,
        [id, parent],
      );
      if (!node?.name) return undefined;
      folderName = node.name;
    }
  }
  const entries = await manager.query<LibraryNavigationEntry[]>(
    `WITH visited AS (
         SELECT encode(n.path_key, 'hex') AS id,
                n.node_path[cardinality(n.node_path)] AS name, n.kind, n.bytes::text AS bytes
         FROM external_library_nodes n JOIN external_libraries l
           ON n.library_id = l.id AND n.generation = l.generation
         WHERE l.id = $1::uuid AND (
           (n.kind = 'file' AND $2::text IS NOT NULL AND n.parent_key = decode($2, 'hex'))
           OR (n.kind = 'folder' AND n.path_key = ANY(ARRAY(SELECT decode(k, 'hex') FROM unnest($3::text[]) k)))
         )
         UNION ALL
         SELECT $4, $5, 'folder', NULL WHERE $6::boolean
       ) SELECT * FROM visited ORDER BY kind DESC, name COLLATE "C", id LIMIT $7 OFFSET $8`,
    [
      id,
      parent,
      guestVisibleFolders,
      rootKey,
      library.name,
      rootVisible,
      limit + 1,
      offset,
    ],
  );
  // Use the entire set of entry points, not just the current page. A readable
  // descendant behind an unreadable ancestor is reachable only from the index.
  const openRoot =
    scopeRoot === undefined &&
    parent === null &&
    offset === 0 &&
    rootVisible &&
    visibleFolders.length === 1;
  const page = entries.slice(0, limit);
  return {
    name: library.name,
    ...(folderName === undefined ? {} : { folderName }),
    canUpload: parent !== null && access.canUpload(parent, userId),
    canPublish: parent !== null && access.canPublish(parent, userId),
    entries:
      scopeRoot === undefined
        ? page.map((entry) =>
            entry.kind === "folder"
              ? {
                  ...entry,
                  canPublish: access.canPublish(entry.id, userId),
                  canUpload: access.canUpload(entry.id, userId),
                }
              : entry,
          )
        : page,
    nextOffset: entries.length > limit ? offset + limit : null,
    ...(openRoot ? { openRoot: rootKey } : {}),
  };
}
