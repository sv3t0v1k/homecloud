import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import type { Request } from "express";
import { JwtGuard } from "../auth/guards/jwt.guard";
import type { UserInfo } from "../auth/jwt.strategy";
import { ActivityService } from "./activity.service";

type AccountRequest = Request & { user: UserInfo };
function offset(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]{0,2})$/.test(value))
    throw new BadRequestException("Invalid activity offset");
  return Number(value);
}
@Controller("activity")
@UseGuards(JwtGuard)
export class ActivityController {
  constructor(private readonly activity: ActivityService) {}
  @Get("history")
  @Header("Cache-Control", "private, no-store")
  history(@Req() req: AccountRequest, @Query("offset") value?: string) {
    return this.activity.history(req.user, offset(value));
  }
  @Get("recent")
  @Header("Cache-Control", "private, no-store")
  recent(@Req() req: AccountRequest, @Query("offset") value?: string) {
    return this.activity.recent(req.user, offset(value));
  }
  @Get("summary")
  @Header("Cache-Control", "private, no-store")
  summary(@Req() req: AccountRequest) {
    return this.activity.summary(req.user);
  }
}
