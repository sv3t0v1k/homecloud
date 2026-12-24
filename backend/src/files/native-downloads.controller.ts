import {
  Controller,
  Post,
  Get,
  Param,
  Req,
  Res,
  UseGuards,
  BadRequestException,
  NotFoundException,
  HttpCode,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Request, Response } from "express";
import { NativeDownloadSlots } from "./native-download-slots";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { FilesService } from "./files.service";
import { StorageService } from "../storage/storage.service";
import { streamOriginalDownload } from "./files.controller";
import {
  DownloadCapabilityService,
  DOWNLOAD_CAPABILITY_COOKIE,
  DOWNLOAD_RESUME_COOKIE,
  DOWNLOAD_RESUME_TTL_MS,
  DownloadLogin,
  DOWNLOAD_CAPABILITY_TTL_MS,
  downloadCookiePath,
} from "./download-capability.service";

@Controller("native-downloads")
export class NativeDownloadsController {
  private readonly slots = new NativeDownloadSlots();

  constructor(
    private readonly files: FilesService,
    private readonly storage: StorageService,
    private readonly capabilities: DownloadCapabilityService,
    private readonly config: ConfigService,
  ) {}

  @Post(":id/prepare")
  @UseGuards(JwtGuard)
  @HttpCode(200)
  async prepare(
    @Req() req: Request & { user: { userId: number } & DownloadLogin },
    @Param("id") id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const fileId = this.parseId(id);
    // Do not issue capabilities for files hidden by deleted ancestors.
    await this.files.withVisibleContentFile(req.user.userId, fileId, (file) => {
      try {
        this.storage.resolveFilePath(file);
      } catch {
        throw new NotFoundException("File not found on storage");
      }
    });
    const token = await this.capabilities.issue(
      req.user.userId,
      fileId,
      req.user,
    );
    res.set("Cache-Control", "no-store");
    res.cookie(DOWNLOAD_CAPABILITY_COOKIE, token, {
      ...this.cookieOptions(fileId),
      maxAge: DOWNLOAD_CAPABILITY_TTL_MS,
    });
    return {
      downloadPath: `/native-downloads/${fileId}`,
      expiresInSeconds: 120,
    };
  }

  @Get(":id")
  async download(
    @Req() req: Request,
    @Param("id") id: string,
    @Res() res: Response,
  ) {
    const fileId = this.parseId(id);
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    const readCookie = (name: string) => {
      const pairs = (req.headers.cookie ?? "")
        .split(";")
        .map((s) => s.trim())
        .filter((s) => s.startsWith(name + "="));
      if (pairs.length > 1) throw new NotFoundException("Download unavailable");
      return pairs[0]?.slice(name.length + 1);
    };
    const bootstrap = readCookie(DOWNLOAD_CAPABILITY_COOKIE);
    const resume = bootstrap === undefined;
    const token = resume ? readCookie(DOWNLOAD_RESUME_COOKIE) : bootstrap;
    const validator = req.headers["if-range"];
    if (
      resume &&
      (req.method !== "GET" ||
        req.headers["sec-fetch-site"] === "cross-site" ||
        typeof validator !== "string" ||
        !/^"[0-9a-f]{64}"$/.test(validator) ||
        !/^bytes=[1-9][0-9]*-[0-9]*$/.test(req.headers.range ?? ""))
    )
      throw new NotFoundException("Download unavailable");
    const expectedETag = resume ? (validator as string) : undefined;
    const grant = await this.capabilities.grant(
      token,
      fileId,
      false,
      expectedETag,
    );
    if (res.destroyed || res.writableEnded) return;
    const release = resume
      ? this.slots.acquire(grant.userId, fileId)
      : undefined;
    if (release) {
      res.once("close", release);
      res.once("finish", release);
    }
    try {
      return await streamOriginalDownload(
        this.files,
        this.storage,
        Object.assign(req, { user: { userId: grant.userId } }),
        id,
        res,
        undefined,
        {
          expectedETag,
          admit: async (manager, etag, resumable) => {
            const head = req.method === "HEAD";
            const secret = await this.capabilities.admit(
              manager,
              token!,
              fileId,
              grant,
              etag,
              resume ? "resume" : head ? "head" : resumable ? "begin" : "spend",
            );
            if (resume || head) return undefined;
            return () => {
              res.clearCookie(
                DOWNLOAD_CAPABILITY_COOKIE,
                this.cookieOptions(fileId),
              );
              if (secret)
                res.cookie(DOWNLOAD_RESUME_COOKIE, secret, {
                  ...this.cookieOptions(fileId),
                  maxAge: DOWNLOAD_RESUME_TTL_MS,
                });
            };
          },
        },
      );
    } catch (error) {
      release?.();
      throw error;
    }
  }

  private parseId(id: string) {
    if (
      !/^[1-9]\d*$/.test(id) ||
      !Number.isSafeInteger(Number(id)) ||
      Number(id) > 2147483647
    )
      throw new BadRequestException("Invalid file id");
    return Number(id);
  }
  private cookieOptions(fileId: number) {
    return {
      httpOnly: true,
      sameSite: "strict" as const,
      secure: this.config.get("NODE_ENV") === "production",
      path: downloadCookiePath(fileId),
    };
  }
}
