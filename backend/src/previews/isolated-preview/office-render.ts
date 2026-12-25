import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, lstat, rm, writeFile } from "node:fs/promises";
import { OFFICE_OUTPUT_LIMIT, OFFICE_PAGE_LIMIT, OfficeKind, OfficePage, packOfficePages, parsePpm } from "./office-contract";

type OfficeExecutable = "/usr/bin/python3" | "/usr/lib/libreoffice/program/soffice.bin" | "/usr/bin/pdfinfo" | "/usr/bin/pdftoppm";
const unavailable = () => new Error("Office preview unavailable");

async function command(directory: string, executable: OfficeExecutable, args: string[], limit: number, signal: AbortSignal) {
  if(signal.aborted)throw unavailable();
  return new Promise<Buffer>((resolve,reject)=>{
    const child=spawn("/app/native/office-decoder",[directory,executable,...args],{cwd:"/tmp",env:{PATH:"/usr/bin:/bin",LANG:"C",HOME:"/tmp"},detached:true,stdio:["ignore","pipe","pipe"]});
    let failed=false,size=0;const chunks:Buffer[]=[];
    const stop=()=>{failed=true;if(child.pid){try{process.kill(-child.pid,"SIGKILL");}catch{child.kill("SIGKILL");}}};
    signal.addEventListener("abort",stop,{once:true});if(signal.aborted)stop();
    child.stdout.on("data",(chunk:Buffer)=>{size+=chunk.length;if(size>limit)stop();else if(!failed)chunks.push(chunk);});
    // Diagnostics are never returned or stored. Bound both pipes.
    let errors=0;child.stderr.on("data",(chunk:Buffer)=>{errors+=chunk.length;if(errors>16*1024)stop();});
    child.on("error",()=>{failed=true;});
    child.on("close",code=>{
      signal.removeEventListener("abort",stop);
      if(failed||signal.aborted||code!==0)reject(unavailable());else resolve(Buffer.concat(chunks,size));
    });
  });
}
const POLICY = `<?xml version="1.0" encoding="UTF-8"?><oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Calc/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>1</value></prop></item>
</oor:items>`;

export async function renderOffice(data: Buffer, kind: OfficeKind, signal: AbortSignal): Promise<Buffer> {
  const directory=await mkdtemp("/tmp/hc-preview-");
  try{
    await chmod(directory,0o700);
    const input=`${directory}/input.${kind}`;
    const profile=`${directory}/profile`;
    const output=`${directory}/input.pdf`;
    await writeFile(input,data,{mode:0o400,flag:"wx"});
    const receipt = (await command(directory,"/usr/bin/python3",["-I","-B","/app/docker/office-package.py",kind,input],1024,signal)).toString("ascii").trim();
    if (!/^(?:0|[1-9]|1[0-2])$/.test(receipt) || (kind==="xlsx" ? Number(receipt)<1 : receipt!=="0"))throw unavailable();
    await mkdir(`${profile}/user`,{recursive:true,mode:0o700});
    await writeFile(`${profile}/user/registrymodifications.xcu`,POLICY,{mode:0o600,flag:"wx"});
    const filter=kind==="xlsx"?'pdf:calc_pdf_Export:{"SinglePageSheets":{"type":"boolean","value":"true"}}':
      kind==="pptx"?'pdf:impress_pdf_Export:{"ExportHiddenSlides":{"type":"boolean","value":"true"},"ExportFormFields":{"type":"boolean","value":"false"},"IsAddStream":{"type":"boolean","value":"false"}}':'pdf:writer_pdf_Export:{"ExportFormFields":{"type":"boolean","value":"false"},"IsAddStream":{"type":"boolean","value":"false"}}';
    await command(directory,"/usr/lib/libreoffice/program/soffice.bin",[
      `-env:UserInstallation=file://${profile}`,"--headless","--invisible","--nologo","--nodefault","--nolockcheck","--norestore",
      "--convert-to",filter,"--outdir",directory,input,
    ],16*1024,signal);
    const stat=await lstat(output);
    if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid?.()||stat.size<1||stat.size>OFFICE_OUTPUT_LIMIT)throw unavailable();
    const info=(await command(directory,"/usr/bin/pdfinfo",[output],32*1024,signal)).toString("utf8");
    const count=Number(/^Pages:\s*([1-9][0-9]*)\s*$/m.exec(info)?.[1]);
    if(!Number.isSafeInteger(count)||count<1||count>OFFICE_PAGE_LIMIT||(kind==="xlsx"&&count!==Number(receipt))||!/^Encrypted:\s+no\s*$/m.test(info))throw unavailable();
    const pages:OfficePage[]=[];let totalPixels=0,totalBytes=4;
    for(let n=1;n<=count;n++){
      const raster=await command(directory,"/usr/bin/pdftoppm",["-f",String(n),"-l",String(n),"-singlefile","-scale-to","1600",output],1600*1600*3+100,signal);
      const page=parsePpm(raster);totalPixels+=page.width*page.height;totalBytes+=12+page.pixels.length;
      if(totalPixels>20_000_000||totalBytes>OFFICE_OUTPUT_LIMIT-65536)throw unavailable();
      pages.push(page);
    }
    return packOfficePages(pages);
  }finally{await rm(directory,{recursive:true,force:true});}
}
