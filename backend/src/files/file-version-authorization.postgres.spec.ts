import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DataSource, MigrationInterface } from "typeorm";
import { LEGACY_STORAGE_ID } from "../storage/storage-placement";
import { LEGACY_UPLOAD_WORKSPACE_ID } from "../entities/upload-workspace.entity";
import { reserveFileReplacement, restoreHistoricalPlacement } from "./file-version-store";

const url=process.env.HOMECLOUD_TEST_DATABASE_URL;
const pg=url?describe:describe.skip;
pg("version mutations revalidate the session after physical proof",()=>{
 let db:DataSource,admin:DataSource,schema:string,root:string,oldRoot:string|undefined,oldSsd:string|undefined;
 const oldHash='a'.repeat(64),historyHash='b'.repeat(64),candidateHash='c'.repeat(64);
 let generation:string,version:string,family:string,actor:{userId:number,email:string,sessionVersion:string,authFamilyId:string};
 beforeEach(async()=>{
  root=mkdtempSync(path.join(os.tmpdir(),'hc-version-auth-'));mkdirSync(path.join(root,'.tmp'));
  oldRoot=process.env.STORAGE_PATH;oldSsd=process.env.UPLOAD_SSD_PATH;
  process.env.STORAGE_PATH=root;process.env.UPLOAD_SSD_PATH=root+'-ssd';
  schema='hc_version_auth_'+randomUUID().replace(/-/g,'');
  admin=await new DataSource({type:'postgres',url}).initialize();await admin.query(`CREATE SCHEMA "${schema}"`);
  const migrations=await Promise.all(readdirSync(path.join(__dirname,'../migrations')).filter(n=>/^\d{13}-.*\.ts$/.test(n)).sort().map(async n=>Object.values(await import(path.join(__dirname,'../migrations',n))).find((v:unknown)=>typeof v==='function'&&typeof v.prototype?.up==='function') as new()=>MigrationInterface));
  db=await new DataSource({type:'postgres',url,schema,migrations,extra:{options:`-c search_path=${schema}`}}).initialize();await db.runMigrations();
  const [owner]=await db.query(`INSERT INTO users(id,email,password,"storageQuota","storageUsed") VALUES(1,'auth-version@example.test','hash',1000,17) RETURNING "sessionVersion"`);
  generation=randomUUID();version=randomUUID();family=randomUUID();actor={userId:1,email:'auth-version@example.test',sessionVersion:owner.sessionVersion,authFamilyId:family};
  await db.query(`INSERT INTO refresh_tokens(token_hash,user_id,"authFamilyId",expires_at,revoked) VALUES($1,1,$2,now()+interval '1 hour',false)`,[randomUUID(),family]);
  await db.query(`INSERT INTO files(id,name,"userId","storagePath","storageLocationId","relativeObjectKey",size,"contentGeneration","contentSha256","contentSize") VALUES(1,'current.bin',1,$1,$2,'1/current',12,$3,$4,12)`,[path.join(root,'1/current'),LEGACY_STORAGE_ID,generation,oldHash]);
  await db.query(`INSERT INTO file_versions(id,"fileId","storageLocationId","relativeObjectKey","storagePath",size,"contentGeneration","contentSha256","contentSize") VALUES($1,1,$2,'1/old',$3,5,$4,$5,5)`,[version,LEGACY_STORAGE_ID,path.join(root,'1/old'),randomUUID(),historyHash]);
 },30000);
 afterEach(async()=>{
  if(db?.isInitialized)await db.destroy();if(admin?.isInitialized){await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.destroy();}
  if(root)rmSync(root,{recursive:true,force:true});
  if(oldRoot===undefined)delete process.env.STORAGE_PATH;else process.env.STORAGE_PATH=oldRoot;
  if(oldSsd===undefined)delete process.env.UPLOAD_SSD_PATH;else process.env.UPLOAD_SSD_PATH=oldSsd;
 });
 async function noMutation(){
  expect(await db.query('SELECT count(*)::int AS count FROM file_version_operations')).toEqual([{count:0}]);
  expect(await db.query('SELECT "contentGeneration",size FROM files WHERE id=1')).toEqual([{contentGeneration:generation,size:'12'}]);
  expect(await db.query('SELECT count(*)::int AS count FROM file_versions')).toEqual([{count:1}]);
 }
 function restore(){
  const request={requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:generation,versionId:version,actor};
  const proof={storageLocationId:LEGACY_STORAGE_ID,relativeObjectKey:'1/old',storagePath:path.join(root,'1/old'),size:5n,sha256:historyHash,assertCurrent:()=>undefined};
  return db.transaction(manager=>restoreHistoricalPlacement(manager,request,proof));
 }
 async function reserve(){
  const id=randomUUID();const [session]=await db.query(`INSERT INTO upload_sessions("uploadId",filename,"totalSize","chunkSize","totalChunks","tempPath","workspaceId",status,"userId","expectedSha256") VALUES($1,'current.bin',8,8,1,$2,$3,'pending',1,$4) RETURNING id`,[id,path.join(root,'.tmp',id),LEGACY_UPLOAD_WORKSPACE_ID,candidateHash]);
  const request={requestId:randomUUID(),userId:1,fileId:1,expectedGeneration:generation,sessionId:session.id,actor};
  return db.transaction(manager=>reserveFileReplacement(manager,request));
 }
 it('refuses restore after a revoked auth family even with a valid previously captured proof',async()=>{
  await db.query(`UPDATE refresh_tokens SET revoked=true WHERE "authFamilyId"=$1`,[family]);
  await expect(restore()).rejects.toMatchObject({status:401});await noMutation();
 });
 it('refuses replacement after password reset or global logout even with durable proof',async()=>{
  await db.query(`UPDATE users SET "sessionVersion"="sessionVersion"+1 WHERE id=1`);
  await expect(reserve()).rejects.toMatchObject({status:401});await noMutation();
 });
 it('still admits the exact live auth family',async()=>{
  await expect(reserve()).resolves.toMatchObject({state:'reserved'});
 });
});
