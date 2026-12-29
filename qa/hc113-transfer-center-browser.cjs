const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),os=require('node:os'),assert=require('node:assert/strict');
const {chromium,webkit}=require(process.env.HC_PLAYWRIGHT_MODULE || 'playwright-core');
const engine=process.env.HC_BROWSER_ENGINE || 'chromium';
const root=path.resolve(__dirname,'../frontend/dist');
const evidence=process.env.HC_QA_DIR || os.tmpdir();
const mime={'.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.webp':'image/webp','.png':'image/png','.woff2':'font/woff2','.json':'application/json','.webmanifest':'application/manifest+json'};
const server=http.createServer((req,res)=>{let p=path.join(root,decodeURIComponent(new URL(req.url,'http://127.0.0.1').pathname));if(!p.startsWith(root+'/')||!fs.existsSync(p)||!fs.statSync(p).isFile())p=path.join(root,'index.html');res.writeHead(200,{'Content-Type':mime[path.extname(p)]||'application/octet-stream'});fs.createReadStream(p).pipe(res)});

const capturePath='/external-libraries/11111111-1111-4111-8111-111111111111/folders/'+'a'.repeat(64)+'/nfs-append/capture';
const capture={operationId:'22222222-2222-4222-8222-222222222222',name:'Большой-контрольный-файл-NAS-для-продолжения.bin',size:String(2*1024**3),confirmedBytes:String(1024**3),state:'uploading',active:false,revision:'8'};
const stamp='2026-12-27T00:00:00Z', files=Array.from({length:14},(_,i)=>({id:i+1,name:'Документ '+(i+1)+'.txt',parentId:null,size:'159744',mimeType:'text/plain',updatedAt:stamp,createdAt:stamp,isDeleted:false,isFolder:false,isStarred:false}));
const activity=files.map(f=>({...f,id:String(f.id),fileId:f.id,folderId:null,occurredAt:stamp}));const favorites=files.map(f=>({...f,key:'f-'+f.id,source:'owner',kind:'file',fileId:f.id}));
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
const browser=await (engine==='webkit'?webkit.launch({headless:true}):chromium.launch({...(process.env.HC_CHROMIUM ? {executablePath:process.env.HC_CHROMIUM} : {}),headless:true,args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost','--no-proxy-server']}));
try{for(const width of [1360,740,390,320]){
 const ctx=await browser.newContext({viewport:{width,height:844},colorScheme:'dark',locale:'ru-RU',hasTouch:width<500,isMobile:width<500,deviceScaleFactor:1,serviceWorkers:'block',reducedMotion:'reduce'});const p=await ctx.newPage();p.setDefaultTimeout(7500);let discoverFixture=false, refreshCalls=0, expireNasRead=false, nasWrites=0, nasUnauthorized=0;
 const failures=[];p.on('pageerror',e=>failures.push(e.message));
 await p.addInitScript(()=>sessionStorage.setItem('homecloud.refreshToken','local-fixture'));
 await p.route('**/*',async r=>{const u=new URL(r.request().url());if(u.origin!==origin)return r.abort();if(!u.pathname.startsWith('/api/v1/'))return r.continue();const q=u.pathname.split('/api/v1')[1];let data=[];
 if(q===capturePath.replace('/nfs-append/capture','/upload')){nasWrites++;return r.fulfill({status:400,json:{message:'Unexpected write'}})}
 if(q.startsWith(capturePath)){
   if(r.request().method()!=='GET'){nasWrites++;return r.fulfill({status:400,json:{message:'Unexpected write'}})}
   if(expireNasRead&&q===capturePath+'/'+capture.operationId){expireNasRead=false;nasUnauthorized++;return r.fulfill({status:401,json:{message:'Expired'}})}
   data=q===capturePath?[capture]:capture;
 }else if(q==='/auth/refresh'){refreshCalls++;data={accessToken:'fixture-access',refreshToken:'local-fixture'}}else if(q==='/users/me')data={id:1,name:'Макет',role:'ADMIN',email:'demo@example.test',storageQuota:'1073741824',storageUsed:'159744',isActive:true};else if(q==='/files')data=files;else if(q==='/files/folders')data=[];else if(q.endsWith('/storage-info'))data={storageQuota:'1073741824',storageUsed:'159744',fileCount:files.length,folderCount:0};
 else if(q==='/favorites')data=favorites;else if(q.startsWith('/activity/'))data={items:activity,hasMore:true};else if(q==='/uploads/sessions'&&discoverFixture)data=[{uploadId:'fixture-accepted',filename:'Большой-контрольный-файл-для-продолжения.bin',totalSize:2048,chunkSize:1024,totalChunks:2,uploadedSize:2048,parentId:null,status:'uploading',expiresAt:'2030-01-01T00:00:00Z'},{uploadId:'fixture-partial',filename:'Вторая-проверка.bin',totalSize:4096,chunkSize:1024,totalChunks:4,uploadedSize:1024,parentId:null,status:'uploading',expiresAt:'2030-01-01T00:00:00Z'}];else if(q==='/uploads/limits')data={effectiveMaxFileBytes:10000000,maxChunkBytes:1048576,maxChunks:1000,storageMode:'legacy',ownerAdmissionReplay:true};
 return r.fulfill({json:{success:true,data}})});
 await p.goto(origin+'/files');const checkbox=p.getByRole('checkbox',{name:'Выбрать Документ 1.txt',exact:true});await checkbox.waitFor();await checkbox.click();
 const selectAll=p.getByRole('button',{name:'Выбрать всё',exact:true});await selectAll.waitFor();assert(await selectAll.locator('svg.lucide-check-check').count()===1);
 const snapshot=await p.evaluate(()=>{window.__currentWorkspace=document.querySelector('.workspace').firstElementChild;return {url:location.href}});
 const opener=p.getByRole('button',{name:'Передачи',exact:true});assert.equal(await opener.count(),1);
 const op=await opener.boundingBox(); const minTouch=width<360?40:44; assert(op.width>=minTouch&&op.height>=minTouch,JSON.stringify(op));assert(await opener.evaluate(e=>{const r=e.getBoundingClientRect();return e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))}));
 await opener.click(); const d=p.getByRole('dialog',{name:'Центр передач',exact:true}); await d.waitFor();
 assert(await p.evaluate(()=>window.__currentWorkspace.isConnected));
 assert.equal(p.url(),snapshot.url);assert(await p.evaluate(()=>document.querySelector('.app-frame').inert));
 const rect=await d.evaluate(e=>({w:e.getBoundingClientRect().width,client:e.clientWidth,scroll:e.scrollWidth,left:e.getBoundingClientRect().left,right:e.getBoundingClientRect().right,doc:document.documentElement.scrollWidth}));
 assert(rect.left>=-1&&rect.right<=width+1&&rect.scroll<=rect.client+1&&rect.doc<=width+1,JSON.stringify(rect));
 await d.getByText('Нет текущих передач').waitFor();
 assert.equal(await d.getByRole('button',{name:/Завершены/}).count(),0);
 await p.screenshot({path:path.join(evidence,'hc114-transfers-'+engine+'-'+width+'.png')});
 await d.getByRole('button',{name:'Закрыть окно'}).click();await d.waitFor({state:'hidden'});
 assert(await checkbox.isChecked());assert(await p.evaluate(()=>!document.querySelector('.app-frame').inert));assert.equal(p.url(),snapshot.url);
 assert(await opener.evaluate(e=>e===document.activeElement));
 discoverFixture=true; await p.evaluate(c=>localStorage.setItem('homecloud.nfsCapture.target:1:'+c,'1'),capturePath); await p.reload(); await p.getByRole('button',{name:'Передачи',exact:true}).waitFor(); await p.waitForFunction(()=>document.querySelector('.transfer-badge')?.textContent==='3');
 await p.getByRole('button',{name:'Передачи',exact:true}).click();
 const restored=p.getByRole('dialog',{name:'Центр передач',exact:true});await restored.getByRole('button',{name:/Завершить сохранение/}).waitFor();
 assert.equal(await restored.getByRole('progressbar',{name:/Сохранение:/}).count(),0);
 assert(await restored.getByLabel(/Исходный файл: Вторая-проверка.bin/).count()===1);
 const nas=restored.getByRole('region',{name:'Загрузки NAS'}), row=nas.locator('.transfer-nas-row');
 await row.getByText(capture.name,{exact:true}).waitFor();
 assert(await row.getByText('1 ГБ / 2 ГБ подтверждено на NAS',{exact:true}).isVisible());
 assert.equal(await restored.getByText('Нет текущих передач').count(),0);
 assert.equal(await restored.getByRole('button',{name:/Завершены/}).count(),0);
 await row.scrollIntoViewIfNeeded();
 const dimensions=await row.evaluate(e=>{const box=x=>{const r=x.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width}};return {row:box(e),icon:box(e.querySelector('svg')),text:box(e.querySelector('.transfer-nas-details')),action:box(e.querySelector('button')),scroll:e.scrollWidth,client:e.clientWidth}});
 assert(dimensions.text.width>100&&dimensions.text.width>dimensions.icon.width*3&&dimensions.text.left>=dimensions.icon.right&&dimensions.text.right<=dimensions.row.right&&dimensions.action.bottom<=dimensions.row.bottom&&dimensions.action.top>=dimensions.text.bottom&&dimensions.scroll<=dimensions.client+1,JSON.stringify(dimensions));
 await p.screenshot({path:path.join(evidence,'hc114-transfers-nas-'+engine+'-'+width+'.png')});
 await row.getByRole('button',{name:'Открыть загрузки'}).click();await nas.getByText(capture.name,{exact:true}).waitFor();
 await nas.getByRole('button',{name:new RegExp(capture.name.replace('.','\\.'))}).click();
 await nas.getByText('Подтверждено на NAS',{exact:true}).waitFor();
 await nas.getByRole('button',{name:'Проверить состояние'}).waitFor();
 const before=refreshCalls;expireNasRead=true;
 await nas.getByRole('button',{name:'Проверить состояние'}).click();
 await p.waitForFunction(()=>!Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Проверить состояние')?.disabled);
 assert(nasUnauthorized===1 && refreshCalls===before+1 && nasWrites===0,JSON.stringify({nasUnauthorized,refreshCalls,before,nasWrites}));
 assert.equal(await nas.getByRole('alert').count(),0);
 await nas.getByRole('button',{name:'Назад к передачам NAS'}).click();
 await row.getByText(capture.name,{exact:true}).waitFor();
 assert.equal(await p.locator('.transfer-badge').textContent(),'3');
 assert.deepEqual(failures,[]);
 const fit=await restored.evaluate(e=>({scroll:e.scrollWidth,client:e.clientWidth,doc:document.documentElement.scrollWidth}));
 assert(fit.scroll<=fit.client+1&&fit.doc<=width+1,JSON.stringify(fit));
 await p.screenshot({path:path.join(evidence,'hc114-transfers-live-'+engine+'-'+width+'.png')});

 console.log('PASS',engine,width,'header, durable NAS badge/list geometry, safe GET refresh, zero NAS writes, focus/route preserved');await ctx.close()
 }
}finally{await browser.close();server.close()}})().catch(e=>{console.error(e);server.close();process.exitCode=1});
