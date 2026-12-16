import {
  BadRequestException,
  NotFoundException,
  HttpCode,
  Body,
  Controller,
  Get,
  Header,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  LibraryDownloadTickets,
  libraryDownloadTtlMs,
} from "./library-download-ticket";
import type { Request, Response } from "express";
import { createReadStream, fstatSync, read } from "node:fs";
import { libraryDescriptorIdentity } from "./library-scan";
import { pipeline } from "node:stream/promises";
import type { UserInfo } from "../auth/jwt.strategy";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { ExternalLibrariesService } from "./external-libraries.service";

type AccountRequest = Request & { user: UserInfo };
function offsetOf(raw: unknown): number {
  if (raw === undefined) return 0;
  if (
    typeof raw !== "string" ||
    !/^(?:0|[1-9][0-9]{0,4})$/.test(raw) ||
    Number(raw) > 50_000
  ) {
    throw new BadRequestException("Invalid offset");
  }
  return Number(raw);
}

@Controller("external-libraries")
@UseGuards(JwtGuard)
export class ExternalLibrariesController {
  constructor(private readonly libraries: ExternalLibrariesService) {}

  @Get()
  @Header("Cache-Control", "private, no-store")
  list(@Req() req: AccountRequest) {
    return this.libraries.list(req.user);
  }

  @Get("admin")
  @Header("Cache-Control", "private, no-store")
  admin(@Req() req: AccountRequest) {
    return this.libraries.adminView(req.user);
  }

  @Post("admin")
  enroll(@Req() req: AccountRequest, @Body() input: unknown) {
    return this.libraries.enroll(req.user, input);
  }

  @Post("admin/:id/scan")
  scan(@Req() req: AccountRequest, @Param("id") id: string) {
    return this.libraries.reindex(req.user, id);
  }

  @Get("admin/:id/folders")
  @Header("Cache-Control", "private, no-store")
  adminFolders(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Query("offset") offset: unknown,
  ) {
    return this.libraries.adminFolders(req.user, id, offsetOf(offset));
  }

  @Put("admin/:id/folders/:folder/policy")
  policy(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("folder") folder: string,
    @Body() input: unknown,
  ) {
    return this.libraries.writeFolderPolicy(req.user, id, folder, input);
  }

  @Get(":id/entries")
  @Header("Cache-Control", "private, no-store")
  entries(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Query("parent") parent: unknown,
    @Query("offset") offset: unknown,
  ) {
    if (parent !== undefined && typeof parent !== "string")
      throw new BadRequestException("Invalid parent");
    return this.libraries.browse(
      req.user,
      id,
      parent ?? null,
      offsetOf(offset),
    );
  }
}

const downloadCookie = "hc_external_download";
function ticketPath(ticket: string) {
  return `/external-library-downloads/${ticket}`;
}

@Controller("external-library-downloads")
export class ExternalLibraryDownloadsController {
  constructor(
    private readonly libraries: ExternalLibrariesService,
    private readonly tickets: LibraryDownloadTickets,
    private readonly config: ConfigService,
  ) {}

  @Post(":id/:file/prepare")
  @UseGuards(JwtGuard)
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async prepare(
    @Req() req: AccountRequest,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Param("file") file: string,
  ) {
    const allowed = await this.libraries.openDownload(req.user, id, file);
    allowed.lease.close();
    const ticket = this.tickets.issue(req.user, id, file);
    res.cookie(downloadCookie, ticket.secret, {
      ...this.cookieOptions(ticket.id),
      maxAge: libraryDownloadTtlMs,
    });
    return { downloadPath: ticketPath(ticket.id) };
  }

  @Get(":ticket")
  async download(
    @Req() req: Request,
    @Res() res: Response,
    @Param("ticket") ticket: string,
  ) {
    const candidates = (req.headers.cookie ?? "")
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part.startsWith(downloadCookie + "="));
    const head = req.method === "HEAD";
    const target = this.tickets.take(
      ticket,
      candidates.length === 1
        ? candidates[0]?.slice(downloadCookie.length + 1)
        : undefined,
      !head,
    );
    if (!target) throw new NotFoundException();
    if (!head) res.clearCookie(downloadCookie, this.cookieOptions(ticket));
    const prepared = await this.libraries.openDownload(
      target.actor,
      target.library,
      target.file,
    );
    const { name, size, identity, lease } = prepared;
    try {
      if (req.aborted || res.destroyed) return;
      const encoded = encodeURIComponent(name).replace(
        /['()*]/g,
        (c) => "%" + c.charCodeAt(0).toString(16),
      );
      res.set({
        "Content-Type": "application/octet-stream",
        "Content-Disposition": "attachment; filename*=UTF-8''" + encoded,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.set("Content-Length", String(size));
      if (req.method === "HEAD" || size === 0) {
        res.end();
        return;
      }
      const unchanged = (fd: number) => {
        if (
          libraryDescriptorIdentity(fstatSync(fd, { bigint: true }), "file") !==
          identity
        ) {
          throw new Error("Library file changed during download");
        }
      };
      const stream = createReadStream("", {
        fd: lease.fd,
        start: 0,
        end: size - 1,
        fs: {
          read(fd, buffer, offset, length, position, callback) {
            try {
              unchanged(fd);
            } catch {
              callback(new Error("Library file unavailable"), 0, buffer);
              return;
            }
            read(
              fd,
              buffer,
              offset,
              length,
              position,
              (error, bytes, result) => {
                if (error) {
                  callback(error, bytes, result);
                  return;
                }
                try {
                  unchanged(fd);
                } catch {
                  callback(new Error("Library file unavailable"), 0, result);
                  return;
                }
                callback(null, bytes, result);
              },
            );
          },
          close(_fd, callback) {
            try {
              lease.close();
              callback(null);
            } catch {
              callback(new Error("Library file could not close"));
            }
          },
        },
      });
      await pipeline(stream, res);
    } catch (error) {
      if (!res.headersSent && !res.destroyed) throw error;
      if (!res.destroyed) res.destroy();
    } finally {
      lease.close();
    }
  }

  private cookieOptions(ticket: string) {
    return {
      httpOnly: true,
      sameSite: "strict" as const,
      secure: this.config.get("NODE_ENV") === "production",
      path: "/api/v1" + ticketPath(ticket),
    };
  }
}
