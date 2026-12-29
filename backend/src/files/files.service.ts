import { recordFileActivity } from "../activity/activity-store";
import { FILE_VERSION_PUBLICATION, queueVersionedFilesForDeletion } from "./file-version-store";
import { findOwnerAdmissionReceipt, ownerAdmissionOperation, recordOwnerAdmissionReceipt } from "../uploads/owner-admission-replay";
import { parseDatabaseSize } from "../common/database-size";
import {
  Injectable,
  Inject,
  Optional,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
  Logger,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository, In, QueryRunner } from "typeorm";
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { FileEntity } from "../entities/file.entity";
import { FolderEntity } from "../entities/folder.entity";
import { StorageService } from "../storage/storage.service";
import { UsersService } from "../users/users.service";
import { allocateNamespaceName } from "./namespace-name";
import { SEARCH_TYPE_EXTENSIONS, SearchFilters, searchFilters, searchQuery } from "./search-input";
import { assertVisibleAncestors, folderSubtreeDepth } from "./file-visibility";
import {
  assertTrashGeneration,
  assertTrashSnapshot,
  captureOriginalParentPath,
  resolveRestoreDestination,
  trashSnapshotToken,
} from "./trash-identity";
import { FileCopyAdmissionService } from "./file-copy-admission.service";
import {
  canAddStorageBytes,
  readStorageCommitments,
} from "../storage/storage-accounting";

@Injectable()
export class FilesService {
  private readonly logger = new Logger(FilesService.name);

  constructor(
    @InjectRepository(FileEntity)
    private fileRepository: Repository<FileEntity>,
    @InjectRepository(FolderEntity)
    private folderRepository: Repository<FolderEntity>,
    private storageService: StorageService,
    private usersService: UsersService,
    @Optional()
    private readonly fileCopyAdmission?: FileCopyAdmissionService,
    @Optional() @Inject(FILE_VERSION_PUBLICATION) private readonly versionPublication=false,
  ) {}

  private validateDisplayName(name: string): string {
    if (typeof name !== "string") {
      throw new BadRequestException("Invalid file name");
    }
    const trimmed = name.trim();
    if (
      !trimmed ||
      trimmed.length > 255 ||
      /[\\/]/u.test(trimmed) ||
      Array.from(trimmed).some((character) => {
        const code = character.charCodeAt(0);
        return code < 32 || code === 127;
      }) ||
      trimmed === "." ||
      trimmed === ".."
    ) {
      throw new BadRequestException("Invalid file name");
    }
    return trimmed;
  }

  private sumFileSizes(files: FileEntity[]): number {
    return files.reduce((total, file) => {
      const size = parseDatabaseSize(file.size, "Invalid file size metadata");
      const nextTotal = total + size;
      if (
        !Number.isSafeInteger(size) ||
        size < 0 ||
        !Number.isSafeInteger(nextTotal)
      ) {
        throw new BadRequestException("Invalid file size metadata");
      }
      return nextTotal;
    }, 0);
  }

  async findAll(
    userId: number,
    parentId?: number,
    search?: string,
    includeDeleted = false,
    limit = 20,
    offset = 0,
  ) {
    if (search !== undefined) {
      const result = await this.searchPage(
        userId,
        searchQuery(search, 1),
        limit,
        offset,
        { parentId: parentId ?? null },
      );
      return result.files.map((file) => ({
        ...file,
        isFolder: false,
        isDeleted: false,
      }));
    }
    let query = this.fileRepository
      .createQueryBuilder("file")
      .where("file.userId = :userId", { userId })
      .andWhere("file.isFolder = :isFolder", { isFolder: false });

    if (!includeDeleted) {
      query = query.andWhere("file.isDeleted = :isDeleted", {
        isDeleted: false,
      });
    }

    if (parentId) {
      query = query.andWhere("file.parentId = :parentId", { parentId });
    } else {
      query = query.andWhere("file.parentId IS NULL");
    }

    query.orderBy("file.isFolder", "DESC").addOrderBy("file.name", "ASC");

    return query.getMany();
  }

  async findFolders(userId: number, parentId?: number, includeDeleted = false) {
    let query = this.folderRepository
      .createQueryBuilder("folder")
      .where("folder.userId = :userId", { userId })
      .andWhere("folder.isDeleted = :isDeleted", { isDeleted: includeDeleted });

    if (parentId) {
      query = query.andWhere("folder.parentId = :parentId", { parentId });
    } else {
      query = query.andWhere("folder.parentId IS NULL");
    }

    query.orderBy("folder.name", "ASC");

    const folders = await query.getMany();
    if (folders.length === 0) return [];

    const mirrors = await this.fileRepository.find({
      where: {
        userId,
        folderId: In(folders.map((folder) => folder.id)),
        isFolder: true,
        isDeleted: includeDeleted,
      },
    });
    const mirrorByFolderId = new Map(
      mirrors.map((mirror) => [mirror.folderId, mirror.id]),
    );

    return folders.map((folder) => {
      const shareFileId = mirrorByFolderId.get(folder.id);
      if (!shareFileId) {
        throw new NotFoundException("Folder mirror not found");
      }
      return { ...folder, shareFileId };
    });
  }

  /**
   * Authorize a content read while the owner lock is held.
   * The caller must open the secure file descriptor inside access().
   * The transaction releases its lock after access() finishes.
   */
  async withVisibleContentFile<T>(
    userId: number,
    id: number,
    access: (
      file: FileEntity,
      manager: import("typeorm").EntityManager,
    ) => Promise<T> | T,
  ): Promise<T> {
    if (
      !Number.isSafeInteger(userId) ||
      userId <= 0 ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      id > 2147483647
    ) {
      throw new NotFoundException("File not found");
    }

    return this.fileRepository.manager
      .transaction(async (manager) => {
        await manager.query("SET LOCAL lock_timeout = '1500ms'");
        await manager.query("SET LOCAL statement_timeout = '2500ms'");

        const owners: Array<{ id: number }> = await manager.query(
          'SELECT id FROM users WHERE id=$1 AND "isActive"=TRUE FOR SHARE',
          [userId],
        );
        if (owners.length !== 1) {
          throw new NotFoundException("File not found");
        }

        const file = await manager.findOne(FileEntity, {
          where: { id, userId, isDeleted: false },
        });
        if (!file || file.isDeleted || file.isFolder || !file.storagePath) {
          throw new NotFoundException("File not found");
        }

        await assertVisibleAncestors(manager, userId, file.parentId ?? null);

        return access(file, manager);
      })
      .catch((error: unknown) => {
        const databaseError = error as {
          code?: unknown;
          driverError?: { code?: unknown };
        } | null;
        const code = databaseError?.driverError?.code ?? databaseError?.code;

        if (code === "55P03" || code === "57014") {
          throw new ServiceUnavailableException(
            "Content database wait timed out",
          );
        }

        throw error;
      });
  }

  async findOne(userId: number, id: number) {
    const file = await this.fileRepository.findOne({ where: { id, userId } });
    if (!file) {
      throw new NotFoundException("File not found");
    }
    return file;
  }

  async findFolder(userId: number, id: number) {
    const folder = await this.folderRepository.findOne({
      where: { id, userId, isDeleted: false },
    });
    if (!folder) {
      throw new NotFoundException("Folder not found");
    }
    const mirror = await this.fileRepository.findOne({
      where: { folderId: id, userId, isFolder: true, isDeleted: false },
    });
    if (!mirror) {
      throw new NotFoundException("Folder mirror not found");
    }
    return { ...folder, shareFileId: mirror.id };
  }

  async assertFolderOwnership(userId: number, folderId?: number | null) {
    if (!folderId) return;
    const folder = await this.folderRepository.findOne({
      where: { id: folderId, userId },
    });
    if (!folder) {
      throw new ForbiddenException("Target folder not found or access denied");
    }
  }

  async createFile(
    userId: number,
    name: string,
    size: number,
    mimeType: string,
    parentId?: number,
  ) {
    const displayName = this.validateDisplayName(name);
    const safeName = this.storageService.generateSafeFilename(displayName);
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new ForbiddenException("User not found");
    }

    const bytes = parseDatabaseSize(size, "Invalid file size metadata");

    await this.assertFolderOwnership(userId, parentId);

    const queryRunner =
      this.fileRepository.manager.connection.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction("READ COMMITTED");

    try {
      await queryRunner.manager.query(
        `SELECT id FROM users WHERE id=$1 FOR UPDATE`,
        [userId],
      );

      await assertVisibleAncestors(queryRunner.manager, userId, parentId ?? null);

      // The owner row is locked above. Direct creation charges new
      // bytes immediately, so admission must cover every existing
      // obligation: used storage plus active upload and copy
      // reservations. A plain storageUsed guard would ignore those
      // reservations and could silently overcommit the quota.
      const accounting = await readStorageCommitments(
        queryRunner.manager,
        userId,
      );

      if (accounting.isActive !== true) {
        throw new ForbiddenException("User not found");
      }

      if (!canAddStorageBytes(accounting, BigInt(bytes))) {
        throw new ForbiddenException("Storage quota exceeded");
      }

      const chosenName = await allocateNamespaceName(
        queryRunner.manager,
        userId,
        parentId,
        displayName,
        "file",
      );
      const file = queryRunner.manager.create(FileEntity, {
        name: chosenName,
        ...this.storageService.placementForPath(
          this.storageService.generatePath(userId, safeName),
        ),
        size,
        mimeType,
        isFolder: false,
        parentId,
        userId,
        user,
      });

      await queryRunner.manager.save(file);
      await this.usersService.updateStorageUsed(
        userId,
        size,
        queryRunner.manager,
      );

      await queryRunner.commitTransaction();

      return file;
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async createFolder(userId: number, name: string, parentId?: number, ownerRequestKey?: string) {
    if (!name || !name.trim()) {
      throw new BadRequestException("Folder name must not be empty");
    }

    const operation = ownerAdmissionOperation(userId, "folder", ownerRequestKey, [name, parentId ?? null]);
    await this.assertFolderOwnership(userId, parentId);

    const queryRunner =
      this.folderRepository.manager.connection.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      await queryRunner.manager.query(
        `SELECT id FROM users WHERE id=$1 FOR UPDATE`,
        [userId],
      );
      await assertVisibleAncestors(queryRunner.manager, userId, parentId ?? null, undefined, 255);
      const priorId = await findOwnerAdmissionReceipt(queryRunner.manager, operation);
      if (priorId !== undefined) {
        const file = await queryRunner.manager.findOne(FileEntity, { where: { id: priorId, userId, isFolder: true, isDeleted: false } });
        const folder = file?.folderId ? await queryRunner.manager.findOne(FolderEntity, { where: { id: file.folderId, userId, isDeleted: false } }) : null;
        if (!file || !folder || (folder.parentId ?? null) !== (parentId ?? null))
          throw new NotFoundException("Previously created folder is no longer at this location");
        await queryRunner.commitTransaction();
        return file;
      }
      const chosenName = await allocateNamespaceName(
        queryRunner.manager,
        userId,
        parentId,
        name,
        "folder",
      );
      const folder = queryRunner.manager.create(FolderEntity, {
        name: chosenName,
        isDeleted: false,
        parentId,
        userId,
      });

      await queryRunner.manager.save(folder);

      const file = queryRunner.manager.create(FileEntity, {
        name: chosenName,
        isFolder: true,
        isDeleted: false,
        parentId,
        folderId: folder.id,
        userId,
        version: 1,
      });

      await queryRunner.manager.save(file);
      await recordOwnerAdmissionReceipt(queryRunner.manager, operation, file.id);

      await queryRunner.commitTransaction();

      return file;
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async updateFile(
    userId: number,
    id: number,
    data: { name?: string; parentId?: number | null },
  ) {
    const name =
      data.name === undefined ? undefined : this.validateDisplayName(data.name);
    if (data.parentId !== undefined)
      await this.assertFolderOwnership(userId, data.parentId);
    return this.changeFilePlacement(userId, id, name, data.parentId, false);
  }

  private async changeFilePlacement(
    userId: number,
    id: number,
    name: string | undefined,
    parentId: number | null | undefined,
    restore: boolean,
  ): Promise<FileEntity & { parentPath?: string[] }> {
    const runner = this.fileRepository.manager.connection.createQueryRunner();
    try {
      await runner.connect();
      await runner.startTransaction();
      // Owner writers take the user lock before object and destination locks.
      await runner.manager.query(
        "SELECT id FROM users WHERE id=$1 FOR UPDATE",
        [userId],
      );
      const file = await runner.manager.findOne(FileEntity, {
        where: { id, userId },
        lock: { mode: "pessimistic_write" },
      });
      if (!file) throw new NotFoundException("File not found");
      if (file.isFolder)
        throw new BadRequestException(
          "Cannot update folder via files endpoint",
        );

      const previousParent = file.parentId ?? null;
      let destination = (parentId === undefined ? file.parentId : parentId) ?? null;
      let parentPath: string[] | undefined;
      if (restore) {
        const resolved = await resolveRestoreDestination(runner.manager, userId, destination);
        destination = resolved.parentId;
        parentPath = resolved.parentPath;
      } else {
        if (file.isDeleted) throw new ConflictException("File is in trash");
        await assertVisibleAncestors(runner.manager, userId, previousParent);
        if (destination !== previousParent) {
          await assertVisibleAncestors(runner.manager, userId, destination);
        }
      }
      if (
        (restore && file.isDeleted) ||
        (name !== undefined && name !== file.name) ||
        destination !== file.parentId
      ) {
        file.name = await allocateNamespaceName(
          runner.manager,
          userId,
          destination,
          name ?? file.name,
          "file",
          { fileId: id },
        );
      }
      file.parentId = destination ?? null;
      if (restore) {
        file.isDeleted = false;
        file.deletedAt = null;
        file.trashGeneration = null;
        file.originalParentPath = null;
      }
      await runner.manager.save(file);
      if (!restore && !file.isDeleted && previousParent !== (file.parentId ?? null)) {
        await recordFileActivity(runner.manager,userId,file.id,"move");
      }
      await runner.commitTransaction();
      return restore ? Object.assign(file, { parentPath }) : file;
    } catch (error) {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      throw error;
    } finally {
      await runner.release();
    }
  }

  async updateFolder(
    userId: number,
    id: number,
    data: { name?: string; parentId?: number | null },
  ) {
    if (data.name !== undefined && data.name !== null && !data.name.trim()) {
      throw new BadRequestException("Folder name must not be empty");
    }
    if (data.parentId !== undefined) {
      await this.assertFolderOwnership(userId, data.parentId);
      if (data.parentId !== null) {
        await this.assertNoCycle(id, data.parentId);
      }
    }

    const queryRunner =
      this.folderRepository.manager.connection.createQueryRunner();
    let transactionStarted = false;

    try {
      await queryRunner.connect();
      await queryRunner.startTransaction();
      transactionStarted = true;

      await queryRunner.manager.query(
        `SELECT id FROM users WHERE id=$1 FOR UPDATE`,
        [userId],
      );
      const folder = await queryRunner.manager.findOne(FolderEntity, {
        where: { id, userId },
        lock: { mode: "pessimistic_write" },
      });
      if (!folder) {
        throw new NotFoundException("Folder not found");
      }

      const mirror = await queryRunner.manager.findOne(FileEntity, {
        where: { folderId: id, userId, isFolder: true },
        lock: { mode: "pessimistic_write" },
      });
      if (!mirror) {
        throw new NotFoundException("Folder mirror not found");
      }

      const previousParent = folder.parentId ?? null;
      const destination =
        (data.parentId !== undefined ? data.parentId : folder.parentId) ?? null;
      if (folder.isDeleted) throw new ConflictException("Folder is in trash");
      await assertVisibleAncestors(queryRunner.manager, userId, previousParent);
      if (destination !== previousParent) {
        await assertVisibleAncestors(queryRunner.manager, userId, destination);
        const subtreeDepth = await folderSubtreeDepth(queryRunner.manager, userId, id);
        await assertVisibleAncestors(queryRunner.manager, userId, destination, undefined, 256 - subtreeDepth);
      }
      if (data.parentId != null) await this.assertNoCycle(id, data.parentId);
      const requested = data.name && data.name.trim() ? data.name : folder.name;
      if (requested !== folder.name || destination !== folder.parentId) {
        folder.name = await allocateNamespaceName(
          queryRunner.manager,
          userId,
          destination,
          requested,
          "folder",
          { folderId: id, fileId: mirror.id },
        );
        folder.parentId = destination;
        mirror.name = folder.name;
        mirror.parentId = destination;
      }

      await queryRunner.manager.save(folder);
      await queryRunner.manager.save(mirror);
      if (!folder.isDeleted && previousParent !== (folder.parentId ?? null)) {
        await recordFileActivity(queryRunner.manager,userId,mirror.id,"move");
      }
      await queryRunner.commitTransaction();
      return mirror;
    } catch (error) {
      if (transactionStarted) {
        await queryRunner.rollbackTransaction();
      }
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async assertNoCycle(folderId: number, targetParentId: number): Promise<void> {
    const descendantRows: { id: number }[] = await this.folderRepository.query(
      `
      WITH RECURSIVE descendants AS (
        SELECT id FROM folders WHERE id = $1 AND "userId" = (SELECT "userId" FROM folders WHERE id = $1)
        UNION ALL
        SELECT f.id FROM folders f
        INNER JOIN descendants d ON f."parentId" = d.id
      )
      SELECT id FROM descendants
    `,
      [folderId],
    );

    const descendantIds = new Set(descendantRows.map((r) => r.id));
    if (descendantIds.has(targetParentId)) {
      throw new BadRequestException("Cannot move folder into its own subtree");
    }
  }

  async removeFile(userId: number, id: number) {
    const runner = this.fileRepository.manager.connection.createQueryRunner();
    let transactionStarted = false;

    try {
      await runner.connect();
      await runner.startTransaction();
      transactionStarted = true;

      // All owner writers acquire the user lock before file locks.
      // This conflicts with thumbnail/preview readers' FOR SHARE.
      const owner: Array<{ id: number }> = await runner.manager.query(
        "SELECT id FROM users WHERE id=$1 FOR UPDATE",
        [userId],
      );
      if (owner.length !== 1) {
        throw new NotFoundException("File not found");
      }

      const file = await runner.manager.findOne(FileEntity, {
        where: { id, userId },
        lock: { mode: "pessimistic_write" },
      });
      if (!file) {
        throw new NotFoundException("File not found");
      }
      if (file.isFolder) {
        throw new BadRequestException(
          "Cannot delete folder via files endpoint",
        );
      }

      if (!file.isDeleted) {
        file.originalParentPath = await captureOriginalParentPath(runner.manager, userId, file.parentId);
        file.trashGeneration = randomUUID();
        file.isDeleted = true;
        file.deletedAt = new Date();
        await runner.manager.save(file);
      }

      await runner.commitTransaction();
      transactionStarted = false;
      return { message: "File moved to trash" };
    } catch (error) {
      if (transactionStarted) {
        await runner.rollbackTransaction();
      }
      throw error;
    } finally {
      await runner.release();
    }
  }

  async removeFolder(userId: number, id: number) {
    const queryRunner =
      this.folderRepository.manager.connection.createQueryRunner();
    let transactionStarted = false;

    try {
      await queryRunner.connect();
      await queryRunner.startTransaction();
      transactionStarted = true;
      await queryRunner.manager.query(
        `SELECT id FROM users WHERE id=$1 FOR UPDATE`,
        [userId],
      );
      const folder = await queryRunner.manager.findOne(FolderEntity, {
        where: { id, userId },
        lock: { mode: "pessimistic_write" },
      });
      if (!folder) {
        throw new NotFoundException("Folder not found");
      }
      const mirror = await queryRunner.manager.findOne(FileEntity, {
        where: { folderId: id, userId, isFolder: true },
        lock: { mode: "pessimistic_write" },
      });
      if (!mirror) {
        throw new NotFoundException("Folder mirror not found");
      }

      if (folder.isDeleted !== mirror.isDeleted) {
        throw new ConflictException("Folder trash state is inconsistent");
      }
      if (!folder.isDeleted) {
        const generation = randomUUID();
        const originalPath = await captureOriginalParentPath(queryRunner.manager, userId, folder.parentId, folder.id);
        const now = new Date();
        folder.isDeleted = true;
        folder.deletedAt = now;
        folder.trashGeneration = generation;
        folder.originalParentPath = originalPath;
        mirror.isDeleted = true;
        mirror.deletedAt = now;
        mirror.trashGeneration = generation;
        mirror.originalParentPath = originalPath;
        await queryRunner.manager.save(folder);
        await queryRunner.manager.save(mirror);
      }
      await queryRunner.commitTransaction();
      return { message: "Folder moved to trash" };
    } catch (error) {
      if (transactionStarted) {
        await queryRunner.rollbackTransaction();
      }
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async restoreFile(userId: number, id: number) {
    const file = await this.changeFilePlacement(userId, id, undefined, undefined, true);
    return { message: "File restored", name: file.name, parentId: file.parentId, parentPath: file.parentPath ?? [] };
  }

  async restoreFolder(userId: number, id: number) {
    const queryRunner =
      this.folderRepository.manager.connection.createQueryRunner();
    let transactionStarted = false;

    try {
      await queryRunner.connect();
      await queryRunner.startTransaction();
      transactionStarted = true;
      await queryRunner.manager.query(
        `SELECT id FROM users WHERE id=$1 FOR UPDATE`,
        [userId],
      );
      const folder = await queryRunner.manager.findOne(FolderEntity, {
        where: { id, userId },
        lock: { mode: "pessimistic_write" },
      });
      if (!folder) {
        throw new NotFoundException("Folder not found");
      }
      const mirror = await queryRunner.manager.findOne(FileEntity, {
        where: { folderId: id, userId, isFolder: true },
        lock: { mode: "pessimistic_write" },
      });
      if (!mirror) {
        throw new NotFoundException("Folder mirror not found");
      }

      const originalParent = folder.parentId ?? null;
      const subtreeDepth = await folderSubtreeDepth(queryRunner.manager, userId, id);
      const resolved = await resolveRestoreDestination(queryRunner.manager, userId, originalParent, folder.id, 256 - subtreeDepth);
      folder.parentId = resolved.parentId;
      mirror.parentId = resolved.parentId;
      if (folder.isDeleted || resolved.parentId !== originalParent) {
        folder.name = await allocateNamespaceName(
          queryRunner.manager,
          userId,
          folder.parentId,
          folder.name,
          "folder",
          { folderId: id, fileId: mirror.id },
        );
        mirror.name = folder.name;
      }

      folder.isDeleted = false;
      folder.deletedAt = null;
      folder.trashGeneration = null;
      folder.originalParentPath = null;
      mirror.isDeleted = false;
      mirror.deletedAt = null;
      mirror.trashGeneration = null;
      mirror.originalParentPath = null;
      await queryRunner.manager.save(folder);
      await queryRunner.manager.save(mirror);
      await queryRunner.commitTransaction();
      return { message: "Folder restored", name: folder.name, parentId: folder.parentId, parentPath: resolved.parentPath };
    } catch (error) {
      if (transactionStarted) {
        await queryRunner.rollbackTransaction();
      }
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  private rethrowTrashMutation(error: unknown): never {
    const databaseError = error as { code?: string; driverError?: { code?: string } } | null;
    if ((databaseError?.driverError?.code ?? databaseError?.code) === "40001") {
      // Never replay a destructive operation after waiting for a competing
      // owner writer; refresh and require a new explicit confirmation.
      throw new ConflictException("Trash changed; refresh and confirm again");
    }
    throw error;
  }

  async deleteFilePermanently(userId: number, id: number, expectedGeneration?: unknown) {
    const queryRunner =
      this.fileRepository.manager.connection.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    let fileToDelete: FileEntity | null = null;

    try {
      await queryRunner.manager.query(
        `SELECT id FROM users WHERE id=$1 FOR UPDATE`,
        [userId],
      );
      const file = await queryRunner.manager.findOne(FileEntity, {
        where: { id, userId },
        lock: { mode: "pessimistic_write" },
      });

      if (!file || file.isFolder) {
        throw new NotFoundException("File not found");
      }
      assertTrashGeneration(file, expectedGeneration);

      const queued=this.versionPublication ? await queueVersionedFilesForDeletion(queryRunner.manager,userId,[id]) : new Set<number>();
      fileToDelete=queued.has(id)?null:file;

      if (!queued.has(id)) await this.usersService.decrementStorageUsed(
        userId,
        file.size,
        queryRunner.manager,
      );
      await queryRunner.manager.delete(FileEntity, id);

      await queryRunner.commitTransaction();

      // Physical deletion AFTER successful commit — safe from rollback
      if (fileToDelete?.storagePath) {
        try {
          await this.storageService.deleteFile(
            this.storageService.resolveFilePath(fileToDelete, true),
          );
        } catch {
          this.logger.error("Failed to delete physical file");
        }
      }

      return { message: "File deleted permanently" };
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.rethrowTrashMutation(error);
    } finally {
      await queryRunner.release();
    }
  }

  async deleteFolderPermanently(userId: number, id: number, expectedGeneration?: unknown) {
    const queryRunner =
      this.folderRepository.manager.connection.createQueryRunner();
    let transactionStarted = false;
    let physicalFilesToDelete: FileEntity[] = [];

    try {
      await queryRunner.connect();
      await queryRunner.startTransaction("SERIALIZABLE");
      transactionStarted = true;
      await queryRunner.manager.query(
        `SELECT id FROM users WHERE id=$1 FOR UPDATE`,
        [userId],
      );
      const folder = await queryRunner.manager.findOne(FolderEntity, {
        where: { id, userId },
        lock: { mode: "pessimistic_write" },
      });

      if (!folder) {
        throw new NotFoundException("Folder not found");
      }

      assertTrashGeneration(folder, expectedGeneration);

      // Recursively collect all descendant folder IDs via CTE
      const descendantFolderRows: { id: number }[] =
        await queryRunner.manager.query(
          `
        WITH RECURSIVE descendants AS (
          SELECT id FROM folders WHERE id = $1 AND "userId" = $2
          UNION
          SELECT f.id FROM folders f
          INNER JOIN descendants d ON f."parentId" = d.id
          WHERE f."userId" = $2
        )
        SELECT id FROM descendants
      `,
          [id, userId],
        );

      const folderIdsToDelete = descendantFolderRows.map((r) => r.id);
      const lockedFolders = await queryRunner.manager.find(FolderEntity, {
        where: { id: In(folderIdsToDelete), userId },
        lock: { mode: "pessimistic_write" },
      });
      if (lockedFolders.length !== folderIdsToDelete.length) {
        throw new NotFoundException("Folder subtree is inconsistent");
      }

      // Collect all files in the subtree (excluding folder mirror records)
      const descendantFiles = await queryRunner.manager.find(FileEntity, {
        where: {
          userId,
          parentId: In(folderIdsToDelete),
          isFolder: false,
        },
        lock: { mode: "pessimistic_write" },
      });

      // Collect all folder mirror files (records where isFolder=true in subtree)
      const folderMirrorFiles = await queryRunner.manager.find(FileEntity, {
        where: {
          userId,
          folderId: In(folderIdsToDelete),
          isFolder: true,
        },
        lock: { mode: "pessimistic_write" },
      });
      const mirroredFolderIds = new Set(
        folderMirrorFiles.map((file) => file.folderId),
      );
      if (
        folderMirrorFiles.length !== folderIdsToDelete.length ||
        folderIdsToDelete.some((folderId) => !mirroredFolderIds.has(folderId))
      ) {
        throw new NotFoundException("Folder mirror not found");
      }

      const targetMirror = folderMirrorFiles.find(item => item.folderId === id);
      if (!targetMirror || !targetMirror.isDeleted || targetMirror.trashGeneration !== folder.trashGeneration) {
        throw new ConflictException("Folder trash state is inconsistent");
      }
      const queued=this.versionPublication ? await queueVersionedFilesForDeletion(queryRunner.manager,userId,descendantFiles.map(f=>f.id)) : new Set<number>();
      physicalFilesToDelete = descendantFiles.filter(f=>!queued.has(f.id));
      const allFileRecords = [...descendantFiles, ...folderMirrorFiles];
      const totalSize = this.sumFileSizes(physicalFilesToDelete);

      // Atomic quota decrement (inside transaction)
      await this.usersService.decrementStorageUsed(
        userId,
        totalSize,
        queryRunner.manager,
      );

      // Bulk delete all records (inside transaction)
      if (allFileRecords.length > 0) {
        await queryRunner.manager.delete(
          FileEntity,
          allFileRecords.map((f) => f.id),
        );
      }
      if (folderIdsToDelete.length > 0) {
        await queryRunner.manager.delete(FolderEntity, folderIdsToDelete);
      }

      await queryRunner.commitTransaction();

      // Physical deletion AFTER successful commit — safe from rollback
      for (const file of physicalFilesToDelete) {
        if (file.storagePath) {
          try {
            await this.storageService.deleteFile(
              this.storageService.resolveFilePath(file, true),
            );
          } catch {
            this.logger.error("Failed to delete physical file");
          }
        }
      }

      return { message: "Folder deleted permanently" };
    } catch (error) {
      if (transactionStarted) {
        await queryRunner.rollbackTransaction();
      }
      this.rethrowTrashMutation(error);
    } finally {
      await queryRunner.release();
    }
  }

  async getTrash(userId: number) {
    return this.fileRepository.manager.transaction(async manager => {
      // Return a consistent snapshot while owner mutations hold FOR UPDATE.
      await manager.query('SELECT id FROM users WHERE id=$1 FOR SHARE', [userId]);
      const files = await manager.find(FileEntity, {
        where: { userId, isDeleted: true, isFolder: false },
        order: { deletedAt: "DESC" },
      });
      const folders = await manager.find(FolderEntity, {
        where: { userId, isDeleted: true },
        order: { deletedAt: "DESC" },
      });
      // One sum for each explicitly deleted folder. UNION prevents cycles and
      // does not double count a descendant within a single folder subtree.
      const sizes: Array<{ id: number; size: string }> = folders.length ? await manager.query(
        `WITH RECURSIVE tree(root, id) AS (
           SELECT id, id FROM folders WHERE "userId"=$1 AND "isDeleted"
           UNION
           SELECT t.root, f.id FROM tree t JOIN folders f ON f."parentId"=t.id WHERE f."userId"=$1
         ) SELECT t.root AS id, COALESCE(sum(f.size), 0)::text AS size
           FROM tree t LEFT JOIN files f ON f."parentId"=t.id
             AND f."userId"=$1 AND NOT f."isFolder"
           GROUP BY t.root`,
        [userId],
      ) : [];
      const folderSizes = new Map(sizes.map(({ id, size }) => [id, size]));
      return {
        files,
        folders: folders.map(folder => ({ ...folder, size: folderSizes.get(folder.id) ?? null })),
        snapshotToken: trashSnapshotToken(userId, files, folders),
      };
    });
  }

  async emptyTrash(userId: number, expectedSnapshot?: unknown) {
    const queryRunner =
      this.fileRepository.manager.connection.createQueryRunner();
    let transactionStarted = false;
    let physicalFilesToDelete: FileEntity[] = [];

    try {
      await queryRunner.connect();
      await queryRunner.startTransaction("SERIALIZABLE");
      transactionStarted = true;
      await queryRunner.manager.query(
        `SELECT id FROM users WHERE id=$1 FOR UPDATE`,
        [userId],
      );
      const folderRows: { id: number }[] = await queryRunner.manager.query(
        `
        WITH RECURSIVE trash_folders AS (
          SELECT id FROM folders WHERE "userId" = $1 AND "isDeleted" = true
          UNION
          SELECT f.id FROM folders f
          INNER JOIN trash_folders t ON f."parentId" = t.id
          WHERE f."userId" = $1
        )
        SELECT id FROM trash_folders
      `,
        [userId],
      );
      const folderIds = folderRows.map((row) => row.id);

      let folderFiles: FileEntity[] = [];
      let folderMirrors: FileEntity[] = [];
      let lockedFolders: FolderEntity[] = [];
      if (folderIds.length > 0) {
        lockedFolders = await queryRunner.manager.find(FolderEntity, {
          where: { id: In(folderIds), userId },
          lock: { mode: "pessimistic_write" },
        });
        if (lockedFolders.length !== folderIds.length) {
          throw new NotFoundException("Trash folder subtree is inconsistent");
        }
      }

      const directlyTrashedFiles = await queryRunner.manager.find(FileEntity, {
        where: { userId, isDeleted: true, isFolder: false },
        lock: { mode: "pessimistic_write" },
      });
      if (folderIds.length > 0) {
        folderFiles = await queryRunner.manager.find(FileEntity, {
          where: { userId, parentId: In(folderIds), isFolder: false },
          lock: { mode: "pessimistic_write" },
        });
        folderMirrors = await queryRunner.manager.find(FileEntity, {
          where: { userId, folderId: In(folderIds), isFolder: true },
          lock: { mode: "pessimistic_write" },
        });
        const mirroredFolderIds = new Set(
          folderMirrors.map((file) => file.folderId),
        );
        if (
          folderMirrors.length !== folderIds.length ||
          folderIds.some((folderId) => !mirroredFolderIds.has(folderId))
        ) {
          throw new NotFoundException("Folder mirror not found");
        }
      }

      const directlyTrashedFolders = lockedFolders.filter(folder => folder.isDeleted);
      assertTrashSnapshot(expectedSnapshot, userId, directlyTrashedFiles, directlyTrashedFolders);
      if (directlyTrashedFolders.some(folder => {
        const mirror = folderMirrors.find(file => file.folderId === folder.id);
        return !mirror || !mirror.isDeleted || mirror.trashGeneration !== folder.trashGeneration;
      })) {
        throw new ConflictException("Folder trash state is inconsistent");
      }
      const ordinaryFiles = new Map<number, FileEntity>();
      for (const file of [...directlyTrashedFiles, ...folderFiles]) {
        ordinaryFiles.set(file.id, file);
      }
      const allOrdinaryFiles=[...ordinaryFiles.values()];
      const queued=this.versionPublication ? await queueVersionedFilesForDeletion(queryRunner.manager,userId,allOrdinaryFiles.map(f=>f.id)) : new Set<number>();
      physicalFilesToDelete = allOrdinaryFiles.filter(f=>!queued.has(f.id));
      const allFileRecords = [...allOrdinaryFiles, ...folderMirrors];
      const totalSize = this.sumFileSizes(physicalFilesToDelete);

      // Atomic quota decrement (inside transaction)
      await this.usersService.decrementStorageUsed(
        userId,
        totalSize,
        queryRunner.manager,
      );

      // Bulk delete all records (inside transaction)
      const fileIds = allFileRecords.map((f) => f.id);
      if (fileIds.length > 0) {
        await queryRunner.manager.delete(FileEntity, fileIds);
      }
      if (folderIds.length > 0) {
        await queryRunner.manager.delete(FolderEntity, folderIds);
      }

      await queryRunner.commitTransaction();

      // Physical deletion AFTER successful commit — safe from rollback
      for (const file of physicalFilesToDelete) {
        if (file.storagePath) {
          try {
            await this.storageService.deleteFile(
              this.storageService.resolveFilePath(file, true),
            );
          } catch {
            this.logger.error("Failed to delete physical file");
          }
        }
      }

      return { message: "Trash emptied" };
    } catch (error) {
      if (transactionStarted) {
        await queryRunner.rollbackTransaction();
      }
      this.rethrowTrashMutation(error);
    } finally {
      await queryRunner.release();
    }
  }

  /** Validate the destination and every ancestor inside the owner transaction. */
  private async assertCopyTargetVisible(
    manager: import("typeorm").EntityManager,
    userId: number,
    targetParentId?: number,
  ): Promise<void> {
    if (targetParentId == null) return;
    if (!Number.isSafeInteger(targetParentId) || targetParentId <= 0) {
      throw new ForbiddenException("Target folder unavailable");
    }

    const folder = await manager.findOne(FolderEntity, {
      where: { id: targetParentId, userId, isDeleted: false },
    });
    if (!folder) throw new ForbiddenException("Target folder unavailable");

    const mirror = await manager.findOne(FileEntity, {
      where: {
        folderId: targetParentId,
        userId,
        isFolder: true,
        isDeleted: false,
      },
    });
    if (!mirror || mirror.parentId !== folder.parentId) {
      throw new ForbiddenException("Target folder mirror unavailable");
    }

    await assertVisibleAncestors(manager, userId, folder.parentId ?? null);
  }

  async copyFile(
    userId: number,
    id: number,
    targetParentId?: number,
    signal?: AbortSignal,
  ) {
    const assertNotAborted = () => {
      if (signal?.aborted) {
        throw new ServiceUnavailableException("File copy cancelled");
      }
    };
    if (
      !Number.isSafeInteger(userId) ||
      userId <= 0 ||
      !Number.isSafeInteger(id) ||
      id <= 0 ||
      id > 2147483647
    ) {
      throw new NotFoundException("File not found");
    }

    const admission = this.fileCopyAdmission;
    if (!admission) {
      throw new ServiceUnavailableException(
        "File copy admission unavailable",
      );
    }

    assertNotAborted();
    const user = await this.usersService.findById(userId);
    if (!user) throw new ForbiddenException("User not found");

    let operationId: string | undefined;
    let targetPath: string | undefined;
    let sourceFd: number | undefined;
    let lease: { cleanup(): void; release(): void } | undefined;
    let runner: QueryRunner | undefined;
    let transactionStarted = false;
    let commitAttempted = false;
    let copy: FileEntity | undefined;

    try {
      // The source must be active, undeleted and visible. Acquire its
      // immutable descriptor while the PostgreSQL owner lock is held.
      const source = await this.withVisibleContentFile(
        userId,
        id,
        async (file, manager) => {
          assertNotAborted();
          await this.assertCopyTargetVisible(manager, userId, targetParentId);
          assertNotAborted();
          const sourcePath = this.storageService.resolveFilePath(file);
          sourceFd = this.storageService.openReadOnlyFileSecure(sourcePath);
          assertNotAborted();
          return file;
        },
      );

      assertNotAborted();
      const size = parseDatabaseSize(source.size, "Invalid file size metadata");
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new BadRequestException("Invalid file size metadata");
      }

      const displayName = this.validateDisplayName(source.name);
      const safeName = this.storageService.generateSafeFilename(displayName);
      targetPath = this.storageService.generatePath(userId, safeName);
      const placement = this.storageService.placementForPath(targetPath);

      // Reserve quota and a global slot before creating destination bytes.
      // No database row locks remain held during physical I/O.
      assertNotAborted();
      operationId = await admission.reserve({
        userId,
        sourceFileId: id,
        storageLocationId: placement.storageLocationId,
        relativeObjectKey: placement.relativeObjectKey,
        bytes: size,
        signal,
      });
      assertNotAborted();

      // No pathname-based copy. No long-lived database lock during I/O.
      lease = await this.storageService.copyOpenedFileSecure(
        sourceFd!,
        size,
        targetPath,
        signal,
      );
      assertNotAborted();

      runner = this.fileRepository.manager.connection.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();
      transactionStarted = true;
      assertNotAborted();

      await runner.manager.query("SET LOCAL lock_timeout = '1500ms'");
      await runner.manager.query("SET LOCAL statement_timeout = '2500ms'");

      // Revalidate the owner and source after copying, before publication.
      const owners: Array<{ id: number }> = await runner.manager.query(
        'SELECT id FROM users WHERE id=$1 AND "isActive"=TRUE FOR UPDATE',
        [userId],
      );
      if (owners.length !== 1) {
        throw new NotFoundException("File not found");
      }

      assertNotAborted();
      const current = await runner.manager.findOne(FileEntity, {
        where: { id, userId, isDeleted: false },
      });

      if (
        !current ||
        current.isDeleted ||
        current.isFolder ||
        !current.storagePath ||
        current.storagePath !== source.storagePath ||
        current.storageLocationId !== source.storageLocationId ||
        current.relativeObjectKey !== source.relativeObjectKey ||
        current.parentId !== source.parentId ||
        parseDatabaseSize(current.size, "Invalid file size metadata") !== size
      ) {
        throw new NotFoundException(
          "Copy source changed or became unavailable",
        );
      }

      await assertVisibleAncestors(
        runner.manager,
        userId,
        current.parentId ?? null,
      );
      await this.assertCopyTargetVisible(
        runner.manager,
        userId,
        targetParentId,
      );

      assertNotAborted();
      copy = runner.manager.create(FileEntity, {
        name: displayName,
        ...placement,
        size,
        mimeType: source.mimeType,
        contentGeneration: randomUUID(),
        isFolder: false,
        parentId: targetParentId,
        userId,
        user,
      });

      await this.usersService.updateStorageUsed(userId, size, runner.manager);
      copy.name = await allocateNamespaceName(
        runner.manager,
        userId,
        targetParentId,
        displayName,
        "file",
      );

      await runner.manager.save(copy);
      await admission.markCommitted(
        runner.manager, operationId, userId, copy.id,
      );
      assertNotAborted();
      commitAttempted = true;
      await runner.commitTransaction();
      transactionStarted = false;

      return copy;
    } catch (error) {
      let rollbackUncertain = false;
      if (
        transactionStarted &&
        runner &&
        (!commitAttempted || runner.isTransactionActive)
      ) {
        try {
          await runner.rollbackTransaction();
        } catch {
          rollbackUncertain = true;
          this.logger.error("Failed to roll back copied file transaction");
        }
      }

      // The durable journal fences cleanup against a concurrent COMMIT.
      // If publication committed, cleanup is denied. If it rolled back,
      // the owned inode may be safely removed and the slot released.
      if (
        operationId &&
        targetPath &&
        !rollbackUncertain
      ) {
        const destination = targetPath;
        try {
          await admission.releaseAfterOwnedCleanup(
            operationId,
            userId,
            () => {
              if (lease) {
                lease.cleanup();
              } else {
                // The physical copy attempt has already settled.
                // Prove absence under the immutable native root.
                this.storageService.confirmCopyDestinationAbsent(
                  destination,
                );
              }
            },
          );
        } catch {
          // Preserve cleanup_required/reserved. Recovery must inspect
          // the exact journal placement before releasing quota.
          this.logger.error(
            "Copy cleanup uncertain; reservation retained",
          );
        }
      }

      if (commitAttempted) {
        this.logger.warn(
          "Copy COMMIT failed; durable journal reconciliation attempted",
        );
      }

      throw error;
    } finally {
      if (runner) {
        try {
          await runner.release();
        } catch {
          this.logger.error("Failed to release copied file transaction");
        }
      }
      if (lease) {
        try {
          lease.release();
        } catch {
          this.logger.error("Failed to release secure copy descriptor");
        }
      }
      if (sourceFd !== undefined) {
        try {
          fs.closeSync(sourceFd);
        } catch {
          this.logger.error("Failed to close secure copy source descriptor");
        }
      }
    }
  }

  async moveFile(userId: number, id: number, targetParentId?: number) {
    await this.assertFolderOwnership(userId, targetParentId);
    const current = await this.findOne(userId, id);
    if (current.isFolder) {
      if (current.folderId == null)
        throw new NotFoundException("Folder not found");
      return this.updateFolder(userId, current.folderId, {
        parentId: targetParentId ?? null,
      });
    }
    return this.changeFilePlacement(
      userId,
      id,
      undefined,
      targetParentId ?? null,
      false,
    );
  }

  async search(userId: number, query: string | null, limit = 20, offset = 0, rawFilters?: SearchFilters) {
    const filters = searchFilters({ ...rawFilters });
    const normalized = query === null && Object.keys(filters).length ? null : searchQuery(query);
    return this.searchPage(userId, normalized, limit, offset, undefined, filters);
  }

  private async searchPage(
    userId: number,
    query: string | null,
    limit: number,
    offset: number,
    scope?: { parentId: number | null },
    filters: SearchFilters = {},
  ) {
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50 ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > 10000
    ) {
      throw new BadRequestException("Invalid search pagination");
    }
    const pattern = query === null ? null : `%${query.replace(/[!%_]/g, (char) => `!${char}`)}%`;
    const params: unknown[] = [userId, pattern, limit + 1, offset, scope !== undefined, scope?.parentId ?? null];
    const bind = (value: unknown) => `$${params.push(value)}`;
    const filePredicates: string[] = [];
    const folderPredicates: string[] = [];
    if (Object.keys(filters).length && filters.type !== "folder") folderPredicates.push("FALSE");
    if (filters.type === "folder") filePredicates.push("FALSE");
    const extension = "lower(substring(file.name from '^.+[.]([^.]+)$') COLLATE \"C\")";
    if (filters.type && filters.type !== "folder") {
      filePredicates.push(`${extension} = ANY(${bind(SEARCH_TYPE_EXTENSIONS[filters.type].split(" "))}::text[])`);
    }
    if (filters.ext !== undefined) filePredicates.push(`${extension} = ${bind(filters.ext)}::text`);
    if (filters.minBytes !== undefined) filePredicates.push(`file.size >= ${bind(filters.minBytes)}::bigint`);
    if (filters.maxBytes !== undefined) filePredicates.push(`file.size <= ${bind(filters.maxBytes)}::bigint`);
    for (const [value, op] of [[filters.modifiedFrom, ">="], [filters.modifiedBefore, "<"]] as const) {
      if (value === undefined) continue;
      const bound = `(${bind(value)}::timestamptz AT TIME ZONE 'UTC')`;
      if (filters.type === "folder") folderPredicates.push(`folder."updatedAt" ${op} ${bound}`);
      else filePredicates.push(`file."updatedAt" ${op} ${bound}`);
    }
    const clauses = (predicates: string[]) => predicates.length ? " AND " + predicates.join(" AND ") : "";
    type SearchRow = {
      kind: "file" | "folder";
      id: number;
      name: string;
      parentId: number | null;
      size: string | null;
      mimeType: string | null;
      isStarred: boolean | null;
      shareFileId: number | null;
      contentGeneration: string | null;
      createdAt: Date;
      updatedAt: Date;
    };
    let rows: SearchRow[];
    try {
      rows = await this.fileRepository.manager.transaction(async (manager) => {
        await manager.query("SET LOCAL statement_timeout = '2000ms'");
        return manager.query(
          // Match assertVisibleAncestors: root-reachable, active own mirror
          // at the actual parent, with at most 256 folders including root.
          `WITH RECURSIVE visible_folders AS (
         SELECT root.id, 1 AS depth FROM folders root
         WHERE root."userId" = $1 AND NOT root."isDeleted"
           AND root."parentId" IS NULL
           AND EXISTS (
             SELECT 1 FROM files mirror
             WHERE mirror."folderId" = root.id
               AND mirror."userId" = $1
               AND mirror."isFolder" AND NOT mirror."isDeleted"
               AND mirror."parentId" IS NOT DISTINCT FROM root."parentId"
           )
         UNION ALL
         SELECT child.id, parent.depth + 1 FROM folders child
         JOIN visible_folders parent ON child."parentId" = parent.id
         WHERE child."userId" = $1 AND NOT child."isDeleted"
           AND parent.depth < 256
           AND EXISTS (
             SELECT 1 FROM files mirror
             WHERE mirror."folderId" = child.id
               AND mirror."userId" = $1
               AND mirror."isFolder" AND NOT mirror."isDeleted"
               AND mirror."parentId" IS NOT DISTINCT FROM child."parentId"
           )
       ), matches AS (
         SELECT 'folder' AS kind, folder.id, folder.name,
                folder."parentId", NULL::bigint AS size,
                NULL::varchar AS "mimeType", mirror.id AS "shareFileId",
                NULL::boolean AS "isStarred",
                NULL::uuid AS "contentGeneration",
                folder."createdAt", folder."updatedAt"
         FROM folders folder
         JOIN visible_folders visible ON visible.id = folder.id
         JOIN LATERAL (
           SELECT valid_mirror.id FROM files valid_mirror
           WHERE valid_mirror."folderId" = folder.id AND valid_mirror."userId" = $1
             AND valid_mirror."isFolder" AND NOT valid_mirror."isDeleted"
             AND valid_mirror."parentId" IS NOT DISTINCT FROM folder."parentId"
           ORDER BY valid_mirror.id LIMIT 1
         ) mirror ON true
         WHERE ($2::text IS NULL OR folder.name ILIKE $2 ESCAPE '!')${clauses(folderPredicates)}
         UNION ALL
         SELECT 'file' AS kind, file.id, file.name,
                file."parentId", file.size, file."mimeType",
                NULL::integer AS "shareFileId", file."isStarred",
                file."contentGeneration", file."createdAt", file."updatedAt"
         FROM files file
         WHERE file."userId" = $1 AND NOT file."isDeleted" AND NOT file."isFolder"
           AND (file."parentId" IS NULL OR file."parentId" IN (SELECT id FROM visible_folders))
           AND ($2::text IS NULL OR file.name ILIKE $2 ESCAPE '!')${clauses(filePredicates)}
       )
       SELECT * FROM matches
       WHERE ($5::boolean = false OR (kind = 'file' AND "parentId" IS NOT DISTINCT FROM $6::integer))
       ORDER BY CASE kind WHEN 'folder' THEN 0 ELSE 1 END, name, id
       LIMIT $3 OFFSET $4`,
          params,
        );
      });
    } catch (error) {
      if (
        (error as { driverError?: { code?: string } })?.driverError?.code ===
        "57014"
      ) {
        throw new ServiceUnavailableException("Search temporarily unavailable");
      }
      throw error;
    }
    const page = rows.slice(0, limit);
    return {
      files: page
        .filter((row) => row.kind === "file")
        .map((row) => ({
          id: row.id,
          name: row.name,
          parentId: row.parentId,
          size: row.size,
          mimeType: row.mimeType,
          isStarred: row.isStarred,
          contentGeneration: row.contentGeneration ?? null,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        })),
      folders: page
        .filter((row) => row.kind === "folder")
        .map((row) => ({
          id: row.id,
          name: row.name,
          parentId: row.parentId,
          shareFileId: row.shareFileId,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        })),
      limit,
      offset,
      hasMore: rows.length > limit,
    };
  }

  async getStorageInfo(userId: number) {
    const user = await this.usersService.findById(userId);
    if (!user) {
      throw new ForbiddenException("User not found");
    }

    // Informational snapshot. The user sees every obligation,
    // including bytes still reserved by active uploads and copies,
    // so the displayed free space matches admission decisions.
    const accounting = await readStorageCommitments(
      this.fileRepository.manager,
      userId,
    );

    const fileCount = await this.fileRepository.count({
      where: { userId, isDeleted: false, isFolder: false },
    });

    const folderCount = await this.folderRepository.count({
      where: { userId, isDeleted: false },
    });

    return {
      storageQuota: user.storageQuota,
      storageUsed: user.storageUsed,
      storageReserved: (
        accounting.uploadBytes + accounting.copyBytes
      ).toString(),
      storageAvailable: accounting.remainingBytes.toString(),
      fileCount,
      folderCount,
    };
  }
}
