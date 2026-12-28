'use strict';
// Browser regression against the built application; all API responses are
// synthetic, and all non-fixture network requests are blocked.
// npm --prefix frontend run build
// HOMECLOUD_PLAYWRIGHT_MODULE=/path/to/playwright node scripts/tests/add-action-hover-browser.cjs
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {chromium}=require(process.env.HOMECLOUD_PLAYWRIGHT_MODULE || 'playwright');
const dist=path.resolve(__dirname,'../../frontend/dist');
const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.woff2':'font/woff2','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.json':'application/json','.webmanifest':'application/manifest+json'};
const root='https://add-action.test', lib='7'.repeat(64),folder='a'.repeat(64);
const stamp='2026-12-27T00:00:00Z';
(async()=>{
const browser=await chromium.launch({...(process.env.HOMECLOUD_CHROMIUM_BINARY ? {executablePath:process.env.HOMECLOUD_CHROMIUM_BINARY} : {}),headless:true,args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost','--no-proxy-server']});
try {
for(const [width,touch,motion] of [[1360,false,'no-preference'],[620,false,'no-preference'],[390,true,'no-preference'],[320,true,'reduce'],[820,false,'reduce']]){
 const ctx=await browser.newContext({viewport:{width,height:844},hasTouch:touch,isMobile:touch,deviceScaleFactor:1,reducedMotion:motion,serviceWorkers:'block'}),p=await ctx.newPage();p.setDefaultTimeout(15000);
 await p.addInitScript(()=>sessionStorage.setItem('homecloud.refreshToken','local-fixture'));
 await p.route('**/*',async r=>{let u=new URL(r.request().url());if(u.origin!==root)return r.abort();if(!u.pathname.startsWith('/api/v1/')){
 const candidate=path.resolve(dist,'.'+decodeURIComponent(u.pathname));
 const file=candidate.startsWith(dist+path.sep)&&fs.existsSync(candidate)&&fs.statSync(candidate).isFile()?candidate:path.join(dist,'index.html');
 return r.fulfill({body:fs.readFileSync(file),contentType:types[path.extname(file)]||'application/octet-stream'});
 }let q=u.pathname.split('/api/v1')[1],data=[];
 if(q==='/auth/refresh')data={accessToken:'fixture-access',refreshToken:'local-fixture'};
 else if(q==='/users/me')data={id:1,name:'Макет',role:'USER',email:'demo@example.test',storageQuota:'107374182400',storageUsed:'0'};
 else if(q==='/files')data=[{id:1,name:'Документ.txt',size:'4',mimeType:'text/plain',isDeleted:false,isStarred:false,parentId:null,updatedAt:stamp}];
 else if(q.endsWith('/storage-info'))data={storageQuota:'107374182400',storageUsed:'0',fileCount:1,folderCount:0};
 else if(q==='/uploads/limits')data={effectiveMaxFileBytes:100*1024**2,maxChunkBytes:10*1024**2,maxChunks:1000,ownerAdmissionReplay:true};
 else if(q==='/external-libraries')data=[{id:lib,name:'Сетевой архив',available:true,readOnly:true,appendOnly:true}];
 else if(q===('/external-libraries/'+lib+'/entries'))data={readOnly:true,canAppend:true,canUpload:false,canPublish:false,openRoot:folder,folderName:'Сетевой архив',entries:[],nextOffset:null};
 return r.fulfill({json:{success:true,data}})});
 for(const [name,url] of [['files','/files'],['library','/files/libraries/'+lib+'?folder='+folder]]){
 await p.goto(root+url);let trigger=p.getByRole('button',{name:'Добавить',exact:true});await trigger.waitFor();await p.mouse.move(0,0);await p.evaluate(()=>document.fonts.ready);
 const metric=()=>trigger.evaluate(e=>{const r=e.getBoundingClientRect(),l=e.querySelector('.action-menu-trigger-label'),s=getComputedStyle(l);return {w:r.width,h:r.height,opacity:Number(s.opacity),label:l.getBoundingClientRect().width,doc:document.documentElement.scrollWidth,transition:getComputedStyle(e).transitionDuration,left:r.left,right:r.right}});
 const initial=await metric();console.log(name,width,touch,motion,'REST',initial);
 assert(initial.h>=44&&initial.doc<=width+1&&initial.left>=0&&initial.right<=width+1);
 if(!touch){assert.equal(initial.w,44,'collapsed 44px icon');assert.equal(initial.opacity,0,'rest label hidden');assert.equal(initial.label,0,'rest label space removed');
 await trigger.hover();if(motion!=='reduce'){const animated=await trigger.evaluate(e=>e.getAnimations().some(a=>a.transitionProperty==='inline-size'||a.transitionProperty==='width'));assert(animated,'real width transition');}
 await p.waitForTimeout(520);let expanded=await metric();assert(expanded.w>95&&expanded.opacity===1&&expanded.label>=45&&expanded.doc<=width+1,'expanded label and responsive fit');assert.equal(expanded.h,initial.h);if(motion==='reduce')assert(expanded.transition.split(',').every(t=>parseFloat(t)<=0.001));

 await p.mouse.move(0,0);await p.waitForTimeout(520);assert.equal((await metric()).w,44,'collapse again');
 await trigger.focus();await p.keyboard.press('ArrowDown');}else{assert(initial.w>90&&initial.opacity===1,'label visible on touch');await trigger.click()}
 const menu=p.getByRole('menu');await menu.waitFor();await menu.getByRole('menuitem',{name:'Загрузить файл'}).waitFor();await p.keyboard.press('Escape');await menu.waitFor({state:'hidden'});assert(await trigger.evaluate(e=>e===document.activeElement));console.log('PASS',name,width,motion);
 } await ctx.close();
}
}finally{await browser.close()}
})().catch(err=>{console.error(err.stack);process.exitCode=1});
