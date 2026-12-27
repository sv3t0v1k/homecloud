import { Injectable, OnModuleDestroy, UnauthorizedException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { authorizeAdminAccess } from '../users/admin-users-read.service';
import { UserEntity } from '../entities/user.entity';
import { hasActiveAuthFamily } from '../auth/auth-family';
import type { UserInfo } from '../auth/jwt.strategy';
import { StorageService } from '../storage/storage.service';
import { ExternalLibrariesService } from '../external-libraries/external-libraries.service';
import { CapacityLane, unknownCapacity } from './storage-capacity';
import { storageTelemetry } from './storage-telemetry';

type TransferCounts={personal:number;finalizing:number;external:number;nfs:number};
const countsSql=`SELECT
    (SELECT count(*)::int FROM upload_sessions WHERE status IN ('pending','uploading')) AS personal,
    (SELECT count(*)::int FROM ssd_finalization_operations WHERE state IN ('assembling','verified','publishing','published','cancelling')) AS finalizing,
    (SELECT count(*)::int FROM external_library_uploads WHERE state IN ('capturing','prepared','uncertain')) AS external,
    (SELECT count(*)::int FROM nfs_append_operations WHERE phase IN ('reserved','prepared','publishing')) AS nfs`;
@Injectable()
export class StorageDiagnosticsService implements OnModuleDestroy {
  private readonly hddLane=new CapacityLane();
  private readonly ssdLane=new CapacityLane();
  private pending?:ReturnType<StorageDiagnosticsService['collect']>;
  private cached?:{until:number;value:Awaited<ReturnType<StorageDiagnosticsService['collect']>>};
  constructor(private readonly db:DataSource,private readonly storage:StorageService,private readonly external:ExternalLibrariesService){}
  private authorize(actor:UserInfo){
    return this.db.transaction(async manager=>{
      await manager.query("SET LOCAL statement_timeout='1500ms'");
      await manager.query("SET LOCAL lock_timeout='1000ms'");
      await authorizeAdminAccess(manager,actor);
      const active=actor.authFamilyId?await hasActiveAuthFamily(manager,actor.userId,actor.authFamilyId):await manager.existsBy(UserEntity,{id:actor.userId,legacyAccessRevoked:false});
      if(!active)throw new UnauthorizedException();
    });
  }
  private async transfers():Promise<TransferCounts|null>{
    try{
      return await this.db.transaction(async manager=>{
        await manager.query("SET LOCAL statement_timeout='1500ms'");
        await manager.query("SET LOCAL lock_timeout='1000ms'");
        const [row]=await manager.query(countsSql);
        if(!row||!['personal','finalizing','external','nfs'].every(k=>Number.isSafeInteger(row[k])&&row[k]>=0))return null;
        return {personal:row.personal,finalizing:row.finalizing,external:row.external,nfs:row.nfs};
      });
    }catch{return null;}
  }
  private async collect(){
    const roots=this.storage.diagnosticsAuthority();
    const [hdd,ssd,transfers]=await Promise.all([
      roots.hdd?this.hddLane.read(roots.hdd):unknownCapacity('unverified'),
      roots.ssd?this.ssdLane.read(roots.ssd):unknownCapacity(roots.ssdConfigured?'unverified':'not-configured'),
      this.transfers(),
    ]);
    const telemetry=storageTelemetry.snapshot();
    return {sampledAt:new Date().toISOString(),hdd,ssd,ssdEnabled:roots.ssdEnabled,transfers,nas:this.external.storageDiagnostics(),
      telemetry:{...telemetry,intakeBytesPerSecond:roots.ssdEnabled?telemetry.intakeBytesPerSecond:null,durableBytesPerSecond:roots.ssdEnabled?telemetry.durableBytesPerSecond:null,intakeProcessing:roots.ssdEnabled?telemetry.intakeProcessing:null,durableProcessing:roots.ssdEnabled?telemetry.durableProcessing:null}};
  }
  private shared(){
    if(this.cached&&this.cached.until>Date.now())return Promise.resolve(this.cached.value);
    if(this.pending)return this.pending;
    this.pending=this.collect().then(value=>{this.cached={until:Date.now()+5000,value};return value;}).finally(()=>{this.pending=undefined;});
    return this.pending;
  }
  async status(actor:UserInfo){
    await this.authorize(actor);
    const snapshot=await this.shared();
    // Never hold the owner lock across filesystem/aggregate work, and never
    // deliver cached or newly collected data after a revocation/demotion.
    await this.authorize(actor);
    return snapshot;
  }
  onModuleDestroy(){this.hddLane.close();this.ssdLane.close();}
}
