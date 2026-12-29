const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),os=require('node:os'),assert=require('node:assert/strict');
const {chromium,webkit}=require(process.env.HC_PLAYWRIGHT_MODULE||'playwright-core');
const root=path.resolve(__dirname,'../frontend/dist'),evidence=process.env.HC_QA_DIR||os.tmpdir(),engine=process.env.HC_BROWSER_ENGINE||'chromium';
const MIME={'.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml','.webp':'image/webp','.png':'image/png','.woff2':'font/woff2','.json':'application/json','.webmanifest':'application/manifest+json'};
const server=http.createServer((req,res)=>{let p=path.join(root,decodeURIComponent(new URL(req.url,'http://127.0.0.1').pathname));if(!p.startsWith(root+'/')||!fs.existsSync(p)||!fs.statSync(p).isFile())p=path.join(root,'index.html');res.writeHead(200,{'Content-Type':MIME[path.extname(p)]||'application/octet-stream'});fs.createReadStream(p).pipe(res)});
const stamp='2026-12-29T00:00:00Z';
const file={id:1,name:'Контрольный.txt',parentId:null,size:'1024',mimeType:'text/plain',updatedAt:stamp,isDeleted:false,isFolder:false,isStarred:false};
const trash=(id,size,parent)=>({...file,id,name:'Смета.pdf',size,mimeType:'application/pdf',isDeleted:true,deletedAt:stamp,originalParentPath:[parent,'Проект с длинным названием'],trashGeneration:'trash-'+id});
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
const browser=await (engine==='webkit'?webkit.launch({headless:true}):chromium.launch({headless:true,...(process.env.HC_CHROMIUM?{executablePath:process.env.HC_CHROMIUM}:{})}));
try{for(const width of [1360,740,390,320]){
 const ctx=await browser.newContext({viewport:{width,height:844},locale:'ru-RU',colorScheme:'dark',hasTouch:width<500,isMobile:width<500,deviceScaleFactor:1,serviceWorkers:'block',reducedMotion:'reduce'}),p=await ctx.newPage();
 let deleted=[trash(21,'1048576','Объект А'),trash(22,'2097152','Объект Б')],restored=null,calls=[],stale=true;
 await p.addInitScript(()=>sessionStorage.setItem('homecloud.refreshToken','local-fixture'));
 await p.route('**/*',async r=>{const u=new URL(r.request().url());if(u.origin!==origin)return r.abort();if(!u.pathname.startsWith('/api/v1/'))return r.continue();const q=u.pathname.split('/api/v1')[1];let data=[];
 if(q==='/auth/refresh')data={accessToken:'fixture-access',refreshToken:'local-fixture'};
 else if(q==='/users/me')data={id:1,name:'Макет',role:'USER',email:'demo@example.test',storageQuota:'1073741824',storageUsed:'159744',isActive:true};
 else if(q==='/files')data=u.searchParams.get('parentId')==='7'?(restored?[restored]:[]):[file];
 else if(q==='/files/folders')data=[];
 else if(q==='/files/folders/7')data={id:7,name:'Документы',parentId:null,isDeleted:false,updatedAt:stamp};
 else if(q==='/files/trash')data={files:deleted,folders:[],snapshotToken:'snapshot-fixture'};
 else if(q==='/files/21/permanent'){calls.push({q,token:u.searchParams.get('trashGeneration'),method:r.request().method()});if(stale){stale=false;deleted[0]={...deleted[0],trashGeneration:'trash-21-new'};return r.fulfill({status:409,json:{message:'stale trash'}})}throw Error('unexpected repeat')}
 else if(q==='/files/22/restore'){calls.push({q,method:r.request().method()});deleted=deleted.filter(x=>x.id!==22);restored={...file,id:22,name:'Смета (2).pdf',parentId:7};data={message:'restored',name:restored.name,parentId:7,parentPath:['Документы']}}
 else if(q.endsWith('/storage-info'))data={storageQuota:'1073741824',storageUsed:'159744',fileCount:1,folderCount:1};
 return r.fulfill({json:{success:true,data}})});
 await p.goto(origin+'/files');await p.getByRole('checkbox',{name:'Выбрать Контрольный.txt'}).waitFor();
 await p.getByRole('button',{name:'Открыть корзину'}).click();const d=p.getByRole('dialog',{name:'Корзина',exact:true});const rows=d.locator('.trash-card');await rows.first().waitFor();
 assert.equal(await rows.count(),2);assert((await rows.nth(0).innerText()).includes('Объект А'));assert((await rows.nth(0).innerText()).includes('1 МБ'));assert((await rows.nth(1).innerText()).includes('Объект Б'));assert((await rows.nth(1).innerText()).includes('2 МБ'));
 const geom=await rows.evaluateAll(rr=>rr.map(e=>{const r=e.getBoundingClientRect(),a=e.querySelector('.trash-actions').getBoundingClientRect(),t=e.querySelector('.item-name').getBoundingClientRect(),meta=e.querySelector('.trash-original-path').getBoundingClientRect();return {w:r.width,text:t.width,meta:meta.width,inside:a.right<=r.right+1&&t.right<=a.left+1&&meta.right<=r.right+1}}));
 assert(geom.every(x=>x.text>=62&&x.inside&&(width>430||x.meta>=160)),JSON.stringify(geom));assert(await d.evaluate(x=>x.scrollWidth<=x.clientWidth+1&&document.documentElement.scrollWidth<=innerWidth+1));
 await p.screenshot({path:path.join(evidence,'hc114-trash-'+engine+'-'+width+'.png')});
 await rows.nth(0).getByRole('button',{name:'Удалить Смета.pdf навсегда'}).click();const confirm=p.getByRole('dialog',{name:'Удалить «Смета.pdf» навсегда?'});await confirm.waitFor();assert((await confirm.innerText()).includes('Объект А'));assert((await confirm.innerText()).includes('1 МБ'));assert(!(await confirm.innerText()).includes('Объект Б'));
 await p.screenshot({path:path.join(evidence,'hc114-trash-confirm-'+engine+'-'+width+'.png')});
 await confirm.getByRole('button',{name:'Удалить навсегда',exact:true}).click();
 await d.getByText('Корзина изменилась.',{exact:false}).waitFor();await rows.first().waitFor();assert.deepEqual(calls,[{q:'/files/21/permanent',token:'trash-21',method:'DELETE'}]);
 await rows.nth(1).getByRole('button',{name:'Восстановить Смета.pdf'}).click();await d.getByText('Мои файлы / Документы / Смета (2).pdf',{exact:true}).waitFor();await p.screenshot({path:path.join(evidence,'hc114-trash-restored-'+engine+'-'+width+'.png')});
 await d.getByRole('button',{name:'Перейти к файлу'}).click();await p.waitForURL(/\/files\/folders\/7$/);await p.locator('[data-object-key="file:22"].is-located').waitFor();
 assert.deepEqual(calls,[{q:'/files/21/permanent',token:'trash-21',method:'DELETE'},{q:'/files/22/restore',method:'POST'}]);console.log('PASS',engine,width,'paths, sizes, safe stale conflict, restore actual destination and row highlight',JSON.stringify(geom));await ctx.close();
}}finally{await browser.close();server.close()}})().catch(e=>{console.error(e);server.close();process.exitCode=1});
