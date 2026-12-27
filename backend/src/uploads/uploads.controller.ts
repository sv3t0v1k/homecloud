import { versionRequestLifetime } from "../files/file-version-request";
import type { UserInfo } from "../auth/jwt.strategy";
import { FileVersionsService } from "../files/file-versions.service";
import {
  Controller,
  Optional,
  Post,
  Delete,
  Get,
  Body,
  Param,
  UseGuards,
  Request as NestRequest,
  Res,
  HttpCode,
  HttpStatus,
  UploadedFile,
  UseInterceptors,
  BadRequestException,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { UploadsService } from "./uploads.service";
import { CreateSessionDto } from "./dtos/create-session.dto";
import { ChunkDto } from "./dtos/chunk.dto";
import { Request as ExpressRequest, Response } from "express";
import { IngressFileCleanupInterceptor } from "./ingress-file-cleanup.interceptor";
import { IngressChunkFile } from "./chunk-ingress";
import {
  UploadRateLimitInterceptor,
  markUploadProcessing,
} from "./upload-rate-limit";

interface UploadedChunkFile {
  path: string;
  size: number;
}

@Controller("uploads")
@UseGuards(JwtGuard)
export class UploadsController {
  constructor(private uploadsService: UploadsService,@Optional() private readonly versions?:FileVersionsService) {}

  @Get("limits")
  getLimits(@NestRequest() req: ExpressRequest & { user: { userId: number } }) {
    return this.uploadsService.getUploadLimits(req.user.userId);
  }

  @Post("session")
  @HttpCode(HttpStatus.CREATED)
  async createSession(
    @NestRequest() req: ExpressRequest & { user: UserInfo },
    @Body() dto: CreateSessionDto,
  ) {
    const userId = req.user.userId;
    const args = [userId, dto.filename, dto.totalSize, dto.chunkSize, dto.parentId, dto.expectedSha256] as const;
    if(dto.replacementFileId!==undefined || dto.replacementGeneration!==undefined)
      throw new BadRequestException("Use the explicit version-session endpoint");
    const session = dto.requestKey === undefined
      ? await this.uploadsService.createUploadSession(...args)
      : await this.uploadsService.createUploadSession(...args, undefined, dto.requestKey);
    return this.uploadsService.toSessionMetadata(session);
  }

  @Post("version-session")
  @HttpCode(HttpStatus.CREATED)
  async createVersionSession(@NestRequest() req:ExpressRequest & {user:UserInfo},@Body() dto:CreateSessionDto,@Res({passthrough:true}) res?:Response) {
    if(!this.versions || !dto.replacementFileId || dto.replacementGeneration===undefined || !dto.requestKey || !dto.expectedSha256) throw new BadRequestException("Invalid explicit file replacement");
    const lifetime=versionRequestLifetime(req,res);
    try {
      const proof=await this.versions.prepareReplacement(req.user,dto.replacementFileId,dto.replacementGeneration,dto.requestKey,lifetime.signal);
      try {
        const session=await this.uploadsService.createUploadSession(req.user.userId,dto.filename,dto.totalSize,dto.chunkSize,dto.parentId,dto.expectedSha256,undefined,dto.requestKey,{fileId:dto.replacementFileId,expectedGeneration:dto.replacementGeneration,currentProof:proof,actor:req.user,signal:lifetime.signal});
        return this.uploadsService.toSessionMetadata(session);
      } finally{proof?.close();}
    } finally {lifetime.close();}
  }
  @Post("version-session/recover")
  @HttpCode(HttpStatus.OK)
  async recoverVersionSession(@NestRequest() req:ExpressRequest & {user:UserInfo},@Body() dto:CreateSessionDto) {
    if(!dto.replacementFileId || dto.replacementGeneration===undefined || !dto.requestKey || !dto.expectedSha256) throw new BadRequestException("Invalid explicit file replacement receipt");
    return this.uploadsService.recoverVersionAdmission(req.user,{filename:dto.filename,totalSize:dto.totalSize,chunkSize:dto.chunkSize,parentId:dto.parentId,expectedSha256:dto.expectedSha256,requestKey:dto.requestKey,replacementFileId:dto.replacementFileId,replacementGeneration:dto.replacementGeneration});
  }

  @Post("session/:uploadId/chunk")
  @UseInterceptors(
    UploadRateLimitInterceptor,
    IngressFileCleanupInterceptor,
    FileInterceptor("chunk"),
  )
  @HttpCode(HttpStatus.OK)
  async uploadChunk(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("uploadId") uploadId: string,
    @Body() dto: ChunkDto,
    @UploadedFile() chunk: UploadedChunkFile,
  ) {
    const userId = req.user.userId;

    if (!chunk) {
      throw new BadRequestException("Chunk file is required");
    }

    markUploadProcessing(req);
    const session = await this.uploadsService.uploadChunk(
      userId,
      uploadId,
      dto.chunkIndex,
      {
        path: chunk.path,
        size: chunk.size,
      } satisfies IngressChunkFile,
      (req as ExpressRequest & { ssdIngress?: import("./ssd-uploads.service").SsdIngressCapability }).ssdIngress,
    );
    return this.uploadsService.toSessionMetadata(session);
  }

  @Post("session/:uploadId/complete")
  @HttpCode(HttpStatus.OK)
  async completeUpload(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("uploadId") uploadId: string,
  ) {
    const userId = req.user.userId;
    return this.uploadsService.completeUpload(userId, uploadId);
  }

  @Delete("session/:uploadId")
  @UseInterceptors(UploadRateLimitInterceptor)
  @HttpCode(HttpStatus.OK)
  async abortUpload(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("uploadId") uploadId: string,
  ) {
    const userId = req.user.userId;
    return this.uploadsService.abortUpload(userId, uploadId);
  }

  @Get("session/:uploadId")
  async reconcileSession(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
    @Param("uploadId") uploadId: string,
  ) {
    return this.uploadsService.reconcileUploadSession(
      req.user.userId,
      uploadId,
    );
  }

  @Get("sessions")
  async listSessions(
    @NestRequest() req: ExpressRequest & { user: { userId: number } },
  ) {
    const userId = req.user.userId;
    return this.uploadsService.listUploadSessions(userId);
  }
}
