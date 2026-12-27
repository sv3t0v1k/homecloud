import { NotFoundException } from "@nestjs/common";
import type { EntityManager } from "typeorm";
import { libraryPathKey, readLibraryAccess } from "./library-store";

export interface DeliveryTarget {
  readonly libraryId: string;
  readonly sourceIdentity: string;
  readonly folderKey: string;
  readonly folderIdentity: string;
  readonly path: readonly string[];
}

export async function resolveDeliveryTarget(
  manager: EntityManager,
  libraryId: string,
  folderKey: string,
  lock: boolean,
) {
  const [library] = await manager.query<
    { id: string; source_identity: string; generation: string | null }[]
  >(
    `SELECT id,source_identity,generation FROM external_libraries WHERE id=$1::uuid AND enabled AND management_pending IS NULL ${lock ? "FOR UPDATE" : "FOR SHARE"}`,
    [libraryId],
  );
  if (!library?.generation) throw new NotFoundException();
  const [folder] =
    folderKey === libraryPathKey([])
      ? [{ identity: library.source_identity, node_path: [] as string[] }]
      : await manager.query<{ identity: string; node_path: string[] }[]>(
          `SELECT identity,node_path FROM external_library_nodes
       WHERE library_id=$1::uuid AND generation=$2::uuid AND kind='folder' AND path_key=decode($3,'hex')`,
          [libraryId, library.generation, folderKey],
        );
  const access = folder && (await readLibraryAccess(manager, libraryId));
  if (!folder || !access) throw new NotFoundException();
  const target: DeliveryTarget = {
    libraryId,
    sourceIdentity: library.source_identity,
    folderKey,
    folderIdentity: folder.identity,
    path: folder.node_path,
  };
  return { target, access };
}

export function unchangedTarget(
  left: DeliveryTarget,
  right: DeliveryTarget,
): boolean {
  return (
    left.libraryId === right.libraryId &&
    left.sourceIdentity === right.sourceIdentity &&
    left.folderKey === right.folderKey &&
    left.folderIdentity === right.folderIdentity &&
    JSON.stringify(left.path) === JSON.stringify(right.path)
  );
}

// Called under the delivery lock, so the index and access decisions use the
// same generation. Prove the complete ordered chain, not only the leaf ACL.
export async function uploadDirectoryAncestry(
  manager: EntityManager,
  target: DeliveryTarget,
): Promise<readonly string[]> {
  if (!target.path.length) return [];
  const prefixes = target.path.map((_, depth) =>
    target.path.slice(0, depth + 1),
  );
  const keys = prefixes.map(libraryPathKey);
  const rows = await manager.query<
    {
      path_key: string;
      parent_key: string;
      node_path: string[];
      identity: string;
    }[]
  >(
    `SELECT encode(n.path_key,'hex') AS path_key,
            encode(n.parent_key,'hex') AS parent_key, n.node_path, n.identity
     FROM external_libraries l
     JOIN external_library_nodes n ON n.library_id=l.id AND n.generation=l.generation
     WHERE l.id=$1::uuid AND n.kind='folder' AND n.path_key=ANY($2::bytea[])`,
    [target.libraryId, keys.map((key) => Buffer.from(key, "hex"))],
  );
  const byKey = new Map(rows.map((node) => [node.path_key, node]));
  const identities = prefixes.map((prefix, index) => {
    const row = byKey.get(keys[index]);
    if (
      !row ||
      row.parent_key !== (index === 0 ? libraryPathKey([]) : keys[index - 1]) ||
      JSON.stringify(row.node_path) !== JSON.stringify(prefix)
    )
      throw new NotFoundException();
    return row.identity;
  });
  if (
    keys.at(-1) !== target.folderKey ||
    identities.at(-1) !== target.folderIdentity
  )
    throw new NotFoundException();
  return identities;
}
