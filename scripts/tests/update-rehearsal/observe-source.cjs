'use strict';
// A's acceptance gate is strictly read-only apart from normal owner sign-in.
const fs = require('node:fs');
const { chromium } = require(process.env.HOMECLOUD_PLAYWRIGHT_MODULE);
const { relayLocalResponse, assertSource, validatePlan, verifySourceProof, assertLabSource, fixtureBrowserArgs } = require('./browser.cjs');
const checkRoute = '/api/v1/updates';
const statusRoute = '/api/v1/updates/installations/current';
function check(ok) { if (!ok) throw new Error('SOURCE_UI_REFUSED'); }
async function unpack(response) {
  check(response.status() === 200);
  const x = await response.json();
  check(x?.success === true && x?.data && typeof x.data === 'object');
  return x.data;
}
async function main() {
  check(process.argv.length === 3 && process.getuid() !== 0);
  const raw = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  check(raw && Object.keys(raw).every(key => ['origin','fixtureId','channel','baseline','sourceProof'].includes(key)));
  const p = validatePlan({ ...raw, mode:'observe' });
  check(p.channel === 'test' && p.target === null);
  const origin = p.origin;
  const A = p.baseline.commit;
  verifySourceProof(p);
  assertLabSource(p);
  const args = await fixtureBrowserArgs(p);
  const password = fs.readFileSync(0,'utf8').replace(/\r?\n$/, '');
  check(!/[\r\n]/.test(password) && password.length >= 12 && password.length <= 72);
  const executablePath = process.env.HOMECLOUD_CHROMIUM_BIN;
  const b = await chromium.launch({args,executablePath,headless:true,chromiumSandbox:true});
  try {
    let blockedUpdate = false;
    const context = await b.newContext({serviceWorkers:'block'});
    await context.route('**/*', route => {
      const rq = route.request();
      const u = new URL(rq.url());
      if (u.origin !== origin) return route.abort();
      if (['GET','HEAD'].includes(rq.method())) return relayLocalResponse(route);
      if (rq.method() === 'POST' && !u.search &&
          ['/api/v1/auth/login','/api/v1/auth/refresh','/api/v1/auth/browser/login','/api/v1/auth/browser/refresh'].includes(u.pathname)) return relayLocalResponse(route);
      if (u.pathname.startsWith('/api/v1/updates/')) blockedUpdate = true;
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(origin+'/login',{waitUntil:'domcontentloaded'});
    check(new URL(page.url()).origin === origin);
    await page.getByLabel('Электронная почта',{exact:true}).fill('hc-ui-update-'+p.fixtureId+'@example.test');
    await page.getByLabel('Пароль',{exact:true}).fill(password);
    await Promise.all([
      page.waitForURL(url=>url.origin===origin&&['/files','/files/home'].includes(url.pathname),{waitUntil:'domcontentloaded'}),
      page.getByRole('button',{name:'Войти',exact:true}).click(),
    ]);
    await page.getByRole('button',{name:/^Открыть аккаунт:/}).click();
    const settings = page.getByRole('dialog',{name:'Настройки HomeCloud'});
    const job = page.waitForResponse(r => r.url() === origin+statusRoute && r.request().method() === 'GET');
    await settings.getByRole('button',{name:'Обновления',exact:true}).click();
    const section = settings.getByRole('region',{name:'Обновления',exact:true});
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin+checkRoute && r.request().method() === 'GET'),
      section.getByRole('button',{name:'Проверить снова',exact:true}).click(),
    ]);
    const result = await unpack(response);
    assertSource(p,result);
    check(result.status === 'current' && (await unpack(await job)).status === 'NO_JOB');
    await section.getByText('Установленная версия: '+p.baseline.version+' ('+A.slice(0,7)+').',{exact:true}).waitFor();
    await section.getByText('Канал: test.',{exact:true}).waitFor();
    await section.getByText('Новой проверенной сборки нет.',{exact:true}).waitFor();
    check(await section.getByRole('button',{name:/^Установить /}).count() === 0 && !blockedUpdate);
    assertLabSource(p);
    process.stdout.write(JSON.stringify({result:'SOURCE_UI_VERIFIED',source:A,submissions:0})+'\n');
  } finally { await b.close(); }
}
main().catch(() => { process.stderr.write('STOP: source UI not verified\n'); process.exitCode = 1; });
