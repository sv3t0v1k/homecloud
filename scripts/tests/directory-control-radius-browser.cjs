'use strict';

// Local-only regression for the real built HomeCloud workspace. Every request
// is fulfilled from dist or synthetic fixtures; no backend or account is used.
// npm --prefix frontend run build
// HOMECLOUD_PLAYWRIGHT_MODULE=/path/to/playwright node scripts/tests/directory-control-radius-browser.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.HOMECLOUD_PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '../../frontend/dist');
const origin = 'https://directory-radius.test';
const files = [
  { id: 1, name: 'alpha.txt', size: '300' },
  { id: 2, name: 'zeta.txt', size: '100' },
].map(file => ({ ...file, mimeType: 'text/plain', updatedAt: '2026-12-25T05:30:00Z', parentId: null, isDeleted: false }));
const fixture = {
  '/auth/refresh': {accessToken:'fixture-access',refreshToken:'fixture-refresh'},
  '/users/me': {id: 1, name:'Fixture', role:'USER', email:'fixture@example.test', isActive:true, isEmailVerified:true, storageQuota:'10000',storageUsed:'400'},
  '/files/folders': [], '/files': files, '/external-libraries': [], '/favorites': [],
  '/files/storage-info': {storageQuota:'10000',storageUsed:'400',storageReserved:'0',fileCount:2,folderCount:0},
  '/uploads/sessions': [],
};
const types = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.woff2':'font/woff2','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.json':'application/json','.webmanifest':'application/manifest+json'};
async function run(browser, width, grid, media) {
  const context = await browser.newContext({viewport:{width,height:844},serviceWorkers:'block',colorScheme:'dark'});
  const foreign = [];
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { foreign.push(url.origin); return route.abort(); }
    if (url.pathname.startsWith('/api/v1/')) {
      const endpoint = url.pathname.slice('/api/v1'.length);
      return route.fulfill({ json:{success:true, data:fixture[endpoint] ?? []} });
    }
    const candidate = path.resolve(root, '.' + decodeURIComponent(url.pathname));
    const file = candidate.startsWith(root + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
      ? candidate : path.join(root, 'index.html');
    return route.fulfill({ body:fs.readFileSync(file), contentType:types[path.extname(file)] || 'application/octet-stream' });
  });
  await context.addInitScript(() => sessionStorage.setItem('homecloud.refreshToken','fixture-refresh'));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    if (media === 'forced') await page.emulateMedia({forcedColors:'active'});
    if (media === 'reduced-transparency') {
      const session = await context.newCDPSession(page);
      await session.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-transparency',value:'reduce'}]});
    }
    await page.goto(origin + '/files');
    await page.getByRole('searchbox',{name:'Фильтр по имени в этой папке'}).waitFor();
    if (grid) await page.getByRole('button',{name:'Плитка',exact:true}).click();
    const select = page.getByRole('combobox',{name:'Критерий сортировки'});
    await select.waitFor();
    const geometry = await page.evaluate(() => {
      const filter = document.querySelector('.directory-filter');
      const select = document.querySelector('.directory-sort select');
      const corners = element => {
        const s = getComputedStyle(element);
        return ['borderTopLeftRadius','borderTopRightRadius','borderBottomLeftRadius','borderBottomRightRadius'].map(k => s[k]);
      };
      return {filter:corners(filter), sort:corners(select), lg:CSS.supports('backdrop-filter','blur(1px)')||CSS.supports('-webkit-backdrop-filter','blur(1px)'),
        forced:matchMedia('(forced-colors: active)').matches,
        reduced:matchMedia('(prefers-reduced-transparency: reduce)').matches,
        selectHeight:select.getBoundingClientRect().height,
        filterHeight:filter.getBoundingClientRect().height, overflow:document.documentElement.scrollWidth>innerWidth};
    });
    if (media==='forced') assert.equal(geometry.forced,true);
    if (media==='reduced-transparency') assert.equal(geometry.reduced,true);
    assert.deepEqual(geometry.filter,Array(4).fill(geometry.lg?'14px':'8px'),'existing filter shape must remain unchanged');
    assert.deepEqual(geometry.sort,geometry.filter,`sort follows the unchanged filter in ${width}px, ${grid?'grid':'list'}, ${media}: ${JSON.stringify(geometry)}`);
    assert(geometry.filterHeight>=44 && geometry.selectHeight>=44,'touch targets remain usable');
    assert.equal(geometry.overflow,false);
    assert.deepEqual(await select.locator('option').allTextContents(),['Название','Тип','Размер','Изменено']);
    const rowNames=()=>page.locator('.directory-list .directory-row .file-name').allTextContents();
    assert.deepEqual(await rowNames(),['alpha.txt','zeta.txt']);
    await select.selectOption('size');
    await page.waitForFunction(()=>document.querySelector('.directory-list .directory-row .file-name')?.textContent==='zeta.txt');
    assert.deepEqual(await rowNames(),['zeta.txt','alpha.txt']);
    await page.getByRole('button',{name:'По возрастанию. Сменить направление'}).click();
    assert.deepEqual(await rowNames(),['alpha.txt','zeta.txt']);
    await page.getByRole('searchbox',{name:'Фильтр по имени в этой папке'}).fill('zeta');
    assert.deepEqual(await rowNames(),['zeta.txt']);
    assert.equal(await select.inputValue(),'size');
    await select.focus();
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('aria-label')),'По убыванию. Сменить направление');
    assert.deepEqual(errors,[]);
    assert.deepEqual(foreign,[]);
    return {width,mode:grid?'grid':'list',media,radius:geometry.sort[0],nativeSort:true,filter:true,keyboard:true};
  } finally { await context.close(); }
}

(async()=>{
  assert(fs.existsSync(path.join(root,'index.html')), 'Build the frontend before running this test');
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? {executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE} : {});
  try {
    for (const [width,grid,media] of [[390,false,'default'],[390,true,'default'],[1440,true,'default'],[390,false,'forced'],[1440,true,'reduced-transparency']]) {
      console.log(await run(browser,width,grid,media));
    }
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
