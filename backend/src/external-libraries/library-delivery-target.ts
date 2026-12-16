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
    `SELECT id,source_identity,generation FROM external_libraries WHERE id=$1::uuid ${lock ? "FOR UPDATE" : ""}`,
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
