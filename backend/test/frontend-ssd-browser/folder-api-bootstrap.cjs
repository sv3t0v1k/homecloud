/* Only the disposable API boot fixture reports these finite diagnostic labels. */
"use strict";
const fs=require("node:fs");
const phases=new Set(["dependencies","guard","mount-layout","environment","ssd-mapping","ssd-layout",
  "pg-connect","pg-schema","migration-load","migration-connect","migration-apply","migration-close",
  "nest-load","nest-create","nest-validation","nest-middleware","nest-schema","nest-routes","listen","ready"]);
const errors=new Set(["MODULE_NOT_FOUND","ERR_DLOPEN_FAILED","EACCES","EPERM","ENOENT","EEXIST","EINVAL","ELOOP","EROFS",
  "ECONNREFUSED","ENOTFOUND","EAI_AGAIN","ETIMEDOUT","ECONNRESET","EADDRINUSE","ERR_ASSERTION",
  "28P01","3D000","3F000","42501","42P01","42703","23505","55000"]);
function install(write=receipt=>{
  fs.writeFileSync("/tmp/folder-api-bootstrap-verdict",receipt,{mode:0o600,flag:"w"});
}) {
  let phase="dependencies";
  function mark(next) {
    if(!phases.has(next)) { throw Error("Unexpected fixture boot phase"); }
    phase=next; write(phase+":pending\n");
  }
  function failed(error) {
    const safe=errors.has(error?.code)?error.code:"other";
    try {write(phase+":"+safe+"\n");} catch {}
  }
  mark(phase);
  process.on("uncaughtExceptionMonitor",failed);
  return {mark,failed};
}
module.exports={install,phases,errors};
