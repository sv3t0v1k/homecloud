import { BadRequestException, HttpException, Inject, Injectable, NotFoundException, Optional, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import type { UserInfo } from '../auth/jwt.strategy';
import { hasActiveAuthFamily } from '../auth/auth-family';
import { sessionVersionMatches } from '../auth/session-token';
import { UserEntity } from '../entities/user.entity';
import { assertAdminActor } from '../users/admin-users-read.service';
import { readStorageCommitments } from '../storage/storage-accounting';
import { classifiedSql, groupedAllocationSql, visibleFoldersSql, visible, verified, fileColumns } from './storage-analyzer.sql';

type RawQuery=Record<string,unknown>;
export type BytesCount={count:string;bytes:string};
type Category='images'|'video'|'audio'|'documents'|'archives'|'other';
type State='active'|'trash'|'unclassified';
type AllocationRow=BytesCount&{state:State;category:Category;invalid:string};
type FileRow={id:number;name:string;parentId:number|null;parentName:string|null;size:string;mimeType:string|null;updatedAt:Date};
type DuplicateRow={representativeId:number;size:string;count:string;extraBytes:string};
type LocationRow=BytesCount&{locationId:string;label:string;state:State};
const categories:Category[]=['images','video','audio','documents','archives','other'];
const states:State[]=['active','trash','unclassified'];
const blank=():BytesCount=>({count:'0',bytes:'0'});
const total=(rows:BytesCount[]):BytesCount=>rows.reduce((a,b)=>({count:(BigInt(a.count)+BigInt(b.count)).toString(),bytes:(BigInt(a.bytes)+BigInt(b.bytes)).toString()}),blank());
const fixedAllocation=(rows:AllocationRow[])=>{
  if(rows.some(r=>r.invalid!=='0'))return unavailable();
  return ({
  active:total(rows.filter(r=>r.state==='active')),
  trash:total(rows.filter(r=>r.state==='trash')),
  unclassified:total(rows.filter(r=>r.state==='unclassified')),
  categories:categories.map(category=>({category,...total(rows.filter(r=>r.state==='active'&&r.category===category))})),
});};
// Integration contract: versions owns the immutable version schema. No runtime
// schema sniffing, no arbitrary SQL and no guessed bytes if its reader is absent.
export const STORAGE_ANALYZER_HISTORY=Symbol('STORAGE_ANALYZER_HISTORY');
export interface StorageAnalyzerHistoryReader {
  read(manager:EntityManager, ownerId:number|null):Promise<BytesCount>;
}
function bad():never{throw new BadRequestException('Invalid storage analyzer query');}
function scalar(raw:unknown,max:bigint):string{
  if(typeof raw!=='string'||raw.length>40||!/^(0|[1-9][0-9]*)$/.test(raw)||BigInt(raw)>max||BigInt(raw).toString()!==raw)return bad();
  return raw;
}
function id(raw:unknown):number{
  const value=Number(scalar(raw,2147483647n)); if(value<1)return bad(); return value;
}
function page(raw:RawQuery, keys:string[]){
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).some(k=>!['limit',...keys].includes(k)))return bad();
  const limit=raw.limit===undefined?20:Number(scalar(raw.limit,50n));
  if(limit<1)return bad(); return limit;
}
function summaryQuery(raw:RawQuery){if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length)bad();}
function pair(raw:RawQuery,key:string,max:bigint):[string|null,number|null]{
  if(raw[key]===undefined&&raw.afterId===undefined)return [null,null];
  return [scalar(raw[key],max),id(raw.afterId)];
}
function unavailable():never{throw new ServiceUnavailableException('Storage analysis temporarily unavailable');}
function ownId(value:number){if(!Number.isSafeInteger(value)||value<1||value>2147483647)bad();}

@Injectable()
export class StorageAnalyzerService {
  private readonly active=new Set<number>();
  constructor(private readonly db:DataSource,@Optional() @Inject(STORAGE_ANALYZER_HISTORY) private readonly history?:StorageAnalyzerHistoryReader){}
  private async authorize(manager:EntityManager,actor:UserInfo,admin:boolean){
    const user=await manager.findOne(UserEntity,{where:{id:actor.userId},select:{id:true,role:true,isActive:true,sessionVersion:true,legacyAccessRevoked:true}});
    if(!user?.isActive||!sessionVersionMatches(actor.sessionVersion,user.sessionVersion))throw new UnauthorizedException();
    if(actor.authFamilyId?!await hasActiveAuthFamily(manager,actor.userId,actor.authFamilyId):user.legacyAccessRevoked)throw new UnauthorizedException();
    if(admin)assertAdminActor(actor,user);
  }
  private read<T>(run:(manager:EntityManager)=>Promise<T>){
    return this.db.transaction('REPEATABLE READ',async manager=>{
      await manager.query('SET TRANSACTION READ ONLY');
      await manager.query("SET LOCAL statement_timeout='1500ms'");
      await manager.query("SET LOCAL lock_timeout='1000ms'");
      return run(manager);
    });
  }
  private async scoped<T>(actor:UserInfo,admin:boolean,run:(manager:EntityManager)=>Promise<T>):Promise<T>{
    ownId(actor.userId);
    // Bounded in-flight workload without retaining arbitrary user keys. Never
    // hold an owner lock while traversing the catalog. Check live auth again
    // after the snapshot, including admin demotion/account/session revocation.
    if(this.active.size>=4||this.active.has(actor.userId))throw new HttpException('Storage analysis busy',429);
    this.active.add(actor.userId);
    try{
      const data=await this.read(async manager=>{await this.authorize(manager,actor,admin);return run(manager);});
      await this.read(manager=>this.authorize(manager,actor,admin));
      return data;
    }catch(error){
      if(error instanceof HttpException)throw error;
      return unavailable();
    }finally{this.active.delete(actor.userId);}
  }
  async personalSummary(actor:UserInfo,raw:RawQuery={}){
    summaryQuery(raw);
    return this.scoped(actor,false,async manager=>{
      const scope=[actor.userId];
      const accounting=await readStorageCommitments(manager,actor.userId);
      const rows:AllocationRow[]=await manager.query(groupedAllocationSql,scope);
      const [coverage]:[{verifiedCount:string;verifiedBytes:string;unknownCount:string;unknownBytes:string;duplicateExtraBytes:string}]=await manager.query(`${classifiedSql},
        groups AS (SELECT size,count(*)::numeric AS n FROM classified
          WHERE state='active' AND verified GROUP BY "contentSha256",size HAVING count(*)>1)
        SELECT count(*) FILTER(WHERE verified)::text AS "verifiedCount",
          coalesce(sum(size) FILTER(WHERE verified),0)::text AS "verifiedBytes",
          count(*) FILTER(WHERE NOT verified)::text AS "unknownCount",
          coalesce(sum(size) FILTER(WHERE NOT verified),0)::text AS "unknownBytes",
          (SELECT coalesce(sum((n-1)*size),0)::text FROM groups) AS "duplicateExtraBytes"
        FROM classified WHERE state='active'`,scope);
      const allocation=fixedAllocation(rows);
      return {
        sampledAt:new Date().toISOString(),...allocation,
        quota:{limit:accounting.quota.toString(),used:accounting.used.toString(),reserved:(accounting.uploadBytes+accounting.copyBytes).toString(),available:accounting.remainingBytes.toString()},
        verified:{count:coverage.verifiedCount,bytes:coverage.verifiedBytes},
        unknown:{count:coverage.unknownCount,bytes:coverage.unknownBytes},
        duplicateExtraBytes:coverage.duplicateExtraBytes,
        history:this.history?await this.history.read(manager,actor.userId):null,
      };
    });
  }
  async large(actor:UserInfo,raw:RawQuery){
    const limit=page(raw,['afterSize','afterId']);
    const [afterSize,afterId]=pair(raw,'afterSize',9223372036854775807n);
    return this.scoped(actor,false,async manager=>{
      const rows:FileRow[]=await manager.query(`${visibleFoldersSql}
        SELECT ${fileColumns} FROM files f WHERE ${visible} AND f.size>=0
          AND ($2::bigint IS NULL OR (f.size,f.id)<($2::bigint,$3::int))
        ORDER BY f.size DESC,f.id DESC LIMIT $4`,[actor.userId,afterSize,afterId,limit+1]);
      const items=rows.slice(0,limit), last=items[items.length-1];
      return {items,next:rows.length>limit?{afterSize:last.size,afterId:last.id}:null};
    });
  }
  async duplicates(actor:UserInfo,raw:RawQuery){
    const limit=page(raw,['afterExtra','afterId']);
    const [afterExtra,afterId]=pair(raw,'afterExtra',10n**40n-1n);
    return this.scoped(actor,false,async manager=>{
      const rows:DuplicateRow[]=await manager.query(`${visibleFoldersSql}, groups AS (
        SELECT min(f.id) AS representative,f.size,count(*) AS n,(count(*)::numeric-1)*f.size AS extra
        FROM files f WHERE ${visible} AND ${verified}
        GROUP BY f."contentSha256",f.size HAVING count(*)>1)
        SELECT representative AS "representativeId",size::text,n::text AS count,extra::text AS "extraBytes"
        FROM groups WHERE ($2::numeric IS NULL OR extra<$2::numeric OR (extra=$2::numeric AND representative>$3::int))
        ORDER BY extra DESC,representative ASC LIMIT $4`,[actor.userId,afterExtra,afterId,limit+1]);
      const items=rows.slice(0,limit), last=items[items.length-1];
      return {items,next:rows.length>limit?{afterExtra:last.extraBytes,afterId:last.representativeId}:null};
    });
  }
  async members(actor:UserInfo,representativeId:number,raw:RawQuery){
    ownId(representativeId);
    const limit=page(raw,['afterId']), afterId=raw.afterId===undefined?0:id(raw.afterId);
    return this.scoped(actor,false,async manager=>{
      // Representative is the smallest current visible file id, not a hash
      // or capability. Missing/foreign/stale/unique ids all return one 404.
      const [group]:[{representative:number;n:string}]=await manager.query(`${visibleFoldersSql}, candidate AS (
        SELECT f."contentSha256",f.size FROM files f WHERE ${visible} AND ${verified} AND f.id=$2
      ) SELECT min(f.id) AS representative,count(*)::text AS n FROM files f JOIN candidate c
        ON c."contentSha256"=f."contentSha256" AND c.size=f.size WHERE ${visible} AND ${verified}`,[actor.userId,representativeId]);
      if(group.representative!==representativeId||BigInt(group.n)<2n)throw new NotFoundException('Duplicate group unavailable');
      const rows:FileRow[]=await manager.query(`${visibleFoldersSql}, candidate AS (
        SELECT f."contentSha256",f.size FROM files f WHERE ${visible} AND ${verified} AND f.id=$2
      ) SELECT ${fileColumns} FROM files f JOIN candidate c ON c."contentSha256"=f."contentSha256" AND c.size=f.size
        WHERE ${visible} AND ${verified} AND f.id>$3 ORDER BY f.id ASC LIMIT $4`,[actor.userId,representativeId,afterId,limit+1]);
      const items=rows.slice(0,limit),last=items[items.length-1];
      return {items,next:rows.length>limit?{afterId:last.id}:null};
    });
  }
  async adminSummary(actor:UserInfo,raw:RawQuery={}){
    summaryQuery(raw);
    return this.scoped(actor,true,async manager=>{
      const rows:AllocationRow[]=await manager.query(groupedAllocationSql,[null]);
      const locations:LocationRow[]=await manager.query(`${classifiedSql}
        SELECT l.id AS "locationId",l."displayName" AS label,c.state,count(*)::text AS count,coalesce(sum(c.size),0)::text AS bytes
        FROM classified c JOIN storage_locations l ON l.id=c."storageLocationId"
        GROUP BY l.id,l."displayName",c.state ORDER BY l.id,c.state LIMIT 151`,[null]);
      return {sampledAt:new Date().toISOString(),...fixedAllocation(rows),
        locations:locations.slice(0,150).filter(r=>states.includes(r.state)),
        moreLocations:locations.length>150,
        history:this.history?await this.history.read(manager,null):null};
    });
  }
}
