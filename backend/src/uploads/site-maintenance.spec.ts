import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DataSource } from 'typeorm';
import * as markers from './site-maintenance-marker';
import { SiteMaintenanceService } from './site-maintenance.service';
import { requireSsdUpdateAdmission } from './ssd-update-admission';

const admin={userId:7,sessionVersion:'1'};
const directory='/run/homecloud/maintenance';
const oldFlag=process.env.HOMECLOUD_MAINTENANCE_REQUIRED;
afterEach(()=>{jest.restoreAllMocks();if(oldFlag===undefined)delete process.env.HOMECLOUD_MAINTENANCE_REQUIRED;else process.env.HOMECLOUD_MAINTENANCE_REQUIRED=oldFlag;});

it('persists independent positive OPEN state and never follows a malformed marker',async()=>{
  const root=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'hc-manual-site-')));
  try {
    await fs.chmod(root,0o770);
    const uid=process.getuid!(),gid=process.getgid!();
    const make=()=>new markers.SiteMaintenanceMarkerStore(root,{rootUid:uid,rootGid:gid,backendUid:uid,backendGid:gid});
    expect(await make().status()).toMatchObject({available:false,closed:false});
    const state=join(root,'site-maintenance');await fs.mkdir(state);await fs.chmod(state,0o1775);
    await fs.writeFile(join(state,'OPEN'),markers.SITE_MANUAL_OPEN,{mode:0o644});
    expect(await make().status()).toMatchObject({available:false,closed:false});
    await fs.writeFile(join(state,'AVAILABLE'),markers.SITE_MANUAL_AVAILABLE,{mode:0o644});
    const original=await fs.stat(join(state,'AVAILABLE'));
    const store=make();expect(await store.status()).toMatchObject({available:true,closed:false});
    await store.setClosed(await store.status(),true);
    expect(await make().status()).toMatchObject({available:true,closed:true});
    await expect(fs.lstat(join(state,'OPEN'))).rejects.toMatchObject({code:'ENOENT'});
    await make().setClosed(await make().status(),false);
    expect(await make().status()).toMatchObject({available:true,closed:false});
    expect((await fs.stat(join(state,'AVAILABLE'))).ino).toBe(original.ino);
    await fs.unlink(join(state,'OPEN'));await fs.symlink(join(state,'missing'),join(state,'OPEN'));
    await expect(make().status()).rejects.toThrow();
  } finally {await fs.rm(root,{recursive:true,force:true});}
});

function fixture(role='ADMIN',available=true){
  delete process.env.HOMECLOUD_MAINTENANCE_REQUIRED;
  const state={available,closed:false,pending:0,busy:false,host:false};
  jest.spyOn(markers,'readInstalledSiteMaintenance').mockImplementation(async()=>({available:state.available,closed:state.closed}));
  const change=jest.spyOn(markers,'setInstalledSiteMaintenance').mockImplementation(async(_expected,closed)=>{state.closed=closed;return {available:state.available,closed};});
  const tx={findOne:jest.fn(async()=>({id:7,sessionVersion:'1',isActive:true,role})),query:jest.fn(async(sql:string)=>{
    if(sql.includes('pg_try_advisory_xact_lock_shared'))return [{acquired:!state.busy}];
    if(sql.includes('SET LOCAL lock_timeout'))return [];
    if(sql.includes('pg_advisory_xact_lock(')){if(state.busy)throw Object.assign(new Error(),{code:'55P03'});return [];}
    if(sql.includes('FROM upload_sessions'))return [{pending:state.pending}];
    if(sql.includes('SELECT manual_paused'))return [{manual_paused:false}];
    throw Error('unexpected query: '+sql);
  })};
  const db={transaction:(work:(arg:typeof tx)=>unknown)=>work(tx)} as unknown as DataSource;
  return {state,tx,change,service:new SiteMaintenanceService(db)};
}

it('requires empty pending reservations under the existing exclusive SQL admission lock and never changes upload-only policy',async()=>{
  const {state,tx,service,change}=fixture();state.pending=2;
  expect(await service.status(admin)).toEqual({available:true,closed:false,hostInhibited:false,coordinationBusy:false,pending:2});
  await expect(service.set(admin,true)).rejects.toMatchObject({status:409,response:{code:'SITE_MAINTENANCE_BUSY'}});expect(change).not.toHaveBeenCalled();
  state.pending=0;expect(await service.set(admin,true)).toMatchObject({closed:true});
  expect(tx.query.mock.calls.some(([sql])=>sql.includes('pg_advisory_xact_lock('))).toBe(true);
  expect(tx.query.mock.calls.some(([sql])=>sql.includes("nfs_append_operations WHERE phase NOT IN ('done','cancelled')"))).toBe(true);
  expect(tx.query.mock.calls.some(([sql])=>sql.includes('UPDATE upload_admission_settings'))).toBe(false);
  await expect(requireSsdUpdateAdmission(tx as never)).rejects.toMatchObject({status:503,response:{code:'SITE_MAINTENANCE'}});
  await service.set(admin,false);expect(state.closed).toBe(false);
  await expect(requireSsdUpdateAdmission(tx as never)).resolves.toBeUndefined();
});

it('cannot remove host maintenance or bypass coordination, even as admin',async()=>{
  const {state,service,change}=fixture();state.closed=true;state.busy=true;
  await expect(service.set(admin,false)).rejects.toMatchObject({status:409,response:{code:'SITE_MAINTENANCE_BUSY'}});
  state.busy=false;process.env.HOMECLOUD_MAINTENANCE_REQUIRED='1';
  jest.spyOn(fs,'lstat').mockImplementation(async(path)=>path===directory?{isDirectory:()=>true,uid:0,gid:0,mode:0o40711} as never:{} as never);
  expect(await service.status(admin)).toMatchObject({closed:true,hostInhibited:true});
  await expect(service.set(admin,false)).rejects.toMatchObject({status:409,response:{code:'SITE_MAINTENANCE_BUSY'}});
  expect(change).not.toHaveBeenCalled();
});

it('reports not enrolled and refuses unauthorized or stale actors before state access',async()=>{
  const {service,change}=fixture('USER',false);
  await expect(service.status(admin)).rejects.toMatchObject({status:403});
  await expect(service.set(admin,true)).rejects.toMatchObject({status:403});
  await expect(service.set({...admin,sessionVersion:'2'},true)).rejects.toMatchObject({status:401});
  expect(markers.readInstalledSiteMaintenance).not.toHaveBeenCalled();expect(change).not.toHaveBeenCalled();
  jest.restoreAllMocks();const legitimate=fixture('ADMIN',false);
  expect(await legitimate.service.status(admin)).toMatchObject({available:false,closed:false});
  await expect(legitimate.service.set(admin,true)).rejects.toMatchObject({status:503,response:{code:'SITE_MAINTENANCE_UNAVAILABLE'}});
});
