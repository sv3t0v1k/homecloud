import {
  BadRequestException,
  UnauthorizedException,
  NotFoundException,
  Optional,
  HttpCode,
  Body,
  Controller,
  Delete,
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
import { once } from "node:events";
import { NFS_READ_LIMIT } from "./nfs/nfs-worker-core";
import type { UserInfo } from "../auth/jwt.strategy";
import { JwtGuard } from "../auth/guards/jwt.guard";
import {
  captureLibraryOffice,
  officePreviews,
  recheckLibraryOffice,
} from "../previews/office-preview";
import {
  ExternalLibraryGuestService,
  externalGuestToken,
} from "./library-guest.service";
import { ExternalLibraryUploadsService } from "./library-uploads.service";
import { NfsAppendUploadService } from "./nfs-append/nfs-append-upload.service";
import {
  appendOwnerTransport,
  runAppendHttp,
} from "./nfs-append/nfs-append-upload-transport";
import {
  ExternalLibrariesService,
  type PreparedLibraryDownload,
  type NfsLibraryDownload,
} from "./external-libraries.service";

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
  constructor(
    private readonly libraries: ExternalLibrariesService,
    private readonly uploads: ExternalLibraryUploadsService,
    private readonly guest: ExternalLibraryGuestService,
    @Optional() private readonly nfsAppend?: NfsAppendUploadService,
  ) {}

  @Get()
  @Header("Cache-Control", "private, no-store")
  list(@Req() req: AccountRequest) {
    return this.libraries.list(req.user);
  }

  @Get("managed-links")
  @Header("Cache-Control", "private, no-store")
  managedGuestLinks(@Req() req: AccountRequest, @Query() query: Record<string,unknown>) {
    return this.guest.managed(req.user,query);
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

  @Put("admin/:id/enabled")
  setEnabled(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Body() input: unknown,
  ) {
    return this.libraries.setEnabled(req.user, id, input);
  }

  @Put("admin/:id/management")
  @Header("Cache-Control", "private, no-store")
  configureManagement(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Body() input: unknown,
  ) {
    return this.libraries.configureManagement(req.user, id, input);
  }
  @Put("admin/:id/folders/:folder/management")
  @Header("Cache-Control", "private, no-store")
  managementPolicy(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("folder") folder: string,
    @Body() input: unknown,
  ) {
    return this.libraries.setManagementPolicy(req.user, id, folder, input);
  }
  @Post("admin/:id/management/recover")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  managementRecover(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Body() input: unknown,
  ) {
    return this.libraries.adminRecoverManagement(req.user, id, input);
  }
  @Post(":id/manage")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  manage(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Body() input: unknown,
  ) {
    return this.libraries.manage(req.user, id, input);
  }
  @Post(":id/manage/captures")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  beginReplacementCapture(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Body() input: unknown,
  ) {
    return this.libraries.beginReplacementCapture(req.user, id, input);
  }
  @Get(":id/manage/captures/:operationId")
  @Header("Cache-Control", "private, no-store")
  replacementCaptureStatus(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("operationId") operationId: string,
  ) {
    return this.libraries.replacementCaptureAction(
      req.user,
      id,
      operationId,
      "status",
    );
  }
  @Post(":id/manage/captures/:operationId/chunk")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  replacementCaptureChunk(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("operationId") operationId: string,
  ) {
    if (Object.keys(req.query ?? {}).length !== 0)
      throw new BadRequestException();
    const occurrences = (name: string) =>
      req.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === name)
        .length;
    if (
      [
        "content-type",
        "content-length",
        "x-replacement-offset",
        "x-replacement-sha256",
      ].some((n) => occurrences(n) !== 1) ||
      [
        "content-encoding",
        "transfer-encoding",
        "x-replacement-operation",
        "x-replacement-generation",
        "x-replacement-source",
        "x-upload-request",
        "x-upload-name",
        "x-homecloud-nfs-append-action",
        "x-homecloud-nfs-append-operation",
        "x-homecloud-nfs-append-revision",
      ].some((n) => occurrences(n) > 0) ||
      req.get("content-type") !== "application/octet-stream"
    )
      throw new BadRequestException("Invalid capture chunk");
    const length = req.get("content-length") ?? "",
      offset = req.get("x-replacement-offset") ?? "",
      sha256 = req.get("x-replacement-sha256") ?? "";
    if (
      !/^[1-9][0-9]{0,7}$/.test(length) ||
      Number(length) > 8 * 1024 ** 2 ||
      !/^(?:0|[1-9][0-9]{0,15})$/.test(offset) ||
      !Number.isSafeInteger(Number(offset)) ||
      !/^[a-f0-9]{64}$/.test(sha256)
    )
      throw new BadRequestException("Invalid capture chunk");
    return this.libraries.replacementCaptureAction(
      req.user,
      id,
      operationId,
      "chunk",
      { offset: Number(offset), bytes: Number(length), sha256, body: req },
    );
  }
  @Post(":id/manage/captures/:operationId/:action")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  replacementCaptureAction(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("operationId") operationId: string,
    @Param("action") action: string,
  ) {
    if (Object.keys(req.query ?? {}).length !== 0)
      throw new BadRequestException();
    if (action === "finish")
      return this.libraries.finishReplacementCapture(req.user, id, operationId);
    if (action === "cancel" || action === "resume" || action === "verify")
      return this.libraries.replacementCaptureAction(
        req.user,
        id,
        operationId,
        action,
      );
    throw new NotFoundException();
  }

  @Post(":id/manage/replace")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  replaceManaged(@Req() req: AccountRequest, @Param("id") id: string) {
    const occurrences = (name: string) =>
      req.rawHeaders.filter(
        (value, index) => index % 2 === 0 && value.toLowerCase() === name,
      ).length;
    const exactHeaders = [
      "content-type",
      "content-length",
      "x-replacement-operation",
      "x-replacement-generation",
      "x-replacement-source",
      "x-replacement-sha256",
    ];
    const forbidden = [
      "transfer-encoding",
      "content-encoding",
      "x-upload-request",
      "x-upload-name",
      "x-homecloud-nfs-append-action",
      "x-homecloud-nfs-append-operation",
      "x-homecloud-nfs-append-revision",
    ];
    if (
      exactHeaders.some((name) => occurrences(name) !== 1) ||
      forbidden.some(
        (name) => occurrences(name) > 0 || req.get(name) !== undefined,
      ) ||
      Object.keys(req.query ?? {}).length !== 0
    )
      throw new BadRequestException("Invalid replacement stream");
    const length = req.get("content-length") ?? "";
    if (
      req.get("content-type") !== "application/octet-stream" ||
      req.headers["transfer-encoding"] !== undefined ||
      !/^(?:0|[1-9][0-9]{0,9})$/.test(length) ||
      Number(length) > 1024 ** 3
    )
      throw new BadRequestException("Invalid replacement stream");
    return this.libraries.replaceManaged(
      req.user,
      id,
      {
        operation: "replace",
        operationId: req.get("x-replacement-operation"),
        expectedGeneration: req.get("x-replacement-generation"),
        sourceId: req.get("x-replacement-source"),
        contentBytes: Number(length),
        contentSha256: req.get("x-replacement-sha256"),
      },
      req,
    );
  }
  @Get(":id/manage/:operationId")
  @Header("Cache-Control", "private, no-store")
  managementStatus(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("operationId") operationId: string,
  ) {
    return this.libraries.managementStatus(req.user, id, operationId);
  }
  @Get(":id/trash")
  @Header("Cache-Control", "private, no-store")
  managementTrash(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Query("offset") raw: unknown,
  ) {
    if (
      raw !== undefined &&
      (typeof raw !== "string" ||
        !/^(0|[1-9][0-9]{0,9})$/.test(raw) ||
        Number(raw) > 2147483500)
    )
      throw new BadRequestException("Invalid offset");
    return this.libraries.managementTrash(
      req.user,
      id,
      raw === undefined ? 0 : Number(raw),
    );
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
    @Query("parent") parent?: unknown,
    @Query("q") q?: unknown,
  ) {
    return this.libraries.adminFolders(
      req.user,
      id,
      offsetOf(offset),
      parent,
      q,
    );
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
  @Post(":id/folders/:folder/upload")
  accountUpload(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("folder") folder: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const selected = appendOwnerTransport(req);
    if (!selected) return this.uploads.account(req.user, id, folder, req);
    const nfsAppend = this.nfsAppend;
    if (!nfsAppend) throw new NotFoundException();
    // The existing signed owner transport, not a second upload route. The
    // exact v3 discriminator never falls through to a local/guest publisher.
    response.status(200);
    response.setHeader("Cache-Control", "private, no-store");
    return runAppendHttp(async () => {
      const { action, operation, revision } = selected;
      if (action === "capture-chunk")
        return nfsAppend.captureChunk(
          req.user,
          id,
          folder,
          operation,
          revision,
          selected.part,
          req,
        );
      if (action === "capture-advance")
        return nfsAppend.captureAdvance(
          req.user,
          id,
          folder,
          operation,
          revision,
        );
      if (action === "capture-cancel")
        return nfsAppend.captureCancel(
          req.user,
          id,
          folder,
          operation,
          revision,
          selected.kind,
        );
      if (action === "stage")
        return nfsAppend.stage(req.user, id, folder, operation, revision, req);
      if (action === "cancel")
        return nfsAppend.cancel(
          req.user,
          id,
          folder,
          operation,
          revision,
          selected.kind,
        );
      return nfsAppend.advance(req.user, id, folder, operation, revision);
    });
  }

  @Post(":id/folders/:folder/links")
  @Header("Cache-Control", "private, no-store")
  createGuestLink(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("folder") folder: string,
    @Body() input: unknown,
  ) {
    return this.guest.create(req.user, id, folder, input);
  }

  @Get(":id/folders/:folder/links")
  @Header("Cache-Control", "private, no-store")
  guestLinks(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("folder") folder: string,
  ) {
    return this.guest.owned(req.user, id, folder);
  }

  @Delete("links/:link")
  revokeGuestLink(@Req() req: AccountRequest, @Param("link") link: string) {
    return this.guest.revoke(req.user, link);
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

  @Get(":id/:file/office")
  @UseGuards(JwtGuard)
  @Header("Cache-Control", "private, no-store")
  @Header("Vary", "Authorization")
  @Header("X-Content-Type-Options", "nosniff")
  async office(
    @Req() req: AccountRequest,
    @Res() res: Response,
    @Param("id") id: string,
    @Param("file") file: string,
    @Query("favoriteVersion") version?: unknown,
  ) {
    if (!req.user.authFamilyId)
      throw new UnauthorizedException(
        "Office preview requires an active login",
      );
    if (
      version !== undefined &&
      (typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version))
    )
      throw new BadRequestException("Invalid favorite version");
    const favoriteVersion = typeof version === "string" ? version : undefined;
    const controller = new AbortController();
    const close = () => controller.abort();
    res.once("close", close);
    if (res.destroyed) close();
    const open = () =>
      this.libraries.openDownload(req.user, id, file, favoriteVersion);
    const scope = [
      "library",
      req.user.userId,
      id,
      file,
      favoriteVersion ?? null,
    ];
    try {
      const pdf = await officePreviews.get(
        (signal) => captureLibraryOffice(open, scope, signal),
        (source, signal) => recheckLibraryOffice(source, open, scope, signal),
        controller.signal,
      );
      if (!controller.signal.aborted && !res.destroyed)
        res
          .set({
            "Content-Type": "application/pdf",
            "Content-Length": String(pdf.length),
            "Content-Security-Policy": "sandbox; default-src 'none'",
            "Content-Disposition": "inline",
          })
          .send(pdf);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      res.off("close", close);
    }
  }

  @Post(":id/:file/prepare")
  @UseGuards(JwtGuard)
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  async prepare(
    @Req() req: AccountRequest,
    @Res({ passthrough: true }) res: Response,
    @Param("id") id: string,
    @Param("file") file: string,
    @Query("favoriteVersion") version?: unknown,
  ) {
    if (
      version !== undefined &&
      (typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version))
    )
      throw new BadRequestException("Invalid favorite version");
    const favoriteVersion = typeof version === "string" ? version : undefined;
    const allowed = await this.libraries.openDownload(
      req.user,
      id,
      file,
      favoriteVersion,
    );
    const nfsVersion = "nfs" in allowed ? allowed.nfs.version : undefined;
    const localIdentity = "nfs" in allowed ? undefined : allowed.identity;
    if ("nfs" in allowed) allowed.nfs.close();
    else allowed.lease.close();
    const ticket = this.tickets.issue(
      req.user,
      id,
      file,
      Date.now(),
      favoriteVersion,
      nfsVersion,
      localIdentity,
    );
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
      target.favoriteVersion,
      target.nfsVersion,
    );
    if (
      "nfs" in prepared
        ? target.localIdentity !== undefined || target.nfsVersion === undefined
        : target.nfsVersion !== undefined ||
          target.localIdentity !== prepared.identity
    ) {
      if ("nfs" in prepared) prepared.nfs.close();
      else prepared.lease.close();
      throw new NotFoundException();
    }
    await streamLibraryOriginal(prepared, req, res);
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

async function streamLibraryOriginal(
  prepared: PreparedLibraryDownload,
  req: Request,
  res: Response,
) {
  if ("nfs" in prepared) return streamNfsOriginal(prepared, req, res);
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
          read(fd, buffer, offset, length, position, (error, bytes, result) => {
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
          });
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
/** No NFS descriptor or syscall enters the API process. Read at most one
 * bounded range after downstream backpressure; each range is freshly
 * authorized by the adapter after the child returns. */
async function streamNfsOriginal(
  prepared: NfsLibraryDownload,
  req: Request,
  res: Response,
) {
  const { name, size, nfs } = prepared;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  req.once("aborted", cancel);
  res.once("close", cancel);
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
      "Content-Length": String(size),
    });
    if (req.method === "HEAD" || size === 0) {
      res.end();
      return;
    }
    for (let offset = 0; offset < size;) {
      const length = Math.min(NFS_READ_LIMIT, size - offset);
      const bytes = await nfs.read(offset, length, controller.signal);
      controller.signal.throwIfAborted();
      if (bytes.length !== length) throw new Error("NFS range unavailable");
      if (!res.write(bytes))
        await once(res, "drain", {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(30_000),
          ]),
        });
      offset += length;
    }
    res.end();
  } catch (error) {
    if (!res.headersSent && !res.destroyed && !controller.signal.aborted) {
      // Remove attachment length for a standard JSON error response.
      res.removeHeader("Content-Length");
      res.removeHeader("Content-Disposition");
      res.removeHeader("Content-Type");
      throw error;
    }
    if (!res.destroyed) res.destroy();
  } finally {
    controller.abort();
    req.removeListener("aborted", cancel);
    res.removeListener("close", cancel);
    nfs.close();
  }
}
const guestCookie = "hc_external_guest";
@Controller("external-library-guest")
export class ExternalLibraryGuestController {
  constructor(
    private readonly service: ExternalLibraryGuestService,
    private readonly config: ConfigService,
  ) {}

  private proof(req: Request) {
    const values = (req.headers.cookie ?? "")
      .split(";")
      .map((value) => value.trim())
      .filter((value) => value.startsWith(guestCookie + "="));
    return values.length === 1
      ? values[0]?.slice(guestCookie.length + 1)
      : undefined;
  }

  @Header("Cache-Control", "private, no-store")
  @Header("Referrer-Policy", "no-referrer")
  @Post(":token/unlock")
  @HttpCode(200)
  async unlock(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("token") token: string,
    @Body() body: unknown,
  ) {
    if (!externalGuestToken.test(token)) throw new NotFoundException();
    const password =
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      Object.hasOwn(body, "password")
        ? (body as { password?: unknown }).password
        : undefined;
    const grant = await this.service.unlock(
      token,
      password,
      req.ip ?? "anonymous",
    );
    res.cookie(guestCookie, grant.proof, {
      httpOnly: true,
      sameSite: "strict",
      secure: this.config.get("NODE_ENV") === "production",
      path: `/api/v1/external-library-guest/${token}`,
      maxAge: Math.max(1, grant.ttl),
    });
    return { unlocked: true };
  }

  @Header("Cache-Control", "private, no-store")
  @Header("Referrer-Policy", "no-referrer")
  @Get(":token")
  discover(@Req() req: Request, @Param("token") token: string) {
    return this.service.discover(token, this.proof(req));
  }

  @Header("Cache-Control", "private, no-store")
  @Header("Referrer-Policy", "no-referrer")
  @Get(":token/entries")
  entries(
    @Req() req: Request,
    @Param("token") token: string,
    @Query("parent") parent: unknown,
    @Query("offset") offset: unknown,
  ) {
    if (parent !== undefined && typeof parent !== "string")
      throw new BadRequestException();
    return this.service.entries(
      token,
      this.proof(req),
      parent,
      offsetOf(offset),
    );
  }

  @Header("Cache-Control", "private, no-store")
  @Header("Referrer-Policy", "no-referrer")
  @Get(":token/files/:file")
  async download(
    @Req() req: Request,
    @Res() res: Response,
    @Param("token") token: string,
    @Param("file") file: string,
  ) {
    await streamLibraryOriginal(
      await this.service.download(token, this.proof(req), file),
      req,
      res,
    );
  }

  @Header("Cache-Control", "private, no-store")
  @Header("Referrer-Policy", "no-referrer")
  @Post(":token/upload")
  async upload(@Req() req: Request, @Param("token") token: string) {
    await this.service.upload(token, this.proof(req), req);
    return { received: true };
  }
}
