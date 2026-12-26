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
  const mobile = width <= 700;
  const context = await browser.newContext({viewport:{width,height:844},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block',colorScheme:'dark'});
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
    if (media === 'reduced-motion') await page.emulateMedia({reducedMotion:'reduce'});
    if (media === 'reduced-transparency') {
      const session = await context.newCDPSession(page);
      await session.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-transparency',value:'reduce'}]});
    }
    await page.goto(origin + '/files');
    await page.getByRole('searchbox',{name:'Фильтр по имени в этой папке'}).waitFor();
    const toggle=page.getByRole('button',{name:'Вид плиткой',exact:true});
    const criterion=()=>page.getByRole('button',{name:/^Критерий сортировки:/});
    const currentMode=()=>toggle.getAttribute('aria-pressed');
    if(process.env.HOMECLOUD_TOOLBAR_TRACE)await page.evaluate(()=>{window.__toolbarTrace=[];for(const type of ['pointerdown','pointerup','click','gotpointercapture','lostpointercapture'])document.addEventListener(type,event=>window.__toolbarTrace.push({type,target:event.target instanceof Element?event.target.tagName+':'+event.target.className:String(event.target),trusted:event.isTrusted,viewPointer:getComputedStyle(document.documentElement,'::view-transition').pointerEvents,xy:[event.clientX,event.clientY],state:document.querySelector('.view-switch')?.getAttribute('aria-pressed'),transition:document.querySelector('.directory-list')?.dataset.viewCrossfade||null}),true);});
    const expectMode=async enabled=>{
      try {await page.waitForFunction(value=>document.querySelector('.view-switch')?.getAttribute('aria-pressed')===String(value)&&document.querySelector('.directory-list')?.classList.contains('directory-grid')===value,enabled,{timeout:5000});} catch(error){console.error('Expected mode',enabled,'actual',await currentMode(),'trace',JSON.stringify(await page.evaluate(()=>window.__toolbarTrace||[])));throw error;}
      assert.equal(await currentMode(),String(enabled));
    };
    await expectMode(false);
    assert.equal(await toggle.locator('svg').count(),2);
    assert.equal(await toggle.locator('button').count(),0,'one focusable control, not segmented buttons');
    if(!mobile)assert.equal(await criterion().isVisible(),false,'desktop list retains column sorting');
    const box=await toggle.boundingBox(); assert(box&&box.width===96&&box.height===52,JSON.stringify(box));
    const point=offset=>({x:box.x+offset,y:box.y+box.height/2});
    const clickPoint=async offset=>{const {x,y}=point(offset);if(mobile)await page.touchscreen.tap(x,y);else await page.mouse.click(x,y);};
    if(!mobile){
      await page.mouse.move(point(70).x,point(70).y); assert.equal(await currentMode(),'false');
      await page.mouse.move(point(25).x,point(25).y); assert.equal(await currentMode(),'false');
    }
    let mode=false;
    // Same physical left/right area repeated, plus the seam between the icons.
    for(const offset of [25,25,70,70,48,48]){
      const currentBox=await toggle.boundingBox();
      assert.equal(currentBox.x,box.x);assert.equal(currentBox.y,box.y,'switch does not jump during view changes');
      if(process.env.HOMECLOUD_TOOLBAR_TRACE)console.log('CLICK',width,offset,'from',mode);
      await clickPoint(offset);mode=!mode;await expectMode(mode);
    }
    // Rapid repeat without waiting for the browser to finish the crossfade.
    await clickPoint(25);await clickPoint(25);
    await page.waitForTimeout(700);await expectMode(false);
    for(const offset of [25,70,48]) await clickPoint(offset);
    await page.waitForTimeout(700);await expectMode(true);
    for(const offset of [48,70,25]) await clickPoint(offset);
    await page.waitForTimeout(700);await expectMode(false);
    if(!mobile){
      // A drag beginning near the toggle while its next view is pending must
      // not be mistaken for another activation by the capture recovery.
      await clickPoint(25);
      await page.mouse.move(point(70).x,point(70).y);
      await page.mouse.down();
      await page.mouse.move(point(70).x,point(70).y+100,{steps:5});
      await page.mouse.up();
      await page.waitForTimeout(700);await expectMode(true);
      await clickPoint(48);await expectMode(false);
    }
    await toggle.focus();await page.keyboard.press('Space');await expectMode(true);
    if(media==='reduced-motion'){
      const motion=await page.evaluate(()=>({transition:getComputedStyle(document.querySelector('.view-switch'),'::before').transitionDuration,crossfade:document.querySelector('.directory-list').dataset.viewCrossfade||null}));
      assert(Number.parseFloat(motion.transition)<.001,'reduced-motion respects the existing near-zero global duration');assert.equal(motion.crossfade,null);
    }else if(await page.evaluate(()=>Boolean(document.startViewTransition))){
      const motion=await page.evaluate(()=>({crossfade:document.querySelector('.directory-list').dataset.viewCrossfade,old:getComputedStyle(document.documentElement,'::view-transition-old(homecloud-directory-view)').animationDuration,fresh:getComputedStyle(document.documentElement,'::view-transition-new(homecloud-directory-view)').animationDuration}));
      assert.equal(motion.crossfade,'true','preserve existing two-snapshot crossfade');assert.equal(motion.old,'0.6s');assert.equal(motion.fresh,'0.6s');
    }
    await page.keyboard.press('Enter');await expectMode(false);
    if(grid) {await toggle.click();await expectMode(true);}
    const select=criterion(); await select.waitFor();
    const geometry = await page.evaluate(() => {
      const filter = document.querySelector('.directory-filter');
      const select = document.querySelector('.directory-sort-trigger');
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
    const rowNames=()=>page.locator('.directory-list .directory-row .file-name').allTextContents();
    assert.deepEqual(await rowNames(),['alpha.txt','zeta.txt']);
    await select.focus();await page.keyboard.press('ArrowDown');
    const menu=page.getByRole('menu',{name:'Критерий сортировки'}); await menu.waitFor();
    const options=menu.getByRole('menuitemradio');
    assert.deepEqual(await options.allTextContents(),['Название','Тип','Размер','Изменено']);
    assert.equal(await options.first().getAttribute('aria-checked'),'true');
    assert.equal(await page.evaluate(()=>document.activeElement?.textContent),'Название');
    const popup=await menu.boundingBox();assert(popup&&popup.x>=0&&popup.x+popup.width<=width&&popup.y>=0&&popup.y+popup.height<=844,JSON.stringify({popup,width,grid,media,visual:await page.evaluate(()=>({innerWidth,innerHeight,scrollY,visualWidth:visualViewport?.width,visualHeight:visualViewport?.height,style:document.querySelector('.directory-sort-popover')?.getAttribute('style')}))}));
    assert((await options.first().boundingBox()).height>=44);
    if(process.env.HOMECLOUD_TOOLBAR_SCREENSHOTS&&media==='default'){
      // Synthetic files only, no user information.
      await page.waitForTimeout(500); // capture the settled LG appearance, not its existing entrance fade
      await page.screenshot({path:path.join(process.env.HOMECLOUD_TOOLBAR_SCREENSHOTS,`hc-toolbar-${width}-${grid?'grid':'list'}.png`)});
    }
    await page.keyboard.press('End');await page.keyboard.press('ArrowUp');
    assert.equal(await page.evaluate(()=>document.activeElement?.textContent),'Размер');
    await page.keyboard.press('Enter');await menu.waitFor({state:'hidden'});
    await page.waitForFunction(()=>document.querySelector('.directory-list .directory-row .file-name')?.textContent==='zeta.txt');
    assert.deepEqual(await rowNames(),['zeta.txt','alpha.txt']);
    assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('aria-label')),'Критерий сортировки: Размер');
    await select.click();await menu.waitFor();assert.equal(await menu.getByRole('menuitemradio',{name:'Размер'}).getAttribute('aria-checked'),'true');
    await page.keyboard.press('Space');await menu.waitFor({state:'hidden'});assert.deepEqual(await rowNames(),['zeta.txt','alpha.txt'],'reselect current criterion does not reverse');
    await page.getByRole('button',{name:'По возрастанию. Сменить направление'}).click();
    assert.deepEqual(await rowNames(),['alpha.txt','zeta.txt']);
    await select.click();await menu.waitFor();await page.keyboard.press('Escape');await menu.waitFor({state:'hidden'});
    assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('aria-label')),'Критерий сортировки: Размер');
    const filter=page.getByRole('searchbox',{name:'Фильтр по имени в этой папке'});
    await select.click();await menu.waitFor();await filter.click();await menu.waitFor({state:'hidden'});
    await filter.fill('zeta');assert.deepEqual(await rowNames(),['zeta.txt']);
    await select.click();await menu.waitFor();await page.keyboard.press('Tab');await menu.waitFor({state:'hidden'});
    assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('aria-label')),'По убыванию. Сменить направление');
    await filter.fill('');
    if(!mobile){
      await toggle.click();await expectMode(false);
      assert.equal(await criterion().isVisible(),false);
      const sizeHeader=page.getByRole('button',{name:'Сортировать: Размер'});
      assert.equal(await page.locator('th[aria-sort]').getAttribute('aria-sort'),'descending');
      await sizeHeader.click();assert.deepEqual(await rowNames(),['zeta.txt','alpha.txt']);
      assert.equal(await page.locator('th[aria-sort]').getAttribute('aria-sort'),'ascending');
    }
    if(process.env.HOMECLOUD_TOOLBAR_TRACE){const trace=await page.evaluate(()=>window.__toolbarTrace||[]);console.log('Native pointer-capture trace',{capture:trace.filter(e=>e.type==='gotpointercapture'&&String(e.target).startsWith('BUTTON:view-switch')).length,allClicksTrusted:trace.filter(e=>e.type==='click').every(e=>e.trusted)});}
    assert.deepEqual(errors,[]);
    assert.deepEqual(foreign,[]);
    return {width,mode:grid?'grid':'list',media,radius:geometry.sort[0],sortPopover:true,filter:true,keyboard:true,oneToggle:true,crossfadePreserved:true};
  } finally { await context.close(); }
}

(async()=>{
  assert(fs.existsSync(path.join(root,'index.html')), 'Build the frontend before running this test');
  const browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? {executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE} : {});
  try {
    const cases=[[390,false,'default'],[390,true,'default'],[1440,true,'default'],[390,false,'forced'],[1440,true,'reduced-transparency'],[390,false,'reduced-motion']].filter(v=>!process.env.HOMECLOUD_TOOLBAR_CASE||v.join(':')===process.env.HOMECLOUD_TOOLBAR_CASE);
    assert(cases.length,'No matching toolbar test case');
    for (const [width,grid,media] of cases) {
      console.log(await run(browser,width,grid,media));
    }
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
