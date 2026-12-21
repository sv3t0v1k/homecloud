"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { mkdir, mkdtemp, rm, symlink, writeFile } = require("node:fs/promises");
const { createHash } = require("node:crypto");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { inspectMountLayout, proveFolder, allowBrowserRequest } = require("./folder-hdd-proof.cjs");
const mount = (num, root) => `29 22 254:${num} / ${root} rw,relatime - ext4 /dev/vd${num} rw`;
const sha256 = value => createHash("sha256").update(value).digest("hex");

test("accepts three actual distinct ext4 mounts and rejects wrong type or a shared kernel device", () => {
  const snapshot = [mount(1, "/storage"), mount(2, "/ssd"), mount(3, "/pg-data")].join("\n");
  assert.deepEqual(inspectMountLayout(snapshot, ["/storage", "/ssd", "/pg-data"]), ["254:1", "254:2", "254:3"]);
  assert.throws(() => inspectMountLayout(snapshot.replace("254:3", "254:2"), ["/storage", "/ssd", "/pg-data"]), /distinct/);
  assert.throws(() => inspectMountLayout(snapshot.replace("ext4 /dev/vd3", "overlay /dev/vd3"), ["/storage", "/ssd", "/pg-data"]), /ext4/);
});

test("checks folder/receipt/content, rejects duplicate or substituted paths", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hc-folder-proof-"));
  try {
    await mkdir(path.join(root, "10"));
    const bytes = Buffer.from("data");
    const storagePath = path.join(root, "10", "final");
    await writeFile(storagePath, bytes);
    const folders = [{id:1, parentId:null, name:"hc-qa-folder"}, {id:2, parentId:1, name:"group"}];
    const files = [{id:3, parentId:2, name:"file.txt", size:4, storagePath, objectKey:"10/final",
      uploadId:"first", ownerId:10, storageLocationId:"hdd", workspaceId:"ssd", sessionStatus:"completed",
      operationState:"committed", cleanupState:"cleaned"}];
    const expect = { ownerId:10, initialStorageUsed:"0", hddId:"hdd", ssdId:"ssd", root,
      dirs:["hc-qa-folder", "hc-qa-folder/group"],
      files:[{path:"hc-qa-folder/group/file.txt", size:4, digest:sha256(bytes)}] };
    const snapshot = {folders, files, storageUsed:"4", pending:0};
    const summary = await proveFolder(snapshot, {...expect, initialStorageUsed:"0"});
    assert.deepEqual(summary, {folders:2, files:1, bytes:4});
    await assert.rejects(() => proveFolder({folders, files:[...files, {...files[0], id:4}]}, expect), /inventory|duplicate/);
    await assert.rejects(() => proveFolder({folders, files:[{...files[0], cleanupState:"pending"}]}, expect), /durable/);
    const orphan = path.join(root,"10","orphan");
    await writeFile(orphan, bytes);
    await assert.rejects(() => proveFolder(snapshot, expect), /orphan/i);
    await rm(orphan);
    await assert.rejects(() => proveFolder({...snapshot, storageUsed:"5"}, expect), /quota/i);
    await assert.rejects(() => proveFolder({...snapshot, pending:1}, expect), /pending/i);
    await writeFile(storagePath, Buffer.from("evil"));
    await assert.rejects(() => proveFolder(snapshot, expect), /digest/);
    await rm(storagePath);
    await symlink(path.join(root, "outside"), storagePath);
    await assert.rejects(() => proveFolder(snapshot, expect));
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("only permitted fixture origin, assets, read and synthetic writes can reach network", () => {
  const origin = "http://127.0.0.1:3000", id = "550e8400-e29b-41d4-a716-446655440000";
  const request = (method, url, data, resource="xhr") => allowBrowserRequest({
    origin, method, url:new URL(url,origin).href, resource, data,
    allowedNames:new Set(["hc-qa-demo","group-00","inner"]), allowedFiles:new Set(["sample.txt"]),
    credential:{email:"synthetic@example.test",password:"synthetic"},
  });
  assert.equal(request("GET","/login",null,"document"),true);
  assert.equal(request("GET","/assets/index-A0b.js",null,"script"),true);
  for (const read of ["/api/v1/uploads/limits","/api/v1/uploads/sessions","/api/v1/uploads/session/"+id,
    "/api/v1/users/me","/api/v1/files?parentId=7","/api/v1/files/folders","/api/v1/files/folders/7",
    "/api/v1/files/storage-info","/api/v1/external-libraries"]) assert.equal(request("GET",read),true,read);
  assert.equal(request("POST","/api/v1/auth/login",{email:"synthetic@example.test",password:"synthetic"}),true);
  assert.equal(request("POST","/api/v1/auth/refresh",{refreshToken:"fixture-issued"}),true);
  assert.equal(request("POST","/api/v1/files/folders",{name:"inner",requestKey:"1797522742000."+id}),true);
  assert.equal(request("POST","/api/v1/uploads/session",{filename:"sample.txt",requestKey:"1797522742000."+id}),true);
  assert.equal(request("POST","/api/v1/uploads/session/"+id+"/chunk"),true);
  for (const [method,url,data] of [
    ["GET","https://example.test/"], ["GET","/__fixture/state"], ["GET","/api/v1/unknown"],
    ["DELETE","/api/v1/uploads/session/"+id], ["POST","/api/v1/files/folders",{name:"outside",requestKey:"1797522742000."+id}],
    ["POST","/api/v1/uploads/session",{filename:"outside",requestKey:"1797522742000."+id}], ["POST","/api/v1/uploads/session",{filename:"sample.txt",requestKey:id}], ["POST","/api/v1/admin"], ["POST","/api/v1/uploads/limits"], ["GET","/api/v1/uploads/limits/unknown"],
    ["POST","/api/v1/auth/login",{email:"other@example.test",password:"synthetic"}],
  ]) assert.equal(request(method,url,data),false,url);
});

test("SSD clean receipts allow only an absent or empty owned directory and zero chunk rows", async () => {
  const {proveCleanSsd}=require("./folder-hdd-proof.cjs");
  const uid="550e8400-e29b-41d4-a716-446655440000";
  const ss=await mkdtemp(path.join(tmpdir(),"hc-ssd-proof-"));
  const file=path.join(ss,uid);
  const transfer={uploadId:uid,tempPath:file,status:"completed",chunkCount:0};
  try {
    assert.equal(await proveCleanSsd([transfer],ss),1);
    await mkdir(file);
    assert.equal(await proveCleanSsd([transfer],ss),1);
    await assert.rejects(proveCleanSsd([{...transfer,chunkCount:1}],ss),/durable chunk rows/);
    await assert.rejects(proveCleanSsd([{...transfer,status:"uploading"}],ss),/session not completed/);
    await assert.rejects(proveCleanSsd([{...transfer,uploadId:"550e8400-e29b-41d4-a716-446655440001"}],ss),/owner path/);
    await writeFile(path.join(file,"unknown"),"payload");
    await assert.rejects(proveCleanSsd([transfer],ss),/Residual SSD payload/);
    await rm(file,{recursive:true});
    await symlink(ss,file);
    await assert.rejects(proveCleanSsd([transfer],ss));
    await rm(file);
    const provisionedDev=await require("node:fs/promises").stat(ss,{bigint:true});
    await assert.rejects(proveCleanSsd([],ss,provisionedDev.dev+1n),/SSD device changed/);
  } finally {await rm(ss,{recursive:true,force:true});}
});

test("upstream observation counts only exact native ACK and preserves real transfer failures",async()=>{
  const {observeUpstream,upstreamVerdict}=require("./folder-upstream.cjs");
  const assert=require("node:assert/strict"), http=require("node:http");
  const active=http.createServer((req,res)=>{
    const code=Number(req.url.slice(1));res.writeHead(code,{"Retry-After":"3","Content-Type":"text/plain"});res.end("synthetic transfer");
  });
  await new Promise(resolve=>active.listen(0,"127.0.0.1",resolve));
  try {
    const memo=[];
    for(const [label,status,expected] of [
      ["root-mkdir",201,"ack"],["primary-session",201,"ack"],["primary-complete",200,"ack"],
      ["root-mkdir",429,"transient"],["primary-session",503,"transient"],["primary-complete",503,"transient"],
      ["root-mkdir",200,"fatal"],["primary-session",409,"fatal"],["primary-complete",201,"fatal"],
      ["primary-complete",500,"fatal"],["root-mkdir",404,"fatal"],
    ]) {
      let precise;
      const response=await observeUpstream({fetch:async opts=>{
        assert.equal(opts.maxRedirects,0);
        const raw=await fetch(`http://127.0.0.1:${active.address().port}/${status}`,{redirect:"manual"});
        precise={status:()=>raw.status,raw};
        return precise;
      }},label,value=>memo.push(value));
      assert.equal(response.response,precise);
      assert.equal(response.verdict,expected);
      assert.equal(response.response.raw.headers.get("retry-after"),"3");
      assert.equal(await response.response.raw.text(),"synthetic transfer");
      if(expected!=="ack")assert.deepEqual(memo.at(-1),{route:label,status});
    }
    assert.equal(memo.length,8);
    assert.throws(()=>upstreamVerdict("unapproved-route",201));
    assert.throws(()=>upstreamVerdict("root-mkdir",601));
  } finally {await new Promise(resolve=>active.close(resolve));}
});

test("bounded proof tracks durable advance, detects silent stalls, and caps continuous progress",()=>{
  const {proofClock,HARD_MS,QUIET_MS}=require("./folder-proof-clock.cjs");
  const assert=require("node:assert/strict");
  let time=0;
  let clock=proofClock(()=>time);
  clock.observe(0,1,1);
  time=QUIET_MS-1; assert.equal(clock.observe(0,1,1).stop,"none");
  time=QUIET_MS; assert.equal(clock.observe(0,0,0).stop,"no-progress");
  clock=proofClock(()=>time);
  clock.observe(0,1,1);
  time+=QUIET_MS-1; assert.equal(clock.observe(0,1,2).quietSec,0);
  time+=QUIET_MS; assert.equal(clock.observe(0,1,2).stop,"no-progress");
  clock=proofClock(()=>time);
  const started=time;
  for(let n=1;n<9;n++){time=started+n*100000;assert.equal(clock.observe(n,n,n).stop,"none");}
  time=started+HARD_MS;
  assert.equal(clock.observe(9,9,9).stop,"deadline");
  assert.throws(()=>clock.observe(9,9,NaN));
  time--;
  assert.throws(()=>clock.evaluate());
});
