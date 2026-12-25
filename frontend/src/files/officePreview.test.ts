import { afterEach, expect, it, vi } from 'vitest'
import { apiClient } from '../api/client'
import { fetchOfficePdf, isOfficeCandidate } from './officePreview'
const original=apiClient.defaults.adapter
afterEach(()=>{apiClient.defaults.adapter=original;vi.restoreAllMocks()})
it('requests only the derived PDF endpoint, not the original',async()=>{
  const data=new TextEncoder().encode('%PDF-1.4\n%%EOF\n').buffer
  apiClient.defaults.adapter=async config=>{
    expect(config.url).toBe('/previews/42/office')
    expect(config.responseType).toBe('arraybuffer')
    return {config,data,headers:{'content-type':'application/pdf','content-length':String(data.byteLength)},status:200,statusText:'OK'}
  }
  expect(await fetchOfficePdf('/previews/42/office',new AbortController().signal)).toEqual(new Uint8Array(data))
  expect(['a.docx','a.xlsx','a.PPTX','a.docm','a.doc','a.xlsx.zip'].map(isOfficeCandidate)).toEqual([true,true,true,false,false,false])
})
it('rejects a disguised original',async()=>{
  apiClient.defaults.adapter=async config=>({config,data:new Uint8Array([0x50,0x4b,3,4]).buffer,headers:{'content-type':'application/octet-stream'},status:200,statusText:'OK'})
  await expect(fetchOfficePdf('/previews/42/office',new AbortController().signal)).rejects.toThrow()
})
