import { BadRequestException, HttpException, NotFoundException, PayloadTooLargeException, ServiceUnavailableException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { fstatSync, read } from "node:fs";
import { promisify } from "node:util";
import { officeKind, OFFICE_INPUT_LIMIT, OFFICE_OUTPUT_LIMIT, OfficeKind } from "./isolated-preview/office-contract";
import { renderIsolatedOffice } from "./isolated-preview/office-client";
import type { PreparedLibraryDownload } from "../external-libraries/external-libraries.service";
import { libraryDescriptorIdentity } from "../external-libraries/library-scan";
import { NFS_READ_LIMIT } from "../external-libraries/nfs/nfs-worker-core";

type Captured = {key: unknown[]; name: string; data: Buffer};
type Renderer = (data:Buffer,kind:OfficeKind,signal:AbortSignal)=>Promise<Buffer>;
const busy = () => new ServiceUnavailableException("Office preview unavailable");
const sha = (data:Buffer) => createHash("sha256").update(data).digest("hex");
const CACHE_LIMIT = 16 * 1024 ** 2;
const readFd = promisify(read);

export class OfficePreviewBroker {
  private cache = new Map<string,{pdf:Buffer;expires:number}>();
  private bytes=0;
  private active=0;
  private rendering=false;
  constructor(private readonly render:Renderer=renderIsolatedOffice){}
  async get(
    capture:(signal:AbortSignal)=>Promise<Captured>,
    recheck:(source:Captured,signal:AbortSignal)=>Promise<void>,
    signal?:AbortSignal,
  ):Promise<Buffer>{
    if(this.active>=2||signal?.aborted)throw busy();
    this.active++;
    const deadline=new AbortController();
    const abort=()=>deadline.abort();
    signal?.addEventListener("abort",abort,{once:true});if(signal?.aborted)abort();
    const timer=setTimeout(abort,55_000);
    const assertLive=()=>{if(deadline.signal.aborted)throw busy();};
    try {
      assertLive();
      const source=await capture(deadline.signal);assertLive();
      const kind=officeKind(source.name);if(!kind)throw new BadRequestException("Office format not supported");
      if(source.data.length<1||source.data.length>OFFICE_INPUT_LIMIT)throw new PayloadTooLargeException("Office preview size limit");
      const key=JSON.stringify([1,source.key,kind,sha(source.data)]);
      const now=Date.now();
      for(const [id,value] of this.cache)if(value.expires<=now)this.remove(id);
      const old=this.cache.get(key);
      let pdf=old?.pdf;
      if(!pdf){
        if(this.rendering)throw busy();
        this.rendering=true;
        try{pdf=await this.render(source.data,kind,deadline.signal);}
        catch(error){if(error instanceof HttpException)throw error;throw new BadRequestException("Office preview not available or exceeds limits");}
        finally{this.rendering=false;}
        if(!pdf.length||pdf.length>OFFICE_OUTPUT_LIMIT)throw busy();
      }
      assertLive();
      // A cached derivative never substitutes for the current authorization,
      // source generation and exact bytes. Do not retain a denied conversion.
      await recheck(source,deadline.signal);assertLive();
      this.remove(key);
      while(this.cache.size>=16||this.bytes+pdf.length>CACHE_LIMIT){
        const id=this.cache.keys().next().value as string|undefined;if(!id)break;this.remove(id);
      }
      this.cache.set(key,{pdf,expires:Date.now()+60_000});this.bytes+=pdf.length;
      return pdf;
    }finally{clearTimeout(timer);signal?.removeEventListener("abort",abort);this.active--;}
  }
  private remove(id:string){const value=this.cache.get(id);if(value){this.bytes-=value.pdf.length;this.cache.delete(id);}}
}
export const officePreviews=new OfficePreviewBroker();

export async function captureLibraryOffice(open:()=>Promise<PreparedLibraryDownload>,scope:unknown[],signal:AbortSignal):Promise<Captured>{
  signal.throwIfAborted();
  const prepared=await open();
  try{
    if(!officeKind(prepared.name))throw new BadRequestException("Office format not supported");
    const {size,identity,name}=prepared;
    if(!Number.isSafeInteger(size)||size<1||size>OFFICE_INPUT_LIMIT)throw new PayloadTooLargeException("Office preview size limit");
    const data=Buffer.alloc(size);
    for(let offset=0;offset<size;){
      signal.throwIfAborted();
      const length=Math.min(size-offset,NFS_READ_LIMIT);
      if("nfs" in prepared){
        const bytes=await prepared.nfs.read(offset,length,signal);
        if(bytes.length!==length)throw new NotFoundException("Office source changed");bytes.copy(data,offset);offset+=length;
      }else{
        const result=await readFd(prepared.lease.fd,data,offset,length,offset);
        if(result.bytesRead<=0)throw new NotFoundException("Office source changed");offset+=result.bytesRead;
      }
    }
    if(!("nfs" in prepared)&&libraryDescriptorIdentity(fstatSync(prepared.lease.fd,{bigint:true}),"file")!==identity)
      throw new NotFoundException("Office source changed");
    signal.throwIfAborted();
    return {key:[...scope,name,size,identity,"nfs" in prepared?prepared.nfs.version:null],name,data};
  }finally{if("nfs" in prepared)prepared.nfs.close();else prepared.lease.close();}
}
export async function recheckLibraryOffice(source:Captured,open:()=>Promise<PreparedLibraryDownload>,scope:unknown[],signal:AbortSignal){
  const fresh=await captureLibraryOffice(open,scope,signal);
  if(JSON.stringify(fresh.key)!==JSON.stringify(source.key)||sha(fresh.data)!==sha(source.data))throw new NotFoundException("Office source changed");
}
