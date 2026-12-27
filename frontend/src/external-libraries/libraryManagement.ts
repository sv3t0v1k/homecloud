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
export async function beginManagement(ownerId:string,libraryId:string,generation:string,command:ManagementCommand,signal:AbortSignal,onProgress?:(progress:ReplacementProgress)=>void):Promise<ManagementResult>{
  if(!managementUuid.test(libraryId)||!managementUuid.test(generation)||signal.aborted)throw Error('invalid target')
  if('sourceId' in command&&!opaqueFolder.test(command.sourceId)||'destinationFolderId' in command&&!opaqueFolder.test(command.destinationFolderId)||'trashId' in command&&!managementUuid.test(command.trashId)||'name' in command&&!validManagementName(command.name))throw Error('invalid target')
  const operationId=crypto.randomUUID(),record={libraryId,operationId}
  const owner=tokenStorage.getOwnerGeneration()
  const replacing=command.operation==='replace'
  let replacementHash:string|undefined
  if(replacing){
    if(!Number.isSafeInteger(command.file.size)||command.file.size<0||command.file.size>1024**3)throw Error('invalid size')
    onProgress?.({phase:'hashing'})
    replacementHash=await hashFileSha256(command.file,{signal,onProgress:bytes=>{if(!signal.aborted)onProgress?.({phase:'hashing',percent:command.file.size?Math.min(100,Math.floor(bytes/command.file.size*100)):100})}})
    if(!/^[a-f0-9]{64}$/.test(replacementHash)||signal.aborted||owner!==tokenStorage.getOwnerGeneration())throw Error('invalid replacement')
  }
  // Persist the opaque receipt pointer BEFORE dispatch; no blind POST replay.
  savePending(ownerId,record)
  let result:ManagementResult
  try{
    if(replacing)onProgress?.({phase:'uploading'})
    result=resultOf(await apiRequest(replacing?{method:'POST',url:`/external-libraries/${libraryId}/manage/replace`,data:command.file,signal,timeout:160_000,ownerGenerationUsed:owner,skipRefresh:true,headers:{'Content-Type':'application/octet-stream','X-Replacement-Operation':operationId,'X-Replacement-Generation':generation,'X-Replacement-Source':command.sourceId,'X-Replacement-Sha256':replacementHash},onUploadProgress:event=>{if(!signal.aborted){if(event.loaded>=command.file.size)onProgress?.({phase:'saving'});else if(command.file.size>0)onProgress?.({phase:'uploading',percent:Math.max(0,Math.min(99,Math.floor(event.loaded/command.file.size*100)))})}}}:{method:'POST',url:`/external-libraries/${libraryId}/manage`,data:{operationId,expectedGeneration:generation,...command},signal,ownerGenerationUsed:owner,skipRefresh:true}),operationId)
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
