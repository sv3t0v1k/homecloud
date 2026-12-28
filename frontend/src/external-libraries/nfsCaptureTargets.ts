// Persist only opaque owner/target IDs, never file names, hashes or receipts.
const pathPattern=/^\/external-libraries\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/folders\/[a-f0-9]{64}\/nfs-append\/capture$/
const ownerPattern=/^[1-9][0-9]{0,9}$/
const prefix=(ownerId:string)=>'homecloud.nfsCapture.target:'+ownerId+':'
export const captureTargetEvent='homecloud:nfs-capture-target'
export function readNfsCaptureTargets(ownerId:string){
  if(!ownerPattern.test(ownerId))return []
  const p=prefix(ownerId),result:string[]=[]
  try{for(let i=0;i<Math.min(localStorage.length,10000)&&result.length<32;i++){
    const k=localStorage.key(i);if(!k?.startsWith(p)||localStorage.getItem(k)!=='1')continue
    const target=k.slice(p.length);if(pathPattern.test(target))result.push(target)
  }}catch{return []}
  return result.sort()
}
export function rememberNfsCaptureTarget(ownerId:string,path:string){
  if(!ownerPattern.test(ownerId)||!pathPattern.test(path))throw Error('Недопустимый адрес NAS.')
  const targets=readNfsCaptureTargets(ownerId);if(!targets.includes(path)&&targets.length>=32)throw Error('Слишком много сохранённых папок NAS.')
  const key=prefix(ownerId)+path;localStorage.setItem(key,'1');if(localStorage.getItem(key)!=='1')throw Error('Не удалось сохранить адрес NAS.')
  window.dispatchEvent(new Event(captureTargetEvent))
}
