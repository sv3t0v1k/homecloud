import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import type { UserInfo } from "../auth/jwt.strategy";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { PrivateSharingService } from "./private-sharing.service";

@Controller("private-shares")
@UseGuards(JwtGuard)
export class PrivateSharingController {
  constructor(private readonly sharing:PrivateSharingService){}
  @Post()
  @Header("Cache-Control","private, no-store")
  create(@Req() req:Request & {user:UserInfo},@Body() dto:Record<string,unknown>){return this.sharing.create(req.user,dto);}
  @Get("outgoing")
  @Header("Cache-Control","private, no-store")
  outgoing(@Req() req:Request & {user:UserInfo},@Query() query:Record<string,unknown>){return this.sharing.outgoing(req.user,query);}
  @Get("incoming")
  @Header("Cache-Control","private, no-store")
  incoming(@Req() req:Request & {user:UserInfo},@Query() query:Record<string,unknown>){return this.sharing.incoming(req.user,query);}
  @Get(":grantId/children")
  @Header("Cache-Control","private, no-store")
  children(@Req() req:Request & {user:UserInfo},@Param("grantId") id:string,@Query() query:Record<string,unknown>){return this.sharing.children(req.user,id,query);}
  @Delete(":grantId")
  @HttpCode(200)
  @Header("Cache-Control","private, no-store")
  revoke(@Req() req:Request & {user:UserInfo},@Param("grantId") id:string){return this.sharing.revoke(req.user,id);}
}
