import { ActivityService } from "../activity/activity.service";
import { scheduleRecentAfterFinish } from "../activity/recent-response";
import {
  Controller,
  Optional,
  BadRequestException,
  UnauthorizedException,
  Get,
  Param,
  UseGuards,
  Request as NestRequest,
  Res,
  Header,
} from "@nestjs/common";
import { PreviewsService } from "./previews.service";
import { UserInfo } from "../auth/jwt.strategy";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { isSessionVersion } from "../auth/session-token";
import { Request as ExpressRequest } from "express";
import { Response } from "express";

@Controller("previews")
@UseGuards(JwtGuard)
export class PreviewsController {
  constructor(private previewsService: PreviewsService, @Optional() private readonly activity?: ActivityService) {}

  @Get(":id/thumbnail")
  @Header("Cache-Control", "private, no-store")
  @Header("Vary", "Authorization")
  @Header("X-Content-Type-Options", "nosniff")
  async getThumbnail(
    @NestRequest() req: ExpressRequest & { user: { userId: number; sessionVersion: string } },
    @Param("id") id: string,
    @Res() res: Response,
  ) {
    const { userId, sessionVersion } = req.user;
    if (!isSessionVersion(sessionVersion)) {
      throw new UnauthorizedException();
    }
    const fileId = parsePreviewId(id);
    const controller = new AbortController();

    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };

    res.once("close", onClose);
    if (res.destroyed && !res.writableEnded) controller.abort();

    try {
      const buffer = await this.previewsService.getThumbnail(
        userId,
        fileId,
        controller.signal,
        sessionVersion,
      );

      if (controller.signal.aborted || res.destroyed) return;

      res.set({
        "Content-Type": "image/png",
        "Content-Length": buffer.length,
      });
      res.send(buffer);
    } catch (error) {
      if (controller.signal.aborted) return;
      throw error;
    } finally {
      res.off("close", onClose);
    }
  }

  @Get(":id/office")
  @Header("Cache-Control", "private, no-store")
  @Header("Vary", "Authorization")
  @Header("X-Content-Type-Options", "nosniff")
  async office(@NestRequest() req: ExpressRequest & { user: UserInfo }, @Param("id") id: string, @Res() res: Response) {
    const controller = new AbortController();
    const close = () => controller.abort();
    res.once("close", close);
    if (res.destroyed) close();
    try {
      const pdf = await this.previewsService.getOfficePreview(req.user, parsePreviewId(id), controller.signal);
      if (!controller.signal.aborted && !res.destroyed) {
        this.markRecent(req,res,parsePreviewId(id));
        res.set({ "Content-Type": "application/pdf", "Content-Length": String(pdf.length),
          "Content-Security-Policy": "sandbox; default-src 'none'", "Content-Disposition": "inline" }).send(pdf);
      }
    } catch (error) { if (!controller.signal.aborted) throw error; }
    finally { res.off("close", close); }
  }

  @Get(":id")
  @Header("Cache-Control", "private, no-store")
  @Header("Vary", "Authorization")
  @Header("X-Content-Type-Options", "nosniff")
  async getPreview(
    @NestRequest() req: ExpressRequest & { user: UserInfo },
    @Param("id") id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { userId, sessionVersion } = req.user;
    if (!isSessionVersion(sessionVersion)) {
      throw new UnauthorizedException();
    }
    const fileId = parsePreviewId(id);
    const controller = new AbortController();

    const onClose = () => {
      if (!res.writableEnded) controller.abort();
    };

    res.once("close", onClose);
    if (res.destroyed && !res.writableEnded) controller.abort();

    try {
      const result = await this.previewsService.getPreview(
        userId,
        fileId,
        controller.signal,
        sessionVersion,
      );

      if (controller.signal.aborted || res.destroyed) return;
      if (result.type === "text" || result.type === "image" || result.type === "video") this.markRecent(req,res,fileId);
      return result;
    } catch (error) {
      if (controller.signal.aborted) return;
      throw error;
    } finally {
      res.off("close", onClose);
    }
  }

  private markRecent(req:ExpressRequest & {user:UserInfo},res:Response,fileId:number) {
    const activity=this.activity;
    if(activity)scheduleRecentAfterFinish(res,req.method,req.user.userId,fileId,()=>activity.markRecent(req.user,fileId));
  }
}

function parsePreviewId(value: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new BadRequestException("Invalid file ID");
  }
  const id = Number(value);
  if (!Number.isSafeInteger(id)) {
    throw new BadRequestException("Invalid file ID");
  }
  return id;
}
