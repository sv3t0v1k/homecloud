import { Body, ConflictException, Controller, Get, Header, Injectable, Put, Req, ServiceUnavailableException, UseGuards } from "@nestjs/common";
import { IsBoolean } from "class-validator";
import type { Request } from "express";
import { DataSource, type EntityManager } from "typeorm";
import { JwtGuard } from "../auth/guards/jwt.guard";
import type { UserInfo } from "../auth/jwt.strategy";
import { authorizeAdminAccess, type AdminActor } from "../users/admin-users-read.service";
import { liveMaintenanceInhibit, manualUploadPause, SSD_UPDATE_ADMISSION_LOCK_KEY } from "./ssd-update-admission";

export class UploadMaintenanceRequest {
  @IsBoolean()
  paused!: boolean;
}

@Injectable()
export class UploadMaintenanceService {
  constructor(private readonly db: DataSource) {}

  private async snapshot(manager: EntityManager, exclusiveHeld = false) {
    try {
      let coordinationBusy = false;
      if (!exclusiveHeld) {
        const [row] = await manager.query("SELECT pg_try_advisory_xact_lock_shared($1::bigint) AS acquired", [SSD_UPDATE_ADMISSION_LOCK_KEY]);
        if (typeof row?.acquired !== "boolean") throw new Error();
        coordinationBusy = !row.acquired;
      }
      const manualPaused = await manualUploadPause(manager);
      const hostInhibited = await liveMaintenanceInhibit();
      // Count pending reservations, not connected people or files on disk. A disconnected
      // upload still counts until it is completed, cancelled or cleaned up normally.
      const [row] = await manager.query(`SELECT (
        (SELECT count(*) FROM upload_sessions WHERE status IN ('pending', 'uploading')) +
        (SELECT count(*) FROM external_library_uploads WHERE state IN ('capturing', 'prepared', 'uncertain'))
      )::int AS pending`);
      if (!Number.isSafeInteger(row?.pending) || row.pending < 0) throw new Error();
      return { manualPaused, hostInhibited, coordinationBusy, pending: row.pending as number };
    } catch { throw new ServiceUnavailableException("Upload maintenance status unavailable"); }
  }

  status(actor: AdminActor) {
    return this.db.transaction(async manager => {
      await authorizeAdminAccess(manager, actor);
      return this.snapshot(manager);
    });
  }

  set(actor: AdminActor, paused: boolean) {
    return this.db.transaction(async manager => {
      await authorizeAdminAccess(manager, actor);
      // This is a short admission barrier, never a lease on the whole transfer.
      // The regular updater's exclusive session lock cannot be overridden by the UI.
      // Queue briefly behind admissions already committing rather than requiring lucky clicks
      // on a busy server. A long-running updater gets a bounded conflict, never an unlock.
      await manager.query("SET LOCAL lock_timeout = '2s'");
      try {
        await manager.query("SELECT pg_advisory_xact_lock($1::bigint)", [SSD_UPDATE_ADMISSION_LOCK_KEY]);
      } catch (error) {
        if ((error as { code?: string })?.code === "55P03") throw new ConflictException("Admission is busy; retry shortly");
        throw new ServiceUnavailableException("Upload admission unavailable");
      }
      // Use a SELECT from a modifying CTE for a stable pg/TypeORM return shape.
      const [saved] = await manager.query(`WITH saved AS (
        UPDATE upload_admission_settings SET manual_paused=$1 WHERE id=1 RETURNING manual_paused
      ) SELECT manual_paused FROM saved`, [paused]);
      if (saved?.manual_paused !== paused) throw new ServiceUnavailableException("Upload admission policy unavailable");
      return this.snapshot(manager, true);
    });
  }
}

@Controller("admin/upload-maintenance")
@UseGuards(JwtGuard)
export class UploadMaintenanceController {
  constructor(private readonly maintenance: UploadMaintenanceService) {}

  @Get()
  @Header("Cache-Control", "private, no-store")
  status(@Req() req: Request & { user: UserInfo }) { return this.maintenance.status(req.user); }

  @Put()
  @Header("Cache-Control", "private, no-store")
  set(@Req() req: Request & { user: UserInfo }, @Body() dto: UploadMaintenanceRequest) {
    return this.maintenance.set(req.user, dto.paused);
  }
}
