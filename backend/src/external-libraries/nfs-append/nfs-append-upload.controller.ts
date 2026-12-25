import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import type { UserInfo } from "../../auth/jwt.strategy";
import { JwtGuard } from "../../auth/guards/jwt.guard";
import { NfsAppendUploadService } from "./nfs-append-upload.service";
type AccountRequest = Request & { user: UserInfo };

// Not registered in ExternalLibrariesModule in this slice. No generic
// deposit/public/guest mutation path, DELETE, target path or owner argument.
@Controller("external-libraries/:id/folders/:folder/nfs-append")
@UseGuards(JwtGuard)
export class NfsAppendUploadController {
  constructor(private readonly uploads: NfsAppendUploadService) {}
  @Post()
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  reserve(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("folder") folder: string,
    @Body() input: unknown,
  ) {
    return this.uploads.reserve(req.user, id, folder, input);
  }
  @Get()
  @Header("Cache-Control", "private, no-store")
  outstanding(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("folder") folder: string,
  ) {
    return this.uploads.outstanding(req.user, id, folder);
  }
  @Get(":operation")
  @Header("Cache-Control", "private, no-store")
  status(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("folder") folder: string,
    @Param("operation") operation: string,
  ) {
    return this.uploads.status(req.user, id, folder, operation);
  }
  @Post(":operation/body")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  stage(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("folder") folder: string,
    @Param("operation") operation: string,
    @Query("revision") revision: unknown,
  ) {
    return this.uploads.stage(req.user, id, folder, operation, revision, req);
  }
  @Post(":operation/cancel")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  cancel(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("folder") folder: string,
    @Param("operation") operation: string,
    @Body() input: unknown,
  ) {
    const body = input as { revision?: unknown; kind?: unknown } | null;
    const valid =
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      Object.hasOwn(body, "revision");
    const discard =
      valid &&
      Object.keys(body).length === 2 &&
      body.kind === "discard-conflict";
    const empty = valid && Object.keys(body).length === 1;
    return this.uploads.cancel(
      req.user,
      id,
      folder,
      operation,
      discard || empty ? body.revision : undefined,
      discard ? "discard-conflict" : "empty",
    );
  }
  @Post(":operation/advance")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  advance(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("folder") folder: string,
    @Param("operation") operation: string,
    @Body() input: unknown,
  ) {
    const body = input as { revision?: unknown } | null;
    // Strict metadata, no client-provided action or arbitrary next state.
    return this.uploads.advance(
      req.user,
      id,
      folder,
      operation,
      body &&
        typeof body === "object" &&
        !Array.isArray(body) &&
        Object.keys(body).length === 1
        ? body.revision
        : undefined,
    );
  }
}
