import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ApprovedRoot } from '../storage/storage-mount-registry';
export type CapacityAuthority={binding:ApprovedRoot;fingerprint:string};
export type CapacityState='online'|'read-only'|'unavailable'|'unverified'|'not-configured';
export type Capacity={state:CapacityState;totalBytes:string|null;usedBytes:string|null;availableBytes:string|null;observedAt:string|null};
export function unknownCapacity(state:CapacityState):Capacity{return {state,totalBytes:null,usedBytes:null,availableBytes:null,observedAt:null};}
export function capacityFromStat({bsize,blocks,bfree,bavail}:{bsize:bigint;blocks:bigint;bfree:bigint;bavail:bigint}){
  if(bsize<=0n||blocks<=0n||bfree<0n||bavail<0n||bfree>blocks||bavail>bfree)throw Error('Invalid capacity');
  return {totalBytes:String(bsize*blocks),usedBytes:String(bsize*(blocks-bfree)),availableBytes:String(bsize*bavail)};
}
function validCapacity(value:unknown):value is Capacity {
  if(!value||typeof value!=='object')return false;
  const row=value as Capacity;
  if(row.state==='unavailable')return row.totalBytes===null&&row.usedBytes===null&&row.availableBytes===null&&row.observedAt===null;
  if(row.state!=='online'&&row.state!=='read-only')return false;
  const decimal=(x:unknown):x is string=>typeof x==='string'&&/^(0|[1-9][0-9]{0,39})$/.test(x);
  return decimal(row.totalBytes)&&decimal(row.usedBytes)&&decimal(row.availableBytes)&&BigInt(row.totalBytes)>0n&&BigInt(row.usedBytes)+BigInt(row.availableBytes)<=BigInt(row.totalBytes)&&typeof row.observedAt==='string'&&Number.isFinite(Date.parse(row.observedAt));
}
const start=(authority:CapacityAuthority)=>new Worker(join(__dirname,'storage-capacity-worker.js'),{workerData:authority,execArgv:[],trackUnmanagedFds:true});
export class CapacityLane {
  private worker?:Worker;
  private job?:Promise<Capacity>;
  private jobPin?:string;
  private cache?:{pin:string;until:number;value:Capacity};
  private closed=false;
  constructor(private readonly create=start){}
  read(authority:CapacityAuthority):Promise<Capacity> {
    if(this.closed)return Promise.resolve(unknownCapacity('unavailable'));
    const pin=authority.fingerprint;
    if(this.cache?.pin===pin&&this.cache.until>Date.now())return Promise.resolve(this.cache.value);
    if(this.job)return this.jobPin===pin?this.job:Promise.resolve(unknownCapacity('unverified'));
    // A worker in kernel I/O may not terminate immediately. Never allocate a replacement until exit.
    if(this.worker)return Promise.resolve(unknownCapacity('unavailable'));
    let worker:Worker;
    try{worker=this.create(authority);worker.unref();this.worker=worker;}catch{return Promise.resolve(unknownCapacity('unavailable'));}
    this.jobPin=pin;
    this.job=new Promise<Capacity>((resolve)=>{
      let settled=false;
      const finish=(value:Capacity)=>{if(settled)return;settled=true;clearTimeout(timer);this.cache={pin,until:Date.now()+10_000,value};this.job=undefined;this.jobPin=undefined;resolve(value);};
      const timer=setTimeout(()=>{finish(unknownCapacity('unavailable'));void worker.terminate().catch(()=>undefined);},1500);
      worker.once('message',(value:unknown)=>finish(validCapacity(value)?{state:value.state,totalBytes:value.totalBytes,usedBytes:value.usedBytes,availableBytes:value.availableBytes,observedAt:value.observedAt}:unknownCapacity('unavailable')));
      worker.once('error',()=>finish(unknownCapacity('unavailable')));
      worker.once('exit',()=>{if(this.worker===worker)this.worker=undefined;finish(unknownCapacity('unavailable'));});
    });
    return this.job;
  }
  close(){this.closed=true;if(this.worker)void this.worker.terminate().catch(()=>undefined);}
}
