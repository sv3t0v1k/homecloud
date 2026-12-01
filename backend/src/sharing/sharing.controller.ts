import {
  Controller,
  Get,
  Post,
  Delete,
  Body,
  Param,
  Request as NestRequest,
  Req,
  HttpCode,
  HttpStatus,
  UseGuards,
  BadRequestException,
  Res,
  NotFoundException,
  Query,
  Headers,
  Header,
  HttpException,
} from "@nestjs/common";
import { Request as ExpressRequest, Response } from "express";
import * as fs from "fs";
import { IsOptional, IsString, MaxLength } from "class-validator";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { attachmentContentDisposition } from "../common/content-disposition";
import { SharingService } from "./sharing.service";
import { browserDownloadErrorLocation } from "./browser-download-redirect";
import { StorageService } from "../storage/storage.service";
import { ShareLinkEntity } from "../entities/share-link.entity";
import { CreateShareDto } from "./dtos/create-share.dto";
import {
  DownloadShareDto,
  SharedChildrenQueryDto,
} from "./dtos/public-share.dto";

class VerifyPasswordDto {
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  password: string = "";
}

export type RangeParseResult =
  | { type: "none" }
  | { type: "range"; start: number; end: number }
  | { type: "unsatisfiable" };

/**
 * Parse an HTTP `Range` header (bytes unit, single range only) against a
 * resource of `fileSize` bytes.
 *
 * - "none"          -> no/invalid-to-parse Range -> whole file (HTTP 200).
 * - { start, end }  -> inclusive byte range -> HTTP 206.
 * - "unsatisfiable" -> range present but invalid or not satisfiable -> HTTP 416.
 *
 * `expiresAt`-style null-safe rule: an absent header yields "none". Empty /
 * non-bytes-unit / multiple-range headers fall through to "unsatisfiable".
 */
export function parseRangeHeader(
  rangeHeader: string | undefined,
  fileSize: number,
): RangeParseResult {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0)
    return { type: "unsatisfiable" };
  if (!rangeHeader || rangeHeader.trim() === "") return { type: "none" };

  // Only a single `bytes=start-end` range is accepted. Multiple ranges,
  // non-bytes units or unparseable values are treated as unsatisfiable (416),
  // mirroring nginx semantics where absent/empty -> 200 full, malformed -> 416.
  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) return { type: "unsatisfiable" };

  const startStr = match[1];
  const endStr = match[2];

  let start: number;
  let end: number;

  if (startStr === "") {
    // Suffix range: bytes=-N (last N bytes)
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { type: "unsatisfiable" };
    }
    if (suffix >= fileSize) {
      start = 0;
      end = fileSize - 1;
    } else {
      start = fileSize - suffix;
      end = fileSize - 1;
    }
  } else {
    start = Number(startStr);
    end = endStr === "" ? fileSize - 1 : Number(endStr);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      return { type: "unsatisfiable" };
    }
  }

  if (start < 0 || end < 0) return { type: "unsatisfiable" };
  if (start > end) return { type: "unsatisfiable" };
  if (fileSize === 0) return { type: "unsatisfiable" };
  if (start >= fileSize) return { type: "unsatisfiable" };
  if (end >= fileSize) end = fileSize - 1; // clamp trailing bytes beyond EOF

  return { type: "range", start, end };
}

@Controller("sharing")
export class SharingController {
  constructor(
    private sharingService: SharingService,
    private storageService: StorageService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(JwtGuard)
  async createShareLink(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Body() dto: CreateShareDto,
  ) {
    const userId = req.user.userId;
    const share = await this.sharingService.createShareLink(
      userId,
      dto.fileId,
      {
        password: dto.password,
        expiresInDays: dto.expiresInDays,
        maxDownloads: dto.maxDownloads,
        isFolder: dto.isFolder,
        allowUpload: dto.allowUpload,
      },
    );
    return toOwnerShareResponse(share);
  }

  @Get()
  @UseGuards(JwtGuard)
  async listShares(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
  ) {
    const userId = req.user.userId;
    const shares = await this.sharingService.listUserShares(userId);
    return shares.map(toOwnerShareResponse);
  }

  @Delete(":id")
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtGuard)
  async revokeShare(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("id") id: string,
  ) {
    const userId = req.user.userId;
    return this.sharingService.revokeShare(userId, parseInt(id, 10));
  }

  @Get("public/:token")
  @Header("Cache-Control", "no-store")
  async getPublicShare(@Param("token") token: string) {
    const share = await this.sharingService.findShareByToken(token);

    return {
      token: share.token,
      fileId: share.fileId,
      isFolder: share.isFolder,
      expiresAt: share.expiresAt,
      downloadCount: share.downloadCount,
      createdAt: share.createdAt,
      requiresPassword: !!share.password,
      ...(!share.password ? { resource: publicResource(share) } : {}),
    };
  }

  @Post("public/:token/verify")
  @Header("Cache-Control", "no-store")
  async verifyPassword(
    @Param("token") token: string,
    @Body() dto: VerifyPasswordDto,
  ) {
    const result = await this.sharingService.verifySharePassword(
      token,
      dto.password,
    );
    if (!result) return { success: false };
    const share = await this.sharingService.findShareByToken(token);
    return { success: true, resource: publicResource(share) };
  }

  @Post("public/:token/download")
  @HttpCode(HttpStatus.OK)
  async downloadShare(
    @Param("token") token: string,
    @Body() dto: DownloadShareDto,
    @Res() res: Response,
    @Req() req?: ExpressRequest,
  ) {
    const browserForm =
      dto.browserDownload === "1" &&
      req?.is("application/x-www-form-urlencoded") ===
        "application/x-www-form-urlencoded" &&
      req.headers.accept?.includes("text/html") === true;
    try {
      return await this.streamPublicDownload(token, dto, res, req, browserForm);
    } catch (error) {
      if (browserForm && !res.headersSent && !res.writableEnded) {
        this.redirectBrowserDownloadError(res, token, error);
        return;
      }
      throw error;
    }
  }

  private async streamPublicDownload(
    token: string,
    dto: DownloadShareDto,
    res: Response,
    req: ExpressRequest | undefined,
    browserForm: boolean,
  ) {
    const share = await this.sharingService.findShareByToken(token);

    if (share.password && !dto.password) {
      throw new BadRequestException("Password is required");
    }

    if (share.password) {
      await this.sharingService.verifySharePassword(token, dto.password);
    }

    let downloadFile = share.file;
    if (share.file.isFolder) {
      if (dto.fileId) {
        downloadFile = await this.sharingService.resolveSharedFolderFile(
          share,
          dto.fileId,
        );
      } else {
        // Folder share without fileId → stream a ZIP of the whole shared
        // subtree. Admission is atomic: exactly one slot per archive request.
        return this.streamFolderArchive(token, share, dto, res, browserForm);
      }
    } else if (dto.fileId !== undefined && dto.fileId !== share.file.id) {
      throw new NotFoundException("Shared file not found");
    }

    const filePath = downloadFile.storagePath;
    if (!filePath) {
      throw new NotFoundException("File not found on storage");
    }

    // Path confinement: refuse any path that resolves outside the storage root.
    let safePath: string;
    try {
      safePath = this.storageService.resolveFilePath(downloadFile);
      safePath = this.storageService.ensureWithinStorageRoot(
        fs.realpathSync(safePath),
      );
    } catch {
      throw new NotFoundException("File not found on storage");
    }

    let fd: number;
    try {
      fd = fs.openSync(
        safePath,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
      );
    } catch {
      throw new NotFoundException("File not found on storage");
    }
    let streamOwnsDescriptor = false;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile())
        throw new NotFoundException("File not found on storage");
      const fileSize = stat.size;
      const mimeType =
        downloadFile.mimeType &&
        /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(
          downloadFile.mimeType,
        )
          ? downloadFile.mimeType
          : "application/octet-stream";

      const baseHeaders = {
        "Content-Type": mimeType,
        "Content-Disposition": attachmentContentDisposition(downloadFile.name),
        "Accept-Ranges": "bytes",
      };

      const rangeHeader = req?.headers?.range as string | undefined;
      const parsed = parseRangeHeader(rangeHeader, fileSize);

      if (parsed.type === "unsatisfiable") {
        if (browserForm) {
          this.redirectBrowserDownloadError(
            res,
            token,
            new BadRequestException("Invalid range"),
          );
          return;
        }
        res.status(416).set({
          ...baseHeaders,
          "Content-Range": `bytes */${fileSize}`,
        });
        res.end();
        return;
      }

      // Списываем допуск только после успешного открытия файла и проверки Range.
      // Отмена клиентом после допуска не возвращает слот: иначе лимит обходится abort.
      if (share.file.isFolder) {
        await this.sharingService.incrementFolderDownloadCount(
          token,
          downloadFile.id,
        );
      } else {
        await this.sharingService.incrementDownloadCount(token);
      }

      if (parsed.type === "none") {
        res.set({ ...baseHeaders, "Content-Length": String(fileSize) });
        this.streamFile(safePath, res, fd, token, browserForm);
        streamOwnsDescriptor = true;
        return;
      }

      const { start, end } = parsed;
      const length = end - start + 1;
      res.status(206).set({
        ...baseHeaders,
        "Content-Range": `bytes ${start}-${end}/${fileSize}`,
        "Content-Length": String(length),
      });
      this.streamFile(safePath, res, fd, token, browserForm, start, end);
      streamOwnsDescriptor = true;
    } finally {
      if (!streamOwnsDescriptor) fs.closeSync(fd);
    }
  }

  /**
   * Stream a ZIP archive of a shared folder subtree.
   *
   * Admission is atomic: exactly ONE download slot is consumed for the whole
   * archive request, regardless of how many members it contains. Failures
   * before admission consume zero slots; after admission the slot is final
   * and is never returned on archive, stream or client-abort failure.
   */
  private async streamFolderArchive(
    token: string,
    share: ShareLinkEntity,
    dto: DownloadShareDto,
    res: Response,
    browserForm = false,
  ) {
    // Validate the archive plan before admission: any scope/integrity
    // failure here must consume zero slots.
    await this.sharingService.listArchiveMembers(share);

    // Atomic admission: one slot for the whole archive.
    await this.sharingService.incrementFolderArchiveDownloadCount(token);

    const archiveName = `${share.file.name || "folder"}.zip`;
    res.set({
      "Content-Type": "application/zip",
      "Content-Disposition": attachmentContentDisposition(archiveName),
      "Cache-Control": "no-store",
      "Accept-Ranges": "none",
    });

    try {
      await this.sharingService.streamFolderArchive(share, res);
    } catch {
      if (!res.headersSent) {
        if (browserForm) this.redirectBrowserDownloadError(res, token);
        else res.status(500).end();
      } else {
        res.destroy();
      }
    }
  }
  @Get("public/:token/children")
  async listSharedChildren(
    @Param("token") token: string,
    @Query() query: SharedChildrenQueryDto,
    @Headers("x-share-password") password?: string,
  ) {
    return this.sharingService.listSharedChildren(token, query, password);
  }

  private streamFile(
    filePath: string,
    res: Response,
    fd: number,
    token: string,
    browserForm: boolean,
    start?: number,
    end?: number,
  ): void {
    const stream = fs.createReadStream(
      filePath,
      start !== undefined
        ? { fd, autoClose: true, start, end }
        : { fd, autoClose: true },
    );

    stream.on("error", () => {
      if (!res.headersSent) {
        if (browserForm) this.redirectBrowserDownloadError(res, token);
        else res.status(500).end();
      } else {
        res.destroy();
      }
    });

    // Cleanly tear down the stream if the client disconnects.
    res.on("close", () => {
      stream.destroy();
    });

    stream.pipe(res);
  }

  private redirectBrowserDownloadError(
    res: Response,
    token: string,
    error?: unknown,
  ): void {
    if (res.headersSent || res.writableEnded) return;
    for (const header of [
      "Content-Disposition",
      "Content-Type",
      "Content-Length",
      "Content-Range",
      "Accept-Ranges",
    ])
      res.removeHeader(header);
    const status = error instanceof HttpException ? error.getStatus() : 500;
    const code =
      status === 404 || status === 410
        ? "unavailable"
        : status === 401 || status === 403
          ? "forbidden"
          : status === 400
            ? "invalid"
            : status === 429
              ? "busy"
              : "failed";
    res.set("Cache-Control", "no-store");
    res.redirect(303, browserDownloadErrorLocation(token, code));
  }
}

function toOwnerShareResponse(share: ShareLinkEntity) {
  return {
    id: share.id,
    token: share.token,
    fileId: share.fileId,
    isFolder: share.isFolder,
    allowUpload: share.allowUpload,
    isActive: share.isActive,
    expiresAt: share.expiresAt,
    downloadCount: share.downloadCount,
    maxDownloads: share.maxDownloads ?? null,
    createdAt: share.createdAt,
    updatedAt: share.updatedAt,
    file: share.file
      ? {
          id: share.file.id,
          name: share.file.name,
          isFolder: share.file.isFolder,
          folderId: share.file.folderId,
        }
      : undefined,
  };
}

// Project only public display metadata; folder mirror size is not an aggregate.
function publicResource(share: ShareLinkEntity) {
  return {
    name: share.file.name,
    size: share.isFolder ? null : share.file.size,
    mimeType: share.isFolder ? null : share.file.mimeType,
  };
}
