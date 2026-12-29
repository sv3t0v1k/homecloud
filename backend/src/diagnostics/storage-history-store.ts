import type { DataSource } from 'typeorm';
import { HISTORY_MINUTES, type HistorySample } from './storage-history';

export class StorageHistoryStore {
  constructor(private readonly db:DataSource){}
  async save(minute:number,sample:HistorySample|null){
    await this.db.transaction(async manager=>{
      await manager.query("SET LOCAL statement_timeout='1500ms'");
      await manager.query("SET LOCAL lock_timeout='1000ms'");
      // Never retain out-of-window records, including after a backward clock
      // adjustment. UNIQUE minute and ON CONFLICT preserve the first observer.
      await manager.query('DELETE FROM storage_history_samples WHERE minute <= $1 OR minute > $2',[minute-HISTORY_MINUTES,minute]);
      if(sample)await manager.query(`INSERT INTO storage_history_samples(minute,observed_seconds,intake_bytes,durable_bytes,cpu_percent,rss_bytes)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(minute) DO NOTHING`,[sample.minute,sample.observedSeconds,sample.intakeBytes,sample.durableBytes,sample.cpuPercent,sample.rssBytes]);
    });
  }
  async read(end:number,minutes:number):Promise<HistorySample[]>{
    return this.db.transaction(async manager=>{
      await manager.query("SET LOCAL statement_timeout='1500ms'");
      await manager.query("SET LOCAL lock_timeout='1000ms'");
      const rows=await manager.query(`SELECT minute,observed_seconds,intake_bytes,durable_bytes,cpu_percent,rss_bytes
        FROM storage_history_samples WHERE minute > $1 AND minute <= $2 ORDER BY minute LIMIT $3`,[end-minutes,end,minutes]);
      return rows.map((row:{minute:string;observed_seconds:number;intake_bytes:string|null;durable_bytes:string|null;cpu_percent:number;rss_bytes:string})=>({minute:Number(row.minute),observedSeconds:row.observed_seconds,intakeBytes:row.intake_bytes===null?null:Number(row.intake_bytes),durableBytes:row.durable_bytes===null?null:Number(row.durable_bytes),cpuPercent:row.cpu_percent,rssBytes:Number(row.rss_bytes)}));
    });
  }
}
