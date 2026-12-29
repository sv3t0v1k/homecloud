'use strict';
// Built frontend + isolated fixtures, actual browser file slices/SHA and
// lost acknowledgement. This is complementary to the real HTTP/PG/NFS lab.
// npm --prefix frontend run build
// HOMECLOUD_PLAYWRIGHT_MODULE=/path/to/playwright node scripts/tests/nfs-capture-browser.cjs
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {chromium}=require(process.env.HOMECLOUD_PLAYWRIGHT_MODULE||'playwright');
const dist=path.resolve(__dirname,'../../frontend/dist'),origin='https://nas-capture.test';
const lib='11111111-1111-4111-8111-111111111111',folder='a'.repeat(64),id='22222222-2222-4222-8222-222222222222';
const base='/external-libraries/'+lib+'/folders/'+folder,capture=base+'/nfs-append/capture';
const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.woff2':'font/woff2','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.json':'application/json','.webmanifest':'application/manifest+json'};
const bytes=Buffer.from('0123456789abcdef!'),sha=data=>crypto.createHash('sha256').update(data).digest('hex');
async function fileHash(file){const h=crypto.createHash('sha256');for await(const part of fs.createReadStream(file))h.update(part);return h.digest('hex')}
async function fixture(browser,dir,width,touch,large){
 const offset=large?1024**3:8*1024**2,size=offset+bytes.length,file=path.join(dir,large?'big.bin':'small.bin');
 const fd=fs.openSync(file,'wx');try{fs.ftruncateSync(fd,size);fs.writeSync(fd,bytes,0,bytes.length,offset)}finally{fs.closeSync(fd)}
 const expected=await fileHash(file),name=path.basename(file);
 const ctx=await browser.newContext({viewport:{width,height:844},hasTouch:touch,isMobile:touch,deviceScaleFactor:1,serviceWorkers:'block',reducedMotion:'reduce'}),p=await ctx.newPage();p.setDefaultTimeout(60000);
 const errors=[];p.on('pageerror',e=>errors.push(e.message));const failure=[];let receipts=0,chunks=0,publishes=0,advances=0,readonly=false;
 let row={operationId:id,name,size:String(size),confirmedBytes:String(offset),revision:'8',state:'uploading',active:false};
 await ctx.addInitScript(()=>sessionStorage.setItem('homecloud.refreshToken','fixture-refresh'));
 await ctx.route('**/*',async r=>{
  const u=new URL(r.request().url());if(u.origin!==origin)return r.abort();
  if(!u.pathname.startsWith('/api/v1/')){const candidate=path.resolve(dist,'.'+decodeURIComponent(u.pathname));const f=candidate.startsWith(dist+path.sep)&&fs.existsSync(candidate)&&fs.statSync(candidate).isFile()?candidate:path.join(dist,'index.html');return r.fulfill({body:fs.readFileSync(f),contentType:types[path.extname(f)]||'application/octet-stream'})}
  const q=u.pathname.slice('/api/v1'.length),method=r.request().method(),headers=r.request().headers();let data=[];
  try{
   if(q==='/auth/refresh')data={accessToken:'fixture-access',refreshToken:'fixture-refresh'};
   else if(q==='/users/me')data={id:21,name:'Макет',role:'USER',email:'qa@example.test',storageQuota:'10',storageUsed:'10'};
   else if(q==='/external-libraries')data=[{id:lib,name:'Сетевой архив',available:true,readOnly:true,appendOnly:true}];
   else if(q==='/external-libraries/'+lib+'/entries')data={readOnly:true,canAppend:!readonly,canResumeAppend:!readonly,canUpload:false,canPublish:false,openRoot:folder,folderName:'Incoming',entries:[],nextOffset:null};
   else if(q===capture&&method==='GET')data=row.state==='done'?[]:[row];
   else if(q===capture+'/'+id&&method==='GET')data=row;
   else if(q===capture&&method==='POST'){
    assert.deepEqual(r.request().postDataJSON(),{operationId:id,finalName:name,size:String(size),sha256:expected});
    assert(!readonly);receipts++;data=row;
   }else if(q===base+'/upload'){
    assert(!readonly);assert.equal(headers['x-homecloud-nfs-append-protocol'],'append-resumable-v1');
    assert.equal(headers['x-homecloud-nfs-append-operation'],id);assert.equal(headers['x-homecloud-nfs-append-revision'],row.revision);
    if(headers['x-homecloud-nfs-append-action']==='capture-chunk'){
     assert.equal(headers['x-homecloud-nfs-append-offset'],String(offset));
     assert.equal(headers['x-homecloud-nfs-append-part-sha256'],sha(bytes));
     assert.deepEqual(r.request().postDataBuffer(),bytes);chunks++;
     if(chunks===1){row={...row,confirmedBytes:String(size),retryOffset:String(offset),revision:'9'};return r.abort('connectionreset')}
     assert.equal(chunks,2);const {retryOffset,...next}=row;row={...next,state:'verifying',revision:'10'};data=row;
    }else if(headers['x-homecloud-nfs-append-action']==='capture-advance'){
     advances++;assert.equal(row.confirmedBytes,String(size));
     if(row.state==='verifying')row={...row,state:'prepared',revision:'11'};
     else {assert.equal(row.state,'prepared');publishes++;row={...row,state:'done',revision:'12',indexed:true}}data=row;
    }else throw Error('unexpected write action');
   }else if(q.endsWith('/storage-info'))data={storageQuota:'10',storageUsed:'10',fileCount:1,folderCount:0};
   return r.fulfill({json:{success:true,data}})
  }catch(e){failure.push(String(e));return r.abort()}
 });
 const open=async()=>{await p.getByRole('button',{name:'Добавить',exact:true}).click();await p.getByRole('menuitem',{name:'Загрузить файл',exact:true}).click();const dialog=p.getByRole('dialog',{name:'Добавить файл в папку'});await dialog.waitFor();return dialog};
 const fit=async dialog=>{const box=await dialog.boundingBox(); assert(box&&box.x>=-1&&box.x+box.width<=width+1);assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))};
 try{
  await p.goto(origin+'/files/libraries/'+lib+'?folder='+folder);let dialog=await open();
  await dialog.getByRole('button',{name:new RegExp(name.replace('.','\\.'))}).click();await fit(dialog);
  const input=dialog.getByLabel('Файл для загрузки');await input.setInputFiles({name:'wrong.bin',mimeType:'application/octet-stream',buffer:Buffer.from('bad')});
  await dialog.getByText('Выберите тот же исходный файл.').waitFor();
  assert.equal(receipts,0);assert.equal(Number(await dialog.getByRole('progressbar',{name:'Подтверждено на NAS'}).getAttribute('value')),offset);
  await input.setInputFiles(file);await dialog.getByRole('button',{name:'Продолжить загрузку'}).click();
  await dialog.getByText(/Результат не подтверждён/).waitFor({timeout:180000});
  assert.equal(chunks,1);assert.equal(publishes,0);assert.equal(receipts,1);
  await dialog.getByRole('button',{name:'Закрыть',exact:true}).click();
  await p.getByRole('button',{name:'Передачи',exact:true}).click();const center=p.getByRole('dialog',{name:'Центр передач'});
  await center.getByRole('region',{name:'Загрузки NAS'}).getByText(name,{exact:true}).waitFor();await fit(center);
  await p.reload();dialog=await open();
  await dialog.getByText('Подтверждено на NAS',{exact:true}).waitFor();
  assert.equal(Number(await dialog.getByRole('progressbar',{name:'Подтверждено на NAS'}).getAttribute('value')),size);
  assert.equal(await dialog.getByRole('button',{name:'Продолжить загрузку'}).isEnabled(),false);
  await dialog.getByLabel('Файл для загрузки').setInputFiles(file);
  await dialog.getByRole('button',{name:'Продолжить загрузку'}).click();
  await dialog.getByText('Файл добавлен.',{exact:true}).waitFor({timeout:180000});
  assert.equal(receipts,2);assert.equal(chunks,2);assert.equal(advances,2);assert.equal(publishes,1);
  assert.equal(await dialog.getByRole('progressbar',{name:'Подтверждено на NAS'}).count(),0);
  await fit(dialog);await dialog.getByRole('button',{name:'Закрыть',exact:true}).click();
  readonly=true;await p.reload();await p.getByText('NFS · Только чтение',{exact:true}).waitFor();
  assert.equal(await p.getByRole('button',{name:'Добавить',exact:true}).count(),0);
  assert.deepEqual(failure,[]);assert.deepEqual(errors,[]);
  console.log('PASS',width,touch?'touch':'mouse',size,'actual file SHA, exact lost ACK recurrence, one publication, reselect, center, read-only');
 }finally{await ctx.close();fs.unlinkSync(file)}
}
(async()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hc-capture-browser-'));const browser=await chromium.launch({...(process.env.HOMECLOUD_CHROMIUM_BINARY?{executablePath:process.env.HOMECLOUD_CHROMIUM_BINARY}:{}),headless:true,args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND','--no-proxy-server']});try{
 for(const [w,t,l] of [[1360,false,true],[620,false,false],[390,true,false],[320,true,false]])await fixture(browser,dir,w,t,l);
}finally{await browser.close();fs.rmdirSync(dir)}})().catch(e=>{console.error(e.stack);process.exitCode=1});
