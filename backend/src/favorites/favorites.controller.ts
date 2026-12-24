import {
  Controller,
  Get,
  Put,
  Delete,
  Req,
  Param,
  UseGuards,
  Header,
} from "@nestjs/common";
import type { Request } from "express";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { UserInfo } from "../auth/jwt.strategy";
import { FavoritesService } from "./favorites.service";

type AccountRequest = Request & { user: UserInfo };
@Controller("favorites")
@UseGuards(JwtGuard)
export class FavoritesController {
  constructor(private readonly favorites: FavoritesService) {}
  @Get()
  @Header("Cache-Control", "private, no-store")
  list(@Req() req: AccountRequest) {
    return this.favorites.list(req.user);
  }
  @Get(":key")
  @Header("Cache-Control", "private, no-store")
  get(@Req() req: AccountRequest, @Param("key") key: string) {
    return this.favorites.get(req.user, key);
  }
  @Put(":key")
  @Header("Cache-Control", "private, no-store")
  add(@Req() req: AccountRequest, @Param("key") key: string) {
    return this.favorites.add(req.user, key);
  }
  @Delete(":key")
  @Header("Cache-Control", "private, no-store")
  remove(@Req() req: AccountRequest, @Param("key") key: string) {
    return this.favorites.remove(req.user, key);
  }
}
