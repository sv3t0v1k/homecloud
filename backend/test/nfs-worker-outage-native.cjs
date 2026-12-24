'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const {setTimeout:delay}=require('node:timers/promises');
const {NfsWorkerSupervisor}=require('../dist/external-libraries/nfs/nfs-supervisor.js');
assert.equal(os.hostname(),'hc110-nfs-lab');assert.equal(process.getuid(),1001);
const request=JSON.parse(fs.readFileSync('/var/tmp/hc110-nfs-product/proof-request.json','utf8'));
(async()=>{
  const worker=new NfsWorkerSupervisor(undefined,{timeoutMs:1300,maxRequestBytes:16*1024,maxReplyBytes:512*1024});
  let ticks=0;const timer=setInterval(()=>ticks++,25);const start=Date.now();
  try{
    await assert.rejects(worker.run('one',request),/deadline/i);
    assert.ok(Date.now()-start<3500&&ticks>=10);
    const occupied=worker.activeCount===1;
    if(occupied)await assert.rejects(worker.run('one',request),/busy/i);
    console.log(JSON.stringify({deadlineMs:Date.now()-start,ticks,occupiedAtDeadline:occupied}));
    // The shell independently restores only the isolated laboratory veth.
    for(let i=0;i<80&&worker.activeCount;i++)await delay(100);
    assert.equal(worker.activeCount,0);
  }finally{clearInterval(timer);}
})().catch(err=>{console.error(err);process.exitCode=1;});
