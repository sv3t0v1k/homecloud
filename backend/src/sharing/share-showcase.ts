import { BadRequestException, NotFoundException } from "@nestjs/common";
import { EntityManager } from "typeorm";
import { FileEntity } from "../entities/file.entity";
import { ShareLinkEntity } from "../entities/share-link.entity";
import { lockDownloadTarget } from "./public-download-admission";
import { isPublicMimeAllowed, isPublicSizeAllowed, PublicSharePolicy } from "./public-share-policy";

export const SHOWCASE_INTRO_MAX = 280;

export type ShowcaseOptions = {
  showcase?: boolean;
  showcaseIntro?: string;
  showcaseFeaturedFileId?: number;
};

export type ShowcasePresentation = {
  intro?: string;
  featuredFile?: { id: number; name: string };
};

async function readFeaturedFile(
  manager: EntityManager, root: FileEntity, id: number, policy: PublicSharePolicy,
): Promise<FileEntity | undefined> {
  try {
    // The caller has already locked and checked the shared root and its graph.
    // Re-lock the file by owner and ensure it is directly in that very folder.
    const file = await lockDownloadTarget(manager, root.userId, id);
    if (!file.isFolder && file.parentId === root.folderId &&
        isPublicMimeAllowed(policy, file.mimeType) && isPublicSizeAllowed(policy, Number(file.size)))
      return file;
  } catch (error) {
    if (!(error instanceof NotFoundException)) throw error;
  }
  return undefined;
}

export async function validateShowcase(
  manager: EntityManager, root: FileEntity, options: ShowcaseOptions, policy: PublicSharePolicy,
): Promise<void> {
  const { showcase, showcaseIntro, showcaseFeaturedFileId } = options;
  if (showcase !== true) {
    if (showcaseIntro != null || showcaseFeaturedFileId != null)
      throw new BadRequestException("Showcase must be enabled");
    return;
  }
  if (!root.isFolder || !root.folderId)
    throw new BadRequestException("Showcase requires a folder");
  if (showcaseIntro != null && (typeof showcaseIntro !== "string" ||
      Array.from(showcaseIntro).length > SHOWCASE_INTRO_MAX || showcaseIntro.includes("\0")))
    throw new BadRequestException("Invalid showcase intro");
  if (showcaseFeaturedFileId != null &&
      (!Number.isInteger(showcaseFeaturedFileId) || showcaseFeaturedFileId < 1 ||
       showcaseFeaturedFileId > 2147483647 ||
       !await readFeaturedFile(manager, root, showcaseFeaturedFileId, policy)))
    throw new BadRequestException("Showcase file is unavailable");
}

export async function saveShowcase(manager: EntityManager, shareId: number, options: ShowcaseOptions): Promise<void> {
  if (options.showcase !== true) return;
  await manager.query(
    'INSERT INTO public_folder_showcase ("shareId", intro, "featuredFileId") VALUES ($1, $2, $3)',
    [shareId, options.showcaseIntro?.trim() || null, options.showcaseFeaturedFileId ?? null],
  );
}

export async function readShowcase(
  manager: EntityManager, share: ShareLinkEntity, policy: PublicSharePolicy,
): Promise<ShowcasePresentation | undefined> {
  if (!share.isFolder || !share.file.folderId) return undefined;
  const [row] = await manager.query(
    'SELECT intro, "featuredFileId" FROM public_folder_showcase WHERE "shareId" = $1', [share.id],
  ) as Array<{ intro: string | null; featuredFileId: number | null }>;
  if (!row) return undefined;
  const featuredFile = row.featuredFileId === null
    ? undefined : await readFeaturedFile(manager, share.file, row.featuredFileId, policy);
  // Retain a dangling ID on purpose: stale selection means list mode, not a
  // showcase with a missing action. This ID has no authority on its own.
  if (row.featuredFileId !== null && !featuredFile) return undefined;
  return { ...(row.intro ? { intro: row.intro } : {}),
    ...(featuredFile ? { featuredFile: { id: featuredFile.id, name: featuredFile.name } } : {}) };
}
