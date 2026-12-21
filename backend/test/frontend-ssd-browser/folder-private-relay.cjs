/* One-use Ubuntu guest fixture transport; never a production proxy. */
"use strict";
const assert=require("node:assert/strict"), fs=require("node:fs"), net=require("node:net");
function ipv4(value) {
  assert.equal(net.isIP(value),4);
  return value.split(".").reduce((n,part)=>n*256+Number(part),0);
}
function target(n,c,apiId,name) {
  assert.match(apiId,/^[a-f0-9]{64}$/); assert.match(n.Id,/^[a-f0-9]{64}$/);
  assert.match(name,/^hc-folder-ssd-[a-f0-9]{10}-net$/);
  assert.equal(n.Name,name); assert.equal(n.Driver,"bridge"); assert.equal(n.Internal,true);
  assert.equal(c.Id,apiId);
  assert.ok(c.Ports===null||(c.Ports&&Object.keys(c.Ports).length===0));
  assert.deepEqual(Object.keys(c.Networks),[name]);
  const a=c.Networks[name]; assert.equal(a.NetworkID,n.Id);
  const ip=a.IPAddress, point=ipv4(ip), [x,y]=ip.split(".").map(Number);
  assert.ok(x===10||(x===172&&y>=16&&y<=31)||(x===192&&y===168));
  const options=n.IPAM.Config.filter(item=>net.isIP(item.Subnet?.split("/")[0])===4);
  assert.equal(options.length,1);
  const [base,len]=options[0].Subnet.split("/");
  assert.match(len,/^(?:1[2-9]|2[0-9]|30)$/);
  const start=ipv4(base), size=2**(32-Number(len));
  assert.ok(start%size===0&&point>start&&point<start+size-1&&point!==ipv4(options[0].Gateway));
  assert.equal(n.Containers[apiId]?.IPv4Address,ip+"/"+len);
  return {host:ip,port:3000,family:4};
}
function relay(dial) {
  const sockets=new Set();
  const server=net.createServer(client=>{
    if(client.remoteAddress!=="127.0.0.1"||sockets.size>=64) return client.destroy();
    const peer=dial();
    sockets.add(client);sockets.add(peer);
    const stop=()=>{client.destroy();peer.destroy();sockets.delete(client);sockets.delete(peer);};
    for(const socket of [client,peer]) {
      socket.setTimeout(180000); socket.on("timeout",stop);socket.on("error",stop);socket.on("close",stop);
    }
    client.pipe(peer); peer.pipe(client);
  });
  const ready=new Promise((resolve,reject)=>{
    server.once("error",reject);
    server.listen({host:"127.0.0.1",port:0,exclusive:true},()=>resolve(server.address()));
  });
  return {ready,close:()=>{for(const socket of sockets)socket.destroy();return new Promise(done=>server.close(done));}};
}
function read(file) {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const stat=fs.fstatSync(fd);
    assert.ok(stat.isFile()&&stat.size<=8192&&(stat.mode&0o077)===0);
    const b=Buffer.alloc(8193), size=fs.readSync(fd,b);
    assert.ok(size<=8192);
    return JSON.parse(b.subarray(0,size));
  } finally {fs.closeSync(fd);}
}
async function main() {
  assert.equal(process.argv.length,7);
  const [n,c,id,name,receipt]=process.argv.slice(2);
  const endpoint=target(read(n),read(c),id,name);
  const local=relay(()=>net.createConnection(endpoint));
  const {address,port}=await local.ready;
  assert.equal(address,"127.0.0.1");
  fs.writeFileSync(receipt,`${address}:${port}\n`,{mode:0o600,flag:"wx"});
  for(const name of ["SIGINT","SIGTERM"])process.once(name,async()=>{await local.close();});
}
if(require.main===module)main().catch(()=>{console.error("Fixture loopback relay refused");process.exit(1);});
module.exports={target,relay};
