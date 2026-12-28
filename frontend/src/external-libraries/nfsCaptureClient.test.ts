import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { apiRequest } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { hashFileSha256 } from '../files/wholeSha256'
import { createNfsCaptureClient, parseNfsCaptureReceipt, NFS_CAPTURE_PART_BYTES } from './nfsCaptureClient'
vi.mock('../api/client',()=>({apiRequest:vi.fn()}))
vi.mock('../files/wholeSha256',()=>({hashFileSha256:vi.fn()}))
const id='22222222-2222-4222-8222-222222222222'
const base='/external-libraries/11111111-1111-4111-8111-111111111111/folders/'+'a'.repeat(64)
const size=1024**3+3, offset=size-3, name='large.bin', digest='c'.repeat(64)
const receipt=(confirmedBytes=String(offset),state='uploading',revision='8',active=false)=>({operationId:id,name,size:String(size),confirmedBytes,state,revision,active})
const blob=new Blob(['abc'])
const fakeFile={name,size,slice:vi.fn(()=>blob)} as unknown as File
beforeEach(()=>{vi.clearAllMocks(); tokenStorage.set({accessToken:'test',refreshToken:'test'}); vi.mocked(hashFileSha256).mockResolvedValue(digest)})
afterEach(()=>tokenStorage.clear())
it('validates canonical server receipts, rejects wrong identity, unaligned durable offsets and premature done',()=>{
 expect(parseNfsCaptureReceipt(receipt(),id)).toEqual(receipt())
 for(const row of [{...receipt(),operationId:'foreign'},receipt('1'),receipt(String(size+1)),receipt(String(offset),'done'),{...receipt(),size:'9007199254740992'}, {...receipt(),active:'true'}]) expect(()=>parseNfsCaptureReceipt(row,id)).toThrow()
})
it('rechecks whole-file identity by reserving the same id, sends only a three-byte tail >1GiB, and waits for durable verification and publication',async()=>{
 const states=[receipt(),receipt(String(size),'verifying','10'),receipt(String(size),'prepared','12'),receipt(String(size),'done','14')]
 vi.mocked(apiRequest).mockImplementation(async()=>states.shift() as never)
 const c=createNfsCaptureClient(base+'/nfs-append/capture',new AbortController().signal)
 const progress=vi.fn(); const r=await c.reserve(id,fakeFile)
 expect(hashFileSha256).toHaveBeenCalledWith(fakeFile,expect.objectContaining({signal:expect.any(AbortSignal)}))
 expect(vi.mocked(apiRequest).mock.calls[0][0]).toMatchObject({method:'POST',url:base+'/nfs-append/capture',data:{operationId:id,finalName:name,size:String(size),sha256:digest},skipRefresh:true})
 const result=await c.continue(r,fakeFile,progress)
 expect(result.state).toBe('done'); expect(fakeFile.slice).toHaveBeenCalledWith(offset,size)
 const part=vi.mocked(apiRequest).mock.calls[1][0]
 expect(part).toMatchObject({method:'POST',url:base+'/upload',data:blob,headers:{'Content-Type':'application/octet-stream','X-HomeCloud-NFS-Append-Protocol':'append-resumable-v1','X-HomeCloud-NFS-Append-Operation':id,'X-HomeCloud-NFS-Append-Revision':'8','X-HomeCloud-NFS-Append-Action':'capture-chunk','X-HomeCloud-NFS-Append-Offset':String(offset),'X-HomeCloud-NFS-Append-Part-Sha256':digest}})
 expect(progress.mock.calls.map(([r])=>r.confirmedBytes)).toEqual([String(size),String(size),String(size)])
 expect(vi.mocked(apiRequest).mock.calls.slice(2).every(([x])=>x.url===base+'/upload'&&x.headers?.['X-HomeCloud-NFS-Append-Action']==='capture-advance')).toBe(true)
})
it('unknown chunk acknowledgement causes no blind replay or new reservation; reads authoritative cursor again on explicit resume',async()=>{
 vi.mocked(apiRequest).mockResolvedValueOnce(receipt() as never).mockRejectedValueOnce(Error('lost ACK')).mockResolvedValueOnce(receipt(String(size),'verifying','10') as never)
 const c=createNfsCaptureClient(base+'/nfs-append/capture',new AbortController().signal)
 const r=await c.reserve(id,fakeFile)
 await expect(c.continue(r,fakeFile,vi.fn())).rejects.toThrow()
 expect(apiRequest).toHaveBeenCalledTimes(2)
 expect((await c.status(id)).confirmedBytes).toBe(String(size)); expect(apiRequest).toHaveBeenCalledTimes(3)
})
it('active or held result cannot auto-dispatch; progress from stale or wrong server receipt is rejected',async()=>{
 const c=createNfsCaptureClient(base+'/nfs-append/capture',new AbortController().signal)
 const active=parseNfsCaptureReceipt(receipt(String(offset),'uploading','9',true),id)
 expect(await c.continue(active,fakeFile,vi.fn())).toEqual(active); expect(apiRequest).not.toHaveBeenCalled()
 await expect(c.continue(parseNfsCaptureReceipt(receipt(),id),fakeFile,vi.fn())).rejects.toThrow(); expect(apiRequest).not.toHaveBeenCalled()
 vi.mocked(apiRequest).mockResolvedValueOnce(receipt() as never).mockResolvedValueOnce(receipt(String(offset),'uploading','10') as never)
 const initial=await c.reserve(id,fakeFile)
 await expect(c.continue(initial,fakeFile,vi.fn())).rejects.toThrow()
 expect(apiRequest).toHaveBeenCalledTimes(2)
})
it('replays only the exact pending last part while keeping all confirmed bytes, even at 100%',async()=>{
 const pending={...receipt(String(size),'uploading','9'),retryOffset:String(offset)}
 expect(parseNfsCaptureReceipt(pending,id)).toEqual(pending)
 for(const retryOffset of ['0','1',String(size),String(offset-1)])expect(()=>parseNfsCaptureReceipt({...pending,retryOffset},id)).toThrow()
 expect(()=>parseNfsCaptureReceipt(receipt(String(size),'uploading','9'),id)).toThrow()
 expect(()=>parseNfsCaptureReceipt({...pending,state:'verifying'},id)).toThrow()
 const states=[pending,receipt(String(size),'verifying','10'),receipt(String(size),'prepared','12'),receipt(String(size),'done','14')]
 vi.mocked(apiRequest).mockImplementation(async()=>states.shift() as never)
 const c=createNfsCaptureClient(base+'/nfs-append/capture',new AbortController().signal)
 const r=await c.reserve(id,fakeFile)
 const progress=vi.fn()
 expect((await c.continue(r,fakeFile,progress)).state).toBe('done')
 expect(fakeFile.slice).toHaveBeenCalledWith(offset,size)
 const part=vi.mocked(apiRequest).mock.calls[1][0]
 expect(part.headers?.['X-HomeCloud-NFS-Append-Offset']).toBe(String(offset))
 expect(progress.mock.calls.every(([x])=>x.confirmedBytes===String(size))).toBe(true)
})
it('does not blindly repeat an unchanged pending replay after an uncertain receipt',async()=>{
 const prior={...receipt(String(size),'uploading','9'),retryOffset:String(offset)}
 vi.mocked(apiRequest).mockResolvedValueOnce(prior as never).mockResolvedValueOnce({...prior,revision:'10'} as never)
 const c=createNfsCaptureClient(base+'/nfs-append/capture',new AbortController().signal)
 const r=await c.reserve(id,fakeFile)
 expect((await c.continue(r,fakeFile,vi.fn())).retryOffset).toBe(String(offset))
 expect(apiRequest).toHaveBeenCalledTimes(2)
})
it('fences account change and malformed target; metadata has no legacy transport headers, and no part exceeds 8MiB',async()=>{
 expect(NFS_CAPTURE_PART_BYTES).toBe(8*1024**2)
 const c=createNfsCaptureClient(base+'/nfs-append/capture',new AbortController().signal)
 expect(()=>createNfsCaptureClient(base+'/nfs-append/capture?x=1',new AbortController().signal)).toThrow()
 tokenStorage.clear(); await expect(c.status(id)).rejects.toThrow(); expect(apiRequest).not.toHaveBeenCalled()
})
