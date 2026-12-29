'use strict';
// Regression on real HTTPS HomeCloud with a disposable test account. The
// optional self-signed exception is restricted to loopback-only lab origins.
// Credentials are read from a caller-private fixture file and never printed.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {chromium,webkit}=require(process.env.HOMECLOUD_PLAYWRIGHT_MODULE||'playwright');
const origin=new URL(process.env.HOMECLOUD_TEST_ORIGIN).origin;
const lab=process.env.HOMECLOUD_TEST_ALLOW_SELF_SIGNED==='1';
assert(!lab||['localhost','127.0.0.1','[::1]'].includes(new URL(origin).hostname));
const accountFile=JSON.parse(fs.readFileSync(process.env.HOMECLOUD_TEST_AUTH_FILE,'utf8'));
const [account,secondAccount]=Array.isArray(accountFile)?accountFile:[accountFile];
const engine=process.env.HOMECLOUD_TEST_ENGINE==='webkit'?webkit:chromium;
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'hc-browser-session-profile-'));
const cookieName='__Secure-hc_browser_refresh',marker='homecloud.browserSessionId';
const options={ignoreHTTPSErrors:lab,headless:true,viewport:{width:1360,height:860},...(process.env.HOMECLOUD_CHROMIUM_BINARY?{executablePath:process.env.HOMECLOUD_CHROMIUM_BINARY}:{})};
let ctx;
async function open(){ctx=await engine.launchPersistentContext(profile,options);return ctx.pages()[0]||await ctx.newPage()}
async function home(p){await p.locator('.workspace-hub').waitFor({timeout:15000});assert.equal(new URL(p.url()).pathname,'/files/home')}
async function login(p,credentials){
  await p.goto(origin+'/login');await p.getByLabel('Электронная почта',{exact:true}).fill(credentials.email);await p.getByLabel('Пароль',{exact:true}).fill(credentials.password);
  const [response]=await Promise.all([p.waitForResponse(r=>r.request().method()==='POST'&&r.url().includes('/auth/')&&r.url().endsWith('/login')),p.getByRole('button',{name:'Войти',exact:true}).click()]);
  assert.equal(response.status(),200);await home(p);return response;
}
async function checkCookie(p,response){
  const body=(await response.json()).data;
  assert.equal(typeof body.accessToken,'string');assert.equal(body.refreshToken,undefined,'Browser login must never disclose refresh secret');assert.equal(typeof body.browserSessionId,'string');
  const cookies=await ctx.cookies(origin+'/api/v1/auth/browser/refresh');const cookie=cookies.find(c=>c.name===cookieName);
  assert(cookie,'Expected persistent refresh cookie');assert(cookie.httpOnly&&cookie.secure&&cookie.sameSite==='Strict');assert.equal(cookie.path,'/api/v1/auth/browser');assert(cookie.expires>Date.now()/1000+6*86400);
  assert.equal(await p.evaluate(()=>sessionStorage.getItem('homecloud.refreshToken')),null);
  assert.equal(await p.evaluate(key=>localStorage.getItem(key),marker),body.browserSessionId);
  assert(!await p.evaluate(name=>document.cookie.includes(name),cookieName));
  console.log('PASS secure cookie, no refresh secret in JSON/storage, server expiry preserved');
}
(async()=>{
  try {
    let first=await open();const response=await login(first,account);await checkCookie(first,response);
    await first.reload();await home(first);console.log('PASS same-tab reload');
    const other=await ctx.newPage();await other.goto(origin);await home(other);console.log('PASS independent same-origin tab');
    await Promise.all([first.reload(),other.reload()]);await Promise.all([home(first),home(other)]);console.log('PASS concurrent tab refresh, neither family revoked');
    await ctx.close();ctx=null;first=await open();await first.goto(origin);await home(first);console.log('PASS browser process restart with persisted profile');
    // Explicit logout must clear the cookie and invalidate another open tab.
    const stale=await ctx.newPage();await stale.goto(origin);await home(stale);
    await first.getByRole('button',{name:'Выйти',exact:true}).click();await first.getByRole('button',{name:'Войти',exact:true}).waitFor();await stale.getByRole('button',{name:'Войти',exact:true}).waitFor();
    assert(!(await ctx.cookies(origin+'/api/v1/auth/browser/refresh')).some(c=>c.name===cookieName));
    console.log('PASS logout revokes browser session and closes other tab');
    if(lab&&secondAccount){await login(first,secondAccount);await first.getByRole('button',{name:'Открыть аккаунт: Browser Owner 2'}).waitFor();console.log('PASS separate account login after logout');}
    console.log('BROWSER SESSION PASS',process.env.HOMECLOUD_TEST_ENGINE||'chromium');
  }finally{if(ctx)await ctx.close();fs.rmSync(profile,{recursive:true,force:true})}
})().catch(error=>{console.error(String(error.message).slice(0,300));process.exitCode=1});
