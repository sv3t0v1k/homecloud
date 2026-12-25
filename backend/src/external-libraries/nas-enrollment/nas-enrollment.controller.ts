import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import { JwtGuard } from "../../auth/guards/jwt.guard";
import type { UserInfo } from "../../auth/jwt.strategy";
import { NasEnrollmentService } from "./nas-enrollment.service";

type AccountRequest = Request & { user: UserInfo };
@Controller("external-libraries/admin/nas")
@UseGuards(JwtGuard)
export class NasEnrollmentController {
  constructor(private readonly nas: NasEnrollmentService) {}
  @Get()
  @Header("Cache-Control", "private, no-store")
  status(@Req() req: AccountRequest) {
    return this.nas.status(req.user);
  }
  @Post("probe")
  @HttpCode(202)
  @Header("Cache-Control", "private, no-store")
  probe(@Req() req: AccountRequest, @Body() body: unknown) {
    return this.nas.submit(req.user, "probe", body);
  }
  @Post("activate")
  @HttpCode(202)
  @Header("Cache-Control", "private, no-store")
  activate(@Req() req: AccountRequest, @Body() body: unknown) {
    return this.nas.submit(req.user, "activate", body);
  }
  @Post("cancel")
  @HttpCode(202)
  @Header("Cache-Control", "private, no-store")
  cancel(@Req() req: AccountRequest, @Body() body: unknown) {
    return this.nas.submit(req.user, "cancel", body);
  }
}
