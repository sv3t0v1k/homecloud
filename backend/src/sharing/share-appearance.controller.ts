import { Body, Controller, Get, Header, Patch, Req, UseGuards } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";
import { IsIn } from "class-validator";
import type { Request } from "express";
import { DataSource, EntityManager } from "typeorm";
import { JwtGuard } from "../auth/guards/jwt.guard";
import type { UserInfo } from "../auth/jwt.strategy";
import { UserEntity } from "../entities/user.entity";
import { assertAdminActor } from "../users/admin-users-read.service";
import { readShareDefault, setShareDefault, SHARE_COVER_PRESETS, ShareCoverPreset } from "./share-appearance";

type AdminRequest = Request & { user: UserInfo };

class ShareAppearanceDto {
  @IsIn([...SHARE_COVER_PRESETS])
  defaultCover!: ShareCoverPreset;
}

@Controller("sharing/appearance")
@UseGuards(JwtGuard)
export class ShareAppearanceController {
  constructor(@InjectDataSource() private readonly database: DataSource) {}

  @Get()
  @Header("Cache-Control", "no-store")
  getAppearance(@Req() request: AdminRequest) {
    return this.adminTransaction(request.user, readShareDefault);
  }

  @Patch()
  @Header("Cache-Control", "no-store")
  patchAppearance(@Req() request: AdminRequest, @Body() dto: ShareAppearanceDto) {
    return this.adminTransaction(request.user, (manager) => setShareDefault(manager, dto.defaultCover));
  }

  private adminTransaction<T>(actor: UserInfo, action: (manager: EntityManager) => Promise<T>): Promise<T> {
    return this.database.transaction(async (manager) => {
      // Hold an authoritative account lock across the read/write; a role
      // change or session-version reset cannot slip in after authorization.
      const current = await manager.findOne(UserEntity, {
        select: { id: true, isActive: true, role: true, sessionVersion: true },
        where: { id: actor.userId },
        lock: { mode: "pessimistic_read" },
      });
      assertAdminActor(actor, current);
      return action(manager);
    });
  }
}
