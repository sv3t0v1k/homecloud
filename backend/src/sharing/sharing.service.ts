import { readManagedShares } from "./managed-shares";
import type { UserInfo } from "../auth/jwt.strategy";
import { recordFileActivity } from "../activity/activity-store";
import { Writable } from "stream";
import { finished } from "node:stream/promises";
import * as fs from "node:fs";
import { setImmediate } from "node:timers/promises";
import * as path from "path";
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { EntityManager, IsNull, Repository } from "typeorm";
import * as bcrypt from "bcryptjs";
import { v4 as uuidv4 } from "uuid";
import { ConfigService } from "@nestjs/config";
import { ShareLinkEntity } from "../entities/share-link.entity";
import { FileEntity } from "../entities/file.entity";
import { FolderEntity } from "../entities/folder.entity";
import { UserEntity } from "../entities/user.entity";
import { SharedChildrenQueryDto } from "./dtos/public-share.dto";
import { StorageService } from "../storage/storage.service";
import { streamArchiveMembers } from "../common/archive-stream";
import { parseRangeHeader } from "./public-download-range";
import {
  assertDownloadConnected,
  assertDownloadLinkPolicy,
  assertVisibleShareTarget,
  AuthorizedDownload,
  lockDownloadLink,
  lockDownloadOwner,
  lockDownloadTarget,
  lockVisibleDownloadPath,
  PublicArchiveAdmission,
  PublicDownloadRequest,
  throwDownloadError,
  unavailable,
  validateDownloadRoot,
} from "./public-download-admission";
import {
  openPublicZipMember,
  planPublicZip,
  PUBLIC_ZIP_TIMEOUT_MS,
  PublicZipIdentity,
  PublicZipMember,
} from "./public-zip-plan";


import {
  isPublicMimeAllowed,
  isPublicSizeAllowed,
  parsePublicSharePolicy,
  publicArchiveIssue,
  PublicSharePolicy,
  SHARE_POLICY_KEYS,
} from "./public-share-policy";

import { normalizeShareCover, readSharePresentation, saveShareCover, SharePresentation } from "./share-appearance";

import { readShowcase, saveShowcase, validateShowcase, type ShowcaseOptions, type ShowcasePresentation } from "./share-showcase";

type PublicShareWithPresentation = ShareLinkEntity & { presentation?: SharePresentation & { showcase?: ShowcasePresentation } };

const MAX_ACTIVE_PUBLIC_ARCHIVES = 2;

@Injectable()
export class SharingService {
  private readonly logger = new Logger(SharingService.name);
  private activePublicArchives = 0;
  private readonly policy: PublicSharePolicy;

  constructor(
    @InjectRepository(ShareLinkEntity)
    private shareLinkRepository: Repository<ShareLinkEntity>,
    @InjectRepository(FileEntity)
    private fileRepository: Repository<FileEntity>,
    @InjectRepository(UserEntity)
    private userRepository: Repository<UserEntity>,
    private configService: ConfigService,
    private storageService: StorageService,
  ) {
    this.policy = parsePublicSharePolicy(Object.fromEntries(
      SHARE_POLICY_KEYS.map((key) => [key, configService.get(key)]),
    ));
  }

  private activeCoverRender = false;

  async createShareLink(
    userId: number,
    fileId: number,
    options: {
      password?: string;
      expiresInDays?: number;
      maxDownloads?: number | null; // null/undefined = unlimited
      isFolder?: boolean;
      allowUpload?: boolean;
      coverImage?: string;
    } & ShowcaseOptions,
  ) {
    try {
      let cover: Buffer | undefined;
      if (options.coverImage !== undefined) {
        // Do not admit work to the shared media worker for an inaccessible share.
        // Release DB locks before IPC; everything is checked again on insert.
        await this.shareLinkRepository.manager.transaction((manager) =>
          this.validateShareCreation(manager, userId, fileId, options),
        );
        if (this.activeCoverRender) {
          throw new HttpException(
            { code: "SHARE_COVER_BUSY", message: "Share cover worker is busy" },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
        this.activeCoverRender = true;
        try {
          cover = await normalizeShareCover(options.coverImage);
        } finally {
          this.activeCoverRender = false;
        }
      }
      const passwordHash = options.password ? await bcrypt.hash(options.password, 10) : undefined;
      return await this.shareLinkRepository.manager.transaction(async (manager) => {
        const { file, user } = await this.validateShareCreation(manager, userId, fileId, options);
        const expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + (options.expiresInDays ?? 7));
        const repository = manager.getRepository(ShareLinkEntity);
        const shareLink = repository.create({
          token: uuidv4(),
          password: passwordHash,
          expiresAt,
          isFolder: options.isFolder ?? file.isFolder,
          allowUpload: options.allowUpload ?? false,
          isActive: true,
          downloadCount: 0,
          maxDownloads: options.maxDownloads ?? null,
          fileId,
          userId,
          user,
          file,
        });
        await repository.save(shareLink);
        if (cover) await saveShareCover(manager, shareLink.id, cover);
        await saveShowcase(manager, shareLink.id, options);
        await recordFileActivity(manager,userId,fileId,"share-create",`share:${shareLink.id}`);
        return shareLink;
      });
    } catch (error) {
      if (error instanceof NotFoundException) throw new NotFoundException("File not found");
      return throwDownloadError(error);
    }
  }

  private async validateShareCreation(
    manager: EntityManager, userId: number, fileId: number,
    options: { isFolder?: boolean; allowUpload?: boolean } & ShowcaseOptions,
  ): Promise<{ file: FileEntity; user: UserEntity }> {
    await lockDownloadOwner(manager, userId);
    const file = await lockDownloadTarget(manager, userId, fileId);
    await assertVisibleShareTarget(manager, file);

    if (file.isFolder && options.isFolder === false)
      throw new BadRequestException("Cannot share folder as file");
    if (!file.isFolder && options.isFolder === true)
      throw new BadRequestException("Cannot share file as folder");
    if (options.allowUpload && !file.isFolder)
      throw new BadRequestException("Only folders can allow public uploads");
    if (!file.isFolder && !isPublicSizeAllowed(this.policy, Number(file.size)))
      throw new BadRequestException("File exceeds maximum shareable size");
    if (!file.isFolder && !isPublicMimeAllowed(this.policy, file.mimeType))
      throw new BadRequestException("File type is not allowed for sharing");

    await validateShowcase(manager, file, options, this.policy);

    const user = await manager.withRepository(this.userRepository).findOne({ where: { id: userId } });
    if (!user || !user.isActive || user.id !== userId) throw unavailable();
    return { file, user };
  }

  private async withVisibleShare<T>(
    token: string,
    verifyPassword: boolean,
    action: (share: ShareLinkEntity, manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    const expected = await this.shareLinkRepository.findOne({
      where: { token, isActive: true },
      relations: ["file", "user"],
    });
    if (!expected?.isActive || !expected.file || expected.file.isDeleted !== false ||
        expected.file.id !== expected.fileId || expected.file.userId !== expected.userId ||
        !expected.user?.isActive || expected.user.id !== expected.userId) throw unavailable();

    try {
      const result = await this.shareLinkRepository.manager.transaction(async (manager) => {
        await lockDownloadOwner(manager, expected.userId);
        const share = await lockDownloadLink(manager, expected, verifyPassword, false);
        share.file = await validateDownloadRoot(manager, share);
        share.user = expected.user;
        try {
          const value = await action(share, manager);
          await assertDownloadLinkPolicy(manager, share.id);
          return { value };
        } catch (error) {
          // Preserve both failure accounting and a successful password reset on a later policy rejection.
          if (verifyPassword && (error instanceof ForbiddenException ||
              error instanceof NotFoundException || error instanceof BadRequestException)) return { error };
          throw error;
        }
      });
      if ("error" in result) throw result.error;
      return result.value;
    } catch (error) {
      if (error instanceof NotFoundException) throw unavailable();
      return throwDownloadError(error);
    }
  }

  private async publicPresentation(manager: EntityManager, share: ShareLinkEntity) {
    const presentation = await readSharePresentation(manager, share.id);
    const showcase = await readShowcase(manager, share, this.policy);
    return { ...presentation, ...(showcase ? { showcase } : {}) };
  }

  async findShareByToken(token: string, presentation = false): Promise<PublicShareWithPresentation> {
    return this.withVisibleShare(token, false, async (share, manager) =>
      presentation && !share.password
        ? Object.assign(share, { presentation: await this.publicPresentation(manager, share) })
        : share,
    );
  }

  async verifyPublicShare(token: string, password: string, presentation = false): Promise<PublicShareWithPresentation> {
    return this.withVisibleShare(token, true, async (share, manager) => {
      await this.checkSharePassword(share, password, manager.getRepository(ShareLinkEntity));
      return presentation
        ? Object.assign(share, { presentation: await this.publicPresentation(manager, share) })
        : share;
    });
  }

  async verifySharePassword(token: string, password: string): Promise<true> {
    await this.verifyPublicShare(token, password);
    return true;
  }

  private async checkSharePassword(
    share: ShareLinkEntity, password: string, repository: Repository<ShareLinkEntity>,
  ): Promise<true> {

    if (!share.password) {
      throw new ForbiddenException("Password not required for this share link");
    }

    const now = new Date();
    const LOCK_THRESHOLD = 5;

    // Active lock: reject before any password check.
    if (share.lockedUntil && share.lockedUntil.getTime() > now.getTime()) {
      throw new ForbiddenException("Too many password attempts");
    }

    // Atomic: increment only if no active lock; set lock at threshold in same statement.
    // PostgreSQL row-level lock during UPDATE serializes concurrent failures → no lost increments.
    // UPDATE ... RETURNING provides post-update state without a separate SELECT.
    const result = await repository
      .createQueryBuilder("share")
      .update()
      .set({
        failedAttempts: () =>
          `CASE WHEN "lockedUntil" IS NOT NULL AND "lockedUntil" <= statement_timestamp()
            THEN 1
            ELSE "failedAttempts" + 1 END`,
        lockedUntil: () =>
          `CASE WHEN "lockedUntil" IS NOT NULL AND "lockedUntil" <= statement_timestamp()
            THEN NULL
            WHEN "failedAttempts" + 1 >= ${LOCK_THRESHOLD}
            THEN statement_timestamp() + INTERVAL '15 minutes'
            ELSE "lockedUntil" END`,
      })
      .where(`"id" = :id`, { id: share.id })
      .andWhere(`"lockedUntil" IS NULL OR "lockedUntil" <= statement_timestamp()`)
      .andWhere(`"password" = :checkedHash AND "isActive" = true`, {
        checkedHash: share.password,
      })
      .returning(["failedAttempts", "lockedUntil"])
      .execute();

    const updatedShare = result?.raw?.[0] as
      { failedAttempts: number; lockedUntil: Date | null } | undefined;
    if (!updatedShare || updatedShare.failedAttempts >= LOCK_THRESHOLD) {
      throw new ForbiddenException("Too many password attempts");
    }

    const isValid = await bcrypt.compare(password, share.password);

    if (isValid) {
      await repository.update({
        id: share.id,
        password: share.password,
        failedAttempts: updatedShare.failedAttempts,
        lockedUntil: IsNull(),
      }, { failedAttempts: 0, lockedUntil: null });
      return true;
    }

    throw new ForbiddenException("Invalid password");
  }

  async admitPublicDownload(input: PublicDownloadRequest): Promise<AuthorizedDownload> {
    const { token, password, fileId, rangeHeader, signal } = input;
    assertDownloadConnected(signal);
    const expected = await this.shareLinkRepository.createQueryBuilder("link")
      .innerJoin("link.user", "owner", `owner."isActive" = true`)
      .innerJoinAndSelect("link.file", "target", `target."userId" = link."userId" AND NOT target."isDeleted"`)
      .where(`link.token = :token AND link."isActive"`, { token })
      .andWhere(`(link."expiresAt" IS NULL OR link."expiresAt" > clock_timestamp())`)
      .getOne();
    if (!expected) throw unavailable();
    let fd: number | undefined;
    let releaseArchive: (() => void) | undefined;
    try {
      if (expected.isFolder && fileId === undefined)
        releaseArchive = await this.acquirePublicArchiveSlot(expected.file);
      if (expected.password) {
        const denied = await this.shareLinkRepository.manager.transaction(async (manager) => {
          await lockDownloadOwner(manager, expected.userId);
          const link = await lockDownloadLink(manager, expected, true, false);
          if (link.password !== expected.password) throw unavailable();
          const root = await validateDownloadRoot(manager, link);
          await this.lockPublicOriginal(manager, link, root, fileId);
          assertDownloadConnected(signal);
          if (!password) throw new BadRequestException("Password is required");
          try {
            await this.checkSharePassword(link, password, manager.getRepository(ShareLinkEntity));
            return null;
          } catch (error) {
            // Persist lockout increments even when password verification fails.
            if (error instanceof ForbiddenException) return error;
            throw error;
          }
        });
        if (denied) throw denied;
      }
      assertDownloadConnected(signal);

      const admission = await this.shareLinkRepository.manager.transaction(
        "READ COMMITTED", async (manager): Promise<AuthorizedDownload> => {
          await lockDownloadOwner(manager, expected.userId);
          const link = await lockDownloadLink(manager, expected, true);
          if (link.password !== expected.password) throw unavailable();
          const root = await validateDownloadRoot(manager, link);
          assertDownloadConnected(signal);

          if (releaseArchive) {
            await this.checkPublicDownloadPolicy(manager, link, signal, false);
            const archive = await this.preparePublicArchive(manager, link, root, signal);
            await this.checkPublicDownloadPolicy(manager, link, signal, true);
            return { ...archive, release: releaseArchive };
          }

          const file = await this.lockPublicOriginal(manager, link, root, fileId);
          if (!isPublicMimeAllowed(this.policy, file.mimeType)) throw unavailable();
          let size: number;
          try {
            fd = this.storageService.openReadOnlyFileSecure(this.storageService.resolveFilePath(file));
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || !Number.isSafeInteger(stat.size) || stat.size < 0 ||
                stat.nlink !== 1) throw unavailable();
            size = stat.size;
          } catch {
            throw unavailable();
          }
          if (!isPublicSizeAllowed(this.policy, size)) throw unavailable();
          const range = parseRangeHeader(rangeHeader, size);
          assertDownloadConnected(signal);
          if (range.type === "unsatisfiable") {
            await this.checkPublicDownloadPolicy(manager, link, signal, false);
            return { kind: "unsatisfiable", file, size };
          }
          await this.checkPublicDownloadPolicy(manager, link, signal, true);
          return { kind: "file", file, fd, size, range };
        },
      );
      // Transfer ownership only after the transaction manager confirms COMMIT.
      if (admission.kind === "file") fd = undefined;
      if (admission.kind === "archive") releaseArchive = undefined;
      return admission;
    } catch (error) {
      if (error instanceof NotFoundException) throw unavailable();
      return throwDownloadError(error);
    } finally {
      releaseArchive?.();
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  private async lockPublicOriginal(
    manager: EntityManager, link: ShareLinkEntity, root: FileEntity, fileId?: number,
  ): Promise<FileEntity> {
    if (fileId === undefined) return root;
    if (!root.isFolder) {
      if (fileId !== root.id) throw unavailable();
      return root;
    }
    const file = await lockDownloadTarget(manager, link.userId, fileId);
    if (file.isFolder) throw unavailable();
    await lockVisibleDownloadPath(manager, link.userId, file.parentId, root.folderId!);
    return file;
  }

  private async acquirePublicArchiveSlot(root: FileEntity): Promise<() => void> {
    if (this.activePublicArchives >= MAX_ACTIVE_PUBLIC_ARCHIVES) {
      // Snapshot visibility without waiting on the in-flight download's link lock.
      if (!root.isFolder) throw unavailable();
      await assertVisibleShareTarget(this.fileRepository.manager, root, false);
      throw new HttpException("Archive server is busy", HttpStatus.TOO_MANY_REQUESTS);
    }
    this.activePublicArchives++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activePublicArchives--;
    };
  }

  private async checkPublicDownloadPolicy(
    manager: EntityManager, link: ShareLinkEntity, signal: AbortSignal | undefined,
    consume: boolean,
  ): Promise<void> {
    assertDownloadConnected(signal);
    const predicate = `id = :id AND "isActive" AND "userId" = :userId AND "fileId" = :fileId
      AND ("expiresAt" IS NULL OR "expiresAt" > clock_timestamp())
      AND ("maxDownloads" IS NULL OR "downloadCount" < "maxDownloads")
      AND "password" IS NOT DISTINCT FROM :password
      AND ("password" IS NULL OR "lockedUntil" IS NULL OR "lockedUntil" <= clock_timestamp())`;
    const parameters = {
      id: link.id, userId: link.userId, fileId: link.fileId, password: link.password,
    };
    if (consume) {
      const result = await manager.createQueryBuilder().update(ShareLinkEntity).set({
        downloadCount: () => `"downloadCount" + 1`,
        updatedAt: () => "clock_timestamp()",
      }).where(predicate, parameters).returning(["id"]).execute();
      if (result.raw?.length !== 1) throw unavailable();
    } else {
      const row = await manager.createQueryBuilder(ShareLinkEntity, "link")
        .select("link.id").where(predicate, parameters).getRawOne();
      if (!row) throw unavailable();
    }
    assertDownloadConnected(signal);
  }

  private async preparePublicArchive(
    manager: EntityManager, link: ShareLinkEntity, root: FileEntity, signal?: AbortSignal,
  ): Promise<Omit<PublicArchiveAdmission, "release">> {
    const deadline = performance.now() + PUBLIC_ZIP_TIMEOUT_MS;
    const members = await planPublicZip(manager, link.userId, root.folderId!, signal, deadline);
    const policyIssue = publicArchiveIssue(this.policy, members);
    if (policyIssue === "member") throw unavailable();
    if (policyIssue === "total") throw new BadRequestException("Public archive size limit exceeded");
    const identities = new Map<PublicZipMember, PublicZipIdentity>();
    let openedMembers = 0;
    for (const member of members) {
      if (member.isFolder) continue;
      if (openedMembers > 0 && openedMembers % 32 === 0) await setImmediate();
      assertDownloadConnected(signal);
      if (performance.now() >= deadline) throw new BadRequestException("Archive planning timed out");
      const opened = openPublicZipMember(this.storageService, member);
      openedMembers++;
      try {
        identities.set(member, opened.identity);
      } finally {
        fs.closeSync(opened.fd);
      }
    }
    if (performance.now() >= deadline) throw new BadRequestException("Archive planning timed out");
    return {
      kind: "archive",
      name: `${root.name || "folder"}.zip`,
      members,
      beforeDirectory: (member) => this.assertAdmittedArchiveDirectory(link, root.folderId!, member, signal),
      openFile: (member) => this.openAdmittedArchiveMember(
        link, root.folderId!, member, identities.get(member), signal,
      ),
    };
  }

  private async openAdmittedArchiveMember(
    expected: ShareLinkEntity, folderId: number, member: PublicZipMember,
    identity: PublicZipIdentity | undefined, signal?: AbortSignal,
  ): Promise<{ fd: number; stat: fs.Stats }> {
    if (!identity || member.fileId === null) throw unavailable();
    const fileId = member.fileId;
    let fd: number | undefined;
    try {
      assertDownloadConnected(signal);
      const opened = await this.shareLinkRepository.manager.transaction("READ COMMITTED", async (manager) => {
        await lockDownloadOwner(manager, expected.userId);
        const link = await lockDownloadLink(manager, expected, false);
        const root = await validateDownloadRoot(manager, link);
        if (!root.isFolder || root.folderId !== folderId || link.password !== expected.password)
          throw unavailable();
        const file = await lockDownloadTarget(manager, link.userId, fileId);
        if (file.isFolder || file.parentId !== member.parentId ||
            file.storagePath !== member.storagePath || file.storageLocationId !== member.storageLocationId ||
            file.relativeObjectKey !== member.relativeObjectKey || Number(file.size) !== member.size ||
            !isPublicMimeAllowed(this.policy, file.mimeType))
          throw unavailable();
        await lockVisibleDownloadPath(manager, link.userId, file.parentId, folderId);
        assertDownloadConnected(signal);
        const result = openPublicZipMember(this.storageService, member, identity);
        fd = result.fd;
        assertDownloadConnected(signal);
        return result;
      });
      fd = undefined;
      return opened;
    } catch (error) {
      return throwDownloadError(error);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  private async assertAdmittedArchiveDirectory(
    expected: ShareLinkEntity, folderId: number, member: PublicZipMember, signal?: AbortSignal,
  ): Promise<void> {
    try {
      assertDownloadConnected(signal);
      const memberId = member.folderId;
      if (memberId === null) throw unavailable();
      await this.shareLinkRepository.manager.transaction("READ COMMITTED", async (manager) => {
        await lockDownloadOwner(manager, expected.userId);
        const link = await lockDownloadLink(manager, expected, false);
        const root = await validateDownloadRoot(manager, link);
        if (!root.isFolder || root.folderId !== folderId || link.password !== expected.password)
          throw unavailable();
        if (memberId === folderId) return;
        const folder = await manager.findOne(FolderEntity, {
          where: { id: memberId, userId: link.userId, isDeleted: false },
          lock: { mode: "pessimistic_read" },
        });
        if (!folder || folder.parentId !== member.parentId) throw unavailable();
        await lockVisibleDownloadPath(manager, link.userId, folder.id, folderId);
        assertDownloadConnected(signal);
      });
    } catch (error) {
      throwDownloadError(error);
    }
  }

  async streamAdmittedPublicArchive(plan: PublicArchiveAdmission, destination: Writable): Promise<void> {
    await streamArchiveMembers(plan.members, this.storageService, destination, {
      pathFor: (member) => member.logicalPath || "./",
      beforeEntry: async (member) => {
        if (member.isFolder) await plan.beforeDirectory?.(member as PublicZipMember);
      },
      openFile: (member) => plan.openFile(member as PublicZipMember),
      forceZip64: plan.members.reduce((bytes, member) => bytes + BigInt(member.size), 0n) >= 0xffffffffn,
    });
    if (!destination.destroyed) await finished(destination, { cleanup: true, readable: false });
  }

  /**
   * Atomically check the download policy and increment the counter.
   *
   * A single `UPDATE ... RETURNING` enforces, under the row's lock, all of:
   *  - link active
   *  - not expired (`expiresAt` NULL = never expires)
   *  - download limit not yet reached (`maxDownloads` NULL = unlimited)
   *
   * Exactly one row is returned when the download is allowed (counter advanced
   * by 1); zero rows when it must be rejected (not found / revoked / expired /
   * limit exhausted). Because the check and the increment run in one statement,
   * concurrent downloaders can never push `downloadCount` past `maxDownloads`,
   * and repeated HTTP Range requests on the same link each consume the single
   * shared counter (no bypass via Range/resume).
   */
  async incrementDownloadCount(token: string): Promise<{
    downloadCount: number;
  }> {
    const result = await this.shareLinkRepository
      .createQueryBuilder("share")
      .update()
      .set({
        downloadCount: () => `"downloadCount" + 1`,
        updatedAt: () => `NOW()`,
      })
      .where(
        `"token" = :token AND "isActive" = true AND ("expiresAt" IS NULL OR "expiresAt" > NOW())`,
        { token },
      )
      .andWhere(`("maxDownloads" IS NULL OR "downloadCount" < "maxDownloads")`)
      .returning(["downloadCount"])
      .execute();

    if (!result?.raw?.length) {
      throw new NotFoundException("Share link not found or expired");
    }

    return result.raw[0] as { downloadCount: number };
  }

  /**
   * Returns every live member of a shared folder subtree that would belong to a
   * folder archive, together with its logical archive path.
   *
   * Scope rules are identical to `listSharedChildren` / `resolveSharedFolderFile`:
   *  - root must be a live folder mirror (`folderId` NOT NULL);
   *  - every ancestor must be owned by the same active user and not soft-deleted;
   *  - every folder in the subtree must have a live mirror row;
   *  - soft-deleted files/folders are excluded;
   *  - legacy `folderId = NULL` mirrors fail closed (no backfill).
   *
   * Archive entry names are logical paths only and never contain absolute
   * filesystem paths or `..` traversal (see `safeArchivePath`).
   */
  async listArchiveMembers(share: ShareLinkEntity): Promise<
    Array<{
      folderId: number;
      name: string;
      logicalPath: string;
      isFolder: boolean;
      storagePath: string | null;
      storageLocationId: string | null;
      relativeObjectKey: string | null;
      size: number;
    }>
  > {
    if (!share.file.isFolder || !share.file.folderId) {
      throw new BadRequestException("Share link does not reference a folder");
    }

    const rows = await this.fileRepository.query(
      `${this.folderSubtreeSql()}
       SELECT folder.id AS "folderId", folder.name AS "name", true AS "isFolder",
         NULL::varchar AS "storagePath", NULL::uuid AS "storageLocationId", NULL::text AS "relativeObjectKey", NULL::bigint AS "size",
         folder."parentId" AS "parentId"
       FROM folders folder
       JOIN subtree parent ON folder."parentId" = parent.id
       JOIN files mirror ON mirror."folderId" = folder.id
         AND mirror."userId" = $2 AND mirror."isFolder" = true AND mirror."isDeleted" = false
       WHERE folder."userId" = $2 AND folder."isDeleted" = false
       UNION ALL
       SELECT folder.id AS "folderId", folder.name AS "name", true AS "isFolder",
         NULL::varchar AS "storagePath", NULL::uuid AS "storageLocationId", NULL::text AS "relativeObjectKey", NULL::bigint AS "size",
         folder."parentId" AS "parentId"
       FROM folders folder
       JOIN subtree root ON root.id = $1
       JOIN files mirror ON mirror."folderId" = folder.id
         AND mirror."userId" = $2 AND mirror."isFolder" = true AND mirror."isDeleted" = false
       WHERE folder.id = $1 AND folder."userId" = $2 AND folder."isDeleted" = false
       UNION ALL
       SELECT file.id AS "folderId", file.name AS "name", false AS "isFolder",
         file."storagePath", file."storageLocationId", file."relativeObjectKey", file."size",
         file."parentId" AS "parentId"
       FROM files file
       JOIN subtree parent ON file."parentId" = parent.id
       WHERE file."userId" = $2 AND file."isDeleted" = false AND file."isFolder" = false`,
      [share.file.folderId, share.userId],
    );

    const folderRows = rows.filter((r: any) => r.isFolder);
    const folderPathMap = new Map<number, string>();
    folderPathMap.set(share.file.folderId, "");

    const orderedFolders = folderRows.sort((a: any, b: any) => {
      const depthA = a.parentId ? (folderPathMap.get(a.parentId) ?? "") : "";
      const depthB = b.parentId ? (folderPathMap.get(b.parentId) ?? "") : "";
      return depthA.length - depthB.length;
    });
    for (const row of orderedFolders) {
      if (row.folderId === share.file.folderId) continue;
      const parentPath = row.parentId
        ? (folderPathMap.get(row.parentId) ?? "")
        : "";
      folderPathMap.set(
        row.folderId,
        parentPath ? `${parentPath}/${row.name}` : row.name,
      );
    }

    return rows.map((row: any) => {
      const parentPath = row.parentId
        ? (folderPathMap.get(row.parentId) ?? "")
        : "";
      const logicalPath = row.isFolder
        ? (folderPathMap.get(row.folderId) ?? row.name)
        : parentPath
          ? `${parentPath}/${row.name}`
          : row.name;
      return {
        folderId: row.folderId,
        name: row.name,
        logicalPath,
        isFolder: row.isFolder,
        storagePath: row.storagePath as string | null,
        storageLocationId: row.storageLocationId as string | null,
        relativeObjectKey: row.relativeObjectKey as string | null,
        size: Number(row.size ?? 0),
      };
    });
  }

  /**
   * Build a logical archive entry name from a relative path.
   * Rejects absolute paths, `..` segments and platform-specific escape
   * sequences. The result is used only as a ZIP entry name — it never maps a
   * storage filesystem path.
   */
  static safeArchivePath(relativePath: string): string {
    if (!relativePath) return "";
    if (path.isAbsolute(relativePath)) {
      throw new BadRequestException("Invalid archive path");
    }
    const normalized = relativePath.replace(/\\/g, "/").split("/");
    const parts: string[] = [];
    for (const part of normalized) {
      if (part === "" || part === ".") continue;
      if (part === "..") {
        throw new BadRequestException("Invalid archive path");
      }
      parts.push(part);
    }
    if (parts.length === 0) {
      throw new BadRequestException("Invalid archive path");
    }
    return parts.join("/");
  }

  private folderSubtreeSql(): string {
    return `
      WITH RECURSIVE ancestors AS (
        SELECT id, "parentId", "userId", "isDeleted"
        FROM folders WHERE id = $1
        UNION
        SELECT parent.id, parent."parentId", parent."userId", parent."isDeleted"
        FROM folders parent
        JOIN ancestors child ON parent.id = child."parentId"
      ), valid_root AS (
        SELECT $1::integer AS id
        WHERE EXISTS (SELECT 1 FROM ancestors WHERE id = $1)
          AND EXISTS (SELECT 1 FROM ancestors WHERE "parentId" IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM ancestors ancestor
            LEFT JOIN files mirror ON mirror."folderId" = ancestor.id
              AND mirror."userId" = $2 AND mirror."isFolder" = true
              AND mirror."isDeleted" = false
            WHERE ancestor."userId" <> $2 OR ancestor."isDeleted" = true
              OR mirror.id IS NULL
          )
      ), subtree AS (
        SELECT f.id
        FROM folders f
        JOIN valid_root root ON root.id = f.id
        JOIN files mirror ON mirror."folderId" = f.id
          AND mirror."userId" = $2 AND mirror."isFolder" = true
          AND mirror."isDeleted" = false
        WHERE f.id = $1 AND f."userId" = $2 AND f."isDeleted" = false
        UNION
        SELECT child.id
        FROM folders child
        JOIN subtree parent ON child."parentId" = parent.id
        JOIN files mirror ON mirror."folderId" = child.id
          AND mirror."userId" = $2 AND mirror."isFolder" = true
          AND mirror."isDeleted" = false
        WHERE child."userId" = $2 AND child."isDeleted" = false
      )`;
  }

  async listSharedChildren(
    token: string,
    query: SharedChildrenQueryDto,
    password?: string,
  ) {
    return this.withVisibleShare(token, true, async (share, manager) => {
      if (share.password) {
        if (!password || password.length > 1024)
          throw new BadRequestException("Password is required or invalid");
        await this.checkSharePassword(share, password, manager.getRepository(ShareLinkEntity));
      }
      if (!share.file.isFolder || !share.file.folderId)
        throw new BadRequestException("Share link does not reference a folder");

      const parentId = query.parentId ?? share.file.folderId;
      await lockVisibleDownloadPath(manager, share.userId, parentId, share.file.folderId);
      const limit = query.limit ?? 50;
      const offset = query.offset ?? 0;
      const rows = await manager.query(
        `SELECT * FROM (
          SELECT folder.id, folder.name, 'folder'::text AS kind,
            NULL::bigint AS size, NULL::varchar AS "mimeType", folder."createdAt"
          FROM folders folder
          WHERE folder."parentId" = $1 AND folder."userId" = $2 AND NOT folder."isDeleted"
            AND EXISTS (
              SELECT 1 FROM files mirror WHERE mirror."folderId" = folder.id
                AND mirror."userId" = $2 AND mirror."isFolder" AND NOT mirror."isDeleted"
                AND mirror."parentId" = folder."parentId"
            )
          UNION ALL
          SELECT file.id, file.name, 'file'::text AS kind,
            file.size, file."mimeType", file."createdAt"
          FROM files file
          WHERE file."parentId" = $1 AND file."userId" = $2
            AND NOT file."isDeleted" AND NOT file."isFolder"
        ) AS children
        ORDER BY kind DESC, name ASC, id ASC
        LIMIT $3 OFFSET $4`,
        [parentId, share.userId, limit + 1, offset],
      );

      return { parentId, items: rows.slice(0, limit), limit, offset, hasMore: rows.length > limit };
    });
  }

  async resolveSharedFolderFile(
    share: ShareLinkEntity,
    fileId: number,
  ): Promise<FileEntity> {
    if (!share.file.isFolder || !share.file.folderId) {
      throw new NotFoundException("Shared file not found");
    }
    const file = await this.fileRepository.findOne({
      where: {
        id: fileId,
        userId: share.userId,
        isDeleted: false,
        isFolder: false,
      },
    });
    if (!file) throw new NotFoundException("Shared file not found");
    const allowed = await this.fileRepository.query(
      `${this.folderSubtreeSql()}
       SELECT 1 FROM files file
       JOIN subtree parent ON file."parentId" = parent.id
       WHERE file.id = $3 AND file."userId" = $2
         AND file."isDeleted" = false AND file."isFolder" = false
       LIMIT 1`,
      [share.file.folderId, share.userId, fileId],
    );
    if (allowed.length !== 1)
      throw new NotFoundException("Shared file not found");
    return file;
  }

  async incrementFolderDownloadCount(
    token: string,
    fileId: number,
  ): Promise<{ downloadCount: number }> {
    const rows = await this.shareLinkRepository.query(
      `WITH RECURSIVE share_context AS (
        SELECT share."userId", root_mirror."folderId" AS "rootId"
        FROM share_links share
        JOIN files root_mirror ON root_mirror.id = share."fileId"
          AND root_mirror."folderId" IS NOT NULL
          AND root_mirror."userId" = share."userId"
          AND root_mirror."isFolder" = true AND root_mirror."isDeleted" = false
        JOIN users owner ON owner.id = share."userId" AND owner."isActive" = true
        WHERE share.token = $1 AND share."isActive" = true
          AND (share."expiresAt" IS NULL OR share."expiresAt" > NOW())
      ), ancestors AS (
        SELECT folder.id, folder."parentId", folder."userId", folder."isDeleted"
        FROM folders folder
        JOIN share_context context ON context."rootId" = folder.id
        UNION
        SELECT parent.id, parent."parentId", parent."userId", parent."isDeleted"
        FROM folders parent
        JOIN ancestors child ON parent.id = child."parentId"
      ), valid_root AS (
        SELECT context."rootId", context."userId"
        FROM share_context context
        WHERE EXISTS (SELECT 1 FROM ancestors WHERE id = context."rootId")
          AND EXISTS (SELECT 1 FROM ancestors WHERE "parentId" IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM ancestors ancestor
            LEFT JOIN files mirror ON mirror."folderId" = ancestor.id
              AND mirror."userId" = context."userId" AND mirror."isFolder" = true
              AND mirror."isDeleted" = false
            WHERE ancestor."userId" <> context."userId" OR ancestor."isDeleted" = true
              OR mirror.id IS NULL
          )
      ), subtree AS (
        SELECT root."rootId" AS id FROM valid_root root
        UNION
        SELECT child.id FROM folders child
        JOIN subtree parent ON child."parentId" = parent.id
        JOIN valid_root root ON true
        JOIN files mirror ON mirror."folderId" = child.id
          AND mirror."userId" = root."userId" AND mirror."isFolder" = true
          AND mirror."isDeleted" = false
        WHERE child."userId" = root."userId" AND child."isDeleted" = false
      ), allowed AS (
        SELECT 1 FROM files file
        JOIN subtree parent ON file."parentId" = parent.id
        JOIN share_links share ON share.token = $1
        WHERE file.id = $2 AND file."userId" = share."userId"
          AND file."isDeleted" = false AND file."isFolder" = false
      )
      UPDATE share_links
      SET "downloadCount" = "downloadCount" + 1, "updatedAt" = NOW()
      WHERE token = $1 AND "isActive" = true
        AND ("expiresAt" IS NULL OR "expiresAt" > NOW())
        AND ("maxDownloads" IS NULL OR "downloadCount" < "maxDownloads")
        AND EXISTS (SELECT 1 FROM allowed)
      RETURNING "downloadCount"`,
      [token, fileId],
    );
    const returnedRows = Array.isArray(rows[0]) ? rows[0] : rows;
    if (!returnedRows.length) {
      throw new NotFoundException("Share link not found or expired");
    }
    return returnedRows[0] as { downloadCount: number };
  }

  /**
   * Atomic admission for a whole-folder ZIP archive request.
   *
   * Semantics match `incrementFolderDownloadCount` but the scope predicate is
   * the shared folder root itself (not a specific descendant file): one ZIP
   * request consumes exactly ONE slot, regardless of how many members the
   * archive contains. The slot is final — it is never returned on archive,
   * stream or client-abort failure.
   */
  async incrementFolderArchiveDownloadCount(
    token: string,
  ): Promise<{ downloadCount: number }> {
    const rows = await this.shareLinkRepository.query(
      `WITH RECURSIVE share_context AS (
        SELECT share."userId", root_mirror."folderId" AS "rootId"
        FROM share_links share
        JOIN files root_mirror ON root_mirror.id = share."fileId"
          AND root_mirror."folderId" IS NOT NULL
          AND root_mirror."userId" = share."userId"
          AND root_mirror."isFolder" = true AND root_mirror."isDeleted" = false
        JOIN users owner ON owner.id = share."userId" AND owner."isActive" = true
        WHERE share.token = $1 AND share."isActive" = true
          AND (share."expiresAt" IS NULL OR share."expiresAt" > NOW())
      ), ancestors AS (
        SELECT folder.id, folder."parentId", folder."userId", folder."isDeleted"
        FROM folders folder
        JOIN share_context context ON context."rootId" = folder.id
        UNION
        SELECT parent.id, parent."parentId", parent."userId", parent."isDeleted"
        FROM folders parent
        JOIN ancestors child ON parent.id = child."parentId"
      ), valid_root AS (
        SELECT context."rootId", context."userId"
        FROM share_context context
        WHERE EXISTS (SELECT 1 FROM ancestors WHERE id = context."rootId")
          AND EXISTS (SELECT 1 FROM ancestors WHERE "parentId" IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM ancestors ancestor
            LEFT JOIN files mirror ON mirror."folderId" = ancestor.id
              AND mirror."userId" = context."userId" AND mirror."isFolder" = true
              AND mirror."isDeleted" = false
            WHERE ancestor."userId" <> context."userId" OR ancestor."isDeleted" = true
              OR mirror.id IS NULL
          )
      ), allowed AS (
        SELECT 1 FROM valid_root
      )
      UPDATE share_links
      SET "downloadCount" = "downloadCount" + 1, "updatedAt" = NOW()
      WHERE token = $1 AND "isActive" = true
        AND ("expiresAt" IS NULL OR "expiresAt" > NOW())
        AND ("maxDownloads" IS NULL OR "downloadCount" < "maxDownloads")
        AND EXISTS (SELECT 1 FROM allowed)
      RETURNING "downloadCount"`,
      [token],
    );
    const returnedRows = Array.isArray(rows[0]) ? rows[0] : rows;
    if (!returnedRows.length) {
      throw new NotFoundException("Share link not found or expired");
    }
    return returnedRows[0] as { downloadCount: number };
  }

  async revokeShare(userId: number, shareId: number) {
    return this.shareLinkRepository.manager.transaction(async manager => {
      // Preserve owner -> share lock order and idempotent already-revoked response.
      await lockDownloadOwner(manager,userId);
      const repository = manager.getRepository(ShareLinkEntity);
      const share = await repository.findOne({where:{id:shareId,userId}, lock:{mode:"pessimistic_write"}});
      if (!share) throw new NotFoundException("Share link not found");
      if (share.isActive) {
        // Update only revocation flag, never overwrite concurrent counters.
        const result = await repository.update({id:shareId,userId},{isActive:false});
        if (result.affected !== 1) throw new NotFoundException("Share link not found");
        await recordFileActivity(manager,userId,share.fileId,"share-revoke",`share:${shareId}`);
      }
      return { message: "Share link revoked successfully" };
    });
  }

  async listManagedShares(actor: UserInfo, query: Record<string, unknown>) {
    return this.shareLinkRepository.manager.transaction(async manager => {
      await manager.query("SET LOCAL statement_timeout='5000ms'");
      await manager.query("SET LOCAL lock_timeout='1000ms'");
      return readManagedShares(manager,actor,query,this.policy);
    });
  }

  async listUserShares(userId: number) {
    const shares = await this.shareLinkRepository.find({
      where: { userId, isActive: true },
      relations: ["file"],
      order: { createdAt: "DESC" },
    });

    return shares;
  }

  async getShareById(userId: number, shareId: number) {
    const share = await this.shareLinkRepository.findOne({
      where: { id: shareId, userId },
      relations: ["file"],
    });

    if (!share) {
      throw new NotFoundException("Share link not found");
    }

    return share;
  }

  /**
   * Stream a ZIP archive of every live member inside a shared folder subtree.
   *
   * Memory model: bounded. Member file contents are never read into memory as a
   * whole — each member is opened with the same symlink-safe, storage-root
   * confined pattern used by `downloadShare` (`storageService.ensureWithinStorageRoot`
   * → `realpathSync` → `openSync(O_RDONLY | O_NOFOLLOW)` → `fstat` isFile) and
   * piped into the archive through `archiver`. Only metadata and entry names
   * are held in memory.
   *
   * Archive entry names are logical relative paths produced by
   * `safeArchivePath` and never contain absolute filesystem paths or `..`
   * traversal. Empty live folders are included as directory entries.
   *
   * This method is infrastructure-only: it does NOT touch the download counter
   * or maxDownloads. Callers decide admission timing.
   */
  async streamFolderArchive(
    share: ShareLinkEntity,
    destination: Writable,
  ): Promise<void> {
    const members = await this.listArchiveMembers(share);
    return streamArchiveMembers(members, this.storageService, destination, {
      pathFor: (member) => SharingService.safeArchivePath(member.logicalPath) || member.logicalPath || "./",
    });
  }
}
