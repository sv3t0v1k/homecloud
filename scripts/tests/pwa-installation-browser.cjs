'use strict';

// Local-only, disposable nginx + actual bundled frontend. No real HomeCloud
// account, host, or proxy. The Docker context must point to a local Unix socket.
// npm --prefix frontend run build
// HOMECLOUD_PLAYWRIGHT_MODULE=/path/to/playwright HOMECLOUD_PWA_NGINX_IMAGE=... node scripts/tests/pwa-installation-browser.cjs
// --serve: keep only the loopback fixture running for a manual browser preview.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { chromium } = require(process.env.HOMECLOUD_PLAYWRIGHT_MODULE || 'playwright');
const repo = path.resolve(__dirname, '../..');
const dist = path.join(repo, 'frontend/dist');
const guest = 'a'.repeat(64), shared = 'fixture-share';
const bytes = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const files = [{id:1,name:'private-fixture.txt',mimeType:'text/plain',size:String(bytes.length),updatedAt:'2026-12-25T05:30:00Z',parentId:null,isDeleted:false}];
const wrap = data => JSON.stringify({success:true,data});
const jsonLocation = (url,data,header='') => `location = ${url} { ${header} return 200 '${wrap(data)}'; }`;

function startFixture() {
  assert(fs.existsSync(path.join(dist,'index.html')), 'Build the frontend first');
  const docker = (...args) => execFileSync('docker', args, {encoding:'utf8'}).trim();
  assert.match(docker('context','inspect','--format','{{.Endpoints.docker.Host}}'), /^unix:\/\//, 'Local Docker context required');
  assert(!process.env.DOCKER_HOST || process.env.DOCKER_HOST.startsWith('unix://'), 'Remote Docker forbidden');
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'hc-pwa-'));
  // Solely synthetic fixture bytes: nginx's unprivileged worker must read them
  // on Linux bind mounts as well as Docker Desktop.
  fs.chmodSync(root,0o755);
  const container = 'hc-pwa-fixture-' + crypto.randomBytes(6).toString('hex');
  let started = false;
  function close() {
    try { if (started) docker('stop',container); } finally { fs.rmSync(root,{recursive:true,force:true}); }
  }
  try {
    fs.writeFileSync(path.join(root,'download.bin'),bytes);
    for(const file of ['maintenance.html','maintenance.json']) fs.copyFileSync(path.join(repo,'deploy/site-edge',file),path.join(root,file));
    const [maps, gate, locations] = JSON.parse(execFileSync(process.env.PYTHON || 'python3',['-B','-c',
      'import json,sys;sys.path.insert(0,sys.argv[1]);from maintenance_contract import render_nginx_contract;print(json.dumps(render_nginx_contract()))',
      path.join(repo,'deploy/site-edge')],{encoding:'utf8'}));
    const frontend=fs.readFileSync(path.join(repo,'frontend/nginx.conf.template'),'utf8').replaceAll('${INGRESS_PROXY_IP}','127.0.0.2');
    const auth={accessToken:'fixture-access',refreshToken:'fixture-refresh'};
    const user={id:1,name:'Fixture',email:'fixture@example.test',role:'USER',isActive:true,isEmailVerified:true,avatar:null,storageQuota:'10000',storageUsed:String(bytes.length)};
    const backend=`server { listen 127.0.0.1:3000; default_type application/json;
      ${jsonLocation('/api/v1/auth/login',auth)}
      ${jsonLocation('/api/v1/auth/refresh',auth)}
      ${jsonLocation('/api/v1/auth/logout',{})}
      ${jsonLocation('/api/v1/users/me',user)}
      ${jsonLocation('/api/v1/files',files)}
      ${jsonLocation('/api/v1/files/folders',[])}
      ${jsonLocation('/api/v1/files/storage-info',{storageQuota:'10000',storageUsed:String(bytes.length),storageReserved:'0',fileCount:1,folderCount:0})}
      ${jsonLocation('/api/v1/uploads/sessions',[])}
      ${jsonLocation('/api/v1/favorites',[])}
      ${jsonLocation('/api/v1/external-libraries',[])}
      ${jsonLocation('/api/v1/strict-cache',{private:true},'add_header Cache-Control "private, no-store" always;')}
      ${jsonLocation('/api/v1/upstream-cache',{private:true},'add_header Cache-Control "public, max-age=600" always;')}
      ${jsonLocation('/api/v1/sharing/public/'+shared,{fileId:1,isFolder:false,requiresPassword:false,expiresAt:null,resource:{name:'shared-fixture.txt',size:String(bytes.length),mimeType:'text/plain'}})}
      ${jsonLocation('/api/v1/external-library-guest/'+guest,{read:true,deposit:false})}
      ${jsonLocation('/api/v1/external-library-guest/'+guest+'/entries',{name:'Fixture library share',nextOffset:null,entries:[]})}
      location = /api/v1/native-downloads/1 { alias /fixtures/download.bin; default_type application/octet-stream; add_header Cache-Control "no-store" always; }
      location = /api/v1/files/1/download { alias /fixtures/download.bin; default_type application/octet-stream; }
      location = /api/v1/previews/1/thumbnail { alias /fixtures/download.bin; default_type application/octet-stream; }
      location = /api/v1/fixture-busy {return 503 '{"code":"SSD_FINALIZATION_BUSY"}';}
      location = /socket.io/ {return 400 '{}';}
      location / {return 404 '{}';}
    }`;
    // Use the real gate/maps/error assets. Only relocate the fixture files and
    // loopback upstream. Production signed edge code is not changed.
    const edge=`${maps}
      server { listen 8080;
      location / { ${gate}
      proxy_pass http://127.0.0.1:80; proxy_http_version 1.1; }
      ${locations.replaceAll('/usr/share/homecloud-site-edge/','/fixtures/')}
      }`;
    fs.writeFileSync(path.join(root,'nginx-fixture.conf'),[frontend,backend,edge].join('\n'));
    const pinned=fs.readFileSync(path.join(repo,'frontend/Dockerfile'),'utf8').match(/^ARG NGINX_IMAGE=(\S+)$/m);
    assert(pinned,'Expected a pinned nginx image in frontend/Dockerfile');
    const image=process.env.HOMECLOUD_PWA_NGINX_IMAGE || pinned[1];
    assert.match(image,/(?:@sha256:|^sha256:)[a-f0-9]{64}$/, 'Use a locally available digest-pinned nginx image');
    docker('run','--rm','-d','--pull','never','--name',container,'--add-host','backend:127.0.0.1',
      '-p','127.0.0.1::8080','-v',path.join(root,'nginx-fixture.conf')+':/etc/nginx/conf.d/default.conf:ro',
      '-v',root+':/fixtures:ro','-v',dist+':/usr/share/nginx/html:ro',
      '--entrypoint','nginx',image,'-g','daemon off;');
    started=true;
    docker('exec',container,'mkdir','-p','/run/homecloud-site-edge','/run/homecloud-site-manual');
    docker('exec',container,'touch','/run/homecloud-site-edge/READY','/run/homecloud-site-manual/OPEN');
    docker('exec',container,'nginx','-t');
    const binding=docker('port',container,'8080/tcp');
    assert.match(binding,/^127\.0\.0\.1:\d+$/,'Fixture must be loopback-only');
    return {origin:'http://'+binding,close,setMaintenance(active){docker('exec',container,active?'rm':'touch','/run/homecloud-site-edge/READY');}};
  } catch(error) {close();throw error;}
}

const manifestFile='/manifest.webmanifest';
async function httpChecks(fixture) {
  const request = (url,options)=>fetch(fixture.origin+url,options);
  const responses=[];
  for(const entry of ['/', '/files', '/login','/share/'+shared,'/library-share/'+guest]) {
    const r=await request(entry);assert.equal(r.status,200);assert.match(r.headers.get('cache-control')||'',/no-store/i,entry);assert.match(await r.text(),/rel="manifest"/);responses.push(entry);
  }
  const mr=await request(manifestFile);assert.equal(mr.status,200);assert.match(mr.headers.get('content-type')||'',/^application\/manifest\+json\b/);assert.match(mr.headers.get('cache-control')||'',/no-cache|no-store/i);
  const manifest=await mr.json();
  assert.equal(manifest.id,'/files');assert.equal(manifest.start_url,'/files');assert.equal(manifest.scope,'/');assert.equal(manifest.display,'standalone');assert(!manifest.prefer_related_applications);
  for(const ico of manifest.icons){
    assert.match(ico.src,/^\/[a-z0-9-]+\.png$/);const r=await request(ico.src);assert.equal(r.status,200);assert.match(r.headers.get('content-type')||'',/^image\/png/);assert.match(r.headers.get('cache-control')||'',/no-cache|no-store/i);
  }
  const missing=await request('/icon-maskable-192.png');assert.match(missing.headers.get('content-type')||'',/^image\/png/);
  const apple=await request('/apple-touch-icon.png');assert.match(apple.headers.get('content-type')||'',/^image\/png/);
  for(const endpoint of ['/api/v1/files','/api/v1/users/me','/api/v1/auth/login','/api/v1/previews/1/thumbnail','/api/v1/files/1/download','/api/v1/upstream-cache','/socket.io/','/api/v1/404']){
    const r=await request(endpoint);assert.match(r.headers.get('cache-control')||'',/no-store/i,endpoint);
  }
  const strict=await request('/api/v1/strict-cache');assert.equal(strict.headers.get('cache-control'),'private, no-store','preserve existing no-store');
  const initial=await request('/api/v1/native-downloads/1');assert.equal(initial.status,200);assert.equal(initial.headers.get('cache-control'),'no-store');const etag=initial.headers.get('etag');assert(etag);
  const range=await request('/api/v1/native-downloads/1',{headers:{Range:'bytes=10-', 'If-Range':etag}});
  assert.equal(range.status,206);assert.match(range.headers.get('content-range'),/^bytes 10-/);assert.equal(range.headers.get('cache-control'),'no-store');assert.deepEqual(Buffer.from(await range.arrayBuffer()),bytes.subarray(10));
  const stale=await request('/api/v1/native-downloads/1',{headers:{Range:'bytes=10-', 'If-Range':'"stale"'}});assert.equal(stale.status,200);assert.deepEqual(Buffer.from(await stale.arrayBuffer()),bytes);
  const nativeBusy=await request('/api/v1/fixture-busy');assert.equal(nativeBusy.status,503);assert.equal((await nativeBusy.json()).code,'SSD_FINALIZATION_BUSY');assert.match(nativeBusy.headers.get('cache-control')||'',/no-store/);
  fixture.setMaintenance(true);
  try{
    for(const route of ['/files','/share/'+shared,'/library-share/'+guest]){const r=await request(route,{headers:{Accept:'text/html'}});assert.equal(r.status,503);assert.match(r.headers.get('cache-control')||'',/no-store/);assert.equal(r.headers.get('retry-after'),'60');assert.match(await r.text(),/HomeCloud/);}
    const r=await request('/api/v1/native-downloads/1',{headers:{Range:'bytes=10-',Accept:'text/html'}});assert.equal(r.status,503);assert.match(r.headers.get('content-type'),/^application\/json/);assert.match(r.headers.get('cache-control'),/no-store/);
  }finally{fixture.setMaintenance(false)}
  assert.equal((await request('/files')).status,200);
  console.log('HTTP_REAL_NGINX_PASS: app shell, manifest, icon MIME/freshness, private/no-store, Range/If-Range, public links and actual edge maintenance');
  return manifest;
}

async function browserChecks(browser,fixture,manifest,device){
  const mobile=device==='mobile';
  const context=await browser.newContext({viewport:{width:mobile?390:1440,height:mobile?844:900},isMobile:mobile,hasTouch:mobile,deviceScaleFactor:mobile?3:1,serviceWorkers:'allow'});
  const page=await context.newPage();const foreign=[];const privateRequests=[];const errors=[];
  // Observation only: request routing would disable Chromium's HTTP cache.
  page.on('request',request=>{
    const url=new URL(request.url());if(url.origin!==fixture.origin)foreign.push(url.origin);
    if(url.pathname==='/api/v1/files')privateRequests.push(request.headers().authorization);
  });
  page.on('pageerror',error=>errors.push(error.message));
  try{
    await page.goto(fixture.origin+manifest.start_url);
    await page.getByRole('heading',{name:'Войти'}).waitFor();
    assert.match(page.url(),/\/login$/);
    const cdp=await context.newCDPSession(page);
    const parsed=await cdp.send('Page.getAppManifest');
    assert.equal(parsed.errors.filter(error=>error.critical!==false).length,0);
    const installed=await cdp.send('Page.getInstallabilityErrors');
    assert.deepEqual(installed.installabilityErrors,[], JSON.stringify(installed));
    const iconEvidence=await page.evaluate(async icons=>{
      const all=[...icons,{src:'/apple-touch-icon.png',sizes:'180x180',purpose:'apple'}];
      const result=[];
      for(const icon of all){
        const bitmap=await createImageBitmap(await(await fetch(icon.src)).blob());
        const [width,height]=icon.sizes.split('x').map(Number);
        if(bitmap.width!==width||bitmap.height!==height)throw new Error('Wrong icon dimensions '+icon.src);
        const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
        const ctx=canvas.getContext('2d',{willReadFrequently:true});ctx.drawImage(bitmap,0,0);
        const data=ctx.getImageData(0,0,width,height).data;
        let opaque=true,foreground=0,outside=0;
        for(let y=0;y<height;y++)for(let x=0;x<width;x++){
          const i=(y*width+x)*4;if(data[i+3]!==255)opaque=false;
          if(data[i]<60&&data[i+1]<80&&data[i+2]<60){foreground++;if(Math.hypot(x+.5-width/2,y+.5-height/2)>width*.4)outside++;}
        }
        if(!opaque||!foreground||icon.purpose==='maskable'&&outside)throw new Error('Mask/opacity check failed '+icon.src);
        result.push({src:icon.src,width,height,opaque,foregroundOutsideSafeCircle:outside});
      }
      return result;
    },manifest.icons);
    assert.equal(iconEvidence.find(i=>i.src==='/apple-touch-icon.png').width,180);
    const storage=()=>page.evaluate(async()=>({worker:await navigator.serviceWorker.getRegistrations().then(v=>v.length),caches:await caches.keys(),token:sessionStorage.getItem('homecloud.refreshToken'),localSecrets:Object.keys(localStorage).filter(k=>/token|password|credential/i.test(k))}));
    const anonymous=await storage();assert.equal(anonymous.worker,0);assert.deepEqual(anonymous.caches,[]);assert.equal(anonymous.token,null);
    await page.getByLabel('Электронная почта').fill('fixture@example.test');
    await page.getByLabel('Пароль').fill('fixture-never-real-password');
    await page.getByRole('button',{name:'Войти'}).click();
    await page.getByRole('button',{name:'private-fixture.txt',exact:true}).waitFor();assert.match(page.url(),/\/files$/);
    assert(privateRequests.includes('Bearer fixture-access'));
    await page.reload();await page.getByRole('button',{name:'private-fixture.txt',exact:true}).waitFor();
    assert.equal((await storage()).token,'fixture-refresh');
    // No browser offline copy of a previously loaded authenticated endpoint.
    await context.setOffline(true);
    assert.equal(await page.evaluate(async()=>{try{await fetch('/api/v1/files',{headers:{Authorization:'Bearer fixture-access'}});return 'served';}catch{return 'network-error';}}),'network-error');
    await page.getByText('Нет соединения.',{exact:false}).first().waitFor();
    await context.setOffline(false);
    await page.getByRole('button',{name:'Выйти'}).click();
    await page.getByRole('heading',{name:'Войти'}).waitFor();
    assert.deepEqual(await storage(),{worker:0,caches:[],token:null,localSecrets:[]});
    await page.goto(fixture.origin+'/share/'+shared);await page.getByText('shared-fixture.txt',{exact:true}).first().waitFor();
    await page.goto(fixture.origin+'/library-share/'+guest);await page.getByRole('heading',{name:'Fixture library share'}).waitFor();
    // Installing from the authenticated entry is normal; guest data never becomes the manifest identity/start URL.
    const guestManifest=await page.evaluate(async()=>({url:document.querySelector('link[rel=manifest]').getAttribute('href'),data:await(await fetch('/manifest.webmanifest')).json()}));
    assert.deepEqual(guestManifest.data,manifest);assert.equal(guestManifest.url,manifestFile);
    fixture.setMaintenance(true);
    try{const response=await page.goto(fixture.origin+manifest.start_url);assert.equal(response.status(),503);await page.getByText('HomeCloud',{exact:false}).first().waitFor();}
    finally{fixture.setMaintenance(false);}
    await page.goto(fixture.origin+manifest.start_url);await page.getByRole('heading',{name:'Войти'}).waitFor();
    assert.deepEqual(await storage(),{worker:0,caches:[],token:null,localSecrets:[]});
    assert.deepEqual(errors,[]);assert.deepEqual(foreign,[]);
    console.log(`CHROMIUM_${device.toUpperCase()}_PASS`,{installability:installed.installabilityErrors,icons:iconEvidence.length,noWorker:true,loginLogout:true,guestRoutes:true,maintenance:true,offlinePrivateFetch:'network-error'});
  }finally{await context.close();}
}

(async()=>{
  const fixture=startFixture();
  try{
    for(let i=0;i<30;i++){try{await fetch(fixture.origin+manifestFile);break;}catch{if(i===29)throw Error('fixture did not start');await sleep(100);}}
    if(process.argv.includes('--serve')){
      console.log('PWA_SAFARI_FIXTURE_ORIGIN='+fixture.origin);
      await new Promise(resolve=>{
        const finish=()=>{clearTimeout(timer);process.off('SIGINT',finish);process.off('SIGTERM',finish);resolve();};
        const timer=setTimeout(finish,15*60*1000);
        process.once('SIGINT',finish);process.once('SIGTERM',finish);
      });
      return;
    }
    const manifest=await httpChecks(fixture);
    const browser=await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{});
    try{await browserChecks(browser,fixture,manifest,'desktop');await browserChecks(browser,fixture,manifest,'mobile');}
    finally{await browser.close();}
  }finally{fixture.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
