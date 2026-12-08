// Реальный JWT/HTTP, PostgreSQL, secure openat2, UDS между контейнерами и FFmpeg.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DataSource } = require('typeorm');
const { ConfigService } = require('@nestjs/config');
const { JwtService } = require('@nestjs/jwt');
const { Test } = require('@nestjs/testing');
const { PreviewsController } = require('../dist/previews/previews.controller');
const { PreviewsService } = require('../dist/previews/previews.service');
const { PreviewSources } = require('../dist/previews/preview-sources');
const { PreviewMedia } = require('../dist/previews/preview-media');
const { renderIsolatedPreview } = require('../dist/previews/isolated-preview/client');
const { StorageService } = require('../dist/storage/storage.service');
const { JwtGuard } = require('../dist/auth/guards/jwt.guard');
const { JwtStrategy } = require('../dist/auth/jwt.strategy');
const { UserEntity } = require('../dist/entities/user.entity');
const { FileEntity } = require('../dist/entities/file.entity');
const configured = require('../dist/data-source').default;
let db, storage, app, api, token, foreignToken, owner, other;
let renders = 0;
let jwt;
let beforeAdmission;
const root = '/storage';
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

function image(color='red', width=64, height=48, codec='png') {
  return execFileSync('ffmpeg', ['-v','error','-filter_threads','1','-filter_complex_threads','1',
    '-f','lavfi','-i',`color=c=${color}:s=${width}x${height}`,'-frames:v','1','-threads','1','-c:v',codec,'-f','image2pipe','pipe:1']);
}
function video(format='mp4') {
  const args = ['-v','error','-filter_threads','1','-filter_complex_threads','1','-f','lavfi','-i','color=c=red:s=64x48:r=10','-t','0.2','-threads','1'];
  if(format==='webm'||format==='matroska') args.push('-c:v','libvpx','-f',format);
  else args.push('-c:v','libx264','-movflags','frag_keyframe+empty_moov','-f',format);
  return execFileSync('ffmpeg', [...args,'pipe:1']);
}
function videoWithAudio(format='mp4',audio='aac') {
  const args=['-v','error','-filter_threads','1','-filter_complex_threads','1',
    '-f','lavfi','-i','color=c=red:s=64x48:r=10','-f','lavfi','-i','anullsrc=r=8000:cl=mono',
    '-t','0.2','-threads','1','-c:v',format==='webm'?'libvpx':'libx264','-c:a',audio];
  if(format==='mp4')args.push('-movflags','frag_keyframe+empty_moov');
  return execFileSync('ffmpeg',[...args,'-f',format,'pipe:1']);
}
async function file(data, mime='image/png', parentId=null) {
  const name=crypto.randomUUID(); const target=path.join(root,name); fs.writeFileSync(target,data,{mode:0o600});
  return db.getRepository(FileEntity).save({name,...storage.placementForPath(target),size:data.length,mimeType:mime,userId:owner.id,parentId,isFolder:false,isDeleted:false});
}
async function request(id, bearer=token, suffix='thumbnail', options={}) {
  return fetch(`${api}/previews/${id}/${suffix}`.replace(/\/$/,''),{headers:bearer?{Authorization:`Bearer ${bearer}`}:{},...options});
}
async function png(response) {
  assert.equal(response.status,200); assert.equal(response.headers.get('content-type'),'image/png');
  assert.equal(response.headers.get('x-content-type-options'),'nosniff'); assert.match(response.headers.get('cache-control'),/no-store/);
  const bytes=Buffer.from(await response.arrayBuffer()); assert.deepEqual(bytes.subarray(0,8),pngSignature); assert.ok(bytes.length<=1048576);
  const meta=JSON.parse(execFileSync('ffprobe',['-v','error','-threads','1','-show_entries','stream=codec_name,width,height','-of','json','-i','pipe:0'],{input:bytes}));
  assert.equal(meta.streams[0].codec_name,'png'); assert.ok(meta.streams[0].width<=640 && meta.streams[0].height<=640);
  return bytes;
}
before(async()=>{
  assert.equal(process.platform,'linux'); assert.equal(process.arch,'x64');
  process.env.STORAGE_PATH=root; fs.mkdirSync(path.join(root,'.tmp'),{recursive:true,mode:0o700});
  db=new DataSource({
    ...configured.options,
    url:process.env.HOMECLOUD_TEST_DATABASE_URL,
    logging:false,
    extra:{
      ...configured.options.extra,
      max:20,
      connectionTimeoutMillis:2000,
    },
  }); await db.initialize();
  const applied=await db.runMigrations(); assert.equal(applied.length,36);
  storage=new StorageService(new ConfigService({STORAGE_PATH:root}));
  owner=await db.getRepository(UserEntity).save({name:'QA Owner',email:'qa-owner@example.test',password:'test-only-hash'});
  other=await db.getRepository(UserEntity).save({name:'QA Other',email:'qa-other@example.test',password:'test-only-hash'});
  jwt=new JwtService({secret:crypto.randomBytes(32).toString('hex')});
  const strategy=new JwtStrategy(db.getRepository(UserEntity),new ConfigService({JWT_SECRET:'test-strategy-key'}));
  const claim=user=>({sub:user.id,email:user.email,sv:String(user.sessionVersion),tokenUse:'access'});
  token=jwt.sign(claim(owner),{expiresIn:'15m'}); foreignToken=jwt.sign(claim(other),{expiresIn:'15m'});
  const sources=new PreviewSources(db.getRepository(FileEntity),storage);
  const admit=sources.recheck.bind(sources);
  sources.recheck=async (...args)=>{
    if(beforeAdmission) await beforeAdmission(...args);
    return admit(...args);
  };
  const media=new PreviewMedia(sources,async(data,signal)=>{renders++;return renderIsolatedPreview(data,signal);});
  const service=new PreviewsService(db.getRepository(FileEntity),storage,media);
  const module=await Test.createTestingModule({controllers:[PreviewsController],providers:[
    {provide:PreviewsService,useValue:service},{provide:JwtService,useValue:jwt},{provide:JwtStrategy,useValue:strategy},JwtGuard,
  ]}).compile();
  app=module.createNestApplication({logger:false}); await app.listen(0,'127.0.0.1'); api=await app.getUrl();
});
after(async()=>{if(app)await app.close();storage?.onModuleDestroy();if(db?.isInitialized)await db.destroy();});

test('unauthenticated и чужой JWT не получают PNG',async()=>{
  const entry=await file(image()); assert.equal((await request(entry.id,null)).status,401); assert.equal((await request(entry.id,foreignToken)).status,404);
});
for(const [codec,mime] of [['png','image/png'],['mjpeg','image/jpeg'],['libwebp','image/webp'],['gif','image/gif']]){
  test(`${mime} через настоящий worker → PNG`,async()=>{await png(await request((await file(image('red',64,48,codec),mime)).id));});
}
for(const format of ['mp4','mov','webm'])test(`${format} статичный кадр и legacy Buffer DTO`,async()=>{
  const entry=await file(video(format),format==='webm'?'video/webm':format==='mov'?'video/quicktime':'video/mp4');
  const output=await png(await request(entry.id)); const response=await request(entry.id,token,'');assert.equal(response.status,200);
  const dto=await response.json();assert.equal(dto.type,'video');assert.equal(dto.mimeType,'image/png');assert.equal(dto.content.type,'Buffer');assert.deepEqual(Buffer.from(dto.content.data),output);
});
test('MP4 с AAC audio даёт статичный видеокадр без аудиопредпросмотра',async()=>{
  await png(await request((await file(videoWithAudio(),'video/mp4')).id));
});
test('WebM с Opus audio даёт статичный видеокадр',async()=>{
  await png(await request((await file(videoWithAudio('webm','libopus'),'video/webm')).id));
});
test('WebM с Vorbis audio даёт статичный видеокадр',async()=>{
  await png(await request((await file(videoWithAudio('webm','libvorbis'),'video/webm')).id));
});
test('cache hit и параллельные запросы не повторяют decoder, отзыв доступа закрывает кеш',async()=>{
  const entry=await file(image()); const before=renders;
  const responses=await Promise.all(Array.from({length:4},()=>request(entry.id))); for(const response of responses)await png(response);
  assert.equal(renders,before+1); await png(await request(entry.id));assert.equal(renders,before+1);
  await db.query('UPDATE files SET "isDeleted"=true WHERE id=$1',[entry.id]);assert.equal((await request(entry.id)).status,404);
  await db.query('UPDATE files SET "isDeleted"=false WHERE id=$1',[entry.id]);await png(await request(entry.id));assert.equal(renders,before+2);
});
test('разрешённая same-size замена создаёт новое поколение/PNG, внешняя подмена отклоняется',async()=>{
  const red=image('red'),blue=image('blue');const entry=await file(red);const before=await png(await request(entry.id));
  const replacement=path.join(root,crypto.randomUUID());fs.writeFileSync(replacement,blue);
  await db.query('UPDATE files SET "storagePath"=$1,"relativeObjectKey"=$2,size=$3 WHERE id=$4',[replacement,path.basename(replacement),blue.length,entry.id]);
  const output=await png(await request(entry.id));assert.notDeepEqual(output,before);
  fs.writeFileSync(replacement,Buffer.alloc(blue.length,65));assert.equal((await request(entry.id)).status,400);
});
test('после деактивации прежний JWT и кеш не дают доступа',async()=>{
  const entry=await file(image());await png(await request(entry.id));await db.query('UPDATE users SET "isActive"=false WHERE id=$1',[owner.id]);
  assert.equal((await request(entry.id)).status,401);await db.query('UPDATE users SET "isActive"=true WHERE id=$1',[owner.id]);
});
test('корзина предка отзывает PNG и после восстановления требует новый кеш',async()=>{
  const [folder]=await db.query('INSERT INTO folders(name,"userId") VALUES($1,$2) RETURNING id',[crypto.randomUUID(),owner.id]);
  await db.getRepository(FileEntity).save({name:'mirror',userId:owner.id,isFolder:true,folderId:folder.id,parentId:null,size:0});
  const entry=await file(image(),'image/png',folder.id);await png(await request(entry.id));
  await db.query('UPDATE folders SET "isDeleted"=true WHERE id=$1',[folder.id]);assert.equal((await request(entry.id)).status,404);
  await db.query('UPDATE folders SET "isDeleted"=false WHERE id=$1',[folder.id]);await png(await request(entry.id));
});
test('secure openat2 блокирует symlink и ancestor escape',async()=>{
  const entry=await file(image());fs.unlinkSync(entry.storagePath);fs.symlinkSync('/etc/passwd',entry.storagePath);assert.equal((await request(entry.id)).status,404);
  const dir=path.join(root,crypto.randomUUID());fs.mkdirSync(dir,{mode:0o700});const target=path.join(dir,'input');fs.writeFileSync(target,image());
  const nested=await db.getRepository(FileEntity).save({name:'nested',...storage.placementForPath(target),size:fs.statSync(target).size,mimeType:'image/png',userId:owner.id});
  fs.renameSync(dir,`${dir}-moved`);fs.symlinkSync('/etc',dir);assert.equal((await request(nested.id)).status,404);
});
test('повреждения, разрешение/вход сверх лимита и неподдерживаемый тип дают безопасный fallback',async()=>{
  const corrupt=await file(Buffer.from('not PNG'));const response=await request(corrupt.id);assert.equal(response.status,400);assert.doesNotMatch(await response.text(),/\/storage|ffmpeg|secret|worker.sock/);
  const large=await file(Buffer.alloc(5242881));assert.equal((await request(large.id)).status,400);
  const huge=await file(image('red',4098,24));assert.equal((await request(huge.id)).status,503);
  const pdf=await file(Buffer.from('%PDF-1.0'),'application/pdf');const dto=await(await request(pdf.id,token,'')).json();assert.equal(dto.type,'unsupported');
});
test('PNG с video MIME и видеоконтейнер с image MIME не доходят до decoder',async()=>{
  const before=renders;
  assert.equal((await request((await file(image(),'video/mp4')).id)).status,400);
  assert.equal((await request((await file(video(),'image/png')).id)).status,400);
  assert.equal(renders,before);
});
test('строгий MIME отклоняет подмену реальных видеоконтейнеров до decoder',async()=>{
  const before=renders;
  for(const [format,mime] of [
    ['matroska','video/webm'],
    ['mp4','video/quicktime'],
    ['mov','video/mp4'],
    ['mp4','video/webm'],
    ['webm','video/mp4'],
  ]){
    const entry=await file(video(format),mime);
    assert.equal((await request(entry.id)).status,400);
  }
  assert.equal(renders,before);
});

test('отмена HTTP клиента не мешает другому запросу и следующему PNG',async()=>{
  const entry=await file(image('red',1920,1080));const controller=new AbortController();
  const cancelled=request(entry.id,token,'thumbnail',{signal:controller.signal}).catch(error=>error);const live=request(entry.id);
  controller.abort();assert.ok((await cancelled) instanceof Error);await png(await live);await png(await request(entry.id));
});


for(const suffix of ['thumbnail','']){
  for(const cached of [false,true]){
    test(`P-H01: отзыв JWT после Guard, route=${suffix || 'preview'}, cache=${cached}`, {
      timeout:20000,
    },async()=>{
      const entry=await file(image());
      const initialRenders=renders;

      if(cached) await png(await request(entry.id));

      const stale=token;

      let notify;
      let release;

      const entered=new Promise(resolve=>{notify=resolve;});
      const hold=new Promise(resolve=>{release=resolve;});

      beforeAdmission=async source=>{
        if(source.fileId===entry.id){
          notify();
          await hold;
        }
      };

      const pending=request(entry.id,stale,suffix,{
        signal:AbortSignal.timeout(15000),
      });

      try{
        await Promise.race([
          entered,
          pending.then(response=>{
            throw new Error(
              `Response before admission barrier: ${response.status}`,
            );
          }),
        ]);

        await db.query(
          'UPDATE users SET "sessionVersion"="sessionVersion"+1 WHERE id=$1',
          [owner.id],
        );

        const [session]=await db.query(
          'SELECT "sessionVersion" FROM users WHERE id=$1',
          [owner.id],
        );

        assert.equal(
          BigInt(session.sessionVersion),
          BigInt(jwt.decode(stale).sv)+1n,
        );

        token=jwt.sign({
          sub:owner.id,
          email:owner.email,
          sv:String(session.sessionVersion),
          tokenUse:'access',
        },{expiresIn:'15m'});

        release();
        beforeAdmission=undefined;

        const denied=await pending;

        assert.equal(denied.status,401);
        assert.equal(
          (denied.headers.get('content-type') || '').includes('image/png'),
          false,
        );

        const body=await denied.text();
        assert.doesNotMatch(body,/"content"|"type":"Buffer"/);

        const repeated=await request(entry.id,stale,suffix);
        assert.equal(repeated.status,401);

        const fresh=await request(entry.id,token,suffix);

        if(suffix==='thumbnail'){
          await png(fresh);
        }else{
          assert.equal(fresh.status,200);
          const dto=await fresh.json();
          assert.equal(dto.type,'image');
          assert.equal(dto.mimeType,'image/png');
          assert.deepEqual(
            Buffer.from(dto.content.data).subarray(0,8),
            pngSignature,
          );
        }

        assert.equal(renders,initialRenders+1);
      }finally{
        beforeAdmission=undefined;
        release();
        await Promise.allSettled([pending]);
      }
    });
  }
}


// M-04: bounded HTTP fan-out and cache hits.
for(const scenario of ['cold-one','warm-one','warm-many']){
  test(`M-04: bounded native HTTP burst ${scenario}`,{
    timeout:30000,
  },async()=>{
    const entries=[];

    const count=scenario==='warm-many'?4:1;

    for(let i=0;i<count;i++){
      entries.push(await file(image()));
    }

    if(scenario!=='cold-one'){
      for(const entry of entries){
        await png(await request(entry.id));
      }
    }

    const initialRenders=renders;
    const ids=new Set(entries.map(entry=>entry.id));

    let entered=0;
    let refused=0;
    let release;

    const hold=new Promise(resolve=>{
      release=resolve;
    });

    beforeAdmission=async source=>{
      if(ids.has(source.fileId)){
        entered++;
        await hold;
      }
    };

    const pending=Array.from({length:40},async(_,index)=>{
      const entry=entries[index%entries.length];

      const response=await request(entry.id,token,'thumbnail',{
        signal:AbortSignal.timeout(15000),
      });

      const status=response.status;
      const bytes=Buffer.from(await response.arrayBuffer());

      if(status===503) refused++;

      return {
        status,
        bytes,
        mime:response.headers.get('content-type'),
      };
    });

    const observed=Promise.allSettled(pending);

    try{
      // При удержании принятых запросов переполнение
      // не должно превращаться в бесконечное ожидание.
      const until=Date.now()+5000;

      while(Date.now()<until &&
            (refused<8 || entered===0)){
        await new Promise(resolve=>setTimeout(resolve,25));
      }

      assert.ok(entered>0,'No HTTP request reached admission');
      assert.ok(refused>=8,'Global media bound not observed');
      assert.ok(entered<=32,'Outstanding request bound exceeded');

      // Чтение списка файлов при конкурентной нагрузке.
      const rows=await db.manager.transaction(async manager=>{
        await manager.query(
          "SET LOCAL statement_timeout='1000ms'",
        );

        return manager.query(
          'SELECT id FROM files WHERE "userId"=$1 AND id=ANY($2::int[]) AND "isDeleted"=false ORDER BY id',
          [owner.id,Array.from(ids)],
        );
      });

      assert.equal(rows.length,entries.length);

      release();

      const results=await observed;

      let accepted=0;
      let busy=0;

      for(const result of results){
        assert.equal(
          result.status,
          'fulfilled',
          result.status==='rejected'
            ?String(result.reason)
            :undefined,
        );

        const {status,bytes,mime}=result.value;

        if(status===200){
          accepted++;
          assert.equal(mime,'image/png');
          assert.deepEqual(bytes.subarray(0,8),pngSignature);
          assert.ok(bytes.length<=1048576);
        }else{
          assert.equal(status,503);
          busy++;
          assert.ok(!(mime||'').includes('image/png'));
        }
      }

      assert.ok(accepted>0);
      assert.ok(accepted<=32);
      assert.ok(busy>=8);
      assert.equal(accepted+busy,40);

      beforeAdmission=undefined;

      // После нагрузки кеш и admission снова доступны.
      for(const entry of entries){
        await png(await request(entry.id));
      }

      assert.equal(
        renders,
        initialRenders+(scenario==='cold-one'?1:0),
      );

      console.log('M04_HTTP_BURST_RESULT',JSON.stringify({
        scenario,
        accepted,
        busy,
        entered,
        renders:renders-initialRenders,
      }));
    }finally{
      beforeAdmission=undefined;
      release();
      await observed;
    }
  });
}


// L-01-R01: authenticated HTTP metadata boundary.
test('L-01-R01: HTTP каталог и поиск передают новое поколение same-size PNG',{
  timeout:30000,
},async()=>{
  const { FilesController } = require('../dist/files/files.controller');
  const { FilesService } = require('../dist/files/files.service');
  const { FolderEntity } = require('../dist/entities/folder.entity');
  const { omitPreviewIdentity } = require('../dist/common/preview-response');
  const { TransformInterceptor } = require('../dist/common/interceptors/transform.interceptor');
  const sharp = require('sharp');

  // PNG без сжатия: разные пиксели, одинаковая длина.
  const makePng = rgb => sharp({
    create:{
      width:64,
      height:48,
      channels:3,
      background:rgb,
    },
  }).png({compressionLevel:0}).toBuffer();

  const first = await makePng({r:255,g:0,b:0});
  const second = await makePng({r:0,g:0,b:255});

  assert.equal(first.length,second.length);
  assert.notDeepEqual(first,second);

  const entry=await file(first);

  const filesService=new FilesService(
    db.getRepository(FileEntity),
    db.getRepository(FolderEntity),
    storage,
    {},
  );

  const module=await Test.createTestingModule({
    controllers:[FilesController],
    providers:[
      {provide:FilesService,useValue:filesService},
      {provide:StorageService,useValue:storage},
      {provide:JwtService,useValue:jwt},
      {provide:JwtStrategy,useValue:app.get(JwtStrategy)},
      JwtGuard,
    ],
  }).compile();

  const metadataApp=module.createNestApplication({logger:false});

  try{
    metadataApp.set('json replacer',omitPreviewIdentity);
    metadataApp.useGlobalInterceptors(new TransformInterceptor());
    metadataApp.setGlobalPrefix('api/v1');

    await metadataApp.listen(0,'127.0.0.1');

    const base=await metadataApp.getUrl();

    const routes=[
      '/files',
      '/files/search?q='+encodeURIComponent(entry.name),
      '/files?search='+encodeURIComponent(entry.name),
    ];

    const read=async(route,bearer=token)=>{
      const response=await fetch(base+'/api/v1'+route,{
        headers:bearer?{Authorization:`Bearer ${bearer}`}:{},
        signal:AbortSignal.timeout(5000),
      });

      assert.equal(response.status,bearer?200:401);

      if(!bearer)return [];

      const body=await response.json();

      assert.equal(body.success,true);

      const rows=Array.isArray(body.data)
        ?body.data:body.data.files;

      assert.ok(Array.isArray(rows));

      const json=JSON.stringify(body);

      for(const field of [
        'contentGeneration',
        'contentSha256',
        'contentSize',
        'previewBinding',
        'previewVisibilityVersion',
      ]){
        assert.ok(!json.includes('"'+field+'"'),field);
      }

      if(route!=='/files'){
        for(const field of [
          'storagePath',
          'storageLocationId',
          'relativeObjectKey',
          'userId',
        ]){
          assert.ok(!json.includes('"'+field+'"'),field);
        }
      }

      return rows;
    };

    const readEntry=async route=>{
      const rows=await read(route);
      const result=rows.find(row=>row.id===entry.id);

      assert.ok(result);

      return {
        id:result.id,
        name:result.name,
        size:result.size,
        mimeType:result.mimeType,
        updatedAt:result.updatedAt,
        previewVersion:result.previewVersion,
      };
    };

    // Legacy null перед первым admission.
    const legacy=await Promise.all(routes.map(readEntry));

    for(const result of legacy){
      assert.equal(result.previewVersion,null);
    }

    const oldPng=await png(await request(entry.id));

    const before=await Promise.all(routes.map(readEntry));

    const [oldRow]=await db.query(
      'SELECT "contentGeneration" FROM files WHERE id=$1',
      [entry.id],
    );

    assert.match(oldRow.contentGeneration,/^[0-9a-f-]{36}$/i);

    for(const result of before){
      assert.equal(
        result.previewVersion,
        oldRow.contentGeneration,
      );
    }

    // Штатный trigger меняет поколение при замене объекта.
    // updatedAt, размер, имя, ID и MIME не меняем.
    const replacement=path.join(root,crypto.randomUUID());

    fs.writeFileSync(replacement,second,{mode:0o600});

    await db.query(
      'UPDATE files SET "storagePath"=$1,"relativeObjectKey"=$2 WHERE id=$3',
      [replacement,path.basename(replacement),entry.id],
    );

    const [newRow]=await db.query(
      'SELECT "contentGeneration" FROM files WHERE id=$1',
      [entry.id],
    );

    assert.match(newRow.contentGeneration,/^[0-9a-f-]{36}$/i);

    assert.notEqual(
      newRow.contentGeneration,
      oldRow.contentGeneration,
    );

    const after=await Promise.all(routes.map(readEntry));

    for(let i=0;i<routes.length;i++){
      assert.deepEqual(after[i],{
        ...before[i],
        previewVersion:newRow.contentGeneration,
      });

      const foreign=await read(routes[i],foreignToken);

      assert.ok(!foreign.some(row=>row.id===entry.id));

      await read(routes[i],null);
    }

    const newPng=await png(await request(entry.id));

    assert.notDeepEqual(newPng,oldPng);

    console.log('L01_R01_NATIVE_HTTP_CONTRACT_PASS');
  }finally{
    await metadataApp.close();
  }
});
