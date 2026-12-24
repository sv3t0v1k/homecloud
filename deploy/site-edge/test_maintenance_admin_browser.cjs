'use strict';
// Disposable loopback browser contract. No account, service, network or server
// credentials are used. Run with installed Playwright and Chromium:
// PLAYWRIGHT_MODULE=playwright-core PLAYWRIGHT_CHROMIUM_EXECUTABLE=... node deploy/site-edge/test_maintenance_admin_browser.cjs
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const adminPage = path.join(__dirname, 'maintenance-admin.html');
const maintenancePage = path.join(__dirname, 'maintenance.html');
const email = 'admin@example.test';
const password = 'synthetic-password-never-a-real-account';
const accessToken = 'fixture-access-token', refreshToken = 'fixture-refresh-token';
const loginPath = '/api/v1/auth/login', controlPath = '/api/v1/admin/site-maintenance', logoutPath = '/api/v1/auth/logout';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function reply(res, status, data) {
  res.writeHead(status, {'Content-Type':'application/json','Cache-Control':'no-store'});
  res.end(JSON.stringify(data));
}
function ok(res, data) { reply(res, 200, {success:true,data}); }

(async () => {
  // Assert before opening a listener: initial RED is missing actual asset.
  assert.ok(fs.existsSync(adminPage), 'signed static administrator page is missing');
  const html = fs.readFileSync(adminPage, 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length,1,'one fixed inline script');
  assert.equal((html.match(/<script\b/g) || []).length,1,'no additional scripts');
  const hash = crypto.createHash('sha256').update(scripts[0][1],'utf8').digest('base64');
  const csp = "default-src 'none'; script-src 'sha256-" + hash + "'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  const requests = [];
  let scenario = 'success';
  const server = http.createServer(async (req,res) => {
    try {
      const url = new URL(req.url,'http://127.0.0.1');
      if(req.method==='GET' && url.pathname === '/maintenance-admin'){
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':csp,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
        return res.end(html);
      }
      if(req.method==='GET' && url.pathname === '/maintenance'){
        res.writeHead(503,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
        return res.end(fs.readFileSync(maintenancePage));
      }
      if(req.method==='GET' && url.pathname === '/'){
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
        return res.end('<h1>Local synthetic service restored</h1>');
      }
      if(![loginPath,controlPath,logoutPath].includes(url.pathname)) {res.writeHead(404);return res.end();}
      let data = '';
      for await (const chunk of req) data += chunk;
      const body = JSON.parse(data);
      requests.push({method:req.method,path:url.pathname,query:url.search,body,authorization:req.headers.authorization,cookie:req.headers.cookie,referrer:req.headers.referer});
      if(url.pathname===loginPath){
        if(scenario==='wrong-credentials') return reply(res,401,{message:'DO_NOT_SHOW_SECRET'});
        if(scenario==='host-unavailable') return reply(res,503,{message:'DO_NOT_SHOW_SECRET'});
        if(scenario==='bad-login-envelope') return reply(res,200,{success:true,data:{accessToken}});
        
        if(scenario==='slow') await pause(500);
        return ok(res,{accessToken,refreshToken});
      }
      if(url.pathname===controlPath){
        if(scenario==='not-admin') return reply(res,403,{message:'DO_NOT_SHOW_SECRET'});
        if(scenario==='busy') return reply(res,409,{message:'DO_NOT_SHOW_SECRET'});
        if(scenario==='host-unavailable-after-login') return reply(res,503,{message:'DO_NOT_SHOW_SECRET'});
        if(scenario==='bad-control-envelope') return ok(res,{closed:true,raw:'DO_NOT_SHOW_SECRET'});
        return ok(res,{closed:false});
      }
      if(scenario==='logout-failed') return reply(res,503,{message:'DO_NOT_SHOW_SECRET'});
      return ok(res,{message:'Logged out successfully'});
    } catch (error) {
      // Only synthetic fixture errors. Never print request credentials.
      if(!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const bin=process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  let browser;
  try {
    browser=await chromium.launch({
      ...(bin?{executablePath:bin}:{}),headless:true,
      args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost','--no-proxy-server']
    });
    let count=0;
    for(const viewport of [{width:1440,height:950},{width:390,height:844}]){
      const ctx=await browser.newContext({viewport,reducedMotion:'reduce'});
      await ctx.addCookies([{name:'fixture-cookie',value:'must-not-send-to-api',url:origin}]);
      const page=await ctx.newPage();page.setDefaultTimeout(10000);
      const errors=[];const external=[];
      page.on('pageerror',error=>errors.push(error.message));
      page.on('request',req=>{if(!req.url().startsWith(origin+'/'))external.push(req.url());});
      await page.goto(origin+'/maintenance');
      const href=await page.getByRole('link',{name:'Администратор: управление ручным режимом'}).getAttribute('href');
      assert.equal(href,'/maintenance-admin');
      for(const [name,expectedStatus,expectPut,expectLogout] of [
        ['success',null,true,true],['wrong-credentials',/проверьте.*данные|учётн|учетн/i,false,false],
        ['not-admin',/проверьте.*данные|учётн|учетн/i,true,true],['busy',/занят|операци/i,true,true],
        ['host-unavailable',/недоступ|обслуживан/i,false,false],
        ['host-unavailable-after-login',/недоступ|обслуживан/i,true,true],
        ['bad-login-envelope',/ответ|ошиб|не удалось/i,false,false],
        ['bad-control-envelope',/ответ|ошиб|не удалось/i,true,true],
        ['transport-failed',/соедин|связ|недоступ/i,false,false],
        ['logout-failed',null,true,true],['slow',null,true,true],
      ]){
        scenario=name;const start=requests.length;
        const abortLogin=route=>route.abort('failed');
        if(name==='transport-failed') await page.route(origin+loginPath,abortLogin);
        await page.goto(origin+'/maintenance-admin?next=https%3A%2F%2Fexample.invalid%2F');
        const submit=page.getByRole('button',{name:'Завершить ручное обслуживание'});
        const input=page.getByLabel('Электронная почта');
        const secret=page.getByLabel('Пароль',{exact:true});
        await input.fill(email);await secret.fill(password);
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth+1),true);
        assert.equal(await secret.getAttribute('type'),'password');
        if(name==='success' && process.env.HC_EDGE_SCREENSHOTS){
          await page.screenshot({path:path.join(process.env.HC_EDGE_SCREENSHOTS,'maintenance-admin-'+viewport.width+'.png')});
        }
        // Native Enter works; no hand-authored key handler.
        await secret.press('Enter');
        if(name==='slow'){
          await page.waitForFunction(()=>document.querySelector('input[type=password]').value==='');
          assert.equal(await submit.isDisabled(),true);
          // No duplicated submit through a double-click / pending request.
          await page.locator('form').evaluate(f=>f.dispatchEvent(new Event('submit',{cancelable:true,bubbles:true})));
        }
        if(expectedStatus){
          await page.locator('[role=status][data-state=error]').filter({hasText:expectedStatus}).waitFor();
          await submit.waitFor({state:'visible'});
          assert.equal(await submit.isEnabled(),true);
          assert.equal(await secret.inputValue(),'');
          assert.equal(page.url().split('?')[0],origin+'/maintenance-admin');
          const rendered=await page.locator('body').innerText();
          for(const privateText of [password,accessToken,refreshToken,'DO_NOT_SHOW_SECRET'])assert.ok(!rendered.includes(privateText));
        } else {
          await page.waitForURL(origin+'/');
          await page.getByRole('heading',{name:'Local synthetic service restored'}).waitFor();
        }
        const sent=requests.slice(start);
        if(name==='transport-failed'){
          assert.deepEqual(sent,[]);
          await page.unroute(origin+loginPath,abortLogin);
        } else {
          assert.deepEqual(sent.map(r=>r.path),[loginPath,...(expectPut?[controlPath]:[]),...(expectLogout?[logoutPath]:[])],name);
          assert.deepEqual(sent[0].body,{email,password});
          assert.equal(sent[0].method,'POST');assert.equal(sent[0].authorization,undefined);
        }
        if(expectPut){
          assert.equal(sent[1].method,'PUT');assert.deepEqual(sent[1].body,{closed:false});
          assert.equal(sent[1].authorization,'Bearer '+accessToken);
        }
        if(expectLogout){
          const last=sent.at(-1);assert.equal(last.method,'POST');assert.deepEqual(last.body,{refreshToken});
          assert.equal(last.authorization,'Bearer '+accessToken);
        }
        for(const entry of sent){
          assert.equal(entry.query,'');assert.equal(entry.cookie,undefined);assert.equal(entry.referrer,undefined);
        }
        assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
        assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
        count++;
      }
      await ctx.close();
    }
    const noJs=await browser.newContext({javaScriptEnabled:false,viewport:{width:390,height:844}});
    const closed=await noJs.newPage();
    await closed.goto(origin+'/maintenance-admin');
    assert.equal(await closed.getByLabel('Электронная почта').isDisabled(),true);
    assert.equal(await closed.getByLabel('Пароль',{exact:true}).isDisabled(),true);
    assert.equal(await closed.getByRole('button',{name:'Завершить ручное обслуживание'}).isDisabled(),true);
    assert.match(await closed.locator('noscript').textContent(),/Для управления обслуживанием требуется JavaScript/);
    await noJs.close();
    console.log(JSON.stringify({result:'SITE_EDGE_ADMIN_BROWSER_PASS',cases:count,noJsFailClosed:true,inlineScriptSha256:hash,viewport:[1440,390],realNetwork:'private loopback synthetic fixture only'}));
  } finally {
    if(browser) await browser.close();
    await new Promise(resolve=>server.close(resolve));
  }
})().catch(error=>{console.error(error.stack || error.message);process.exitCode=1;});
