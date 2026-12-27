import { performance } from 'node:perf_hooks';
import type { StorageTelemetry } from './storage-telemetry';

export type HistorySample={minute:number;observedSeconds:number;intakeBytes:number|null;durableBytes:number|null;cpuPercent:number;rssBytes:number};
export const HISTORY_MINUTES=7*24*60;
const MINUTE=60_000;
type Baseline={tick:number;wall:number;second:number;cpu:ReturnType<typeof process.cpuUsage>;ssd:boolean};
export class HistorySampler {
  private prior?:Baseline;
  constructor(private readonly telemetry:StorageTelemetry,private readonly tick=()=>performance.now(),private readonly wall=()=>Date.now(),private readonly cpu=()=>process.cpuUsage(),private readonly rss=()=>process.memoryUsage.rss()){}
  sample(ssd:boolean):HistorySample|null {
    const tick=this.tick(),wall=this.wall(),cpu=this.cpu(),second=Math.floor(tick/1000);
    const previous=this.prior;
    this.prior={tick,wall,second,cpu,ssd};
    if(!previous)return null;
    const elapsed=tick-previous.tick,seconds=second-previous.second;
    const minute=Math.floor(wall/MINUTE);
    // A delayed or jumped clock creates a gap instead of attributing an
    // unobserved (or double-counted) interval to a minute.
    if(seconds<45||seconds>75||Math.abs(wall-previous.wall-elapsed)>2000||
      minute!==Math.floor(previous.wall/MINUTE)+1)return null;
    const used=cpu.user+cpu.system-previous.cpu.user-previous.cpu.system;
    const rssBytes=this.rss();
    if(used<0||!Number.isFinite(used)||!Number.isSafeInteger(rssBytes)||rssBytes<0)return null;
    const bytes=ssd&&previous.ssd?this.telemetry.historyInterval(previous.second,second):null;
    return {minute,observedSeconds:seconds,intakeBytes:bytes?.intakeBytes??null,durableBytes:bytes?.durableBytes??null,cpuPercent:Math.round(used/elapsed)/10,rssBytes};
  }
}
export function historyPoints(endMinute:number,minutes:number,bucketMinutes:number,rows:HistorySample[]){
  const start=endMinute-minutes;
  const buckets=Array.from({length:minutes/bucketMinutes},()=>({observedSeconds:0,transferSeconds:0,intake:0,durable:0,cpu:0,rss:0}));
  for(const row of rows){
    if(row.minute<=start||row.minute>endMinute)continue;
    const b=buckets[Math.floor((row.minute-start-1)/bucketMinutes)];
    b.observedSeconds+=row.observedSeconds;b.cpu+=row.cpuPercent*row.observedSeconds;b.rss+=row.rssBytes*row.observedSeconds;
    if(row.intakeBytes!==null&&row.durableBytes!==null){
      b.transferSeconds+=row.observedSeconds;b.intake+=row.intakeBytes;b.durable+=row.durableBytes;
    }
  }
  return buckets.map(({observedSeconds,transferSeconds,intake,durable,cpu,rss},i)=>{
    const from=start+i*bucketMinutes,to=from+bucketMinutes;
    return {from:new Date(from*MINUTE).toISOString(),to:new Date(to*MINUTE).toISOString(),observedSeconds,transferSeconds,
      intakeBytesPerSecond:transferSeconds?Math.round(intake/transferSeconds):null,durableBytesPerSecond:transferSeconds?Math.round(durable/transferSeconds):null,
      cpuPercent:observedSeconds?Math.round(cpu/observedSeconds*10)/10:null,rssBytes:observedSeconds?Math.round(rss/observedSeconds):null};
  });
}
