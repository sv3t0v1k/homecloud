import { createConnection } from "node:net";
import { PREVIEW_SOCKET } from "./contract";
import { buildOfficePdf, OFFICE_DEADLINE_MS, OFFICE_INPUT_LIMIT, OFFICE_OUTPUT_LIMIT, OfficeKind, officeHeader, officeMagic } from "./office-contract";
export async function renderIsolatedOffice(data:Buffer,kind:OfficeKind,signal:AbortSignal):Promise<Buffer>{
  if(signal.aborted||data.length<1||data.length>OFFICE_INPUT_LIMIT)throw new Error("Office preview unavailable");
  const bundle=await new Promise<Buffer>((resolve,reject)=>{
    const socket=createConnection(PREVIEW_SOCKET);let settled=false,size=0;const chunks:Buffer[]=[];
    const fail=()=>finish();
    const timer=setTimeout(fail,OFFICE_DEADLINE_MS);
    const finish=(output?:Buffer)=>{
      if(settled)return;settled=true;clearTimeout(timer);signal.removeEventListener("abort",fail);socket.destroy();
      if(output)resolve(output);else reject(new Error("Office preview unavailable"));
    };
    socket.on("error",fail);socket.on("connect",()=>socket.end(Buffer.concat([officeHeader(officeMagic(kind),data.length),data])));
    socket.on("data",(chunk:Buffer)=>{if(settled)return;size+=chunk.length;if(size>OFFICE_OUTPUT_LIMIT+8)fail();else chunks.push(chunk);});
    socket.on("end",()=>{
      if(settled)return;
      const response=Buffer.concat(chunks,size);
      if(size<8||response.subarray(0,4).toString("ascii")!=="HOR1"||response.readUInt32BE(4)!==size-8)fail();
      else finish(response.subarray(8));
    });
    socket.on("close",()=>{if(!settled)fail();});signal.addEventListener("abort",fail,{once:true});if(signal.aborted)fail();
  });
  const result=await buildOfficePdf(bundle);if(signal.aborted)throw new Error("Office preview unavailable");return result;
}
