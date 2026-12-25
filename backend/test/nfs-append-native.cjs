/* Disposable native fixture only; not a shipping entrypoint. */
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {createHash,randomUUID}=require("node:crypto");
const {spawn}=require("node:child_process");
const os=require("node:os");
const base=path.join(__dirname,"..");
const {linuxNfsAppendIo}=require(base+"/dist/external-libraries/nfs-append/nfs-append-native-port.js");
const {parseNfsAppendProfile}=require(base+"/dist/external-libraries/nfs-append/nfs-append-profile.js");
const {reserveAppend,createAppendPublishIntent,createAppendConflictDiscard}=require(base+"/dist/external-libraries/nfs-append/nfs-append-intent.js");
const {stageAppend,inspectReservedAppend,linkAppend,reconcileAppend,reconcileAppendDetailed,discardConflictAppend}=require(base+"/dist/external-libraries/nfs-append/nfs-append-worker-core.js");
const root="/external-libraries-rw/nas/export";
const sha=x=>createHash("sha256").update(x).digest("hex");
function capless(){
  // Lab identity is explicit even in an isolated Docker container where
  // hostname is additionally set to the disposable VM identity.
  assert.equal(os.hostname(),"hc110-nfs-lab");
  assert.equal(process.getuid(),1001);assert.equal(process.getgid(),65533);
  const x=fs.readFileSync("/proc/self/status","utf8");
  for(const key of ["CapInh","CapPrm","CapEff","CapBnd","CapAmb"])
    assert.match(x,new RegExp("^"+key+":\\s+0+$","m"));
  assert.match(x,/^NoNewPrivs:\s+1$/m);
}
function profile(io){
  const fds=[];const own=fd=>{assert.notEqual(fd,null);fds.push(fd);return fd;};
  try{
    const r=own(io.openRoot(root)),m=own(io.openFile(r,".homecloud-nfs-source")),
      s=own(io.openDirectory(r,".homecloud-nfs-staging")),u=own(io.openDirectory(r,"inbox"));
    const rs=io.snapshot(r),ms=io.snapshot(m),ss=io.snapshot(s),us=io.snapshot(u);
    assert.equal(ss.uid,1001);assert.equal(ss.gid,65533);assert.equal(ss.mode&0o7777,0o700);
    const raw={version:3,kind:"nfs4-appendonly",key:"nas",server:"10.77.0.1",exportPath:"/",filesystemRoot:"/",minor:2,security:"sys",
      rootHandleSha256:rs.handleSha256,markerHandleSha256:ms.handleSha256,markerSha256:sha("hc110 product RW marker"),
      stagingHandleSha256:ss.handleSha256,uploadDirectory:"inbox",uploadHandleSha256:us.handleSha256};
    return {raw,p:parseNfsAppendProfile(raw),mountId:rs.mountId};
  }finally{fds.reverse().forEach(fd=>io.close(fd));}
}
function child(raw,mountId,intent,dropAck=false){
  return new Promise((resolve,reject)=>{
    const p=spawn(process.execPath,[__filename,"link"],{stdio:["pipe","pipe","pipe"],env:{PATH:process.env.PATH}});
    let stdout="",stderr="";
    p.stdout.on("data",x=>stdout+=x);p.stderr.on("data",x=>stderr+=x);
    p.on("exit",(code,signal)=>code===(dropAck?73:0)?resolve(dropAck?"lost":stdout.trim()):reject(Error(JSON.stringify({code,signal,stdout,stderr}))));
    p.stdin.end(JSON.stringify({raw,mountId,intent,dropAck}));
  });
}
async function main(){
  capless();
  const io=linuxNfsAppendIo();
  if(process.argv[2]==="underlay"){
    assert.throws(()=>io.openRoot(root));console.log("NFS_APPEND_NATIVE_UNDERLAY_DENIED");return;
  }
  if(process.argv[2]==="link"){
    const req=JSON.parse(fs.readFileSync(0,"utf8"));
    const linked=linkAppend(parseNfsAppendProfile(req.raw),req.mountId,req.intent,io);
    if(req.dropAck){assert.equal(linked,"linked");process.exit(73);}
    console.log(linked);return;
  }
  const {p,raw,mountId}=profile(io);
  const ownerId="17";
  function prepare(name,data){
    const reservation=reserveAppend(p,{operationId:randomUUID(),ownerId,finalName:name,sha256:sha(data),size:String(data.length)});
    const receipt=stageAppend(p,mountId,reservation,[data.subarray(0,17),data.subarray(17)],io);
    return createAppendPublishIntent(p,receipt,{authorizationId:randomUUID(),accessRevision:"1"});
  }
  const a=prepare("race.bin",Buffer.alloc(270001,17)),b=prepare("race.bin",Buffer.alloc(270001,19));
  const outcomes=await Promise.all([child(raw,mountId,a),child(raw,mountId,b)]);
  assert.deepEqual([...outcomes].sort(),["exists","linked"]);
  const winner=outcomes[0]==="linked"?a:b,loser=winner===a?b:a;
  assert.equal(reconcileAppend(p,mountId,winner,io),"done");
  assert.equal(reconcileAppend(p,mountId,winner,io),"done");
  assert.equal(reconcileAppend(p,mountId,loser,io),"conflict-keep-stage");
  const ex=prepare("existing.bin",Buffer.alloc(128,27));
  assert.equal(linkAppend(p,mountId,ex,io),"exists");
  assert.equal(reconcileAppend(p,mountId,ex,io),"conflict-keep-stage");
  // Same synthetic foreign final; a new private stage is explicitly
  // discarded. Keep the original three retained-stage audit unchanged.
  const cancelled=prepare("existing.bin",Buffer.alloc(257,61));
  assert.equal(linkAppend(p,mountId,cancelled,io),"exists");
  const conflict=reconcileAppendDetailed(p,mountId,cancelled,io);
  assert.equal(conflict.state,"conflict-keep-stage");
  const discard=createAppendConflictDiscard(p,cancelled,conflict.foreignHandleSha256);
  const discarded=discardConflictAppend(p,mountId,discard,io);
  assert.deepEqual(discarded,{state:"discarded",foreignHandleSha256:conflict.foreignHandleSha256});
  assert.deepEqual(discardConflictAppend(p,mountId,discard,io),discarded);
  assert.equal(fs.existsSync(root+"/.homecloud-nfs-staging/"+cancelled.prepared.reservation.stageName),false);
  assert.equal(fs.readFileSync(root+"/inbox/existing.bin","utf8"),"untouched");
  console.log("NFS_APPEND_NATIVE_CONFLICT_DISCARD_PASS");
  const preparedData=Buffer.alloc(200001,41);
  const reserved=reserveAppend(p,{operationId:randomUUID(),ownerId,finalName:"prepared.bin",
    sha256:sha(preparedData),size:String(preparedData.length)});
  assert.deepEqual(inspectReservedAppend(p,mountId,reserved,io),{state:"missing"});
  const ignoredReceipt=stageAppend(p,mountId,reserved,[preparedData],io);
  const recovered=inspectReservedAppend(p,mountId,reserved,io);
  assert.deepEqual(recovered,{state:"prepared",prepared:ignoredReceipt});
  const preparedIntent=createAppendPublishIntent(p,recovered.prepared,{authorizationId:randomUUID(),accessRevision:"1"});
  assert.equal(linkAppend(p,mountId,preparedIntent,io),"linked");
  assert.equal(reconcileAppend(p,mountId,preparedIntent,io),"done");
  const incomplete=reserveAppend(p,{operationId:randomUUID(),ownerId,finalName:"incomplete.bin",
    sha256:sha("longer"),size:"6"});
  assert.throws(()=>stageAppend(p,mountId,incomplete,[Buffer.from("x")],io));
  assert.deepEqual(inspectReservedAppend(p,mountId,incomplete,io),{state:"hold"});
  assert.equal(fs.readFileSync(root+"/.homecloud-nfs-staging/"+incomplete.stageName,"utf8"),"x");
  const lost=prepare("lost.bin",Buffer.alloc(310001,33));
  assert.equal(await child(raw,mountId,lost,true),"lost");
  assert.equal(reconcileAppend(p,mountId,lost,io),"done");
  assert.equal(reconcileAppend(p,mountId,lost,io),"done");
  for(const i of [winner,lost,preparedIntent]){
    const f=i.prepared.reservation.finalName;
    assert.equal(sha(fs.readFileSync(root+"/inbox/"+f)),i.prepared.reservation.sha256);
    assert.equal(fs.statSync(root+"/inbox/"+f).nlink,1);
    assert.equal(fs.existsSync(root+"/.homecloud-nfs-staging/"+i.prepared.reservation.stageName),false);
  }
  assert.equal(fs.readFileSync(root+"/inbox/existing.bin","utf8"),"untouched");
  for(const i of [loser,ex]){
    const f=i.prepared.reservation.stageName;
    assert.equal(sha(fs.readFileSync(root+"/.homecloud-nfs-staging/"+f)),i.prepared.reservation.sha256);
    assert.equal(fs.statSync(root+"/.homecloud-nfs-staging/"+f).nlink,1);
  }
  assert.deepEqual(fs.readdirSync(root+"/inbox").sort(),["existing.bin","lost.bin","prepared.bin","race.bin"]);
  assert.equal(fs.readdirSync(root+"/.homecloud-nfs-staging").length,3);
  assert.throws(()=>{
    const r=io.openRoot(root);try{const fd=io.openFile(r,"symlink");if(fd!==null)io.close(fd);}finally{io.close(r);}
  });
  assert.throws(()=>io.openFile(-1,"unknown"));
}
main().then(()=>{if(!process.argv[2])console.log("NFS_APPEND_NATIVE_CORE_PASS");},e=>{console.error(e);process.exitCode=1;});
