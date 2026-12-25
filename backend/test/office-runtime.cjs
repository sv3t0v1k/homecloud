/* Run against the exact worker socket from a separate synthetic client container.
 * No originals or derived test data come from an existing HomeCloud instance. */
const assert=require("node:assert/strict");
const fs=require("node:fs/promises");
const path=require("node:path");
const {execFileSync,spawnSync}=require("node:child_process");
const {startPreviewWorker}=require("../dist/previews/isolated-preview/worker.js");
const { renderIsolatedOffice }=require("../dist/previews/isolated-preview/office-client.js");
const { renderIsolatedPreview }=require("../dist/previews/isolated-preview/client.js");
const root=path.join(__dirname,"fixtures/office");
async function confinement(){
  const own=await fs.mkdtemp("/tmp/hc-preview-"), sibling=await fs.mkdtemp("/tmp/hc-preview-");
  try{
    await fs.chmod(own,0o700);await fs.chmod(sibling,0o700);
    await fs.writeFile(path.join(own,"input"),"own");await fs.writeFile(path.join(sibling,"other"),"other");
    const probe=`
import os,socket,sys
def refused(fn):
  try: fn()
  except OSError: return
  raise RuntimeError("confinement bypass")
assert open(sys.argv[1]).read()=="own"
refused(lambda:open(sys.argv[2]).read())
refused(lambda:open("/app/package.json").read())
refused(lambda:open(sys.argv[1],"w"))
refused(lambda:socket.socket())
refused(lambda:os.fork())
refused(lambda:os.execve("/bin/sh",["/bin/sh"],{}))
print("OFFICE_NATIVE_DENIALS_PASS")
`;
    const result=spawnSync("/app/native/office-decoder",[own,"/usr/bin/python3","-I","-B","-c",probe,own+"/input",sibling+"/other"],{encoding:"utf8",timeout:5000});
    assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/OFFICE_NATIVE_DENIALS_PASS/);
    assert.notEqual(spawnSync("/app/native/preview-decoder",[own,"/usr/bin/python3","-V"]).status,0);
    assert.notEqual(spawnSync("/app/native/office-decoder",[own,"/usr/bin/ffmpeg","-version"]).status,0);
  }finally{await fs.rm(own,{recursive:true,force:true});await fs.rm(sibling,{recursive:true,force:true});}
}
async function main(){
  await confinement();
  await fs.mkdir("/tmp/office-result",{recursive:true,mode:0o700});
  for(const [file,kind] of [["document.docx","docx"],["table.xlsx","xlsx"],["slides.pptx","pptx"]]){
    const input=await fs.readFile(path.join(root,file));
    const started=Date.now();
    const pdf=await renderIsolatedOffice(input,kind,AbortSignal.timeout(90_000));
    const ascii=pdf.toString("latin1");
    assert.equal(pdf.subarray(0,8).toString(),"%PDF-1.4");
    assert.match(ascii,/\/Type \/Pages \/Count 2\b/);
    assert.equal((ascii.match(/\/Subtype \/Image\b/g)||[]).length,2);
    assert.doesNotMatch(ascii,/\/OpenAction|\/JavaScript|\/EmbeddedFiles|\/Annots/);
    await fs.writeFile(`/tmp/office-result/${kind}.pdf`,pdf,{mode:0o600});
    console.log(JSON.stringify({kind,pages:2,bytes:pdf.length,elapsedMs:Date.now()-started}));
  }
  await assert.rejects(renderIsolatedOffice(await fs.readFile(path.join(root,"external.docx")),"docx",AbortSignal.timeout(15_000)));
  await assert.rejects(renderIsolatedOffice(Buffer.from("not an Office document"),"docx",AbortSignal.timeout(15_000)));
  // A known small valid source ensures the ordinary media protocol still works.
  const png=execFileSync("ffmpeg",["-v","error","-filter_threads","1","-f","lavfi","-i","color=c=red:s=64x48:r=10","-threads","1","-frames:v","1","-c:v","png","-f","image2pipe","pipe:1"]);
  const frame=await renderIsolatedPreview(png,AbortSignal.timeout(10_000));
  assert.equal(frame.subarray(0,8).toString("hex"),"89504e470d0a1a0a");
  console.log("Office runtime PASS");
}
(async()=> {
  const local=process.argv.includes("--standalone") ? await startPreviewWorker() : undefined;
  try { await main(); } finally { await local?.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
