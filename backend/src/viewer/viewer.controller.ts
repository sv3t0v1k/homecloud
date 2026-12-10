import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  Head,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Request, Response } from "express";
import { performance } from "node:perf_hooks";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { UserInfo } from "../auth/jwt.strategy";
import { streamOriginalDownload } from "../files/files.controller";
import { FilesService } from "../files/files.service";
import { StorageService } from "../storage/storage.service";
import { VIEWER_TTL_MS, ViewerService, viewerCredential } from "./viewer.service";
import { assertViewerLease, monitorViewerStream } from "./viewer-stream-lease";

const COOKIE = "hc_viewer";
const MAX_ACTIVE_READS = 64;
const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

function parseFileId(id: string) {
  if (!/^[1-9][0-9]{0,9}$/.test(id) || Number(id) > 2147483647) {
    throw new BadRequestException("Invalid file id");
  }
  return Number(id);
}

function cookieToken(req: Request) {
  const values = (req.headers.cookie ?? "").split(";")
    .map(part => part.trim())
    .filter(part => part.startsWith(`${COOKIE}=`));
  return values.length === 1 ? values[0].slice(COOKIE.length + 1) : undefined;
}

@Controller("viewer")
export class ViewerController {
  private activeReads = 0;

  constructor(
    private readonly viewer: ViewerService,
    private readonly files: FilesService,
    private readonly storage: StorageService,
    private readonly config: ConfigService,
  ) {}

  @Post(":id/prepare")
  @UseGuards(JwtGuard)
  @HttpCode(200)
  async prepare(
    @Req() req: Request & { user: UserInfo },
    @Param("id") id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    res.set(PRIVATE_HEADERS);
    const fileId = parseFileId(id);
    const { id: sessionId, token, ...metadata } = await this.viewer.prepare(req.user, fileId);
    this.setCookie(res, fileId, sessionId, token);
    return {
      ...metadata,
      sessionId,
      contentPath: `/viewer/${fileId}/${sessionId}/content`,
      expiresInSeconds: VIEWER_TTL_MS / 1000,
    };
  }

  // Register HEAD before GET so Express does not dispatch HEAD via its GET fallback.
  @Head(":id/:sessionId/content")
  head(
    @Req() req: Request, @Res() res: Response,
    @Param("id") id: string, @Param("sessionId") sessionId: string,
  ) {
    return this.content(req, res, id, sessionId);
  }

  @Get(":id/:sessionId/content")
  async content(
    @Req() req: Request, @Res() res: Response,
    @Param("id") id: string, @Param("sessionId") sessionId: string,
  ) {
    res.set(PRIVATE_HEADERS);
    const credential = viewerCredential(sessionId, parseFileId(id), cookieToken(req));
    if (this.activeReads >= MAX_ACTIVE_READS) {
      throw new HttpException("Too many viewer reads", HttpStatus.TOO_MANY_REQUESTS);
    }
    this.activeReads++;
    let admitting = true;
    const onResponseEnd = () => {
      res.off("finish", onResponseEnd);
      res.off("close", onResponseEnd);
      if (!admitting) this.activeReads--;
    };
    res.once("finish", onResponseEnd);
    res.once("close", onResponseEnd);

    try {
      const started = performance.now();
      const access = await this.viewer.access(credential);
      await streamOriginalDownload(
        this.files, this.storage,
        { method: req.method, headers: req.headers, user: { userId: access.userId } },
        id, res, {
          admit: (file, manager, fd) => this.viewer.admit(access, file, manager, fd),
          assertConnected: () => assertViewerLease(started),
          monitor: response => monitorViewerStream(response, started, assertLive =>
            this.viewer.recheck(access, assertLive)),
        },
      );
    } finally {
      admitting = false;
      if (res.destroyed || res.writableFinished) onResponseEnd();
    }
  }

  @Post(":id/:sessionId/renew")
  @UseGuards(JwtGuard)
  @HttpCode(200)
  async renew(
    @Req() req: Request & { user: UserInfo }, @Res({ passthrough: true }) res: Response,
    @Param("id") id: string, @Param("sessionId") sessionId: string,
  ) {
    res.set(PRIVATE_HEADERS);
    const fileId = parseFileId(id);
    const token = cookieToken(req);
    const credential = viewerCredential(sessionId, fileId, token);
    await this.viewer.renew(credential, req.user);
    if (token) this.setCookie(res, fileId, sessionId, token);
    return { expiresInSeconds: VIEWER_TTL_MS / 1000 };
  }

  @Delete(":id/:sessionId/session")
  @HttpCode(204)
  async end(
    @Req() req: Request, @Res({ passthrough: true }) res: Response,
    @Param("id") id: string, @Param("sessionId") sessionId: string,
  ) {
    res.set(PRIVATE_HEADERS);
    const fileId = parseFileId(id);
    await this.viewer.end(viewerCredential(sessionId, fileId, cookieToken(req)));
    res.clearCookie(COOKIE, this.cookieOptions(fileId, sessionId));
  }

  private setCookie(res: Response, fileId: number, sessionId: string, token: string) {
    res.cookie(COOKIE, token, {
      ...this.cookieOptions(fileId, sessionId),
      maxAge: VIEWER_TTL_MS,
    });
  }

  private cookieOptions(fileId: number, sessionId: string) {
    return {
      httpOnly: true,
      secure: this.config.get("NODE_ENV") === "production",
      sameSite: "strict" as const,
      path: `/api/v1/viewer/${fileId}/${sessionId}/`,
    };
  }
}
