"use strict";
const assert=require("node:assert/strict"), http=require("node:http"), net=require("node:net"), test=require("node:test");
const {target,relay}=require("./folder-private-relay.cjs");
const id="a".repeat(64), bridge="b".repeat(64), name="hc-folder-ssd-0123456789-net";
const shape=()=>[{Name:name,Id:bridge,Internal:true,Driver:"bridge",IPAM:{Config:[{Subnet:"172.28.0.0/16",Gateway:"172.28.0.1"}]},
  Containers:{[id]:{IPv4Address:"172.28.0.3/16"}}},{Id:id,Ports:null,Networks:{[name]:{NetworkID:bridge,IPAddress:"172.28.0.3"}}}];
test("rejects foreign/multi-homed/public/mismatched topology and Docker publishes",()=>{
  assert.deepEqual(target(...shape(),id,name),{host:"172.28.0.3",port:3000,family:4});
  const mutate=[
    (n,c)=>n.Internal=false,(n,c)=>n.Driver="host",(n,c)=>n.Name="foreign",(n,c)=>c.Id=bridge,
    (n,c)=>c.Networks.other={},(n,c)=>c.Ports={"3000/tcp":[]},(n,c)=>c.Networks[name].NetworkID=id,
    (n,c)=>c.Networks[name].IPAddress="127.0.0.1",(n,c)=>c.Networks[name].IPAddress="172.28.0.1",
    (n,c)=>c.Networks[name].IPAddress="172.29.0.3",(n,c)=>n.Containers[id].IPv4Address="172.28.0.3/24",
  ];
  for(const edit of mutate){const s=shape();edit(...s);assert.throws(()=>target(...s,id,name));}
});
test("actual loopback TCP preserves same-origin HTTP and cleanup closes its listener",async()=>{
  const app=http.createServer((req,res)=>{assert.equal(req.url,"/same-origin");req.pipe(res);});
  await new Promise(resolve=>app.listen(0,"127.0.0.1",resolve));
  let connections=0;
  const forward=relay(()=>{connections++;return net.connect(app.address().port,"127.0.0.1");});
  const socket=await forward.ready;
  try {
    assert.equal(socket.address,"127.0.0.1");
    const result=await fetch(`http://127.0.0.1:${socket.port}/same-origin`,{method:"POST",body:"synthetic transfer"});
    assert.equal(await result.text(),"synthetic transfer");
    assert.equal(connections,1);
  } finally {
    await forward.close(); await new Promise(resolve=>app.close(resolve));
  }
  await assert.rejects(fetch(`http://127.0.0.1:${socket.port}/same-origin`));
});
