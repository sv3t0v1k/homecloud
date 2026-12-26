import { performance } from 'node:perf_hooks';

const SPEED_SECONDS = 60;
const ERROR_SECONDS = 300;
const emptyErrors = () => ({ invalid:0, limit:0, conflict:0, busy:0, unavailable:0, interrupted:0, server:0 });
type ErrorCounts = ReturnType<typeof emptyErrors>;
type Bucket = { second:number; intake:number; durable:number; errors:ErrorCounts };
// Exact, static route templates from Express. Never inspect a URL, message or user.
const upload = new Set([
  '/uploads/session','/uploads/session/:uploadId/chunk','/uploads/session/:uploadId/complete',
  '/sharing/public/:token/uploads/session','/sharing/public/:token/uploads/session/:uploadId/chunk','/sharing/public/:token/uploads/session/:uploadId/complete',
  '/external-libraries/:id/folders/:folder/upload','/external-libraries/:id/folders/:folder/nfs-append', '/external-library-guest/:token/upload',
  '/external-library-downloads/:id/:file/prepare','/sharing/public/:token/download',
]);
const download = new Set(['/external-library-downloads/:ticket','/external-library-guest/:token/files/:file','/files/:id/download']);
function category(status:number):keyof ErrorCounts|undefined {
  if(status===400||status===422)return 'invalid';
  if(status===413||status===507)return 'limit';
  if(status===409)return 'conflict';
  if(status===429)return 'busy';
  if(status===502||status===503||status===504)return 'unavailable';
  if(status===408||status===499)return 'interrupted';
  if(status>=500&&status<600)return 'server';
}
function add(left:number,right:number){return Math.min(Number.MAX_SAFE_INTEGER,left+right);}
export class StorageTelemetry {
  private readonly started:number;
  // +1 retains both the current partial and last 300 complete seconds.
  private readonly buckets:(Bucket|undefined)[]=Array(ERROR_SECONDS+1);
  constructor(private readonly now:()=>number=()=>performance.now()){this.started=Math.floor(this.now()/1000);}
  private bucket(second:number):Bucket {
    const index=second%this.buckets.length;
    const prior=this.buckets[index];
    if(prior?.second===second)return prior;
    const next={second,intake:0,durable:0,errors:emptyErrors()};this.buckets[index]=next;return next;
  }
  bytes(kind:'intake'|'durable',amount:number):void {
    if(!Number.isSafeInteger(amount)||amount<=0)return;
    const item=this.bucket(Math.floor(this.now()/1000));item[kind]=add(item[kind],amount);
  }
  http(method:string,route:string,status:number):void {
    const template=route.startsWith('/api/v1/')?route.slice('/api/v1'.length):route;
    const key=category(status);
    if(!key||!((method==='POST'&&upload.has(template))||(method==='GET'&&download.has(template))))return;
    const item=this.bucket(Math.floor(this.now()/1000));item.errors[key]=add(item.errors[key],1);
  }
  snapshot(){
    const second=Math.floor(this.now()/1000);let intake=0,durable=0;const errors=emptyErrors();
    for(const entry of this.buckets){
      if(!entry||entry.second>=second||entry.second<second-ERROR_SECONDS)continue;
      if(entry.second>=second-SPEED_SECONDS){intake=add(intake,entry.intake);durable=add(durable,entry.durable);}
      for(const key of Object.keys(errors) as (keyof ErrorCounts)[])errors[key]=add(errors[key],entry.errors[key]);
    }
    const ready=second-this.started>=SPEED_SECONDS;
    return {speedWindowSeconds:SPEED_SECONDS,intakeBytesPerSecond:ready?Math.round(intake/SPEED_SECONDS):null,durableBytesPerSecond:ready?Math.round(durable/SPEED_SECONDS):null,errorWindowSeconds:Math.max(0,Math.min(ERROR_SECONDS,second-this.started)),errors};
  }
}
// Passive process-local counters. Recording must never change successful business behavior.
export const storageTelemetry=new StorageTelemetry();
export function recordStorageBytes(kind:'intake'|'durable',amount:number):void {try{storageTelemetry.bytes(kind,amount);}catch{/* diagnostics must never break writes */}}
export function recordStorageHttp(method:string,route:string,status:number):void {try{storageTelemetry.http(method,route,status);}catch{/* diagnostics must never break requests */}}
