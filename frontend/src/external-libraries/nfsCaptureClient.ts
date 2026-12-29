import { apiRequest } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { hashFileSha256 } from '../files/wholeSha256'
export const NFS_CAPTURE_PART_BYTES = 8 * 1024 ** 2
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const digest = /^[a-f0-9]{64}$/
const target = /^\/external-libraries\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/folders\/[a-f0-9]{64}\/nfs-append\/capture$/
const states = ['initializing','allocating','uploading','verifying','prepared','publishing','retry-publish','verify-publish','reconcile','held','conflict','discard-conflict','discard-waiting','partial','cancelling','cancel-pending','done','cancelled','cancelled-conflict'] as const
export type NfsCaptureState = typeof states[number]
export type NfsCaptureReceipt = { operationId:string; name:string; size:string; confirmedBytes:string; revision:string; active:boolean; state:NfsCaptureState; retryOffset?:string; indexed?:boolean }
export const captureTerminal = (state:NfsCaptureState)=>['done','cancelled','cancelled-conflict'].includes(state)
const decimal=(v:unknown):v is string=>typeof v==='string'&&/^(0|[1-9][0-9]{0,15})$/.test(v)&&Number.isSafeInteger(Number(v))
const revision=(v:unknown):v is string=>typeof v==='string'&&/^(0|[1-9][0-9]{0,18})$/.test(v)&&BigInt(v)<=9223372036854775807n
const invalid=():never=>{throw Error('Не удалось проверить подтверждение NAS.')}
export function parseNfsCaptureReceipt(input:unknown,operation?:string):NfsCaptureReceipt {
  if(!input||typeof input!=='object'||Array.isArray(input))return invalid()
  const r=input as Record<string,unknown>
  const required=['operationId','name','size','confirmedBytes','revision','active','state']
  if(!required.every(k=>Object.prototype.hasOwnProperty.call(r,k))||Object.keys(r).some(k=>!required.includes(k)&&k!=='indexed'&&k!=='retryOffset'))return invalid()
  if(typeof r.operationId!=='string'||!uuid.test(r.operationId)||(operation&&r.operationId!==operation)||typeof r.name!=='string'||!r.name||!decimal(r.size)||Number(r.size)<1||!decimal(r.confirmedBytes)||!revision(r.revision)||typeof r.active!=='boolean'||typeof r.state!=='string'||!states.includes(r.state as NfsCaptureState))return invalid()
  const count=Number(r.confirmedBytes),size=Number(r.size),state=r.state as NfsCaptureState
  const retry=r.retryOffset
  if(retry!==undefined&&(!decimal(retry)||state!=='uploading'||count<1||Number(retry)!==Math.floor((count-1)/NFS_CAPTURE_PART_BYTES)*NFS_CAPTURE_PART_BYTES))return invalid()
  if(count>size||(count!==size&&count%NFS_CAPTURE_PART_BYTES!==0)||(['initializing','allocating','held'].includes(state)&&count!==0)||(['verifying','prepared','publishing','retry-publish','verify-publish','reconcile','conflict','discard-conflict','discard-waiting','done','cancelled-conflict'].includes(state)&&count!==size)||(state==='uploading'&&count===size&&retry===undefined)||(captureTerminal(state)&&r.active)||(r.indexed!==undefined&&(typeof r.indexed!=='boolean'||state!=='done')))return invalid()
  return {operationId:r.operationId,name:r.name,size:r.size,confirmedBytes:r.confirmedBytes,revision:r.revision,active:r.active,state,...(typeof retry==='string'?{retryOffset:retry}:{}),...(typeof r.indexed==='boolean'?{indexed:r.indexed}:{})}
}
function verifyList(value:unknown){
  if(!Array.isArray(value)||value.length>4)return invalid()
  const result=value.map(x=>parseNfsCaptureReceipt(x))
  if(new Set(result.map(x=>x.operationId)).size!==result.length||result.some(x=>captureTerminal(x.state)))return invalid()
  return result
}
function sameOperation(a:NfsCaptureReceipt,b:NfsCaptureReceipt){
  if(a.operationId!==b.operationId||a.name!==b.name||a.size!==b.size||BigInt(b.revision)<BigInt(a.revision)||Number(b.confirmedBytes)<Number(a.confirmedBytes))return invalid()
  return b
}
// All writes use the installed signed owner /upload ingress. No transport
// byte counter is authority; progress advances only on a checked NAS receipt.
export function createNfsCaptureClient(path:string,signal:AbortSignal){
  if(!target.test(path))return invalid()
  const generation=tokenStorage.getOwnerGeneration()
  let provedFile:{id:string;file:File}|null=null
  const check=()=>{if(signal.aborted||generation!==tokenStorage.getOwnerGeneration())throw Error('Сессия или передача завершена.')}
  const options={signal,ownerGenerationUsed:generation,skipRefresh:true,timeout:240_000}
  // Only idempotent reads may refresh the same session and be retried.
  async function get(url:string){check();const value=await apiRequest<unknown>({url,signal,ownerGenerationUsed:generation,timeout:30_000});check();return value}
  async function list(){return verifyList(await get(path))}
  async function status(id:string){if(!uuid.test(id))return invalid();return parseNfsCaptureReceipt(await get(path+'/'+id),id)}
  async function reserve(id:string,file:File,onHash?:(bytes:number)=>void){
    check();provedFile=null
    if(!uuid.test(id)||!file.name||!Number.isSafeInteger(file.size)||file.size<1)return invalid()
    const sha256=await hashFileSha256(file,{signal,onProgress:bytes=>{check();onHash?.(bytes)}})
    check();if(!digest.test(sha256))return invalid()
    const receipt=parseNfsCaptureReceipt(await apiRequest<unknown>({method:'POST',url:path,data:{operationId:id,finalName:file.name,size:String(file.size),sha256},...options}),id)
    check();if(receipt.name!==file.name||receipt.size!==String(file.size))return invalid()
    provedFile={id,file};return receipt
  }
  async function mutate(r:NfsCaptureReceipt,action:'capture-chunk'|'capture-advance'|'capture-cancel',part?:{body:Blob;sha256:string},discard=false){
    check();const chunk=action==='capture-chunk'
    const headers:Record<string,string>={'Content-Type':chunk?'application/octet-stream':'application/json','X-HomeCloud-NFS-Append-Protocol':'append-resumable-v1','X-HomeCloud-NFS-Append-Action':action,'X-HomeCloud-NFS-Append-Operation':r.operationId,'X-HomeCloud-NFS-Append-Revision':r.revision}
    if(chunk){if(!part||!digest.test(part.sha256))return invalid();headers['X-HomeCloud-NFS-Append-Offset']=r.retryOffset??r.confirmedBytes;headers['X-HomeCloud-NFS-Append-Part-Sha256']=part.sha256}
    const next=parseNfsCaptureReceipt(await apiRequest<unknown>({method:'POST',url:path.replace(/\/nfs-append\/capture$/,'/upload'),headers,data:chunk?part!.body:discard?{revision:r.revision,kind:'discard-conflict'}:{revision:r.revision},...options}),r.operationId)
    check();return sameOperation(r,next)
  }
  async function advance(r:NfsCaptureReceipt){return mutate(parseNfsCaptureReceipt(r),'capture-advance')}
  async function cancel(r:NfsCaptureReceipt,discard=false){return mutate(parseNfsCaptureReceipt(r),'capture-cancel',undefined,discard)}
  async function continueCapture(receipt:NfsCaptureReceipt,file:File|null,onReceipt:(next:NfsCaptureReceipt)=>void){
    let r=parseNfsCaptureReceipt(receipt)
    while(!r.active&&!captureTerminal(r.state)){
      check()
      if(r.state==='uploading'){
        // The exact same ID must be reserved again with the complete original
        // SHA-256 before sending any bytes, even after an interrupted session.
        if(!file||provedFile?.file!==file||provedFile.id!==r.operationId||file.name!==r.name||String(file.size)!==r.size)return invalid()
        const confirmed=Number(r.confirmedBytes),offset=Number(r.retryOffset??r.confirmedBytes),end=Math.min(file.size,offset+NFS_CAPTURE_PART_BYTES),body=file.slice(offset,end)
        if(body.size!==end-offset||body.size<1)return invalid()
        const sha256=await hashFileSha256(body,{signal});check()
        const next=await mutate(r,'capture-chunk',{body,sha256})
        const expected=Math.max(confirmed,end)
        if(Number(next.confirmedBytes)!==expected&&!next.active)return invalid()
        if(Number(next.confirmedBytes)!==confirmed&&Number(next.confirmedBytes)!==expected)return invalid()
        const repeatPending=r.retryOffset!==undefined&&next.retryOffset===r.retryOffset&&!next.active&&Number(next.confirmedBytes)===confirmed
        r=next;onReceipt(r)
        if(repeatPending)return r
      }else if(['initializing','allocating','verifying','prepared'].includes(r.state)){
        const previous=r; r=await advance(r);onReceipt(r)
        // Unknown/unchanged state needs a new, explicit check. Never repeat a
        // metadata mutation merely because the previous reply timed out.
        if(r.state===previous.state)return r
      }else return r
    }
    return r
  }
  return {list,status,reserve,advance,cancel,continue:continueCapture}
}
