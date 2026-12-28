import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import type { UserInfo } from "../../auth/jwt.strategy";
import { JwtGuard } from "../../auth/guards/jwt.guard";
import { NfsAppendUploadService } from "./nfs-append-upload.service";
type AccountRequest = Request & { user: UserInfo };

// Separate owner-only controller: no generic deposit/public/guest
// mutation path, DELETE, target path or owner argument.
@Controller("external-libraries/:id/folders/:folder/nfs-append")
@UseGuards(JwtGuard)
export class NfsAppendUploadController {
  constructor(private readonly uploads: NfsAppendUploadService) {}
  @Post("capture")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  captureReserve(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("folder") folder: string,
    @Body() input: unknown,
  ) {
    return this.uploads.captureReserve(req.user, id, folder, input);
  }
  @Get("capture")
  @Header("Cache-Control", "private, no-store")
  captureOutstanding(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("folder") folder: string,
  ) {
    return this.uploads.captureOutstanding(req.user, id, folder);
  }
  @Get("capture/:operation")
  @Header("Cache-Control", "private, no-store")
  captureStatus(
    @Req() req: AccountRequest,
    @Param("id") id: string,
    @Param("folder") folder: string,
    @Param("operation") operation: string,
  ) {
    return this.uploads.captureStatus(req.user, id, folder, operation);
  }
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
}
