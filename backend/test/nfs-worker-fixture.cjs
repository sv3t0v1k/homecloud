'use strict';
let input='';
process.stdin.setEncoding('utf8');
process.stdin.on('data',chunk=>{input+=chunk;});
process.stdin.on('end',()=>{
  const request=JSON.parse(input);
  if(request.action==='wait') setTimeout(()=>process.stdout.write('completed'),request.ms);
  else if(request.action==='repeat') process.stdout.write(Buffer.alloc(request.replyBytes));
  else if(request.action==='overflow') process.stdout.write(Buffer.alloc(32768));
  else if(request.action==='error') process.exitCode=2;
  else if(request.action==='environment') process.stdout.write(JSON.stringify(Object.keys(process.env).sort()));
  else process.stdout.write('proof');
});
