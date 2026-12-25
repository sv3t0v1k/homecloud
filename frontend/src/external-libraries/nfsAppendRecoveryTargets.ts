// Opaque target IDs only. No file names, digests, tokens, file bytes or
// pending-operation metadata is persisted across browser sessions.
const targetPath=/^\/external-libraries\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/folders\/[a-f0-9]{64}\/nfs-append$/
const prefix=(ownerId:string)=>'homecloud.nfsAppend.target:'+ownerId+':'
const owner=/^[1-9][0-9]{0,9}$/
export function rememberNfsAppendTarget(ownerId:string,path:string){
  if(!owner.test(ownerId)||!targetPath.test(path))throw Error('Invalid recovery target')
  const k=prefix(ownerId)+path
  localStorage.setItem(k,'1')
  if(localStorage.getItem(k)!=='1')throw Error('Recovery target not saved')
  window.dispatchEvent(new Event('homecloud:nfs-append-target'))
}
export function readNfsAppendTargets(ownerId:string):string[]{
  if(!owner.test(ownerId))return []
  const p=prefix(ownerId),result:string[]=[]
  try{
    for(let i=0;i<Math.min(localStorage.length,10000)&&result.length<100;i++){
      const k=localStorage.key(i)
      if(!k?.startsWith(p)||localStorage.getItem(k)!=='1')continue
      const path=k.slice(p.length)
      if(targetPath.test(path))result.push(path)
    }
  }catch{return []}
  return result.sort()
}
