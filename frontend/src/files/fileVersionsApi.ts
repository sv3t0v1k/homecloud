import { apiRequest } from '../api/client'
import { notifyStorageChanged } from '../account/storageChanges'

export interface HistoricalVersion { id:string; size:number; createdAt:string; verified:boolean }
export interface FileVersions { fileId:number; name:string; parentId:number|null; generation:string|null; size:number; limit:number; busy:boolean; versions:HistoricalVersion[] }
export function getFileVersions(fileId:number,signal?:AbortSignal) {
  return apiRequest<FileVersions>({method:'GET',url:`/file-versions/${fileId}`,signal})
}
export function restoreFileVersion(history:FileVersions,versionId:string,requestId:string,ownerGenerationUsed:number) {
  return apiRequest<{id:string;generation:string}>({method:'POST',url:`/uploads/session/version-restore-${history.fileId}/complete`,data:{versionId,requestId,expectedGeneration:history.generation},ownerGenerationUsed,timeout:900_000}).then(result=>{notifyStorageChanged();return result})
}
export function deleteFileVersion(history:FileVersions,versionId:string,requestId:string,ownerGenerationUsed:number) {
  return apiRequest<{cleanupPending:boolean}>({method:'POST',url:`/file-versions/${history.fileId}/delete`,data:{versionId,requestId,expectedGeneration:history.generation},ownerGenerationUsed,timeout:600_000}).then(result=>{notifyStorageChanged();return result})
}
export function setFileVersionLimit(limit:number,ownerGenerationUsed:number) {
  return apiRequest<{limit:number}>({method:'PATCH',url:'/file-versions/limit',data:{limit},ownerGenerationUsed})
}
