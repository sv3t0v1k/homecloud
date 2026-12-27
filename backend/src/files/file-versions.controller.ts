import { versionRequestLifetime } from "./file-version-request";
import { Body, Controller, Get, Param, ParseIntPipe, Patch, Post, Request as NestRequest, Res, UseGuards } from "@nestjs/common";
import { IsInt, IsString, Matches, Max, Min, ValidateIf } from "class-validator";
import type { Request, Response } from "express";
import type { UserInfo } from "../auth/jwt.strategy";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { FileVersionsService } from "./file-versions.service";
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
class VersionMutationDto {
  @IsString() @Matches(uuid) requestId!:string;
  @IsString() @Matches(uuid) versionId!:string;
  @ValidateIf((_object,value)=>value!==null) @IsString() @Matches(uuid) expectedGeneration!:string|null;
}
class VersionLimitDto { @IsInt() @Min(1) @Max(100) limit!:number }
type OwnerRequest=Request & {user:UserInfo};
@Controller("file-versions")
@UseGuards(JwtGuard)
export class FileVersionsController {
  constructor(private readonly service:FileVersionsService){}
  @Get(":fileId") list(@NestRequest() req:OwnerRequest,@Param("fileId",ParseIntPipe) fileId:number) {return this.service.list(req.user,fileId);}
  @Post(":fileId/restore") async restore(@NestRequest() req:OwnerRequest,@Param("fileId",ParseIntPipe) fileId:number,@Body() dto:VersionMutationDto,@Res({passthrough:true}) res?:Response) {
    const lifetime=versionRequestLifetime(req,res);
    try{return await this.service.restore({...dto,userId:req.user.userId,fileId,actor:req.user,signal:lifetime.signal});}
    finally{lifetime.close();}
  }
  @Post(":fileId/delete") remove(@NestRequest() req:OwnerRequest,@Param("fileId",ParseIntPipe) fileId:number,@Body() dto:VersionMutationDto) {
    return this.service.delete({...dto,userId:req.user.userId,fileId,actor:req.user});
  }
  @Patch("limit") limit(@NestRequest() req:OwnerRequest,@Body() dto:VersionLimitDto) {return this.service.setLimit(req.user,dto.limit);}
}
