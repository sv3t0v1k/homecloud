const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),os=require('node:os'),assert=require('node:assert/strict');
const {chromium}=require(process.env.HC_PLAYWRIGHT_MODULE || 'playwright-core');
const root=path.resolve(__dirname,'../frontend/dist');
const evidence=process.env.HC_QA_DIR || os.tmpdir();
const mime={'.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.webp':'image/webp','.png':'image/png','.woff2':'font/woff2','.json':'application/json','.webmanifest':'application/manifest+json'};
const server=http.createServer((req,res)=>{let p=path.join(root,decodeURIComponent(new URL(req.url,'http://127.0.0.1').pathname));if(!p.startsWith(root+'/')||!fs.existsSync(p)||!fs.statSync(p).isFile())p=path.join(root,'index.html');res.writeHead(200,{'Content-Type':mime[path.extname(p)]||'application/octet-stream'});fs.createReadStream(p).pipe(res)});

const stamp='2026-12-27T00:00:00Z', files=Array.from({length:14},(_,i)=>({id:i+1,name:'Документ '+(i+1)+'.txt',parentId:null,size:'159744',mimeType:'text/plain',updatedAt:stamp,createdAt:stamp,isDeleted:false,isFolder:false,isStarred:false}));
const activity=files.map(f=>({...f,id:String(f.id),fileId:f.id,folderId:null,occurredAt:stamp}));const favorites=files.map(f=>({...f,key:'f-'+f.id,source:'owner',kind:'file',fileId:f.id}));
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({...(process.env.HC_CHROMIUM ? {executablePath:process.env.HC_CHROMIUM} : {}),headless:true,args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost','--no-proxy-server']});
try{for(const width of [1360,620,390,320]){
 const ctx=await browser.newContext({viewport:{width,height:844},colorScheme:'dark',locale:'ru-RU',hasTouch:width<500,isMobile:width<500,deviceScaleFactor:1,serviceWorkers:'block',reducedMotion:'reduce'});const p=await ctx.newPage();p.setDefaultTimeout(7500);let discoverFixture=false;
 await p.addInitScript(()=>sessionStorage.setItem('homecloud.refreshToken','local-fixture'));
 await p.route('**/*',async r=>{const u=new URL(r.request().url());if(u.origin!==origin)return r.abort();if(!u.pathname.startsWith('/api/v1/'))return r.continue();const q=u.pathname.split('/api/v1')[1];let data=[];
 if(q==='/auth/refresh')data={accessToken:'fixture-access',refreshToken:'local-fixture'};else if(q==='/users/me')data={id:1,name:'Макет',role:'ADMIN',email:'demo@example.test',storageQuota:'1073741824',storageUsed:'159744',isActive:true};else if(q==='/files')data=files;else if(q==='/files/folders')data=[];else if(q.endsWith('/storage-info'))data={storageQuota:'1073741824',storageUsed:'159744',fileCount:files.length,folderCount:0};
 else if(q==='/favorites')data=favorites;else if(q.startsWith('/activity/'))data={items:activity,hasMore:true};else if(q==='/uploads/sessions'&&discoverFixture)data=[{uploadId:'fixture-accepted',filename:'Большой-контрольный-файл-для-продолжения.bin',totalSize:2048,chunkSize:1024,totalChunks:2,uploadedSize:2048,parentId:null,status:'uploading',expiresAt:'2030-01-01T00:00:00Z'},{uploadId:'fixture-partial',filename:'Вторая-проверка.bin',totalSize:4096,chunkSize:1024,totalChunks:4,uploadedSize:1024,parentId:null,status:'uploading',expiresAt:'2030-01-01T00:00:00Z'}];else if(q==='/uploads/limits')data={effectiveMaxFileBytes:10000000,maxChunkBytes:1048576,maxChunks:1000,storageMode:'legacy',ownerAdmissionReplay:true};
 return r.fulfill({json:{success:true,data}})});
 await p.goto(origin+'/files');const checkbox=p.getByRole('checkbox',{name:'Выбрать Документ 1.txt',exact:true});await checkbox.waitFor();await checkbox.click();
 const selectAll=p.getByRole('button',{name:'Выбрать всё',exact:true});await selectAll.waitFor();assert(await selectAll.locator('svg.lucide-check-check').count()===1);
 const snapshot=await p.evaluate(()=>{window.__currentWorkspace=document.querySelector('.workspace').firstElementChild;return {url:location.href}});
 const opener=p.getByRole('button',{name:'Передачи',exact:true});assert.equal(await opener.count(),1);
 const op=await opener.boundingBox(); assert(op.width>=44&&op.height>=44,JSON.stringify(op));
 await opener.click(); const d=p.getByRole('dialog',{name:'Центр передач',exact:true}); await d.waitFor();
 assert(await p.evaluate(()=>window.__currentWorkspace.isConnected));
 assert.equal(p.url(),snapshot.url);assert(await p.evaluate(()=>document.querySelector('.app-frame').inert));
 const rect=await d.evaluate(e=>({w:e.getBoundingClientRect().width,client:e.clientWidth,scroll:e.scrollWidth,left:e.getBoundingClientRect().left,right:e.getBoundingClientRect().right,doc:document.documentElement.scrollWidth}));
 assert(rect.left>=-1&&rect.right<=width+1&&rect.scroll<=rect.client+1&&rect.doc<=width+1,JSON.stringify(rect));
 await d.getByText('Нет текущих передач').waitFor();
 await d.getByRole('button',{name:/Требуют действия/}).click(); await d.getByText('Нет передач, требующих действия').waitFor();
 await d.getByRole('button',{name:/Завершены/}).click(); await d.getByText('Нет завершённых передач').waitFor();
 await p.screenshot({path:path.join(evidence,'hc113-transfers-'+width+'.png')});
 await d.getByRole('button',{name:'Закрыть окно'}).click();await d.waitFor({state:'hidden'});
 assert(await checkbox.isChecked());assert(await p.evaluate(()=>!document.querySelector('.app-frame').inert));assert.equal(p.url(),snapshot.url);
 assert(await opener.evaluate(e=>e===document.activeElement));
 discoverFixture=true; await p.reload(); await p.getByRole('button',{name:'Передачи',exact:true}).waitFor(); await p.waitForFunction(()=>document.querySelector('.transfer-badge')?.textContent==='2');
 await p.getByRole('button',{name:'Передачи',exact:true}).click();
 const restored=p.getByRole('dialog',{name:'Центр передач',exact:true});await restored.getByRole('button',{name:/Завершить сохранение/}).waitFor();
 assert.equal(await restored.getByRole('progressbar',{name:/Сохранение:/}).count(),0);
 assert(await restored.getByLabel(/Исходный файл: Вторая-проверка.bin/).count()===1);
 const fit=await restored.evaluate(e=>({scroll:e.scrollWidth,client:e.clientWidth,doc:document.documentElement.scrollWidth}));
 assert(fit.scroll<=fit.client+1&&fit.doc<=width+1,JSON.stringify(fit));
 await p.screenshot({path:path.join(evidence,'hc113-transfers-live-'+width+'.png')});

 console.log('PASS',width,'sole safe tappable launcher, modal layout/reduced motion, route selection and focus preserved');await ctx.close()
 }
}finally{await browser.close();server.close()}})().catch(e=>{console.error(e);server.close();process.exitCode=1});
