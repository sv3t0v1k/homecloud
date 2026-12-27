import { BadRequestException, Injectable, OnModuleInit, OnModuleDestroy, UnauthorizedException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { authorizeAdminAccess } from '../users/admin-users-read.service';
import { UserEntity } from '../entities/user.entity';
import { hasActiveAuthFamily } from '../auth/auth-family';
import type { UserInfo } from '../auth/jwt.strategy';
import { StorageService } from '../storage/storage.service';
import { ExternalLibrariesService } from '../external-libraries/external-libraries.service';
import { CapacityLane, unknownCapacity } from './storage-capacity';
import { storageTelemetry } from './storage-telemetry';
import { HistorySampler, historyPoints } from './storage-history';
import { StorageHistoryStore } from './storage-history-store';
const historyRanges={'1h':[60,1],'24h':[1440,5],'7d':[10080,60]} as const;

type TransferCounts={personal:number;finalizing:number;external:number;nfs:number};
const countsSql=`SELECT
    (SELECT count(*)::int FROM upload_sessions WHERE status IN ('pending','uploading')) AS personal,
    (SELECT count(*)::int FROM ssd_finalization_operations WHERE state IN ('assembling','verified','publishing','published','cancelling')) AS finalizing,
    (SELECT count(*)::int FROM external_library_uploads WHERE state IN ('capturing','prepared','uncertain')) AS external,
    (SELECT count(*)::int FROM nfs_append_operations WHERE phase IN ('reserved','prepared','publishing')) AS nfs`;
@Injectable()
export class StorageDiagnosticsService implements OnModuleInit, OnModuleDestroy {
  private readonly sampler=new HistorySampler(storageTelemetry);
  private readonly historyStore:StorageHistoryStore;
  private timer?:ReturnType<typeof setTimeout>;
  private destroyed=false;
  private readonly hddLane=new CapacityLane();
  private readonly ssdLane=new CapacityLane();
  private pending?:ReturnType<StorageDiagnosticsService['collect']>;
  private cached?:{until:number;value:Awaited<ReturnType<StorageDiagnosticsService['collect']>>};
  constructor(private readonly db:DataSource,private readonly storage:StorageService,private readonly external:ExternalLibrariesService){this.historyStore=new StorageHistoryStore(db);}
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
  async history(actor:UserInfo,range:unknown){
    await this.authorize(actor);
    if(typeof range!=='string'||!Object.prototype.hasOwnProperty.call(historyRanges,range))throw new BadRequestException('Unknown history range');
    const [minutes,bucketMinutes]=historyRanges[range as keyof typeof historyRanges];
    const end=Math.floor(Date.now()/60_000);
    const rows=await this.historyStore.read(end,minutes);
    await this.authorize(actor);
    return {range,bucketMinutes,sampledAt:new Date().toISOString(),points:historyPoints(end,minutes,bucketMinutes,rows)};
  }
  onModuleInit(){this.scheduleHistory();}
  private scheduleHistory(){
    if(this.destroyed)return;
    // Schedule after a UTC minute boundary. Serial samples never queue behind
    // a slow or unavailable database. No filesystem/NAS probes in this loop.
    const delay=60_000-Date.now()%60_000+100;
    this.timer=setTimeout(()=>{void this.captureHistory();},delay);
    this.timer.unref();
  }
  private async captureHistory(){
    try{
      const minute=Math.floor(Date.now()/60_000);
      const sample=this.sampler.sample(this.storage.diagnosticsAuthority().ssdEnabled);
      await this.historyStore.save(sample?.minute??minute,sample);
    }catch{/* best effort; diagnostics must never impact upload/write path */}
    finally{this.scheduleHistory();}
  }
  onModuleDestroy(){this.destroyed=true;clearTimeout(this.timer);this.hddLane.close();this.ssdLane.close();}
}
