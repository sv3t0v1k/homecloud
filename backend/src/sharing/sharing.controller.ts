import type { UserInfo } from "../auth/jwt.strategy";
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
import { publicAttachmentMime } from "./public-share-policy";
import { browserDownloadErrorLocation } from "./browser-download-redirect";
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

export { parseRangeHeader } from "./public-download-range";

@Controller("sharing")
export class SharingController {
  constructor(private sharingService: SharingService) {}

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
        ...(dto.showcase !== undefined ? { showcase: dto.showcase } : {}),
        ...(dto.showcaseIntro !== undefined ? { showcaseIntro: dto.showcaseIntro } : {}),
        ...(dto.showcaseFeaturedFileId !== undefined ? { showcaseFeaturedFileId: dto.showcaseFeaturedFileId } : {}),
        ...(dto.coverImage !== undefined ? { coverImage: dto.coverImage } : {}),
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

  @Get("managed")
  @Header("Cache-Control", "private, no-store")
  @UseGuards(JwtGuard)
  listManagedShares(@NestRequest() req: ExpressRequest & { user: UserInfo }, @Query() query: Record<string,unknown>) {
    return this.sharingService.listManagedShares(req.user,query);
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
    const share = await this.sharingService.findShareByToken(token, true);

    return {
      token: share.token,
      fileId: share.fileId,
      isFolder: share.isFolder,
      expiresAt: share.expiresAt,
      downloadCount: share.downloadCount,
      createdAt: share.createdAt,
      requiresPassword: !!share.password,
      ...(!share.password ? { resource: publicResource(share),
        ...(share.presentation ? { presentation: share.presentation } : {}),
      } : {}),
    };
  }

  @Post("public/:token/verify")
  @Header("Cache-Control", "no-store")
  async verifyPassword(
    @Param("token") token: string,
    @Body() dto: VerifyPasswordDto,
  ) {
    const share = await this.sharingService.verifyPublicShare(token, dto.password, true);
    return { success: true, resource: publicResource(share),
      ...(share.presentation ? { presentation: share.presentation } : {}),
    };
  }

  @Post("public/:token/download")
  @HttpCode(HttpStatus.OK)
  @Header("Cache-Control", "no-store")
  @Header("X-Content-Type-Options", "nosniff")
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
    const disconnected = new AbortController();
    const onClose = () => disconnected.abort();
    res.on("close", onClose);
    req?.on?.("aborted", onClose);
    let descriptor: number | undefined;
    let releaseArchive: (() => void) | undefined;
    try {
      if (req?.aborted || res.destroyed || res.writableEnded) onClose();
      const admission = await this.sharingService.admitPublicDownload({
        token,
        password: dto.password,
        fileId: dto.fileId,
        rangeHeader: req?.headers?.range,
        signal: disconnected.signal,
      });
      if (admission.kind === "file") descriptor = admission.fd;
      if (admission.kind === "archive") releaseArchive = admission.release;
      if (disconnected.signal.aborted || res.destroyed || res.writableEnded) return;

      if (admission.kind === "archive") {
        res.set({
          "Content-Type": "application/zip",
          "Content-Disposition": attachmentContentDisposition(admission.name),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Accept-Ranges": "none",
        });
        try {
          await this.sharingService.streamAdmittedPublicArchive(admission, res);
        } catch {
          this.handleStreamError(res, token, browserForm);
        }
        return;
      }

      const { file, size } = admission;
      const baseHeaders = {
        "Content-Type": publicAttachmentMime(file.mimeType),
        "Content-Disposition": attachmentContentDisposition(file.name),
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      };
      if (admission.kind === "unsatisfiable") {
        if (browserForm) {
          this.redirectBrowserDownloadError(res, token, new BadRequestException("Invalid range"));
        } else {
          res.status(416).set({ ...baseHeaders, "Content-Range": `bytes */${size}` });
          res.end();
        }
        return;
      }

      const { range, fd } = admission;
      if (range.type === "range") {
        res.status(206).set({
          ...baseHeaders,
          "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
          "Content-Length": String(range.end - range.start + 1),
        });
        this.streamFile(file.storagePath, res, fd, token, browserForm, range.start, range.end);
      } else {
        res.set({ ...baseHeaders, "Content-Length": String(size) });
        if (size === 0) {
          res.end();
          return;
        }
        this.streamFile(file.storagePath, res, fd, token, browserForm, 0, size - 1);
      }
      descriptor = undefined;
    } catch (error) {
      if (disconnected.signal.aborted || res.destroyed || res.writableEnded) return;
      if (error instanceof HttpException && error.getStatus() === HttpStatus.TOO_MANY_REQUESTS) {
        throw error;
      }
      if (browserForm && !res.headersSent) {
        this.redirectBrowserDownloadError(res, token, error);
        return;
      }
      throw error;
    } finally {
      releaseArchive?.();
      if (descriptor !== undefined) fs.closeSync(descriptor);
      req?.off?.("aborted", onClose);
      res.off?.("close", onClose);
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

    stream.once("error", () => this.handleStreamError(res, token, browserForm));
    const onClose = () => stream.destroy();
    res.on("close", onClose);
    stream.once("close", () => res.off?.("close", onClose));
    if (res.destroyed || res.writableEnded) {
      stream.destroy();
      return;
    }
    try {
      stream.pipe(res);
    } catch {
      stream.destroy();
      this.handleStreamError(res, token, browserForm);
    }
  }

  private handleStreamError(res: Response, token: string, browserForm: boolean): void {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) res.destroy();
    else if (browserForm) this.redirectBrowserDownloadError(res, token);
    else {
      this.clearDownloadHeaders(res);
      res.status(500).end();
    }
  }

  private clearDownloadHeaders(res: Response): void {
    for (const header of ["Content-Disposition", "Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"]) {
      res.removeHeader?.(header);
    }
  }

  private redirectBrowserDownloadError(
    res: Response,
    token: string,
    error?: unknown,
  ): void {
    if (res.headersSent || res.writableEnded) return;
    this.clearDownloadHeaders(res);
    const status = error instanceof HttpException ? error.getStatus() : 500;
    const code =
      status === 404 || status === 410
        ? "unavailable"
        : status === 401 || status === 403
          ? "forbidden"
          : status === 400
            ? "invalid"
            : status === 429 || status === 503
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
