import { performance } from 'node:perf_hooks';
import { isStorageTransferRoute } from './storage-transfer-routes';

const SPEED_SECONDS = 60;
const ERROR_SECONDS = 300;
const emptyErrors = () => ({ invalid:0, limit:0, conflict:0, busy:0, unavailable:0, interrupted:0, server:0 });
type ErrorCounts = ReturnType<typeof emptyErrors>;
type Bucket = { second:number; intake:number; durable:number; errors:ErrorCounts };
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
type TransferKind='intake'|'durable';
type CompletedSample={bytesPerSecond:number;durationMs:number;completedAt:string};
type ProcessingStats={bytes:bigint;durationMs:bigint;last:CompletedSample|null};
const processing=():ProcessingStats=>({bytes:0n,durationMs:0n,last:null});
function processingRate(bytes:bigint,durationMs:bigint):number {
  const value=(bytes*1000n+durationMs/2n)/durationMs;
  return Number(value>BigInt(Number.MAX_SAFE_INTEGER)?BigInt(Number.MAX_SAFE_INTEGER):value);
}
export class StorageTelemetry {
  private readonly started:number;
  // +1 retains both the current partial and last 300 complete seconds.
  private readonly buckets:(Bucket|undefined)[]=Array(ERROR_SECONDS+1);
  private readonly processing={intake:processing(),durable:processing()};
  constructor(private readonly now:()=>number=()=>performance.now(),private readonly wallNow:()=>number=()=>Date.now()){this.started=Math.floor(this.now()/1000);}
  private bucket(second:number):Bucket {
    const index=second%this.buckets.length;
    const prior=this.buckets[index];
    if(prior?.second===second)return prior;
    const next={second,intake:0,durable:0,errors:emptyErrors()};this.buckets[index]=next;return next;
  }
  bytes(kind:TransferKind,amount:number,startedAt?:number):void {
    if(!Number.isSafeInteger(amount)||amount<=0)return;
    const now=this.now();
    const item=this.bucket(Math.floor(now/1000));item[kind]=add(item[kind],amount);
    // Recovery may commit valid bytes without an observed start. Retain the
    // real 60s counter, but never manufacture a duration for that operation.
    if(startedAt===undefined||!Number.isFinite(startedAt)||startedAt<0||startedAt>now)return;
    const elapsed=now-startedAt;
    if(elapsed<=0||!Number.isSafeInteger(Math.round(elapsed)))return;
    const durationMs=Math.max(1,Math.round(elapsed)), stats=this.processing[kind];
    const completedAt=new Date(this.wallNow()).toISOString();
    stats.bytes+=BigInt(amount);stats.durationMs+=BigInt(durationMs);
    stats.last={bytesPerSecond:processingRate(BigInt(amount),BigInt(durationMs)),durationMs,completedAt};
  }
  private processingSnapshot(kind:TransferKind){
    const value=this.processing[kind];
    return value.last?{last:{...value.last},averageBytesPerSecond:processingRate(value.bytes,value.durationMs)}:null;
  }
  http(method:string,route:string,status:number):void {
    const key=category(status);
    if(!key||!isStorageTransferRoute(method,route))return;
    const item=this.bucket(Math.floor(this.now()/1000));item.errors[key]=add(item.errors[key],1);
  }
  historyInterval(fromSecond:number,toSecond:number):{intakeBytes:number;durableBytes:number}|null {
    if(!Number.isSafeInteger(fromSecond)||!Number.isSafeInteger(toSecond)||fromSecond<this.started||toSecond<=fromSecond||toSecond-fromSecond>ERROR_SECONDS||toSecond!==Math.floor(this.now()/1000))return null;
    let intakeBytes=0,durableBytes=0;
    for(const entry of this.buckets){
      if(entry&&entry.second>=fromSecond&&entry.second<toSecond){intakeBytes=add(intakeBytes,entry.intake);durableBytes=add(durableBytes,entry.durable);}
    }
    return {intakeBytes,durableBytes};
  }
  snapshot(){
    const second=Math.floor(this.now()/1000);let intake=0,durable=0;const errors=emptyErrors();
    for(const entry of this.buckets){
      if(!entry||entry.second>=second||entry.second<second-ERROR_SECONDS)continue;
      if(entry.second>=second-SPEED_SECONDS){intake=add(intake,entry.intake);durable=add(durable,entry.durable);}
      for(const key of Object.keys(errors) as (keyof ErrorCounts)[])errors[key]=add(errors[key],entry.errors[key]);
    }
    const ready=second-this.started>=SPEED_SECONDS;
    return {speedWindowSeconds:SPEED_SECONDS,intakeBytesPerSecond:ready?Math.round(intake/SPEED_SECONDS):null,durableBytesPerSecond:ready?Math.round(durable/SPEED_SECONDS):null,intakeProcessing:this.processingSnapshot("intake"),durableProcessing:this.processingSnapshot("durable"),errorWindowSeconds:Math.max(0,Math.min(ERROR_SECONDS,second-this.started)),errors};
  }
}
// Passive process-local counters. Recording must never change successful business behavior.
export const storageTelemetry=new StorageTelemetry();
export function recordStorageBytes(kind:TransferKind,amount:number,startedAt?:number):void {try{if(startedAt===undefined)storageTelemetry.bytes(kind,amount);else storageTelemetry.bytes(kind,amount,startedAt);}catch{/* diagnostics must never break writes */}}
export function recordStorageHttp(method:string,route:string,status:number):void {try{storageTelemetry.http(method,route,status);}catch{/* diagnostics must never break requests */}}
