import { OWNER_UPLOAD_KEY_PATTERN } from "../uploads/owner-admission-replay";
import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Request as NestRequest,
  HttpCode,
  HttpStatus,
  BadRequestException,
  NotFoundException,
  Res,
} from "@nestjs/common";
import { Request as ExpressRequest, Response } from "express";
import * as fs from "fs";
import { EntityManager } from "typeorm";
import { FileEntity } from "../entities/file.entity";
import { IsInt, IsOptional, IsString, MaxLength, Min, Matches, ValidateIf } from "class-validator";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { attachmentContentDisposition } from "../common/content-disposition";
import { FilesService } from "./files.service";
import { globalSearchInput, searchPageNumber, searchQuery } from "./search-input";
import { viewerFingerprint } from "../viewer/viewer-content";
import { StorageService } from "../storage/storage.service";

type RangeParseResult =
  | { type: "none" }
  | { type: "range"; start: number; end: number }
  | { type: "unsatisfiable" };

export function parseDownloadRange(
  rangeHeader: string | undefined,
  fileSize: number,
): RangeParseResult {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0) {
    return { type: "unsatisfiable" };
  }
  if (!rangeHeader || rangeHeader.trim() === "") return { type: "none" };

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return { type: "unsatisfiable" };

  const startText = match[1];
  const endText = match[2];
  let start: number;
  let end: number;

  if (startText === "") {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || fileSize === 0) {
      return { type: "unsatisfiable" };
    }
    start = suffix >= fileSize ? 0 : fileSize - suffix;
    end = fileSize - 1;
  } else {
    start = Number(startText);
    end = endText === "" ? fileSize - 1 : Number(endText);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      fileSize === 0
    ) {
      return { type: "unsatisfiable" };
    }
  }

  if (start < 0 || end < 0 || start > end || start >= fileSize) {
    return { type: "unsatisfiable" };
  }
  if (end >= fileSize) end = fileSize - 1;

  return { type: "range", start, end };
}

class CreateFolderDto {
  @IsString()
  @MaxLength(255)
  name!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  parentId?: number;

  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @Matches(OWNER_UPLOAD_KEY_PATTERN)
  requestKey?: string;
}

class UpdateFileDto {
  @IsOptional()
  @IsString()
  @MaxLength(255)
  name?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  parentId?: number | null;
}

class CopyFileDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  targetParentId?: number;
}

class MoveFileDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  targetParentId?: number;
}

// Публичная версия предпросмотра, не являющаяся разрешением
// на доступ к содержимому. Внутренние поля по-прежнему
// удаляются глобальным omitPreviewIdentity.
function withPreviewVersion<T extends {
  contentGeneration?: string | null;
}>(file: T) {
  return {
    ...file,
    previewVersion: file.contentGeneration ?? null,
  };
}

@Controller("files")
@UseGuards(JwtGuard)
export class FilesController {
  constructor(
    private filesService: FilesService,
    private storageService: StorageService,
  ) {}

  @Get()
  async findAll(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Query("parentId") parentId?: string,
    @Query("search") search?: string,
    @Query("limit") limitRaw?: string,
    @Query("offset") offsetRaw?: string,
  ) {
    const userId = req.user.userId;
    if (search !== undefined) {
      const query = searchQuery(search, 1);
      const parent =
        parentId === undefined
          ? undefined
          : searchPageNumber(parentId, 0, 2147483647, 1);
      const files = await this.filesService.findAll(
        userId,
        parent,
        query,
        false,
        searchPageNumber(limitRaw, 20, 50, 1),
        searchPageNumber(offsetRaw, 0, 10000),
      );
      return files.map(file => withPreviewVersion(file));
    }
    const parentIdNum = parentId ? parseInt(parentId, 10) : undefined;
    const files = await this.filesService.findAll(
      userId, parentIdNum, search,
    );
    return files.map(file => withPreviewVersion(file));
  }

  @Get("folders")
  async findFolders(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Query("parentId") parentId?: string,
  ) {
    const userId = req.user.userId;
    const parentIdNum = parentId ? parseInt(parentId, 10) : undefined;
    return this.filesService.findFolders(userId, parentIdNum);
  }

  @Get("folders/:id")
  async findFolder(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("id") id: string,
  ) {
    if (!/^[1-9]\d*$/.test(id)) {
      throw new BadRequestException("Invalid folder id");
    }
    const folderId = Number(id);
    if (!Number.isSafeInteger(folderId)) {
      throw new BadRequestException("Invalid folder id");
    }
    return this.filesService.findFolder(req.user.userId, folderId);
  }

  @Patch("folders/:id")
  async updateFolder(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("id") id: string,
    @Body() dto: UpdateFileDto,
  ) {
    return this.filesService.updateFolder(
      req.user.userId,
      parseInt(id, 10),
      dto,
    );
  }

  @Delete("folders/:id")
  @HttpCode(HttpStatus.OK)
  async removeFolder(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("id") id: string,
  ) {
    return this.filesService.removeFolder(req.user.userId, parseInt(id, 10));
  }

  @Post("folders/:id/restore")
  @HttpCode(HttpStatus.OK)
  async restoreFolder(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("id") id: string,
  ) {
    return this.filesService.restoreFolder(req.user.userId, parseInt(id, 10));
  }

  @Delete("folders/:id/permanent")
  @HttpCode(HttpStatus.OK)
  async deleteFolderPermanently(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("id") id: string,
    @Query("trashGeneration") trashGeneration: unknown,
  ) {
    return this.filesService.deleteFolderPermanently(
      req.user.userId,
      parseInt(id, 10),
      trashGeneration,
    );
  }

  @Get("trash")
  async getTrash(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
  ) {
    const userId = req.user.userId;
    return this.filesService.getTrash(userId);
  }

  @Post("empty-trash")
  @HttpCode(HttpStatus.OK)
  async emptyTrash(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Body("snapshotToken") snapshotToken: unknown,
  ) {
    const userId = req.user.userId;
    return this.filesService.emptyTrash(userId, snapshotToken);
  }

  @Get("search")
  async search(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Query() raw: Record<string, unknown>,
  ) {
    const { query, limit, offset, filters } = globalSearchInput(raw);
    const result = await this.filesService.search(
      req.user.userId, query, limit, offset,
      ...(Object.keys(filters).length ? [filters] : []),
    );
    return {
      ...result,
      files: result.files.map(file => withPreviewVersion(file)),
    };
  }

  @Get("storage-info")
  async getStorageInfo(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
  ) {
    const userId = req.user.userId;
    return this.filesService.getStorageInfo(userId);
  }

  @Post("folders")
  @HttpCode(HttpStatus.CREATED)
  async createFolder(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Body() dto: CreateFolderDto,
  ) {
    const userId = req.user.userId;
    return this.filesService.createFolder(userId, dto.name, dto.parentId,
      ...(dto.requestKey === undefined ? [] as const : [dto.requestKey] as const));
  }

  @Get(":id/download")
  async download(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("id") id: string,
    @Res() res: Response,
  ) {
    return streamOriginalDownload(
      this.filesService,
      this.storageService,
      req,
      id,
      res,
    );
  }

  @Get(":id")
  async findOne(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("id") id: string,
  ) {
    const userId = req.user.userId;
    return this.filesService.findOne(userId, parseInt(id, 10));
  }

  @Patch(":id")
  async update(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("id") id: string,
    @Body() dto: UpdateFileDto,
  ) {
    const userId = req.user.userId;
    return this.filesService.updateFile(userId, parseInt(id, 10), dto);
  }

  @Delete(":id")
  @HttpCode(HttpStatus.OK)
  async remove(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("id") id: string,
  ) {
    const userId = req.user.userId;
    return this.filesService.removeFile(userId, parseInt(id, 10));
  }

  @Post(":id/restore")
  @HttpCode(HttpStatus.OK)
  async restore(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("id") id: string,
  ) {
    const userId = req.user.userId;
    return this.filesService.restoreFile(userId, parseInt(id, 10));
  }

  @Delete(":id/permanent")
  @HttpCode(HttpStatus.OK)
  async deletePermanently(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("id") id: string,
    @Query("trashGeneration") trashGeneration: unknown,
  ) {
    const userId = req.user.userId;
    return this.filesService.deleteFilePermanently(userId, parseInt(id, 10), trashGeneration);
  }

  @Post(":id/copy")
  @HttpCode(HttpStatus.CREATED)
  async copy(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("id") id: string,
    @Body() dto: CopyFileDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (
      !/^[1-9]\d*$/.test(id) ||
      !Number.isSafeInteger(Number(id)) ||
      Number(id) > 2147483647
    ) {
      throw new BadRequestException("Invalid file id");
    }

    const cancellation = new AbortController();
    const abort = () => cancellation.abort();
    const onClose = () => {
      if (!res.writableEnded) abort();
    };

    req.once("aborted", abort);
    res.once("close", onClose);

    try {
      if (req.aborted || res.destroyed) abort();

      return await this.filesService.copyFile(
        req.user.userId,
        Number(id),
        dto.targetParentId,
        cancellation.signal,
      );
    } finally {
      req.off("aborted", abort);
      res.off("close", onClose);
    }
  }

  @Post(":id/move")
  @HttpCode(HttpStatus.OK)
  async move(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("id") id: string,
    @Body() dto: MoveFileDto,
  ) {
    const userId = req.user.userId;
    return this.filesService.moveFile(
      userId,
      parseInt(id, 10),
      dto.targetParentId,
    );
  }
}

interface OriginalStreamAdmission {
  mimeType: string;
  verify(): void;
}

interface OpenedOriginal {
  file: FileEntity;
  safePath: string;
  fd: number;
  viewerAdmission?: OriginalStreamAdmission;
  nativeAdmission?: { etag: string; size: number; parsed: RangeParseResult; afterCommit?: () => void };

}

interface OriginalStreamPolicy {
  admit(file: FileEntity, manager: EntityManager, fd: number): Promise<OriginalStreamAdmission>;
  assertConnected(): void;
  monitor(res: Response): void;
}

interface NativeDownloadPolicy {
  expectedETag?: string;
  admit(manager: EntityManager, etag: string, resumable: boolean): Promise<(() => void) | undefined>;
}

export async function streamOriginalDownload(
  filesService: Pick<FilesService,"withVisibleContentFile">,
  storageService: StorageService,
  req: Pick<ExpressRequest, "method" | "headers"> & { user: { userId: number } },
  id: string,
  res: Response,
  policy?: OriginalStreamPolicy,
  native?: NativeDownloadPolicy,
) {
  if (
    !/^[1-9]\d*$/.test(id) ||
    !Number.isSafeInteger(Number(id)) ||
    Number(id) > 2147483647
  )
    throw new BadRequestException("Invalid file id");
  let disconnected = res.destroyed || res.writableEnded;
  const onDisconnect = () => {
    disconnected = true;
  };
  res.once("close", onDisconnect);

  // The controller retains ownership before and during COMMIT.
  // Ownership passes to ReadStream only after stream construction.
  let openedFd: number | undefined;
  let streamOwnsDescriptor = false;

  const assertConnected = () => {
    if (disconnected || res.destroyed || res.writableEnded) {
      throw new Error("Download client disconnected");
    }
    policy?.assertConnected();
  };

  try {
    assertConnected();

    // Authorization and opening share one PostgreSQL transaction.
    const { file, safePath, fd, viewerAdmission, nativeAdmission } = await filesService.withVisibleContentFile<OpenedOriginal>(
      req.user.userId,
      Number(id),
      (authorized, manager) => {
        assertConnected();

        let resolved: string;
        try {
          resolved = storageService.resolveFilePath(authorized);
        } catch {
          throw new NotFoundException("File not found on storage");
        }

        assertConnected();

        let descriptor: number;
        try {
          descriptor = storageService.openReadOnlyFileSecure(resolved);
        } catch {
          throw new NotFoundException("File not found on storage");
        }

        // Register ownership BEFORE callback returns: COMMIT can fail.
        openedFd = descriptor;
        const opened = { file: authorized, safePath: resolved, fd: descriptor };
        if (native) {
          const { identity, size } = viewerFingerprint(descriptor, authorized.contentGeneration);
          const etag = '"' + identity + '"';
          if (native.expectedETag !== undefined && etag !== native.expectedETag) {
            throw new NotFoundException("Download unavailable");
          }
          // Для первого GET неподходящий If-Range даёт целый файл; секрет продолжения
          // никогда не получает этот запасной путь (он требует точное совпадение).
          const validator = req.headers["if-range"];
          const parsed = parseDownloadRange(validator === undefined || validator === etag ? req.headers.range : undefined, size);
          return native.admit(manager, etag, size > 0 && parsed.type !== "unsatisfiable")
            .then(afterCommit => ({ ...opened, nativeAdmission: { etag, size, parsed, afterCommit } }));
        }
        if (!policy) return opened;
        return policy.admit(authorized, manager, descriptor)
          .then(viewerAdmission => ({ ...opened, viewerAdmission }));
      },
    );

    assertConnected();
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !Number.isSafeInteger(stat.size)) {
      throw new NotFoundException("File not found on storage");
    }

    viewerAdmission?.verify();
    if (nativeAdmission && (
      nativeAdmission.size !== stat.size ||
      '"' + viewerFingerprint(fd, file.contentGeneration).identity + '"' !== nativeAdmission.etag
    )) throw new NotFoundException("Download unavailable");
    const fileSize = stat.size;
    const nativeWindow = nativeAdmission && fileSize >= 8 * 1024 ** 2 ? 256 * 1024 : undefined;
    const mimeType = viewerAdmission?.mimeType ?? (
      file.mimeType &&
      /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(file.mimeType)
        ? file.mimeType
        : "application/octet-stream");
    const baseHeaders = {
      ...(nativeAdmission ? { ETag: nativeAdmission.etag } : {}),
      "Content-Type": mimeType,
      "Content-Disposition": attachmentContentDisposition(file.name),
      "Accept-Ranges": "bytes",
      "Cache-Control": policy ? "private, no-store" : "no-store",
      "X-Content-Type-Options": "nosniff",
    };
    const parsed = nativeAdmission?.parsed ?? parseDownloadRange(req.headers.range, fileSize);
    nativeAdmission?.afterCommit?.();

    if (parsed.type === "unsatisfiable") {
      res.status(HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE).set({
        ...baseHeaders,
        "Content-Range": `bytes */${fileSize}`,
      });
      res.end();
      return;
    }

    if (parsed.type === "none") {
      res.set({ ...baseHeaders, "Content-Length": String(fileSize) });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      policy?.monitor(res);
      const stream = (policy || nativeAdmission) && fileSize > 0
        ? streamFile(safePath, res, fd, 0, fileSize - 1, nativeWindow)
        : streamFile(safePath, res, fd);
      streamOwnsDescriptor = true;
      await pipeOriginalStream(stream, res, Boolean(policy));
      return;
    }

    const { start, end } = parsed;
    res.status(HttpStatus.PARTIAL_CONTENT).set({
      ...baseHeaders,
      "Content-Range": `bytes ${start}-${end}/${fileSize}`,
      "Content-Length": String(end - start + 1),
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    policy?.monitor(res);
    const stream = streamFile(safePath, res, fd, start, end, nativeWindow);
    streamOwnsDescriptor = true;
    await pipeOriginalStream(stream, res, Boolean(policy));
  } catch (error) {
    // A dead HTTP connection has no recipient for an error response.
    if (!disconnected && !res.destroyed && !res.writableEnded) {
      throw error;
    }
  } finally {
    res.off("close", onDisconnect);
    if (!streamOwnsDescriptor && openedFd !== undefined) {
      fs.closeSync(openedFd);
    }
  }
}

async function pipeOriginalStream(stream: fs.ReadStream, res: Response, waitForClose: boolean) {
  const closed = waitForClose ? new Promise<void>(resolve => stream.once("close", resolve)) : undefined;
  try {
    stream.pipe(res);
  } catch (error) {
    stream.destroy();
    throw error;
  } finally {
    await closed;
  }
}

function streamFile(
  filePath: string,
  res: Response,
  fd: number,
  start?: number,
  end?: number,
  highWaterMark?: number,
): fs.ReadStream {
  const stream = fs.createReadStream(
    filePath,
    { fd, autoClose: true, ...(start === undefined ? {} : { start, end }),
      ...(highWaterMark === undefined ? {} : { highWaterMark }) },
  );

  stream.on("error", (error) => {
    if (!res.headersSent) {
      res.status(HttpStatus.INTERNAL_SERVER_ERROR).end();
    } else {
      res.destroy(error);
    }
  });
  const onClose = () => stream.destroy();
  res.once("close", onClose);
  stream.once("close", () => res.off("close", onClose));
  return stream;
}
