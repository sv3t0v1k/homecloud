import { BadRequestException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import * as fs from "node:fs";
import type { EntityManager } from "typeorm";
import type { ArchiveMember } from "../common/archive-stream";
import type { StorageService } from "../storage/storage.service";

export const PUBLIC_ZIP_TIMEOUT_MS = 5000;
const MAX_ENTRIES = 10_000;
const MAX_DEPTH = 64;
const MAX_ENTRY_PATH_BYTES = 1024;
const MAX_METADATA_BYTES = 16 * 1024 * 1024;
const PAGE_SIZE = 128;

export interface PublicZipMember extends ArchiveMember {
  mimeType: string | null;
  parentId: number | null;
  folderId: number | null;
  fileId: number | null;
}

type PlanRow = {
  kind: number;
  id: number;
  parentId: number;
  name: string;
  storagePath: string | null;
  storageLocationId: string | null;
  relativeObjectKey: string | null;
  boundedKey: boolean;
  size: string | null;
  mimeType: string | null;
};

const CHILDREN_SQL = `
  SELECT * FROM (
    SELECT 0 AS kind, folder.id, folder."parentId", folder.name,
      NULL::text AS "storagePath", NULL::uuid AS "storageLocationId",
      NULL::text AS "relativeObjectKey", true AS "boundedKey", NULL::bigint AS size, NULL::varchar AS "mimeType"
    FROM folders folder
    WHERE folder."parentId" = ANY($2::int[]) AND folder."userId" = $1 AND NOT folder."isDeleted"
      AND EXISTS (
        SELECT 1 FROM files mirror WHERE mirror."folderId" = folder.id
          AND mirror."userId" = $1 AND mirror."isFolder" AND NOT mirror."isDeleted"
          AND mirror."parentId" = folder."parentId"
      )
    UNION ALL
    SELECT 1 AS kind, file.id, file."parentId", file.name,
      file."storagePath", file."storageLocationId",
      CASE WHEN octet_length(file."relativeObjectKey") <= 4096 THEN file."relativeObjectKey" END,
      COALESCE(octet_length(file."relativeObjectKey") <= 4096, true), file.size, file."mimeType"
    FROM files file
    WHERE file."parentId" = ANY($2::int[]) AND file."userId" = $1
      AND NOT file."isDeleted" AND NOT file."isFolder"
  ) members
  WHERE (kind, id) > ($3::int, $4::int)
  ORDER BY kind, id
  LIMIT $5
`;

function remainingTime(deadline: number, signal?: AbortSignal): number {
  if (signal?.aborted) throw new ServiceUnavailableException("Download request cancelled");
  const remaining = Math.floor(deadline - performance.now());
  if (remaining <= 0) throw new BadRequestException("Archive planning timed out");
  return remaining;
}

function entryPath(parent: string, name: string, folder: boolean): string {
  if (!name || name === "." || name === ".." ||
      /[/\\]/.test(name) || /^[a-z]:/i.test(name) ||
      [...name].some((character) => {
        const code = character.codePointAt(0)!;
        return code < 32 || code === 127 || (code >= 0xd800 && code <= 0xdfff);
      })) {
    throw new BadRequestException("Invalid archive path");
  }
  const bytes = Buffer.byteLength(name) + (parent ? Buffer.byteLength(parent) + 1 : 0);
  if (bytes + Number(folder) > MAX_ENTRY_PATH_BYTES)
    throw new BadRequestException("Archive entry path is too long");
  return parent ? `${parent}/${name}` : name;
}

export async function planPublicZip(
  manager: EntityManager, ownerId: number, rootId: number, signal?: AbortSignal,
  deadline = performance.now() + PUBLIC_ZIP_TIMEOUT_MS,
): Promise<PublicZipMember[]> {
  // The caller has validated the root mirror and holds the owner read lock.
  const members: PublicZipMember[] = [{
    folderId: rootId, parentId: null, fileId: null, logicalPath: "", isFolder: true,
    storagePath: null, storageLocationId: null, relativeObjectKey: null, size: 0, mimeType: null,
  }];
  let frontier = new Map<number, string>([[rootId, ""]]);
  const seenFolders = new Set([rootId]);
  const entryPaths = new Set<string>();
  let metadata = 256;
  let depth = 1;

  while (frontier.size) {
    const next = new Map<number, string>();
    const parents = [...frontier.keys()];
    let kind = -1;
    let id = 0;
    while (true) {
      const remaining = remainingTime(deadline, signal);
      // The timeout is transaction-local and shrinks with the plan deadline.
      await manager.query("SELECT set_config('statement_timeout', $1, true)", [`${remaining}ms`]);
      remainingTime(deadline, signal);
      const rows: PlanRow[] = await manager.query(CHILDREN_SQL, [ownerId, parents, kind, id, PAGE_SIZE]);
      remainingTime(deadline, signal);
      for (const row of rows) {
        if (members.length >= MAX_ENTRIES)
          throw new BadRequestException("Too many archive entries");
        if (depth > MAX_DEPTH)
          throw new BadRequestException("Archive tree is too deep");
        const parent = frontier.get(row.parentId);
        if (parent === undefined || !row.boundedKey)
          throw new BadRequestException("Invalid archive member");
        const isFolder = row.kind === 0;
        const logicalPath = entryPath(parent, row.name, isFolder);
        const size = Number(row.size ?? 0);
        if (!Number.isSafeInteger(size) || size < 0)
          throw new BadRequestException("Invalid archive member size");
        metadata += 256 + 2 * (
          Buffer.byteLength(logicalPath) + Buffer.byteLength(row.storagePath ?? "") +
          Buffer.byteLength(row.storageLocationId ?? "") + Buffer.byteLength(row.relativeObjectKey ?? "")
        );
        if (metadata > MAX_METADATA_BYTES)
          throw new BadRequestException("Archive metadata limit exceeded");

        if (entryPaths.has(logicalPath)) throw new BadRequestException("Duplicate archive entry path");
        entryPaths.add(logicalPath);
        if (isFolder) {
          if (seenFolders.has(row.id)) throw new BadRequestException("Invalid archive tree");
          seenFolders.add(row.id);
          next.set(row.id, logicalPath);
        }
        members.push({
          folderId: isFolder ? row.id : null,
          fileId: isFolder ? null : row.id,
          parentId: row.parentId,
          isFolder, logicalPath, size, mimeType: row.mimeType,
          storagePath: row.storagePath,
          storageLocationId: row.storageLocationId,
          relativeObjectKey: row.relativeObjectKey,
        });
        kind = row.kind;
        id = row.id;
      }
      if (rows.length < PAGE_SIZE) break;
    }
    frontier = next;
    depth++;
  }
  return members;
}

export interface PublicZipIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  ctimeNs: bigint;
  mtimeNs: bigint;
}

export function openPublicZipMember(
  storage: StorageService, member: PublicZipMember, expected?: PublicZipIdentity,
): { fd: number; stat: fs.Stats; identity: PublicZipIdentity } {
  let fd: number | undefined;
  try {
    fd = storage.openReadOnlyFileSecure(storage.resolveFilePath(member));
    const stat = fs.fstatSync(fd);
    const raw = fs.fstatSync(fd, { bigint: true });
    const { dev, ino, size, ctimeNs, mtimeNs } = raw;
    const identity = { dev, ino, size, ctimeNs, mtimeNs };
    if (member.isFolder || !raw.isFile() || raw.nlink !== 1n ||
        !Number.isSafeInteger(member.size) || size !== BigInt(member.size) ||
        stat.size !== member.size ||
        (expected && (dev !== expected.dev || ino !== expected.ino ||
          size !== expected.size || ctimeNs !== expected.ctimeNs || mtimeNs !== expected.mtimeNs))) {
      throw new NotFoundException();
    }
    return { fd, stat, identity };
  } catch {
    if (fd !== undefined) fs.closeSync(fd);
    throw new NotFoundException("File not found on storage");
  }
}
