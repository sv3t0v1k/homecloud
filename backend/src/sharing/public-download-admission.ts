import { ForbiddenException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { EntityManager } from "typeorm";
import { FileEntity } from "../entities/file.entity";
import { ShareLinkEntity } from "../entities/share-link.entity";
import { assertVisibleAncestors } from "../files/file-visibility";
import { RangeParseResult } from "./public-download-range";
import type { PublicZipMember } from "./public-zip-plan";

export interface PublicDownloadRequest {
  token: string;
  password?: string;
  fileId?: number;
  rangeHeader?: string;
  signal?: AbortSignal;
}

export type PublicDownloadFile = Pick<FileEntity, "name" | "mimeType" | "storagePath">;

export type PublicArchiveAdmission = {
  kind: "archive";
  name: string;
  members: PublicZipMember[];
  release(): void;
  beforeDirectory?(member: PublicZipMember): Promise<void>;
  openFile(member: PublicZipMember): Promise<{ fd: number; stat: import("node:fs").Stats }>;
};

export type AuthorizedDownload =
  | { kind: "file"; file: PublicDownloadFile; fd: number; size: number; range: Exclude<RangeParseResult, { type: "unsatisfiable" }> }
  | { kind: "unsatisfiable"; file: PublicDownloadFile; size: number }
  | PublicArchiveAdmission;

export function unavailable(): NotFoundException {
  return new NotFoundException("Share link not found or expired");
}

export function assertDownloadConnected(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ServiceUnavailableException("Download request cancelled");
}

export async function lockDownloadOwner(manager: EntityManager, ownerId: number) {
  await manager.query("SET LOCAL lock_timeout = '1500ms'");
  await manager.query("SET LOCAL statement_timeout = '5000ms'");
  const rows = await manager.query(
    'SELECT id FROM users WHERE id=$1 AND "isActive"=true FOR SHARE', [ownerId],
  );
  if (rows.length !== 1) throw unavailable();
}

export async function lockDownloadLink(
  manager: EntityManager, expected: ShareLinkEntity, write: boolean, checkLockout = write,
): Promise<ShareLinkEntity> {
  const link = await manager.findOne(ShareLinkEntity, {
    where: { id: expected.id, token: expected.token, userId: expected.userId, isActive: true },
    lock: { mode: write ? "pessimistic_write" : "pessimistic_read" },
  });
  if (!link || link.fileId !== expected.fileId || link.isFolder !== expected.isFolder)
    throw unavailable();
  await assertDownloadLinkPolicy(manager, link.id, checkLockout);
  return link;
}

export async function assertDownloadLinkPolicy(
  manager: EntityManager, linkId: number, checkLockout = false,
): Promise<void> {
  const [{ live, locked }] = await manager.query(
    `SELECT ("expiresAt" IS NULL OR "expiresAt" > clock_timestamp()) AS live,
       ("password" IS NOT NULL AND "lockedUntil" > clock_timestamp()) AS locked
       FROM share_links WHERE id=$1`, [linkId],
  );
  if (!live) throw unavailable();
  if (checkLockout && locked) throw new ForbiddenException("Too many password attempts");
}

export async function lockDownloadTarget(
  manager: EntityManager, ownerId: number, fileId: number,
): Promise<FileEntity> {
  const file = await manager.findOne(FileEntity, {
    where: { id: fileId, userId: ownerId, isDeleted: false },
    lock: { mode: "pessimistic_read" },
  });
  if (!file) throw unavailable();
  return file;
}

export async function lockVisibleDownloadPath(
  manager: EntityManager, ownerId: number, parentId: number | null,
  requiredRoot?: number,
): Promise<void> {
  const ancestors = parentId === null ? [] : await manager.query(
    `WITH RECURSIVE chain AS (
       SELECT id, "parentId", ARRAY[id] AS visited
       FROM folders WHERE id=$2 AND "userId"=$1
       UNION ALL
       SELECT folder.id, folder."parentId", chain.visited || folder.id
       FROM folders folder JOIN chain ON folder.id=chain."parentId"
       WHERE folder."userId"=$1 AND NOT folder.id=ANY(chain.visited)
         AND cardinality(chain.visited)<256
     )
     SELECT id FROM chain`,
    [ownerId, parentId],
  ) as Array<{ id: number }>;
  if (ancestors.length) {
    const ids = ancestors.map(({ id }) => id);
    await manager.query('SELECT id FROM folders WHERE "userId"=$1 AND id=ANY($2::int[]) ORDER BY id FOR SHARE', [ownerId, ids]);
    await manager.query(
      'SELECT id FROM files WHERE "userId"=$1 AND "isFolder" AND "folderId"=ANY($2::int[]) ORDER BY id FOR SHARE',
      [ownerId, ids],
    );
  }
  await assertVisibleAncestors(manager, ownerId, parentId, requiredRoot);
}

export async function validateDownloadRoot(
  manager: EntityManager, link: ShareLinkEntity,
): Promise<FileEntity> {
  const root = await lockDownloadTarget(manager, link.userId, link.fileId);
  if (root.isFolder !== link.isFolder) throw unavailable();
  await assertVisibleShareTarget(manager, root);
  return root;
}

export async function assertVisibleShareTarget(
  manager: EntityManager,
  root: Pick<FileEntity, "isFolder" | "folderId" | "userId" | "parentId">,
  lockRows = true,
): Promise<void> {
  if (root.isFolder && !root.folderId) throw unavailable();
  if (root.isFolder) {
    const folders = await manager.query(
      `SELECT id FROM folders WHERE id=$1 AND "userId"=$2 AND NOT "isDeleted"
       AND "parentId" IS NOT DISTINCT FROM $3::int ${lockRows ? "FOR SHARE" : ""}`,
      [root.folderId, root.userId, root.parentId],
    );
    if (folders.length !== 1) throw unavailable();
  }
  const ancestor = root.isFolder ? root.folderId : root.parentId;
  if (lockRows) await lockVisibleDownloadPath(manager, root.userId, ancestor);
  else await assertVisibleAncestors(manager, root.userId, ancestor);
}

export function throwDownloadError(error: unknown): never {
  const failure = error as { code?: string; driverError?: { code?: string } } | undefined;
  if (["55P03", "57014", "40P01"].includes(failure?.driverError?.code ?? failure?.code ?? "")) {
    throw new ServiceUnavailableException("Download service is busy");
  }
  throw error;
}
