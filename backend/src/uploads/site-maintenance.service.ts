import { Body, ConflictException, Controller, Get, Header, Injectable, Put, Req, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { IsBoolean } from 'class-validator';
import type { Request } from 'express';
import { DataSource, type EntityManager } from 'typeorm';
import { JwtGuard } from '../auth/guards/jwt.guard';
import type { UserInfo } from '../auth/jwt.strategy';
import { authorizeAdminAccess, type AdminActor } from '../users/admin-users-read.service';
import { liveMaintenanceInhibit, SSD_UPDATE_ADMISSION_LOCK_KEY } from './ssd-update-admission';
import { readInstalledSiteMaintenance, setInstalledSiteMaintenance } from './site-maintenance-marker';

export class SiteMaintenanceRequest {
  @IsBoolean()
  closed!:boolean;
}
const busy=()=>new ConflictException({code:'SITE_MAINTENANCE_BUSY',message:'Site maintenance unavailable while admissions or host maintenance are active'});
const unavailable=()=>new ServiceUnavailableException({code:'SITE_MAINTENANCE_UNAVAILABLE',message:'Site maintenance unavailable'});

@Injectable()
export class SiteMaintenanceService {
  constructor(private readonly db:DataSource){}

  private async snapshot(manager:EntityManager,exclusiveHeld=false){
    try {
      const state=await readInstalledSiteMaintenance();
      let coordinationBusy=false;
      if(!exclusiveHeld){
        const [row]=await manager.query('SELECT pg_try_advisory_xact_lock_shared($1::bigint) AS acquired',[SSD_UPDATE_ADMISSION_LOCK_KEY]);
        if(typeof row?.acquired!=='boolean')throw Error('invalid admission state');
        coordinationBusy=!row.acquired;
      }
      const hostInhibited=await liveMaintenanceInhibit();
      const [row]=await manager.query(`SELECT (
        (SELECT count(*) FROM upload_sessions WHERE status IN ('pending', 'uploading')) +
        (SELECT count(*) FROM external_library_uploads WHERE state IN ('capturing', 'prepared', 'uncertain')) +
        (SELECT count(*) FROM nfs_append_operations WHERE phase NOT IN ('done','cancelled')) +
        (SELECT count(*) FROM external_library_management_operations WHERE phase IN ('reserved','ambiguous'))
      )::int AS pending`);
      if(!Number.isSafeInteger(row?.pending)||row.pending<0)throw Error('invalid pending upload state');
      return {state,hostInhibited,coordinationBusy,pending:row.pending as number};
    } catch {throw unavailable();}
  }
  private response(snapshot:Awaited<ReturnType<SiteMaintenanceService['snapshot']>>){
    return {available:snapshot.state.available,closed:snapshot.state.closed,hostInhibited:snapshot.hostInhibited,
            coordinationBusy:snapshot.coordinationBusy,pending:snapshot.pending};
  }
  status(actor:AdminActor){return this.db.transaction(async manager=>{
    await authorizeAdminAccess(manager,actor);return this.response(await this.snapshot(manager));
  });}
  set(actor:AdminActor,closed:boolean){return this.db.transaction(async manager=>{
    await authorizeAdminAccess(manager,actor);
    if(typeof closed!=='boolean')throw unavailable();
    try {
      await manager.query("SET LOCAL lock_timeout = '2s'");
      await manager.query('SELECT pg_advisory_xact_lock($1::bigint)',[SSD_UPDATE_ADMISSION_LOCK_KEY]);
    } catch(error){if((error as {code?:string})?.code==='55P03')throw busy();throw unavailable();}
    const before=await this.snapshot(manager,true);
    if(!before.state.available)throw unavailable();
    if(before.hostInhibited||(closed&&before.pending!==0))throw busy();
    // Do not change the existing upload-only pause: administrators can pause
    // new uploads there, drain them normally, and then explicitly close the site.
    let state;
    try {state=await setInstalledSiteMaintenance(before.state,closed);}catch{throw unavailable();}
    if(!state.available||state.closed!==closed)throw unavailable();
    return this.response({...before,state});
  });}
}

@Controller('admin/site-maintenance')
@UseGuards(JwtGuard)
export class SiteMaintenanceController {
  constructor(private readonly maintenance:SiteMaintenanceService){}
  @Get()
  @Header('Cache-Control','private, no-store')
  status(@Req() req:Request & {user:UserInfo}){return this.maintenance.status(req.user);}
  @Put()
  @Header('Cache-Control','private, no-store')
  set(@Req() req:Request & {user:UserInfo},@Body() dto:SiteMaintenanceRequest){return this.maintenance.set(req.user,dto.closed);}
}
