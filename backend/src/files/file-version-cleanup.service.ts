import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { DataSource } from "typeorm";
import { StorageService } from "../storage/storage.service";
import { acquireVersionProof, VersionObjectPlacement } from "./file-version-proof";

interface CleanupRow extends VersionObjectPlacement {
  id:string; userId:number; quotaHeld:boolean; contentSha256:string; artifactDevice:string|null; artifactInode:string|null;
}
// Shared process-wide across direct API requests and sweeper instances.
const MAX_ACTIVE_CLEANUPS=2;
let activeCleanups=0;
@Injectable()
export class FileVersionCleanupService implements OnModuleInit,OnModuleDestroy {
  private readonly logger=new Logger(FileVersionCleanupService.name);
  private timer?:ReturnType<typeof setInterval>;
  private running=false;
  private cursor="";
  constructor(private readonly db:DataSource,private readonly storage:StorageService) {}
  onModuleInit():void {
    this.timer=setInterval(()=>void this.sweep(),30000);
    this.timer.unref();
    void this.sweep();
  }
  onModuleDestroy():void {if(this.timer) clearInterval(this.timer);}
  async sweep():Promise<void> {
    if(this.running) return;
    this.running=true;
    try {
      const rows:{id:string}[]=await this.db.query(`SELECT id FROM file_version_cleanup WHERE id::text>$1 ORDER BY id LIMIT 8`,[this.cursor]);
      this.cursor=rows.length===8?rows[rows.length-1].id:"";
      for(const row of rows) try {await this.cleanup(row.id);} catch {this.logger.warn("File version cleanup retained for inspection");}
    } catch {this.logger.warn("File version cleanup inspection unavailable");}
    finally{this.running=false;}
  }
  /** One native object, one independently durable checkpoint. Missing before
   * checkpoint is never treated as success. Missing after checkpoint is accepted
   * only with confined absence proof and directory fsync. */
  async cleanup(id:string):Promise<boolean> {
    if(activeCleanups>=MAX_ACTIVE_CLEANUPS) return false;
    activeCleanups++;
    try {
      return await this.cleanupOwned(id);
    } finally {activeCleanups--;}
  }
  private async cleanupOwned(id:string):Promise<boolean> {
    const runner=this.db.createQueryRunner();
    let locked=false;
    try {
      await runner.connect();
      const [lock]=await runner.query(`SELECT pg_try_advisory_lock(hashtextextended($1::text,3710001)) AS locked`,[id]);
      locked=lock.locked===true;
      if(!locked) return false;
      const [row]:CleanupRow[]=await runner.query(`SELECT * FROM file_version_cleanup WHERE id=$1`,[id]);
      if(!row) return true;
      if(this.storage.resolveFilePath(row,true)!==row.storagePath) throw new Error("Cleanup placement changed");
      const [durability]=await runner.query(`SELECT current_setting('fsync') AS fsync,current_setting('full_page_writes') AS pages`);
      if(durability.fsync!=="on" || durability.pages!=="on") throw new Error("Durable cleanup requires database fsync");
      let absent=false;
      if(row.artifactDevice!==null && row.artifactInode!==null) {
        try {this.storage.confirmCopyDestinationAbsent(row.storagePath);absent=true;} catch {/* exists or uncertain: verify exact owned descriptor */}
      }
      if(!absent) {
        const proof=await acquireVersionProof(this.storage,row,row.contentSha256);
        try {
          if(row.artifactDevice!==null || row.artifactInode!==null) {
            if(proof.device!==row.artifactDevice || proof.inode!==row.artifactInode) throw new Error("Cleanup artifact identity changed");
          } else {
            // Durable identity checkpoint before unlink, including on an uncertain COMMIT.
            await runner.startTransaction();
            try {
              await runner.query("SET LOCAL synchronous_commit=on");
              const [changed]=await runner.query(`WITH updated AS (UPDATE file_version_cleanup SET "artifactDevice"=$2,"artifactInode"=$3 WHERE id=$1 AND "artifactDevice" IS NULL AND "artifactInode" IS NULL RETURNING id) SELECT id FROM updated`,[id,proof.device,proof.inode]);
              if(!changed) throw new Error("Cleanup checkpoint changed");
              await runner.commitTransaction();
            } catch(error) {if(runner.isTransactionActive) await runner.rollbackTransaction();throw error;}
          }
          await proof.removeOwned();
        } finally {proof.close();}
      }
      await runner.startTransaction();
      try {
        await runner.query("SET LOCAL synchronous_commit=on");
        const [owner]=await runner.query(`SELECT id FROM users WHERE id=$1 FOR UPDATE`,[row.userId]);
        const [current]:CleanupRow[]=await runner.query(`SELECT * FROM file_version_cleanup WHERE id=$1 FOR UPDATE`,[id]);
        if(!current || current.artifactDevice===null || current.artifactInode===null) throw new Error("Cleanup checkpoint missing");
        if(current.quotaHeld) {
          if(!owner) throw new Error("Cleanup quota owner unavailable");
          const [changed]=await runner.query(`WITH updated AS (UPDATE users SET "storageUsed"="storageUsed"-$2::bigint,"updatedAt"=now() WHERE id=$1 AND "storageUsed">=$2::bigint RETURNING id) SELECT id FROM updated`,[row.userId,current.size]);
          if(!changed) throw new Error("Cleanup quota accounting changed");
        }
        await runner.query(`DELETE FROM file_version_cleanup WHERE id=$1`,[id]);
        await runner.commitTransaction();
      } catch(error){if(runner.isTransactionActive) await runner.rollbackTransaction();throw error;}
      return true;
    } finally {
      try {if(locked) await runner.query(`SELECT pg_advisory_unlock(hashtextextended($1::text,3710001))`,[id]);}
      finally {await runner.release();}
    }
  }
}
