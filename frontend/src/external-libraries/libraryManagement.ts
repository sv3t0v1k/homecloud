import { apiRequest } from '../api/client'
import { ApiError } from '../api/errors'
import { tokenStorage } from '../auth/tokenStorage'
import { hashFileSha256 } from '../files/wholeSha256'

export const managementUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const opaqueFolder=/^[0-9a-f]{64}$/
export const managementRevision=/^(0|[1-9][0-9]{0,18})$/
export type ManagementCapability={managementAvailable?:boolean;managementEnabled?:boolean;replacementAvailable?:boolean;generation?:string|null;revision?:string;canManage?:boolean}
export function readyManagement(value:ManagementCapability|undefined):value is ManagementCapability & {generation:string;revision:string} {
  return value?.managementAvailable===true&&value.managementEnabled===true&&typeof value.generation==='string'&&managementUuid.test(value.generation)&&typeof value.revision==='string'&&managementRevision.test(value.revision)
}
export function validManagementName(name:string) {
  return name!=='.'&&name!=='..'&&name.length>0&&new TextEncoder().encode(name).length<=255
    &&!name.startsWith('.homecloud')&&!name.startsWith('.hc-')&&!/[\\/]/.test(name)
    &&Array.from(name).every(c=>c.charCodeAt(0)>=32&&c.charCodeAt(0)!==127)
}
export type ManagementCommand=
  | {operation:'mkdir';destinationFolderId:string;name:string}
  | {operation:'move';sourceId:string;destinationFolderId:string;name:string}
  | {operation:'trash';sourceId:string}
  | {operation:'restore';trashId:string;destinationFolderId:string;name:string}
  | {operation:'replace';sourceId:string;file:File}
export type ReplacementProgress={phase:'hashing'|'uploading'|'saving';percent?:number}
export type ManagementState='reserved'|'ambiguous'|'reconciled'|'rejected'
export type ManagementResult={operationId:string;state:ManagementState}
export type PendingManagement={libraryId:string;operationId:string}
const states=new Set<ManagementState>(['reserved','ambiguous','reconciled','rejected'])
const prefix='homecloud.library-management:'
const storageKey=(ownerId:string,libraryId:string)=>prefix+ownerId+':'+libraryId
export const managementEvent='homecloud:library-management'
export function readPendingManagement(ownerId:string,libraryId:string):PendingManagement|null {
  if(!managementUuid.test(libraryId))return null
  try {const operationId=sessionStorage.getItem(storageKey(ownerId,libraryId));return operationId&&managementUuid.test(operationId)?{libraryId,operationId}:null}catch{return null}
}
export function listPendingManagement(ownerId:string):PendingManagement[]{
  try {
    const result:PendingManagement[]=[]
    for(let i=0;i<sessionStorage.length&&result.length<100;i++){
      const key=sessionStorage.key(i),ownerPrefix=prefix+ownerId+':'
      if(key?.startsWith(ownerPrefix)){const record=readPendingManagement(ownerId,key.slice(ownerPrefix.length));if(record)result.push(record)}
    }
    return result
  }catch{return []}
}
function savePending(ownerId:string,record:PendingManagement){
  if(readPendingManagement(ownerId,record.libraryId))throw Error('pending')
  sessionStorage.setItem(storageKey(ownerId,record.libraryId),record.operationId)
  if(readPendingManagement(ownerId,record.libraryId)?.operationId!==record.operationId)throw Error('storage')
  window.dispatchEvent(new Event(managementEvent))
}
function removePending(ownerId:string,record:PendingManagement){
  if(readPendingManagement(ownerId,record.libraryId)?.operationId===record.operationId){
    sessionStorage.removeItem(storageKey(ownerId,record.libraryId))
    window.dispatchEvent(new Event(managementEvent))
  }
}
function resultOf(value:unknown,operationId:string):ManagementResult{
  if(!value||typeof value!=='object')throw Error('invalid receipt')
  const result=value as ManagementResult
  if(result.operationId!==operationId||!states.has(result.state))throw Error('invalid receipt')
  return result
}
function definitiveRefusal(error:unknown):boolean{
  return error instanceof ApiError&&(error.status===400||
    error.status===409&&['LIBRARY_CHANGED','LIBRARY_BUSY','NAME_EXISTS'].includes(error.code??''))
}
type SavedCapture={operationId:string;generation:string;sourceId:string;sha256:string;bytes:number}
const captureKey=(ownerId:string,libraryId:string,sourceId:string)=>"homecloud.library-capture:"+ownerId+":"+libraryId+":"+sourceId
export function readReplacementCapture(ownerId:string,libraryId:string,sourceId:string):SavedCapture|null{
  try{const item=JSON.parse(localStorage.getItem(captureKey(ownerId,libraryId,sourceId))??'null') as SavedCapture|null
    return item&&managementUuid.test(item.operationId)&&managementUuid.test(item.generation)&&item.sourceId===sourceId&&opaqueFolder.test(item.sha256)&&Number.isSafeInteger(item.bytes)&&item.bytes>=0?item:null
  }catch{return null}
}
function persistCapture(ownerId:string,libraryId:string,record:SavedCapture){
  localStorage.setItem(captureKey(ownerId,libraryId,record.sourceId),JSON.stringify(record))
  if(readReplacementCapture(ownerId,libraryId,record.sourceId)?.operationId!==record.operationId)throw Error('capture storage')
}
function clearCapture(ownerId:string,libraryId:string,record:SavedCapture){
  if(readReplacementCapture(ownerId,libraryId,record.sourceId)?.operationId===record.operationId)localStorage.removeItem(captureKey(ownerId,libraryId,record.sourceId))
}
type CaptureReply={operationId:string;state:string;offset?:number}
function captureReply(value:unknown,operationId:string):CaptureReply{
  if(!value||typeof value!=='object')throw Error('invalid capture')
  const result=value as CaptureReply
  if(result.operationId!==operationId||typeof result.state!=='string'||(result.offset!==undefined&&(!Number.isSafeInteger(result.offset)||result.offset<0)))throw Error('invalid capture')
  return result
}
export async function cancelReplacementCapture(ownerId:string,libraryId:string,sourceId:string,signal:AbortSignal){
  const record=readReplacementCapture(ownerId,libraryId,sourceId)
  if(!record)return
  const owner=tokenStorage.getOwnerGeneration()
  const result=captureReply(await apiRequest({method:'POST',url:`/external-libraries/${libraryId}/manage/captures/${record.operationId}/cancel`,data:{},signal,ownerGenerationUsed:owner,skipRefresh:true}),record.operationId)
  if(signal.aborted||owner!==tokenStorage.getOwnerGeneration())throw Error('session changed')
  if(['cancelled','reconciled','rejected','finished'].includes(result.state)){clearCapture(ownerId,libraryId,record);return result.state}
  throw Error('capture not cancelled')
}
async function resumableReplacement(ownerId:string,libraryId:string,generation:string,command:Extract<ManagementCommand,{operation:'replace'}>,signal:AbortSignal,onProgress?:(progress:ReplacementProgress)=>void):Promise<ManagementResult>{
  const owner=tokenStorage.getOwnerGeneration()
  const check=()=>{if(signal.aborted||owner!==tokenStorage.getOwnerGeneration())throw Error('session changed')}
  if(!Number.isSafeInteger(command.file.size)||command.file.size<0)throw Error('invalid size')
  onProgress?.({phase:'hashing'})
  const sha256=await hashFileSha256(command.file,{signal,onProgress:bytes=>{check();onProgress?.({phase:'hashing',percent:command.file.size?Math.min(100,Math.floor(bytes/command.file.size*100)):100})}})
  check()
  if(!opaqueFolder.test(sha256))throw Error('invalid replacement')
  const prior=readReplacementCapture(ownerId,libraryId,command.sourceId)
  if(prior&&(prior.sha256!==sha256||prior.bytes!==command.file.size))throw Error('different source file')
  const record=prior??{operationId:crypto.randomUUID(),sourceId:command.sourceId,generation,sha256,bytes:command.file.size}
  persistCapture(ownerId,libraryId,record)
  const base=`/external-libraries/${libraryId}/manage/captures`
  const endpoint=base+'/'+record.operationId
  const call=async(action:string,data?:unknown,headers?:Record<string,string>)=>{
    check();const result=captureReply(await apiRequest({method:action==='status'?'GET':'POST',url:action==='begin'?base:action==='status'?endpoint:endpoint+'/'+action,data,headers,signal,timeout:action==='verify'||action==='begin'||action==='resume'?920_000:60_000,ownerGenerationUsed:owner,skipRefresh:true}),record.operationId);check();return result
  }
  let receipt:CaptureReply
  if(prior){
    try{receipt=await call('status')}catch(error){
      if(!(error instanceof ApiError&&error.status===404))throw error
      receipt=await call('begin',{operationId:record.operationId,operation:'replace',expectedGeneration:record.generation,sourceId:record.sourceId,contentBytes:record.bytes,contentSha256:record.sha256})
    }
    if(receipt.state==='missing')receipt=await call('resume',{})
  }else {
    try{receipt=await call('begin',{operationId:record.operationId,operation:'replace',expectedGeneration:generation,sourceId:record.sourceId,contentBytes:record.bytes,contentSha256:record.sha256})}
    catch(error){check();if(error instanceof ApiError&&(error.status===404||definitiveRefusal(error)))clearCapture(ownerId,libraryId,record);throw error}
  }
  const terminal=(result:CaptureReply):ManagementResult|undefined=>{
    if(result.state==='reconciled'||result.state==='finished'){clearCapture(ownerId,libraryId,record);return {operationId:record.operationId,state:'reconciled'}}
    if(result.state==='cancelled'||result.state==='rejected'){clearCapture(ownerId,libraryId,record);return {operationId:record.operationId,state:'rejected'}}
    if(result.state==='reserved'||result.state==='ambiguous')return {operationId:record.operationId,state:result.state}
    return undefined
  }
  const waitForStage=async(value:CaptureReply)=>{
    while(['allocating','verifying'].includes(value.state)){
      onProgress?.(value.state==='allocating'?{phase:'uploading'}:{phase:'saving',percent:record.bytes?Math.min(100,Math.floor((value.offset??0)/record.bytes*100)):100})
      await new Promise<void>((resolve,reject)=>{const done=()=>{signal.removeEventListener('abort',cancel);resolve()};const cancel=()=>{clearTimeout(timer);reject(Error('aborted'))};const timer=setTimeout(done,1500);signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel()})
      value=await call('status')
    }
    return value
  }
  receipt=await waitForStage(receipt)
  let resolved=terminal(receipt);if(resolved)return resolved
  if(receipt.state==='receiving'){
    let offset=receipt.offset??-1
    if(offset<0||offset>record.bytes)throw Error('invalid capture cursor')
    onProgress?.({phase:'uploading',percent:record.bytes?Math.floor(offset/record.bytes*100):100})
    while(offset<record.bytes){
      check()
      const part=command.file.slice(offset,Math.min(record.bytes,offset+8*1024**2))
      const digest=await hashFileSha256(new File([part],'chunk'),{signal})
      let next:CaptureReply|undefined
      for(let attempt=0;attempt<3;attempt++){
        try{next=await call('chunk',part,{'Content-Type':'application/octet-stream','X-Replacement-Offset':String(offset),'X-Replacement-Sha256':digest});break}
        catch(error){check();if(attempt===2)throw error}
      }
      if(next?.state!=='receiving'||next.offset!==offset+part.size)throw Error('capture chunk not confirmed')
      offset=next.offset
      onProgress?.({phase:'uploading',percent:record.bytes?Math.floor(offset/record.bytes*100):100})
    }
    onProgress?.({phase:'saving'})
    receipt=await waitForStage(await call('verify',{}))
    resolved=terminal(receipt);if(resolved)return resolved
  }
  if(receipt.state!=='captured')throw Error('capture not ready')
  onProgress?.({phase:'saving'})
  receipt=await call('finish',{})
  resolved=terminal(receipt)
  if(!resolved)throw Error('capture not finalized')
  return resolved
}
export async function beginManagement(ownerId:string,libraryId:string,generation:string,command:ManagementCommand,signal:AbortSignal,onProgress?:(progress:ReplacementProgress)=>void):Promise<ManagementResult>{
  if(!managementUuid.test(libraryId)||!managementUuid.test(generation)||signal.aborted)throw Error('invalid target')
  if('sourceId' in command&&!opaqueFolder.test(command.sourceId)||'destinationFolderId' in command&&!opaqueFolder.test(command.destinationFolderId)||'trashId' in command&&!managementUuid.test(command.trashId)||'name' in command&&!validManagementName(command.name))throw Error('invalid target')
  const operationId=crypto.randomUUID(),record={libraryId,operationId}
  const owner=tokenStorage.getOwnerGeneration()
  if(command.operation==='replace')return resumableReplacement(ownerId,libraryId,generation,command,signal,onProgress)
  // Persist the opaque receipt pointer BEFORE dispatch; no blind POST replay.
  savePending(ownerId,record)
  let result:ManagementResult
  try{
    result=resultOf(await apiRequest({method:'POST',url:`/external-libraries/${libraryId}/manage`,data:{operationId,expectedGeneration:generation,...command},signal,ownerGenerationUsed:owner,skipRefresh:true}),operationId)
    if(signal.aborted||owner!==tokenStorage.getOwnerGeneration())throw Error('session changed')
  }catch(error){
    if(signal.aborted||owner!==tokenStorage.getOwnerGeneration())throw error
    if(!definitiveRefusal(error))throw error
    result={operationId,state:'rejected'}
  }
  if(result.state==='reconciled'||result.state==='rejected')removePending(ownerId,record)
  return result
}
export async function inspectManagement(ownerId:string,record:PendingManagement,signal:AbortSignal):Promise<ManagementResult>{
  if(!managementUuid.test(record.libraryId)||!managementUuid.test(record.operationId)||readPendingManagement(ownerId,record.libraryId)?.operationId!==record.operationId||signal.aborted)throw Error('invalid pointer')
  const owner=tokenStorage.getOwnerGeneration()
  const result=resultOf(await apiRequest({url:`/external-libraries/${record.libraryId}/manage/${record.operationId}`,signal,ownerGenerationUsed:owner}),record.operationId)
  if(signal.aborted||owner!==tokenStorage.getOwnerGeneration())throw Error('session changed')
  if(result.state==='reconciled'||result.state==='rejected')removePending(ownerId,record)
  return result
}
