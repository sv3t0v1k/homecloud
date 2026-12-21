/* Only the disposable API boot fixture reports these finite diagnostic labels. */
"use strict";
const fs=require("node:fs");
const phases=new Set(["dependencies","guard","mount-layout","environment","ssd-mapping","ssd-layout",
  "pg-connect","pg-schema","migration-load","migration-connect","migration-apply","migration-close",
  "nest-load","nest-create","nest-validation","nest-middleware","nest-schema","nest-routes","listen","ready"]);
const errors=new Set(["MODULE_NOT_FOUND","ERR_DLOPEN_FAILED","EACCES","EPERM","ENOENT","EEXIST","EINVAL","ELOOP","EROFS",
  "ECONNREFUSED","ENOTFOUND","EAI_AGAIN","ETIMEDOUT","ECONNRESET","EADDRINUSE","ERR_ASSERTION",
  "28P01","3D000","3F000","42501","42P01","42703","23505","55000"]);
function writeReceipt(receipt,target="/tmp/folder-api-bootstrap-verdict") {
  const fd=fs.openSync(target,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK,0o600);
  try {
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.uid!==process.getuid()||stat.nlink!==1||(stat.mode&0o077)!==0||stat.size>64) return;
    if(Buffer.byteLength(receipt)>64) return;
    fs.ftruncateSync(fd,0);
    fs.writeFileSync(fd,receipt);
  } finally {fs.closeSync(fd);}
}
function install(write=writeReceipt) {
  function bestEffort(receipt) {try {write(receipt);} catch {} }
  let phase="dependencies";
  function mark(next) {
    if(!phases.has(next)) { throw Error("Unexpected fixture boot phase"); }
    phase=next; bestEffort(phase+":pending\n");
  }
  function failed(error) {
    const safe=errors.has(error?.code)?error.code:"other";
    bestEffort(phase+":"+safe+"\n");
  }
  mark(phase);
  process.on("uncaughtExceptionMonitor",failed);
  return {mark,failed};
}
module.exports={install,writeReceipt,phases,errors};
