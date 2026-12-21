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
