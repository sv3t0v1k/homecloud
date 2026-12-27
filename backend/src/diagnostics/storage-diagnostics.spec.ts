import { StorageDiagnosticsService } from './storage-diagnostics.service';
import { UserRole } from '../entities/user.entity';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
const actor={userId:1,email:'private@example.test',sessionVersion:'1',authFamilyId:'00000000-0000-4000-8000-000000000001'};
function fixture(){
  const user={id:1,isActive:true,role:UserRole.ADMIN,sessionVersion:'1'};
  const manager={findOne:jest.fn(async()=>user),existsBy:jest.fn(async()=>true),query:jest.fn(async(sql:string)=>sql.includes(' AS personal')?[{personal:2,finalizing:1,external:3,nfs:4}]:[])};
  const db={transaction:jest.fn(async(run:any)=>run(manager))};
  const storage={diagnosticsAuthority:jest.fn(()=>({hdd:null,ssd:null,ssdConfigured:false,ssdEnabled:false}))};
  const external={storageDiagnostics:jest.fn(()=>({localConfigured:1,nasConfigured:0,readOnly:0,appendConfigured:0,available:0,unavailable:0,unknown:0,freshnessSeconds:120}))};
  const service=new StorageDiagnosticsService(db as any,storage as any,external as any);
  return {service,manager,user,storage,external};
}
describe('storage diagnostics read boundary',()=>{
  it('only serves active admins and rechecks every cached response',async()=>{
    const {service,user,manager,storage}=fixture();
    user.role=UserRole.USER;
    await expect(service.status(actor)).rejects.toBeInstanceOf(ForbiddenException);expect(storage.diagnosticsAuthority).not.toHaveBeenCalled();
    user.role=UserRole.ADMIN;
    const first=await service.status(actor);expect(first).toMatchObject({ssd:{state:'not-configured'},transfers:{personal:2,finalizing:1,external:3,nfs:4},telemetry:{intakeBytesPerSecond:null,durableBytesPerSecond:null}});
    expect(JSON.stringify(first)).not.toMatch(/private@example|sessionVersion|sourceIdentity|authFamilyId/);
    manager.existsBy.mockResolvedValue(false);
    await expect(service.status(actor)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(storage.diagnosticsAuthority).toHaveBeenCalledTimes(1);service.onModuleDestroy();
  });
  it('rechecks authorization after history read and bounds its query',async()=>{
    const {service,manager,user}=fixture();
    user.role=UserRole.USER;
    await expect(service.history(actor,'1h')).rejects.toBeInstanceOf(ForbiddenException);
    user.role=UserRole.ADMIN;
    manager.query.mockImplementation(async(sql:string)=>{if(sql.includes('FROM storage_history_samples')){manager.existsBy.mockResolvedValue(false);return [];}return [];});
    await expect(service.history(actor,'7d')).rejects.toBeInstanceOf(UnauthorizedException);
    service.onModuleDestroy();
  });
  it('does not queue periodic history writes while storage is busy and stops on shutdown',async()=>{
    jest.useFakeTimers();
    const {service,manager}=fixture();
    let release!:()=>void;
    const held=new Promise<void>(resolve=>{release=resolve;});
    manager.query.mockImplementation(async(sql:string)=>{if(sql.startsWith('DELETE FROM storage_history_samples'))await held;return [];});
    try{
      service.onModuleInit();
      await jest.advanceTimersByTimeAsync(60_100);
      expect(manager.query.mock.calls.filter(([sql])=>sql.startsWith('DELETE FROM storage_history_samples'))).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(180_000);
      expect(manager.query.mock.calls.filter(([sql])=>sql.startsWith('DELETE FROM storage_history_samples'))).toHaveLength(1);
      service.onModuleDestroy();release();
      await jest.advanceTimersByTimeAsync(180_000);
      expect(manager.query.mock.calls.filter(([sql])=>sql.startsWith('DELETE FROM storage_history_samples'))).toHaveLength(1);
    }finally{service.onModuleDestroy();release();jest.useRealTimers();}
  });
  it('coalesces concurrent readers while missing metrics remain unavailable',async()=>{
    const {service,manager,storage}=fixture();manager.query.mockImplementation(async(sql:string)=>{if(sql.includes(' AS personal'))throw Error('SECRET private path');return [];});
    const [a,b]=await Promise.all([service.status(actor),service.status(actor)]);
    expect(a).toEqual(b);expect(a.transfers).toBeNull();expect(a.hdd.state).toBe('unverified');expect(JSON.stringify(a)).not.toContain('SECRET');
    expect(storage.diagnosticsAuthority).toHaveBeenCalledTimes(1);service.onModuleDestroy();
  });
  it('does not return a newly collected snapshot if authorization is revoked in flight',async()=>{
    const {service,manager,external}=fixture();external.storageDiagnostics.mockImplementation(()=>{manager.existsBy.mockResolvedValue(false);return {localConfigured:0,nasConfigured:0,readOnly:0,appendConfigured:0,available:0,unavailable:0,unknown:0,freshnessSeconds:120};});
    await expect(service.status(actor)).rejects.toBeInstanceOf(UnauthorizedException);service.onModuleDestroy();
  });
});
