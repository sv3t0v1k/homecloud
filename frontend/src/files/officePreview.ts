import { apiClient } from '../api/client'
import { normalizeApiError } from '../api/errors'
import { tokenStorage } from '../auth/tokenStorage'

export const OFFICE_SOURCE_MAX = 5 * 1024 ** 2
const OUTPUT_MAX=8 * 1024 ** 2
export const OFFICE_PREVIEW_LIMIT_TEXT='Предпросмотр Office: до 5 МиБ, 30 страниц; таблицы до 12 листов, 120 строк × 24 столбца. Макросы и внешние объекты не поддерживаются.'
export function isOfficeCandidate(name:string):boolean{return /\.(docx|xlsx|pptx)$/i.test(name)}
export async function fetchOfficePdf(path:string,signal:AbortSignal,favoriteVersion?:string):Promise<Uint8Array>{
  if(!/^\/previews\/[1-9][0-9]*\/office$/.test(path)&&!/^\/external-library-downloads\/[a-zA-Z0-9_-]{1,128}\/[a-zA-Z0-9_-]{1,128}\/office$/.test(path))throw new Error('Invalid Office route')
  const owner=tokenStorage.getOwnerGeneration()
  try{
    const response=await apiClient.request<ArrayBuffer>({url:path,method:'GET',responseType:'arraybuffer',timeout:58_000,signal,ownerGenerationUsed:owner,
      ...(favoriteVersion!==undefined?{params:{favoriteVersion}}:{})})
    signal.throwIfAborted()
    if(owner!==tokenStorage.getOwnerGeneration())throw new Error('Session changed')
    const data=response.data
    if(response.status!==200||response.headers['content-type']!=='application/pdf'||Object.prototype.toString.call(data)!=='[object ArrayBuffer]'||
      data.byteLength<14||data.byteLength>OUTPUT_MAX||String(data.byteLength)!==String(response.headers['content-length']))throw new Error('Invalid Office derivative')
    const bytes=new Uint8Array(data)
    if(new TextDecoder().decode(bytes.subarray(0,8))!=='%PDF-1.4'||!new TextDecoder().decode(bytes.subarray(-6)).endsWith('%%EOF\n'))throw new Error('Invalid Office PDF')
    return bytes
  }catch(error){throw normalizeApiError(error)}
}
