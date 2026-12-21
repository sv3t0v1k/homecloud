/* One-use Chromium qualification. Never point it at a company/app origin. */
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { randomBytes, createHash } = require("node:crypto");
const { allowBrowserRequest } = require("./folder-hdd-proof.cjs");
const { observeUpstream } = require("./folder-upstream.cjs");
const { proofClock } = require("./folder-proof-clock.cjs");
const { setTimeout: delay } = require("node:timers/promises");

const work = fs.realpathSync(process.env.HOMECLOUD_BROWSER_WORKDIR ?? ".");
assert.ok(path.isAbsolute(process.env.HOMECLOUD_BROWSER_WORKDIR ?? ""), "Explicit one-use workdir required");
const repo = fs.realpathSync(path.resolve(__dirname, "../../.."));
assert.ok(work !== repo && !work.startsWith(repo + path.sep), "Workdir must be outside checkout");
const privateName = path.join(work, "folder-fixture-private.json");
const privateStat = fs.lstatSync(privateName);
assert.ok(privateStat.isFile() && (privateStat.mode & 0o077) === 0, "Owner-only fixture bootstrap manifest required");
const fixture = JSON.parse(fs.readFileSync(privateName, "utf8"));
assert.match(fixture.id, /^hc-folder-ssd-[a-f0-9]{10}$/);
assert.match(fixture.controlKey, /^[a-f0-9]{48}$/);
assert.equal(fixture.mode, "disposable-dual-filesystem");
const base = new URL(fixture.url);
assert.ok(base.origin === fixture.url && base.protocol === "http:" && base.hostname === "127.0.0.1" &&
  Number(base.port) >= 1024 && Number(base.port) <= 65535, "Exact loopback origin required");

const runtime = process.env.HOMECLOUD_PLAYWRIGHT_DIR;
assert.ok(typeof runtime === "string" && path.isAbsolute(runtime), "Explicit trusted Playwright module required");
const {chromium} = require(runtime);
const folderName = `hc-qa-${fixture.id.slice(-10)}`;
const root = path.join(work, folderName);
const sizes = [19 * 1024 ** 2 + 11, 33 * 1024 ** 2 + 13];
const primaryFilename = "00-resume.txt";
const secondFilename = "01-retry.txt";
const report = { ok:false, stage:"setup", checks:[], limitations:["Disposable virtual ext4/XFS; not a physical throughput test."] };
const seen = { mkdir:[], admission:[], retry:[], complete:[] };
const proofReasons=new Set(["proof-invalid","proof-inventory","proof-receipts","proof-ssd","proof-hdd"]);
report.proof={reason:"not-started",files:0,sessions:0,acks:0};
report.upstream=null;
report.timing=null;
function fault(code) { return Object.assign(Error("Sealed folder fixture assertion"),{fixtureReason:code}); }

let chromiumBrowser, faultError, midway, targetSession, acceptedIndex, resuming=false, dropChunks=false;
let lostMkdir = false, lostAdmission = false, lostCompletion = false, rateLimited = false;

function check(name, data = {}) { report.checks.push({name, ...data}); }
async function ctl(route, body, query = "") {
  const r = await fetch(`${base.origin}/__fixture/${route}${query}`, {
    method: body ? "POST" : "GET",
    headers:{"x-fixture-control":fixture.controlKey,"Content-Type":"application/json"},
    body:body ? JSON.stringify(body) : undefined, redirect:"error", signal:AbortSignal.timeout(45_000),
  });
  if(route==="folder-proof"&&r.status!==200) {
    const failure=await r.json().catch(()=>({}));
    throw fault(proofReasons.has(failure.message)?failure.message:"proof-http");
  }
  assert.equal(r.status, 200, `Owned fixture ${route} requires success`);
  return r.json();
}
async function waitFor(name, deadlineMs, action) {
  const stop = Date.now()+deadlineMs;
  while (Date.now() < stop) {
    if (faultError) throw faultError;
    const value = await action();
    if (value) return value;
    await delay(250);
  }
  throw Error(`Timed out: ${name}`);
}
async function syntheticFolder() {
  const dirs = [folderName];
  const files = [];
  await fsp.mkdir(root, {mode:0o700});
  async function add(relative, size, seed) {
    const target = await fsp.open(path.join(root, ...relative.split("/")), "wx", 0o600);
    const digest = createHash("sha256");
    // Pure test bytes; each path distinct, generated with bounded RAM.
    const block = Buffer.alloc(65536, 65 + seed % 20);
    const tag = Buffer.from(`hc-qa-${seed.toString(10).padStart(6,"0")}\n`);
    tag.copy(block);
    try {
      for (let remaining = size; remaining > 0; remaining -= block.length) {
        const part = block.subarray(0, Math.min(remaining, block.length));
        const result = await target.write(part);
        assert.equal(result.bytesWritten, part.length);
        digest.update(part);
      }
    } finally { await target.close(); }
    files.push({path:`${folderName}/${relative}`,size,digest:digest.digest("hex")});
  }
  await add(primaryFilename, sizes[0], 1);
  await add(secondFilename, sizes[1], 2);
  for (let index=0; index<18; index++) {
    const group = `group-${String(index).padStart(2,"0")}`;
    const nested = `${group}/inner`;
    await fsp.mkdir(path.join(root, nested), {recursive:true,mode:0o700});
    dirs.push(`${folderName}/${group}`, `${folderName}/${nested}`);
    for (let file=0; file<8; file++) await add(`${nested}/file-${file}.txt`, 2600 + index*64 + file, 100 + index*8 + file);
  }
  return {dirs,files};
}
async function serverResponse(route,label) {
  let observed;
  try {observed=await observeUpstream(route,label,value=>{report.upstream=value;});}
  catch {report.upstream={route:label,status:null};throw fault("upstream-fetch");}
  if(observed.verdict==="fatal")throw fault("unexpected-upstream");
  return observed;
}
function chunkIndex(request) {
  const prefix = request.postDataBuffer()?.subarray(0, 2048).toString("utf8") ?? "";
  const index = /^Content-Disposition: form-data; name="chunkIndex"\r?\n\r?\n(\d+)\r?$/im.exec(prefix)?.[1];
  if(index===undefined)throw fault("chunk-index");
  return index;
}
async function simulate(route) {
  const request = route.request();
  const url = new URL(request.url());
  assert.equal(url.origin,base.origin);
  if (request.method() !== "POST") return route.continue();
  const ep = url.pathname;
  if (ep === "/api/v1/files/folders") {
    const data = request.postDataJSON();
    if (data.name !== folderName) return route.continue();
    assert.match(data.requestKey, /^\d{13}\.[0-9a-f-]{36}$/);
    const {response,verdict} = await serverResponse(route,"root-mkdir");
    if(verdict==="transient") return route.fulfill({response});
    const result = await response.json();
    seen.mkdir.push({key:data.requestKey,id:result.data.folderId});
    if (!lostMkdir) { lostMkdir=true; return route.abort("connectionreset"); }
    return route.fulfill({response});
  }
  if (ep === "/api/v1/uploads/session") {
    const data = request.postDataJSON();
    if (data.filename === secondFilename) {
      seen.retry.push(Date.now());
      if (!rateLimited) {
        rateLimited=true;
        return route.fulfill({status:429,contentType:"application/json",headers:{"retry-after":"1"},
          body:JSON.stringify({statusCode:429,message:"Fixture retry later"})});
      }
    }
    if (data.filename !== primaryFilename) return route.continue();
    assert.match(data.requestKey, /^\d{13}\.[0-9a-f-]{36}$/);
    const {response,verdict} = await serverResponse(route,"primary-session");
    if(verdict==="transient") return route.fulfill({response});
    const info = (await response.json()).data;
    assert.ok(typeof info.uploadId === "string");
    if (targetSession !== undefined) assert.equal(info.uploadId,targetSession);
    targetSession = info.uploadId;
    seen.admission.push({key:data.requestKey,id:targetSession});
    if (!lostAdmission) { lostAdmission=true; return route.abort("connectionreset"); }
    return route.fulfill({response});
  }
  if (targetSession && ep === `/api/v1/uploads/session/${targetSession}/chunk`) {
    if (dropChunks) return route.abort("internetdisconnected");
    if (resuming&&chunkIndex(request)===acceptedIndex)throw fault("confirmed-chunk-resent");
    // Let Chromium send multipart bytes natively. route.fetch is used only
    // for the small JSON/empty writes whose successful replies are discarded.
    return route.continue();
  }
  if (targetSession && ep === `/api/v1/uploads/session/${targetSession}/complete`) {
    const {response,verdict} = await serverResponse(route,"primary-complete");
    if(verdict==="transient") return route.fulfill({response});
    seen.complete.push(response.status());
    if (!lostCompletion) { lostCompletion=true; return route.abort("connectionreset"); }
    return route.fulfill({response});
  }
  return route.continue();
}

async function run() {
  const manifest = await syntheticFolder();
  const email = `browser-${randomBytes(8).toString("hex")}@example.test`;
  const password = randomBytes(24).toString("hex");
  const account = await ctl("account",{email,password});
  assert.equal(account.role,"USER");
  assert.ok(Number.isSafeInteger(account.id));
  await ctl("quota",{email});
  const state = () => ctl("folder-state", undefined, `?ownerId=${account.id}`);
  const initial = await state();
  assert.equal(initial.files,0);
  assert.equal(initial.storageUsed,"0");
  assert.equal(initial.sessions.length,0);
  assert.equal(new Set(initial.devices).size,3);
  const executablePath = process.env.HOMECLOUD_CHROMIUM_BINARY;
  chromiumBrowser = await chromium.launch({headless:true,chromiumSandbox:true,...(executablePath ? {executablePath} : {})});
  const context = await chromiumBrowser.newContext({serviceWorkers:"block"});
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  const allowedNames = new Set(manifest.dirs.map(name => name.split("/").at(-1)));
  const allowedFiles = new Set(manifest.files.map(file => file.path.split("/").at(-1)));
  await context.route("**/*", async route => {
    try {
      const request = route.request(), url = new URL(request.url());
      const type = (request.headers()["content-type"] ?? "").toLowerCase();
      const data = type.startsWith("application/json") ? request.postDataJSON() : undefined;
      if (!allowBrowserRequest({origin:base.origin,url:request.url(),method:request.method(),
          resource:request.resourceType(),data,allowedNames,allowedFiles,credential:{email,password}})) {
        throw fault("route-denied");
      }
      if (!url.pathname.startsWith("/api/v1/")) return route.continue();
      await simulate(route);
    }
    catch (error) { faultError ??= error; await route.abort().catch(() => {}); }
  });
  context.on("response", response => {
    if (!targetSession || midway || response.status() !== 200 || response.request().method() !== "POST") return;
    if (response.url() !== `${base.origin}/api/v1/uploads/session/${targetSession}/chunk`) return;
    try {
      acceptedIndex=chunkIndex(response.request());
      assert.equal(acceptedIndex,"0");
      // A genuine browser multipart POST was acknowledged. Block the next
      // part before a refresh, then prove this confirmed part is not sent again.
      dropChunks=true;
      midway=true;
    } catch (error) { faultError ??= error; }
  });
  // This is the actual login form and browser file input, not a direct API upload.
  await page.goto(`${base.origin}/login`);
  await page.getByLabel("Электронная почта").fill(email);
  await page.getByLabel("Пароль",{exact:true}).fill(password);
  await page.getByRole("button",{name:"Войти",exact:true}).click();
  const input = page.getByLabel("Выбрать папку для загрузки",{exact:true});
  await input.waitFor({state:"attached"});
  report.stage="actual-folder-selection";
  await input.setInputFiles(root);
  report.stage="accepted-chunk-before-reload";
  const partial = await waitFor("durable first chunk",120_000,async () => {
    if (!midway) return false;
    const selected = (await state()).sessions.find(item => item.uploadId === targetSession);
    return selected && selected.uploadedCount > 0 && selected.uploadedCount < selected.totalChunks ? selected : false;
  });
  assert.ok(lostMkdir && lostAdmission);
  assert.ok(seen.mkdir.length >= 2 && seen.admission.length >= 2);
  assert.equal(new Set(seen.mkdir.map(item=>item.key)).size,1);
  assert.equal(new Set(seen.mkdir.map(item=>item.id)).size,1);
  assert.equal(new Set(seen.admission.map(item=>item.key)).size,1);
  assert.equal(new Set(seen.admission.map(item=>item.id)).size,1);
  check("actual-browser-lost-mkdir-and-session-ack-replayed", {confirmedChunks:partial.uploadedCount});
  await page.reload();
  await input.waitFor({state:"attached"});
  resuming=true;
  dropChunks=false;
  await input.setInputFiles(root);
  report.stage="irreversible-publish-proof-on-fixture-hdd";
  const finishClock=proofClock();
  let proof;
  for(;;) {
    if(faultError)throw faultError;
    Object.assign(report.timing??={chunks:0},finishClock.evaluate());
    if(report.timing.stop!=="none")throw fault("proof-budget");
    const result=await sampleProof();
    if(result) {proof=result;break;}
    await delay(1000);
  }
  async function sampleProof() {
    const current = await state();
    for(const n of [current.files,current.sessions.length,seen.complete.length])
      if(!Number.isSafeInteger(n)||n<0||n>1000)throw fault("count-shape");
    Object.assign(report.proof,{files:current.files,sessions:current.sessions.length,acks:seen.complete.length});
    let chunks=0;
    for(const session of current.sessions) {
      if(!Number.isSafeInteger(session.uploadedCount)||session.uploadedCount<0||session.uploadedCount>1000)
        throw fault("count-shape");
      chunks+=session.uploadedCount;
    }
    if(chunks>1000)throw fault("count-shape");
    Object.assign(report.timing,finishClock.observe(current.files,current.sessions.length,chunks),{chunks});
    if(report.timing.stop!=="none")throw fault("proof-budget");
    if (current.files > manifest.files.length || current.sessions.length > manifest.files.length)
      throw fault("duplicate");
    if (current.files !== manifest.files.length || current.sessions.length !== manifest.files.length) {
      report.proof.reason="await-transfer"; return false;
    }
    if(seen.complete.length < 2 || !lostCompletion) {
      report.proof.reason="await-completion-ack"; return false;
    }
    let result;
    try { result=await ctl("folder-proof",{ownerId:account.id,...manifest}); }
    catch(error) { report.proof.reason=error.fixtureReason??"proof-http"; return false; }
    // A long HTTP proof request cannot turn an already expired budget into PASS.
    Object.assign(report.timing,finishClock.evaluate());
    if(report.timing.stop!=="none")throw fault("proof-budget");
    report.proof.reason="proof-verified"; return result;
  }
  report.stage="post-proof-assertions";
  assert.equal(proof.files,manifest.files.length);
  assert.equal(proof.folders,manifest.dirs.length);
  assert.equal(proof.bytes,manifest.files.reduce((sum,file)=>sum+file.size,0));
  assert.equal(proof.sessionReceipts,proof.files);
  assert.equal(proof.folderReceipts,proof.folders);
  assert.equal(new Set(proof.devices).size,3);
  assert.ok(rateLimited && seen.retry.length >= 2 && seen.retry[1]-seen.retry[0] >= 1000, "Retry-After respected");
  assert.equal(new Set(seen.admission.map(item=>item.id)).size,1);
  report.stage="ui-completion";
  const dock = page.getByRole("button",{name:"Пульт загрузок",exact:true});
  await dock.waitFor();
  if (await dock.getAttribute("aria-expanded") === "false") await dock.click();
  const row = page.locator(`li[data-upload-state="completed"][aria-label="Загрузка: ${primaryFilename}"]`);
  await row.getByText("Готово",{exact:true}).waitFor();
  check("large-nested-browser-folder-reloaded-and-finalized-on-hdd",{
    folders:proof.folders, files:proof.files, bytes:proof.bytes, distinctDevices:3,
    retryAfterMs:seen.retry[1]-seen.retry[0], nativeCompleteResponses:seen.complete.length,
    previouslyAcceptedPartNotResent:true,
  });
  report.stage="complete"; report.ok=true;
}
run().catch(error => {
  // Store stage/result only, never raw request bodies, tokens, cookies or temporary root paths.
  if(new Set(["count-shape","duplicate","route-denied","unexpected-upstream","upstream-fetch","chunk-index","confirmed-chunk-resent"]).has(error.fixtureReason))
    report.proof.reason=error.fixtureReason;
  console.error(`Folder browser fixture failed in ${report.stage}: ${error.name}`);
  process.exitCode=1;
}).finally(async () => {
  try { await chromiumBrowser?.close(); }
  finally {
    fs.writeFileSync(path.join(work,"folder-browser-result.json"), JSON.stringify(report,null,2)+"\n", {mode:0o600,flag:"wx"});
    console.log(JSON.stringify(report));
  }
});
