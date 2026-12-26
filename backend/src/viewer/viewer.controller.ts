import { scheduleRecentAfterFinish } from "../activity/recent-response";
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
const MAX_CREDENTIAL_READS = 8;
const MAX_USER_READS = 16;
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

function removeRead<Key>(reads: Map<Key, number>, key: Key) {
  const count = reads.get(key) ?? 0;
  if (count <= 1) reads.delete(key);
  else reads.set(key, count - 1);
}

function tooManyViewerReads() {
  return new HttpException("Too many viewer reads", HttpStatus.TOO_MANY_REQUESTS);
}

@Controller("viewer")
export class ViewerController {
  private activeReads = 0;
  private readonly credentialReads = new Map<string, number>();
  private readonly userReads = new Map<number, number>();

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
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once("close", abort);
    if (res.destroyed) abort();
    try {
      const { id: sessionId, token, ...metadata } = await this.viewer.prepare(req.user, fileId, controller.signal);
      if (controller.signal.aborted) return;
      this.setCookie(res, fileId, sessionId, token);
      return {
        ...metadata,
        sessionId,
        contentPath: `/viewer/${fileId}/${sessionId}/content`,
        expiresInSeconds: VIEWER_TTL_MS / 1000,
      };
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      res.off("close", abort);
    }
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
    if (this.activeReads >= MAX_ACTIVE_READS) throw tooManyViewerReads();

    // Include the token hash so a public route ID alone cannot reserve this quota.
    const key = `${credential.id}:${credential.fileId}:${credential.tokenHash}`;
    const credentialCount = this.credentialReads.get(key) ?? 0;
    if (credentialCount >= MAX_CREDENTIAL_READS) throw tooManyViewerReads();

    this.activeReads++;
    this.credentialReads.set(key, credentialCount + 1);
    let admissionSettled = false;
    let responseEnded = res.destroyed || res.writableFinished;
    let released = false;
    let chargedUserId: number | undefined;
    const releaseRead = () => {
      if (released || !admissionSettled || !responseEnded) return;
      released = true;
      res.off("finish", onResponseEnd);
      res.off("close", onResponseEnd);
      this.activeReads--;
      removeRead(this.credentialReads, key);
      if (chargedUserId !== undefined) removeRead(this.userReads, chargedUserId);
    };
    const onResponseEnd = () => {
      responseEnded = true;
      releaseRead();
    };
    res.once("finish", onResponseEnd);
    res.once("close", onResponseEnd);

    try {
      if (responseEnded) return;
      const started = performance.now();
      const access = await this.viewer.access(credential);
      if (responseEnded || res.destroyed) return;
      const userCount = this.userReads.get(access.userId) ?? 0;
      if (userCount >= MAX_USER_READS) throw tooManyViewerReads();
      this.userReads.set(access.userId, userCount + 1);
      chargedUserId = access.userId;
      scheduleRecentAfterFinish(res,req.method,access.userId,access.fileId,()=>this.viewer.markRecent(access));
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
      admissionSettled = true;
      responseEnded ||= res.destroyed || res.writableFinished;
      releaseRead();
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
