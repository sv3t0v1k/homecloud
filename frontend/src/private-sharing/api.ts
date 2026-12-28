import { privateReadTransportPath } from "../files/privateReadTransportPath"
import { apiRequest } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { nativeDownloadUrl } from '../files/download'
import { downloadHandoffs } from '../files/transferHandoffs'
import { isViewerImageMime, isViewerMediaMime } from '../files/viewerSession'
import { isOfficeCandidate, OFFICE_SOURCE_MAX } from '../files/officePreview'

export interface PrivateShareItem {
  id: string; ownerName: string; recipientName?: string; recipientEmail?: string;
  fileId: number; folderId: number | null; name: string; isFolder: boolean;
  mimeType: string | null; size: string; updatedAt: string; createdAt: string;
  revokedAt: string | null; canPreview: boolean;
}
export interface PrivateSharePage {items: PrivateShareItem[]; nextCursor: string | null; currentFolder?: PrivateShareItem; parentFolderId?: number | null}
export const isGrantId = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
export const isFileId = (id: number) => Number.isSafeInteger(id) && id > 0 && id <= 2147483647
function grantPath(id:string){if(!isGrantId(id))throw new Error('Invalid grant');return `/private-shares/${id}`}
function filePath(item:PrivateShareItem){if(!isFileId(item.fileId)||item.isFolder)throw new Error('Invalid file');return `${grantPath(item.id)}/files/${item.fileId}`}
export function isPrivatePreview(item:PrivateShareItem){
  if(item.isFolder||item.revokedAt!==null||item.canPreview!==true)return false
  if(isOfficeCandidate(item.name))return Number(item.size)>0&&Number(item.size)<=OFFICE_SOURCE_MAX
  if(Boolean(isViewerImageMime(item.mimeType))||Boolean(isViewerMediaMime(item.mimeType))||item.mimeType==='application/pdf')return true
  const mime=item.mimeType?.split(';',1)[0].trim().toLowerCase()??''
  return mime!=='text/html'&&mime!=='application/xhtml+xml'&&mime!=='image/svg+xml'&&(mime.startsWith('text/')||['application/json','application/javascript','application/xml'].includes(mime))
}
export function outgoing(fileId:number,owner:number,signal:AbortSignal,cursor?:string){return apiRequest<PrivateSharePage>({url:'/private-shares/outgoing',params:{fileId,cursor},ownerGenerationUsed:owner,signal,timeout:15_000})}
export function createPrivateShare(fileId:number,recipientEmail:string,owner:number,signal:AbortSignal){return apiRequest<PrivateShareItem>({method:'POST',url:'/private-shares',data:{fileId,recipientEmail},ownerGenerationUsed:owner,signal,timeout:15_000})}
export function revokePrivateShare(id:string,owner:number,signal:AbortSignal){return apiRequest({method:'DELETE',url:grantPath(id),ownerGenerationUsed:owner,signal,timeout:15_000})}
export function incoming(owner:number,signal:AbortSignal,query:string,cursor?:string){return apiRequest<PrivateSharePage>({url:'/private-shares/incoming',params:{query,cursor},ownerGenerationUsed:owner,signal,timeout:15_000})}
export function children(id:string,folderId:number,owner:number,signal:AbortSignal,query:string,cursor?:string){if(!isFileId(folderId))return Promise.reject(new Error('Invalid folder'));return apiRequest<PrivateSharePage>({url:`${grantPath(id)}/children`,params:{folderId,query,cursor},ownerGenerationUsed:owner,signal,timeout:15_000})}
export async function downloadPrivate(item:PrivateShareItem,signal:AbortSignal){
  const owner=tokenStorage.getOwnerGeneration(), root=filePath(item)
  // Validate origin before issuing the scoped cookie. Attachment navigation never receives a JS blob.
  nativeDownloadUrl(root+'/prepare')
  const result=await apiRequest<{sessionId:string;contentPath:string}>({method:'POST',url:root+'/prepare',data:{purpose:'download'},withCredentials:true,signal,ownerGenerationUsed:owner,timeout:15_000})
  if(signal.aborted||owner!==tokenStorage.getOwnerGeneration())throw new DOMException('Download aborted','AbortError')
  if(!isGrantId(result.sessionId)||result.contentPath!==`${privateReadTransportPath(item.id,item.fileId,result.sessionId)}/complete`)throw new Error('Invalid download path')
  const anchor=document.createElement('a');anchor.href=nativeDownloadUrl(result.contentPath);anchor.rel='noreferrer';anchor.style.display='none';document.body.append(anchor)
  try{anchor.click()}finally{anchor.remove()}
  downloadHandoffs.record(item.name,owner)
}
