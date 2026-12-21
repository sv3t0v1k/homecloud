"use strict";
const test=require("node:test"),assert=require("node:assert/strict"), cp=require("node:child_process");
const path=require("node:path"),fs=require("node:fs"),os=require("node:os");
test("bootstrap verdict captures known synchronous native/PG error and rejects secret message/substitution",()=>{
 const helper=path.join(__dirname,"folder-api-bootstrap.cjs");
 const result=cp.spawnSync(process.execPath,["-e",`
   const d=require(${JSON.stringify(helper)}).install(s=>process.stdout.write(s));
   d.mark("pg-connect");
   d.failed({message:"sensitive runtime text",code:"EAI_AGAIN"});
   d.failed({message:"sensitive runtime text",code:"private unexpected string"});
   d.mark("migration-apply");
   throw Object.assign(new Error("synthetic but private stderr"),{code:"42501"});
 `],{encoding:"utf8"});
 assert.equal(result.status,1);
 assert.equal(result.stdout,"dependencies:pending\npg-connect:pending\npg-connect:EAI_AGAIN\npg-connect:other\nmigration-apply:pending\nmigration-apply:42501\n");
 assert.doesNotMatch(result.stdout,/private|sensitive/);
});
test("unusable diagnostic path and symlink never prevent the original startup code",()=>{
 const helper=path.join(__dirname,"folder-api-bootstrap.cjs");
 const base=fs.mkdtempSync(path.join(os.tmpdir(),"hc-bootstrap-fault-"));
 try {
   const sentinel=path.join(base,"sentinel"), symlink=path.join(base,"marker"), fresh=path.join(base,"fresh");
   fs.writeFileSync(sentinel,"untouched",{mode:0o600}); fs.symlinkSync(sentinel,symlink);
   const child=cp.spawnSync(process.execPath,["-e",`
     const {install,writeReceipt}=require(${JSON.stringify(helper)});
     const observer=install(value=>writeReceipt(value,process.argv[1]));
     observer.mark("pg-connect");
     observer.failed({code:"ENOTFOUND"});
     observer.mark("ready");
     console.log("FIXTURE_STARTUP_CONTINUED");
   `,symlink],{encoding:"utf8"});
   assert.equal(child.status,0);
   assert.equal(child.stdout,"FIXTURE_STARTUP_CONTINUED\n");
   assert.equal(fs.readFileSync(sentinel,"utf8"),"untouched");
   const missing=cp.spawnSync(process.execPath,["-e",`
     const {install,writeReceipt}=require(${JSON.stringify(helper)});
     const watcher=install(value=>writeReceipt(value,process.argv[1]));
     watcher.mark("ready");
   `,path.join(base,"nonexistent-parent","marker")],{encoding:"utf8"});
   assert.equal(missing.status,0);
   const {writeReceipt}=require("./folder-api-bootstrap.cjs");
   writeReceipt("ready:pending\n",fresh);
   assert.equal(fs.readFileSync(fresh,"utf8"),"ready:pending\n");
   assert.equal(fs.statSync(fresh).mode&0o777,0o600);
 } finally {fs.rmSync(base,{recursive:true,force:true});}
});
