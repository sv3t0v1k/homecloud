'use strict';

// Rasterize the existing HomeCloud brand mark. No network resources or new
// dependencies; use the local Playwright Chromium already used for browser QA.
// HOMECLOUD_PLAYWRIGHT_MODULE=/path/to/playwright node scripts/generate-pwa-icons.cjs
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.HOMECLOUD_PLAYWRIGHT_MODULE || 'playwright');
const publicDir = path.resolve(__dirname, '../frontend/public');
const logo = fs.readFileSync(path.join(publicDir, 'favicon.svg'), 'utf8');
const original = logo.match(/<path\b[^>]*\bfill="([#a-fA-F0-9]+)"[^>]*\bd="([a-zA-Z0-9., +\-]+)"\s*\/>/);
assert(original, 'Expected one existing vector cloud mark in favicon.svg');
const icons = [
  ...[192,512,1024].map(size=>({name:`icon-${size}.png`,size,scale:.86})),
  ...[192,512].map(size=>({name:`icon-maskable-${size}.png`,size,scale:.74})),
  {name:'apple-touch-icon.png',size:180,scale:.8},
];
(async()=>{
  const browser=await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{});
  try {
    const page=await browser.newPage({deviceScaleFactor:1});
    // Deliberately square and opaque; OS applies its own corner mask.
    for (const {name,size,scale} of icons){
      await page.setViewportSize({width:size,height:size});
      await page.setContent(`<html><body style="margin:0"><svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" style="display:block"><defs><linearGradient id="olive" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#b2ce7d"/><stop offset=".58" stop-color="#9fbe63"/><stop offset="1" stop-color="#91af58"/></linearGradient></defs><rect width="24" height="24" fill="url(#olive)"/><path id="mark" fill="${original[1]}" d="${original[2]}"/></svg></body></html>`);
      await page.evaluate(scale=>{const mark=document.getElementById('mark'),bounds=mark.getBBox();mark.setAttribute('transform',`translate(12 12) scale(${scale}) translate(${-bounds.x-bounds.width/2} ${-bounds.y-bounds.height/2})`);},scale);
      await page.screenshot({path:path.join(publicDir,name),omitBackground:false});
      console.log(`${name} ${size}x${size}`);
    }
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
