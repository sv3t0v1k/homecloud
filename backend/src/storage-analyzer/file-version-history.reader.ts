import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { BytesCount, StorageAnalyzerHistoryReader } from './storage-analyzer.service';

/** Register under STORAGE_ANALYZER_HISTORY only with the version migration. */
@Injectable()
export class FileVersionHistoryReader implements StorageAnalyzerHistoryReader {
  async read(manager:EntityManager,ownerId:number|null):Promise<BytesCount>{
    const [row]:[BytesCount&{invalid:string}]=await manager.query(`
      SELECT count(*)::text AS count,coalesce(sum(v.size),0)::text AS bytes,
        count(*) FILTER(WHERE v.size<0 OR v.size IS NULL)::text AS invalid
      FROM file_versions v JOIN files f ON f.id=v."fileId"
      WHERE ($1::int IS NULL OR f."userId"=$1)`,[ownerId]);
    if(row.invalid!=='0')throw new ServiceUnavailableException('Version storage analysis unavailable');
    return {count:row.count,bytes:row.bytes};
  }
}
