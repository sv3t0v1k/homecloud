'use strict';
// Synthetic upstream and TLS client for the disposable real-nginx transport test.
// No actual HomeCloud credentials, files, ports, services or external access.
const http=require('node:http'),https=require('node:https'),assert=require('node:assert/strict')
const grant='12345678-1234-4123-a123-123456789abc',sid='12345678-1234-4123-b123-123456789abc'
const alias='/api/v1/uploads/session/hc-private-v1-'+grant+'.12.'+sid
const canonical='/api/v1/private-shares/'+grant+'/files/12/'+sid
const cookie='hc_private_read=synthetic-fixture-only'
const etag='"fixture-etag"',size=64*1024*1024,block=Buffer.alloc(64*1024,0x5a)
const delay=ms=>new Promise(r=>setTimeout(r,ms))
if(process.argv[2]==='server'){
 let state={requests:0,sent:0,closed:false,finished:false,last:null},active
 http.createServer((req,res)=>{
  if(req.url==='/fixture/probe')return res.end(JSON.stringify(state))
  if(req.url==='/fixture/revoke'){active?.destroy();return res.end('revoked')}
  state.requests++;state.last={path:req.url,method:req.method,cookie:req.headers.cookie,range:req.headers.range,ifRange:req.headers['if-range'],authorization:req.headers.authorization,host:req.headers.host,proto:req.headers['x-forwarded-proto']}
  if(req.url==='/api/v1/uploads/session/11111111-1111-4111-a111-111111111111/complete'&&req.method==='POST')return res.end('original complete')
  if(req.url===canonical+'/renew'&&req.method==='POST'&&req.headers.cookie===cookie&&req.headers.authorization==='Bearer fixture')return res.end('renewed')
  if(req.url===canonical+'/session'&&req.method==='DELETE'&&req.headers.cookie===cookie&&req.headers.authorization==='Bearer fixture'){res.statusCode=204;return res.end()}
  if(req.url!==canonical+'/content'||!['GET','HEAD'].includes(req.method)||req.headers.cookie!==cookie){res.statusCode=404;return res.end()}
  res.setHeader('Cache-Control','private, no-store');res.setHeader('Cross-Origin-Resource-Policy','same-origin')
  res.setHeader('Content-Type','application/octet-stream');res.setHeader('Content-Disposition','attachment; filename="fixture.bin"')
  res.setHeader('Accept-Ranges','bytes');res.setHeader('ETag',etag)
  if(req.method==='HEAD'){res.setHeader('Content-Length',size);return res.end()}
  if(req.headers.range==='bytes=4-8'&&req.headers['if-range']===etag){
   res.statusCode=206;res.setHeader('Content-Range','bytes 4-8/'+size);res.setHeader('Content-Length',5);return res.end(block.subarray(0,5))
  }
  state.sent=0;state.closed=false;state.finished=false;active=res
  res.setHeader('Content-Length',size)
  res.on('close',()=>{state.closed=true;active=undefined});res.on('finish',()=>{state.finished=true})
  function write(){while(!res.destroyed&&state.sent<size){state.sent+=block.length;if(!res.write(block))return res.once('drain',write)}if(!res.destroyed)res.end()}
  write()
 }).listen(19090,'0.0.0.0')
}else{
 const tls=(path,method='GET',headers={})=>new Promise((resolve,reject)=>{
  const req=https.request({hostname:'edge',port:18443,path,method,headers:{Host:'hc.test',...headers},rejectUnauthorized:false},res=>resolve({res,req}))
  req.once('error',reject);req.end()
 })
 const read=async r=>{const chunks=[];for await(const chunk of r.res)chunks.push(chunk);return Buffer.concat(chunks)}
 const probe=async()=>await new Promise((resolve,reject)=>http.get('http://127.0.0.1:19090/fixture/probe',res=>{let body='';res.on('data',x=>body+=x);res.on('end',()=>resolve(JSON.parse(body)))}).once('error',reject))
 const revoke=async()=>await new Promise((resolve,reject)=>http.get('http://127.0.0.1:19090/fixture/revoke',res=>{res.resume();res.on('end',resolve)}).once('error',reject))
 const check=async(path,method,status,headers={})=>{const r=await tls(path,method,headers);assert.equal(r.res.statusCode,status,path+' '+method);return {headers:r.res.headers,body:await read(r)}}
 ;(async()=>{
  for(let i=0;i<100;i++){try{const p=await tls('/ready-check');await read(p);break}catch{if(i===99)throw Error('edge unavailable');await delay(100)}}
  const head=await check(alias+'/complete','HEAD',200,{Cookie:cookie})
  assert.equal(head.headers['content-length'],String(size));assert.equal(head.body.length,0);assert.equal(head.headers['cache-control'],'private, no-store');assert.equal(head.headers['cross-origin-resource-policy'],'same-origin')
  const partial=await check(alias+'/complete','GET',206,{Cookie:cookie,Range:'bytes=4-8','If-Range':etag})
  assert.equal(partial.body.toString(),'ZZZZZ');assert.equal(partial.headers['content-range'],'bytes 4-8/'+size);assert.equal(partial.headers.etag,etag)
  const p=await probe();assert.deepEqual(p.last,{path:canonical+'/content',method:'GET',cookie,range:'bytes=4-8',ifRange:etag,host:'hc.test',proto:'https'})
  await check(alias+'/complete','HEAD',404)
  await check(alias+'/renew','POST',200,{Cookie:cookie,Authorization:'Bearer fixture'})
  await check(alias+'/session','DELETE',204,{Cookie:cookie,Authorization:'Bearer fixture'})
  const before=(await probe()).requests
  for(const [path,method,status] of [[alias+'/complete','POST',405],[alias+'/renew','GET',405],[alias+'/session','POST',405],[alias+'/complete/','GET',404],[alias+'/Complete','GET',404],[alias.toUpperCase()+'/complete','GET',404],[alias.replace('.12.','.0.')+'/complete','GET',404],[alias.replace(sid,'bad')+'/complete','GET',404],[alias+'/chunk','POST',404],[alias,'GET',404],[canonical+'/content','GET',404],[canonical+'/renew','POST',404],[canonical+'/session','DELETE',404],[alias+'/complete?x=1','GET',404]]){
   const denied=await check(path,method,status,{Cookie:cookie,Authorization:'Bearer fixture'});assert.match(denied.headers['cache-control']??'',/no-store/);const now=await probe();assert.equal(now.requests,before,'denied reached upstream: '+path+' '+method+' '+JSON.stringify(now.last))
  }
  assert.equal((await probe()).requests,before)
  assert.equal((await check('/api/v1/uploads/session/11111111-1111-4111-a111-111111111111/complete','POST',200)).body.toString(),'original complete')
  const slow=await tls(alias+'/complete','GET',{Cookie:cookie});assert.equal(slow.res.statusCode,200);slow.res.pause()
  await delay(800);let paused=await probe();assert(paused.sent<size/2&&!paused.finished,'upstream unexpectedly drained to proxy disk: '+JSON.stringify(paused))
  console.log('PAUSED '+paused.sent+' / '+size)
  await delay(3000);paused=await probe();assert(paused.sent<size/2&&!paused.finished)
  slow.req.destroy();slow.res.destroy();for(let i=0;i<50;i++){if((await probe()).closed)break;await delay(100)}
  assert((await probe()).closed,'client abort not propagated upstream')
  const stream=await tls(alias+'/complete','GET',{Cookie:cookie});assert.equal(stream.res.statusCode,200);stream.res.pause();await revoke()
  let received=0;const complete=await new Promise(resolve=>{stream.res.on('data',chunk=>received+=chunk.length);stream.res.once('end',()=>resolve(true));stream.res.once('aborted',()=>resolve(false));stream.res.once('error',()=>resolve(false));stream.res.once('close',()=>resolve(stream.res.complete));stream.res.resume()})
  assert.equal(complete,false);assert(received<size);console.log('PASS real TLS→Unix inner→frontend→upstream Range, HEAD, method/scope, privacy, abort/revoke and original completion')
 })().catch(e=>{console.error(e);process.exitCode=1})
}
