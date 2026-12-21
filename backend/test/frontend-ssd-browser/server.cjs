/* Disposable Docker process only. Backend source remains unchanged. */
'use strict';
const bootstrap = process.env.HOMECLOUD_FOLDER_DUAL_DISK_FIXTURE === '1' ?
  require('./folder-api-bootstrap.cjs').install() : null;
const mark=phase=>bootstrap?.mark(phase);
require('reflect-metadata');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const {randomBytes, randomUUID} = require('node:crypto');
const express = require('express');
const {DataSource} = require('typeorm');
 mark('guard');
if (process.env.HOMECLOUD_BROWSER_FIXTURE !== '1' || process.platform !== 'linux' || process.getuid() !== 1001) throw Error('Disposable fixture opt-in and Linux uid 1001 required');
const originalUrl = new URL(process.env.DATABASE_URL);
if(originalUrl.hostname !== 'fixture-db' || originalUrl.pathname !== '/frontend_ssd_fixture') throw Error('Dedicated fixture DB required');
if(process.env.STORAGE_PATH !== '/storage' || process.env.UPLOAD_SSD_PATH !== '/ssd') throw Error('Exact owned storage roots required');
const dualFolder = process.env.HOMECLOUD_FOLDER_DUAL_DISK_FIXTURE === '1';
const fixtureOwners = new Set();
let folderDevices, fixtureSsdDevice;
if (dualFolder) {
 mark('mount-layout');
  if (process.env.FIXTURE_SSD !== 'true') throw Error('Folder gate needs active SSD');
  const {inspectMountLayout} = require('./folder-hdd-proof.cjs');
  const pgDevice = process.env.FIXTURE_PG_DEVICE;
  assert.match(pgDevice ?? '', /^\d+:\d+$/, 'PG mount must be verified inside its separate fixture container');
  folderDevices = [...inspectMountLayout(fs.readFileSync('/proc/self/mountinfo','utf8'), ['/storage','/ssd']), pgDevice];
  assert.equal(new Set(folderDevices).size, 3, 'SSD/HDD/PG must have three distinct kernel devices');
  fixtureSsdDevice=fs.statSync("/ssd",{bigint:true}).dev;
}
const schema = 'browser_' + randomUUID().replaceAll('-', '');
let app, admin;
let mode = process.env.FIXTURE_SSD === 'true';
const controls = {busy:0, busyStage:'complete', capacity:0, delayChunkMs:0, loseCompleteResponse:0};
const events = [];
const controlKey = process.env.FIXTURE_CONTROL_KEY;
if (typeof controlKey !== 'string' ||
    !/^[a-f0-9]{48}$/.test(controlKey)) {
  throw Error('Strong disposable fixture control key required');
}
function event(name,detail={}) {events.push({name,time:Date.now(),...detail});}
async function boot(){
 mark('nest-load');
 process.env.UPLOAD_SSD_ENABLED=String(mode);
 delete require.cache[require.resolve('/app/dist/app.module')];
 const {AppModule}=require('/app/dist/app.module');
 const {NestFactory}=require('@nestjs/core');
 const {ValidationPipe}=require('@nestjs/common');
 const {ConfigService}=require('@nestjs/config');
 const {JwtService}=require('@nestjs/jwt');
 const {JwtStrategy}=require('/app/dist/auth/jwt.strategy');
 const {HttpExceptionFilter}=require('/app/dist/common/errors/http-exception.filter');
 const {TransformInterceptor}=require('/app/dist/common/interceptors/transform.interceptor');
 const {structuredLogger}=require('/app/dist/common/observability/structured-logger');
 const {requestObservability}=require('/app/dist/common/observability/request-observability');
 const {MetricsService}=require('/app/dist/common/observability/metrics.service');
 const {applySecurityMiddleware}=require('/app/dist/common/security.config');
 const {configureTrustedProxy}=require('/app/dist/common/trusted-proxy');
 const {validateStartupConfiguration}=require('/app/dist/common/startup-validation.service');
 const {UploadRateLimitService}=require('/app/dist/uploads/upload-rate-limit');
 mark('nest-create');
 app=await NestFactory.create(AppModule,{logger:structuredLogger,bodyParser:false,abortOnError:false});
 mark('nest-validation');
 await validateStartupConfiguration(app);
 const config=app.get(ConfigService);assert.equal(String(config.get('UPLOAD_SSD_ENABLED')),String(mode));
 mark('nest-middleware');
 configureTrustedProxy(app,config);app.use(requestObservability(app.get(MetricsService)));
 applySecurityMiddleware(app,config,{jwtService:app.get(JwtService),jwtStrategy:app.get(JwtStrategy),uploads:app.get(UploadRateLimitService)});
 app.useBodyParser('json');app.useBodyParser('urlencoded',{extended:true});
 const query=(sql,args=[])=>app.get(DataSource).query(sql,args);
 mark('nest-schema');
 assert.equal((await query('select current_schema() schema'))[0].schema,schema);
 app.use(async(req,res,next)=>{
  if(req.path.startsWith('/__fixture')){
   if(req.get('x-fixture-control')!==controlKey)return res.status(403).end();
   let proofPhase='proof-invalid';
   try{

    // Test process only: the existing fixture opt-in, Linux UID,
    // dedicated DB, private schema and control key remain mandatory.
    if(req.path==='/__fixture/account' && req.method==='POST'){
      const body=req.body;
      if(!body || typeof body.email!=='string' ||
         typeof body.password!=='string' ||
         !/^browser-[a-f0-9]{16}@example[.]test$/.test(body.email) ||
         !/^[a-f0-9]{48}$/.test(body.password) ||
         Object.keys(body).sort().join(',')!=='email,password'){
        return res.status(400).json({message:'Invalid fixture account'});
      }

      try {
        assert.equal(
          (await query('SELECT current_schema() schema'))[0].schema,
          schema,
        );

        const passwordHash=await require('bcryptjs').hash(body.password,12);

        const rows=await query(
          `INSERT INTO "${schema}".users
             (email,password,name,role,"sessionVersion","isActive")
           VALUES ($1,$2,$3,'USER',1,true)
           RETURNING id,role`,
          [body.email,passwordHash,'Browser fixture'],
        );

        assert.equal(rows.length,1);
        assert.equal(rows[0].role,'USER');
        if (dualFolder) fixtureOwners.add(rows[0].id);

        return res.json({id:rows[0].id,role:'USER'});
      } catch {
        // Do not emit SQL errors, credential values or password hashes.
        return res.status(500).json({message:'Fixture account preparation failed'});
      }
    }
    if (dualFolder && req.path === '/__fixture/folder-state' && req.method === 'GET') {
      const ownerId = Number(req.query.ownerId);
      if (!Number.isSafeInteger(ownerId) || !fixtureOwners.has(ownerId)) return res.status(403).end();
      const sessions = await query(
        'SELECT "uploadId", filename, status, "uploadedCount", "totalChunks" FROM upload_sessions WHERE "userId"=$1 ORDER BY id',
        [ownerId],
      );
      const count = (await query(
        'SELECT count(*)::int count FROM files WHERE "userId"=$1 AND NOT "isDeleted" AND NOT "isFolder"',
        [ownerId],
      ))[0].count;
      const usage = (await query('SELECT "storageUsed"::text AS "storageUsed" FROM users WHERE id=$1', [ownerId]))[0];
      return res.json({sessions, files:count, storageUsed:usage.storageUsed, devices:folderDevices});
    }
    if (dualFolder && req.path === '/__fixture/folder-proof' && req.method === 'POST') {
      const {ownerId, dirs, files} = req.body ?? {};
      if (!Number.isSafeInteger(ownerId) || !fixtureOwners.has(ownerId) ||
          !Array.isArray(dirs) || !Array.isArray(files) || dirs.length+files.length > 1000 ||
          files.some(file => !file || typeof file.path !== 'string' || !Number.isSafeInteger(file.size) || file.size <= 0 ||
            !/^[0-9a-f]{64}$/.test(file.digest))) return res.status(400).end();
      proofPhase='proof-inventory';
      const folders = await query('SELECT id,name,"parentId" FROM folders WHERE "userId"=$1 AND NOT "isDeleted"', [ownerId]);
      const rows = await query(`SELECT f.id,f.name,f.size,f."parentId",f."storagePath",f."relativeObjectKey" AS "objectKey",
        f."userId" AS "ownerId",f."storageLocationId",s."uploadId",s."workspaceId",s.status AS "sessionStatus",
        o.state AS "operationState",o."cleanupState"
        FROM files f LEFT JOIN upload_sessions s ON s."uploadId"=f."uploadId" AND s."userId"=f."userId"
        LEFT JOIN ssd_finalization_operations o ON o."uploadId"=s."uploadId" AND o."userId"=s."userId"
        WHERE f."userId"=$1 AND NOT f."isDeleted" AND NOT f."isFolder"`, [ownerId]);
      const receipts = await query(`SELECT kind,count(*)::int count FROM owner_admission_receipts WHERE "ownerId"=$1 GROUP BY kind ORDER BY kind`, [ownerId]);
      const sessions = (await query('SELECT count(*)::int count FROM upload_sessions WHERE "userId"=$1',[ownerId]))[0].count;
      proofPhase='proof-receipts';
      assert.deepEqual(receipts, [{kind:'folder',count:dirs.length},{kind:'session',count:files.length}]);
      assert.equal(sessions, files.length, 'Unexpected additional sessions');
      const {proveFolder,proveCleanSsd} = require('./folder-hdd-proof.cjs');
      const {LEGACY_STORAGE_ID} = require('/app/dist/storage/storage-placement');
      const {SSD_UPLOAD_WORKSPACE_ID} = require('/app/dist/entities/upload-workspace.entity');
      const usage = (await query('SELECT "storageUsed"::text AS "storageUsed" FROM users WHERE id=$1', [ownerId]))[0];
      proofPhase='proof-ssd';
      const transfers = await query(
        `SELECT s."uploadId",s."tempPath",s.status,
           (SELECT count(*)::int FROM upload_chunks c WHERE c."sessionId"=s.id) AS "chunkCount"
         FROM upload_sessions s WHERE s."userId"=$1`, [ownerId],
      );
      assert.equal(await proveCleanSsd(transfers,'/ssd',fixtureSsdDevice),files.length);
      proofPhase='proof-hdd';
      const proof = await proveFolder({folders,files:rows,storageUsed:usage.storageUsed,pending:0}, {
        ownerId, dirs, files, initialStorageUsed:'0', root:'/storage', hddId:LEGACY_STORAGE_ID, ssdId:SSD_UPLOAD_WORKSPACE_ID,
      });
      return res.json({...proof, sessionReceipts:files.length, folderReceipts:dirs.length, devices:folderDevices});
    }
    if(!dualFolder && req.path==='/__fixture/control' && req.method==='POST'){Object.assign(controls,req.body);return res.json({mode,controls});}
    if(req.path==='/__fixture/state')return res.json({schema,mode,controls,events,sessions:await query('SELECT "uploadId",filename,"expectedSha256","workspaceId",status,"uploadedCount","totalChunks" FROM upload_sessions ORDER BY id'),files:await query('SELECT id,name,size,"storagePath" as path,"relativeObjectKey","storageLocationId","uploadId" FROM files ORDER BY id'),receipts:await query('SELECT "uploadId",state,"cleanupState" FROM ssd_finalization_operations')});
    if(req.path==='/__fixture/quota' && req.method==='POST'){await query('UPDATE users SET "storageQuota"=1073741824 WHERE email=$1',[req.body.email]);return res.json({ok:true});}
    return res.status(404).end();
   }catch(error){return res.status(500).json({message:dualFolder?proofPhase:error.message});}
  }
  if(!dualFolder && req.path.startsWith('/api/v1/uploads')){
   event('request',{method:req.method,path:req.path});
   if(req.method==='POST' && req.path==='/api/v1/uploads/session') event('admission',{filename:req.body.filename,totalSize:req.body.totalSize,expectedSha256:req.body.expectedSha256});
   const busyRoute=controls.busyStage==='admission'?req.path==='/api/v1/uploads/session':req.path.endsWith('/complete');
   if(req.method==='POST' && busyRoute && controls.busy>0){controls.busy--;event('injected-busy503');res.set('Retry-After','1');return res.status(503).json({statusCode:503,message:'SSD finalization is busy',error:'Service Unavailable'});}
   if(req.method==='POST' && req.path==='/api/v1/uploads/session' && controls.capacity>0){controls.capacity--;event('injected-capacity503');return res.status(503).json({statusCode:503,message:'Insufficient SSD or HDD capacity',error:'Service Unavailable'});}
   if(req.path.endsWith('/chunk') && controls.delayChunkMs)await new Promise(done=>setTimeout(done,Math.min(controls.delayChunkMs,2000)));
  }
  next();
 });
 mark('nest-routes');
 const staticApp=app.getHttpAdapter().getInstance();
 const candidateStatic=express.static('/candidate-dist'),baselineStatic=express.static('/baseline-dist');
 const baselineRequest=req=>(req.headers.cookie||'').split(';').some(part=>part.trim()==='hcFixtureFrontend=baseline');
 staticApp.use((req,res,next)=>(baselineRequest(req)?baselineStatic:candidateStatic)(req,res,next));
 staticApp.get(/^\/(?!api\/|__fixture).*/, (req,res)=>res.sendFile(baselineRequest(req)?'/baseline-dist/index.html':'/candidate-dist/index.html'));
 app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true}));
 app.useGlobalFilters(new HttpExceptionFilter());app.useGlobalInterceptors(new TransformInterceptor());app.setGlobalPrefix('api/v1');
 const {PostgresSsdFinalizationStore}=require('/app/dist/uploads/ssd-finalization-store');
 const store=app.get(PostgresSsdFinalizationStore),commit=store.commit.bind(store);
 if(!dualFolder)store.commit=async(id)=>{const value=await commit(id);if(controls.loseCompleteResponse>0){controls.loseCompleteResponse--;event('injected-postcommit-http500');throw Error('Fixture durable response loss');}return value;};
 mark('listen');
 await app.listen(3000,'0.0.0.0');event('boot',{mode});
 mark('ready');
 fs.writeFileSync('/tmp/browser-ready.json',JSON.stringify({ready:true,schema,mode,devices:{hdd:String(fs.statSync('/storage').dev),ssd:String(fs.statSync('/ssd').dev)}}));
}
(async()=>{
 mark('environment');
 process.env.NODE_ENV='test';process.env.DB_PASSWORD=decodeURIComponent(originalUrl.password);
 process.env.REDIS_PASSWORD=randomBytes(24).toString('hex');process.env.JWT_SECRET=randomBytes(32).toString('hex');process.env.JWT_REFRESH_SECRET=randomBytes(32).toString('hex');
 process.env.MAX_CHUNK_SIZE='1048576';process.env.MAX_FILE_SIZE='67108864';process.env.MAX_TOTAL_SIZE='268435456';
 mark('ssd-mapping');
 const mountLine=fs.readFileSync('/proc/self/mountinfo','utf8').split('\n').find(l=>l.split(' ')[4]==='/ssd');if(!mountLine)throw Error('Owned SSD mount missing');
 const fields=mountLine.split(' '),split=fields.indexOf('-');process.env.UPLOAD_SSD_MOUNT_SOURCE=fields[split+2];process.env.UPLOAD_SSD_MOUNT_ROOT=fields[3];process.env.UPLOAD_SSD_FS_TYPE=fields[split+1];
 mark('ssd-layout');
 const {markerContents}=require('/app/dist/storage/storage-mount-registry');const {SSD_UPLOAD_WORKSPACE}=require('/app/dist/entities/upload-workspace.entity');
 const marker='/ssd/.homecloud-storage-identity',expected=markerContents(SSD_UPLOAD_WORKSPACE);if(!fs.existsSync(marker))fs.writeFileSync(marker,expected,{flag:'wx',mode:0o600});assert.equal(fs.readFileSync(marker,'utf8'),expected);fs.mkdirSync('/storage/.tmp',{recursive:true,mode:0o700});
 assert.notEqual(fs.statSync('/storage').dev,fs.statSync('/ssd').dev);
 mark('pg-connect');
 admin=new DataSource({type:'postgres',url:originalUrl.toString()});await admin.initialize();
 mark('pg-schema');await admin.query(`CREATE SCHEMA "${schema}"`);
 const fixtureUrl=new URL(originalUrl);fixtureUrl.searchParams.set('options',`-c search_path=${schema}`);process.env.DATABASE_URL=fixtureUrl.toString();
 mark('migration-load');
 const migrations=new DataSource(require('/app/dist/data-source').default.options);
 migrations.setOptions({schema,extra:{options:`-c search_path=${schema}`}});
 mark('migration-connect');await migrations.initialize();
 mark('migration-apply');await migrations.runMigrations();
 mark('migration-close');await migrations.destroy();
 await boot();
})().catch(error=>{
 if(bootstrap) { bootstrap.failed(error); console.error('Folder fixture startup failed'); }
 else console.error('Fixture failure:',error.message);
 process.exitCode=1;
});
