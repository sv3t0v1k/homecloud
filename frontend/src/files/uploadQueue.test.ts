import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AxiosRequestConfig } from 'axios'
import { PublicUploadTransport } from '../sharing/publicUploadTransport'
import { apiRequest } from '../api/client'
import { ApiError } from '../api/errors'
import { tokenStorage } from '../auth/tokenStorage'
import * as storageChanges from '../account/storageChanges'
import { localFileReadError, UploadQueue } from './uploadQueue'

vi.mock('../api/client', () => ({ apiRequest: vi.fn() }))
const request = vi.mocked(apiRequest)
const queues: UploadQueue[] = []

interface TestSession {
  uploadId: string; filename: string; totalSize: number; chunkSize: number; totalChunks: number
  uploadedSize: number; parentId?: number; status: string; expiresAt: string
  chunks: { chunkIndex: number; byteSize: number; sha256: string }[]
}

const mib = 1024 ** 2

// Avoid allocating hundreds of MiB in scheduling tests. Keep slice boundaries
// and digest reads, while replacing each payload with a single marker byte.
function largeFile(name = 'large.bin', size = 100 * mib) {
  const input = file(name)
  Object.defineProperty(input, 'size', { value: size })
  vi.spyOn(input, 'slice').mockImplementation((start = 0, end = size) => {
    const blob = new Blob([Uint8Array.of(Math.floor(start / mib))])
    Object.defineProperty(blob, 'size', { value: end - start })
    return blob
  })
  return input
}

function fixture(large = false) {
  const sessions = new Map<string, TestSession>()
  const calls: AxiosRequestConfig[] = []
  let onChunk: ((session: TestSession, index: number) => Promise<void>) | undefined
  let onDelete: (() => Promise<void>) | undefined
  let onCreate: (() => Promise<void>) | undefined
  let onComplete: ((session: TestSession) => Promise<void>) | undefined
  let onDetail: (() => Promise<void>) | undefined
  let onDiscovery: (() => Promise<void>) | undefined
  let sequence = 0
  async function handler(config: AxiosRequestConfig): Promise<unknown> {
    calls.push(config)
    if (config.url === '/uploads/limits') return large ? { effectiveMaxFileBytes: 300 * mib, maxChunkBytes: 50 * mib, maxChunks: 1000 } : { effectiveMaxFileBytes: 1000, maxChunkBytes: 3, maxChunks: 1000 }
    if (config.url === '/uploads/sessions') { const captured: unknown = JSON.parse(JSON.stringify([...sessions.values()])); await onDiscovery?.(); return captured }
    if (config.url === '/uploads/session' || config.url === '/uploads/session/version-admit/complete') {
      const data = config.data as { filename: string; totalSize: number; chunkSize: number; parentId?: number }
      const session: TestSession = { uploadId: `u${++sequence}`, ...data, totalChunks: Math.ceil(data.totalSize / data.chunkSize),
        uploadedSize: 0, status: 'pending', expiresAt: '2030-01-01T00:00:00Z', chunks: [] }
      sessions.set(session.uploadId, session)
      await onCreate?.()
      return { ...session, chunks: [] }
    }
    const match = config.url?.match(/^\/uploads\/session\/([^/]+)(\/chunk|\/complete)?$/)
    if (!match) throw new Error(`Unexpected request: ${config.url}`)
    const session = sessions.get(match[1])!
    if (config.method === 'DELETE') { await onDelete?.(); sessions.delete(match[1]); return {} }
    if (!match[2]) { await onDetail?.(); return { ...session, chunks: [...session.chunks], ...(session.status === 'completed' ? { file: { id: 7, name: session.filename, size: session.totalSize, mimeType: 'application/octet-stream', isDeleted: false, isStarred: false, parentId: session.parentId ?? null, updatedAt: '2026-01-01T00:00:00Z' } } : {}) } }
    if (match[2] === '/complete') {
      session.status = 'completed'
      await onComplete?.(session)
      return { id: 7, name: session.filename, size: session.totalSize, mimeType: 'application/octet-stream',
        isDeleted: false, isStarred: false, parentId: session.parentId ?? null, updatedAt: '2026-01-01T00:00:00Z' }
    }
    const form = config.data as FormData
    const index = Number(form.get('chunkIndex'))
    await onChunk?.(session, index)
    const blob = form.get('chunk') as Blob
    const bytes = await read(blob)
    const sha256 = await hash(bytes)
    if (!session.chunks.some((chunk) => chunk.chunkIndex === index)) {
      const byteSize = large ? Math.min(session.chunkSize, session.totalSize - index * session.chunkSize) : blob.size
      session.chunks.push({ chunkIndex: index, byteSize, sha256 })
      session.uploadedSize += byteSize
    }
    session.status = 'uploading'
    return {}
  }
  request.mockImplementation(<T>(config: AxiosRequestConfig) => handler(config) as Promise<T>)
  return { sessions, calls,
    set onChunk(value: typeof onChunk) { onChunk = value },
    set onDelete(value: typeof onDelete) { onDelete = value },
    set onCreate(value: typeof onCreate) { onCreate = value },
    set onComplete(value: typeof onComplete) { onComplete = value },
    set onDetail(value: typeof onDetail) { onDetail = value },
    set onDiscovery(value: typeof onDiscovery) { onDiscovery = value },
    chunkIndexes: () => calls.filter((call) => call.url?.endsWith('/chunk')).map((call) => Number((call.data as FormData).get('chunkIndex'))),
    creates: () => calls.filter((call) => call.url === '/uploads/session'||call.url==='/uploads/session/version-admit/complete').length }
}
function queue(storage: Storage | null = null) { const result = new UploadQueue(42, storage); queues.push(result); return result }
function file(name = 'artifact.bin', size = 10) { return new File([Uint8Array.from({ length: size }, (_, index) => index)], name, { type: 'application/octet-stream', lastModified: 1234 }) }
function ssdFile(name: string, size = 3) {
  const input = file(name, size)
  const slice = input.slice.bind(input)
  vi.spyOn(input, 'slice').mockImplementation((...args) => {
    const blob = slice(...args)
    if (typeof blob.arrayBuffer !== 'function') Object.defineProperty(blob, 'arrayBuffer', { value: () => read(blob) })
    return blob
  })
  return input
}
function deferred() { let resolve!: () => void; const promise = new Promise<void>((done) => { resolve = done }); return { promise, resolve } }
function read(blob: Blob) { return new Promise<ArrayBuffer>((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result as ArrayBuffer); reader.readAsArrayBuffer(blob) }) }
// Deterministic digest double: these tests verify identity/reconciliation decisions, not WebCrypto itself.
function fixtureDigest(bytes: Uint8Array) { const result = new Uint8Array(32); bytes.forEach((byte, index) => { result[index % 32] = (result[index % 32] * 17 + byte + index) % 256 }); return result.buffer }
async function hash(bytes: ArrayBuffer) { return [...new Uint8Array(fixtureDigest(new Uint8Array(bytes)))].map((byte) => byte.toString(16).padStart(2, '0')).join('') }
function state(q: UploadQueue, id: string) { return q.getSnapshot().find((item) => item.id === id)! }

beforeEach(() => { vi.stubGlobal('crypto', { subtle: { digest: async (_algorithm: string, data: Uint8Array | ArrayBuffer) => fixtureDigest(data instanceof Uint8Array ? data : new Uint8Array(data)) } }); request.mockReset(); window.localStorage.clear() })
afterEach(() => { for (const q of queues.splice(0)) q.dispose(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('UploadQueue', () => {
  it('uses explicit owner replacement identity, full hash and target name even in the legacy queue', async () => {
    const server=fixture(),original=request.getMockImplementation()!;
    vi.stubGlobal('crypto',{...crypto,randomUUID:()=> '12345678-4321-4000-8000-ccccdddd0001'});
    request.mockImplementation(async cfg=>cfg.url==='/uploads/limits'?{effectiveMaxFileBytes:1000,maxChunkBytes:3,maxChunks:1000,storageMode:'legacy',ownerAdmissionReplay:true}:original(cfg));
    const q=queue(window.localStorage);
    const id=q.enqueueReplacement(ssdFile('different-name.bin',3),{fileId:7,name:'original.bin',generation:null,parentId:2});
    await vi.waitFor(()=>expect(state(q,id).state).toBe('completed'));
    const admission=server.calls.find(call=>call.url==='/uploads/session/version-admit/complete')!.data;
    expect(admission).toMatchObject({filename:'original.bin',replacementFileId:7,replacementGeneration:null,parentId:2,requestKey:expect.stringMatching(/^\d{13}\./),expectedSha256:expect.stringMatching(/^[a-f0-9]{64}$/)});
    expect(state(q,id)).toMatchObject({name:'original.bin',replacement:true});
    expect(server.creates()).toBe(1);
  });

  it('waits for the explicit name-conflict choice before admitting a new upload', async () => {
    const server=fixture(),original=request.getMockImplementation()!
    vi.stubGlobal('crypto',{...crypto,randomUUID:()=> '12345678-4321-4000-8000-ccccdddd0001'})
    request.mockImplementation(async cfg=>cfg.url==='/uploads/limits'?{effectiveMaxFileBytes:1000,maxChunkBytes:3,maxChunks:1000,storageMode:'legacy',ownerAdmissionReplay:true}:original(cfg))
    const q=queue(window.localStorage)
    const decision=deferred()
    const picked=q.addOwnerFile(ssdFile('original.bin',3),2,'Мои файлы',async()=>{await decision.promise;return {kind:'replace',target:{fileId:7,name:'original.bin',generation:null,parentId:2}} as const})
    await Promise.resolve()
    expect(server.creates()).toBe(0)
    decision.resolve()
    const id=await picked
    await vi.waitFor(()=>expect(state(q,id!).state).toBe('completed'))
    expect(server.calls.find(call=>call.url==='/uploads/session/version-admit/complete')!.data).toMatchObject({filename:'original.bin',replacementFileId:7,replacementGeneration:null,parentId:2})
    expect(server.calls.filter(call=>call.url==='/uploads/session')).toHaveLength(0)
    const cancelled=await q.addOwnerFile(file('other.bin',3),2,undefined,async()=>({kind:'cancel'} as const))
    expect(cancelled).toBeUndefined()
    expect(server.creates()).toBe(1)
    const kept=await q.addOwnerFile(file('original.bin',3),2,undefined,async()=>({kind:'keep'} as const))
    await vi.waitFor(()=>expect(state(q,kept!).state).toBe('completed'))
    expect(server.calls.find(call=>call.url==='/uploads/session')!.data).not.toHaveProperty('replacementFileId')
    expect(server.creates()).toBe(2)
  })

  it('discovery never implicitly resumes a pending replacement from ordinary upload selection',async()=>{
    const server=fixture()
    const existing:TestSession & {replacementFileId:number;replacementGeneration:string;expectedSha256:string}={uploadId:'replacement-existing',filename:'original.bin',parentId:2,totalSize:3,chunkSize:3,totalChunks:1,uploadedSize:0,status:'uploading',expiresAt:'2030-01-01T00:00:00Z',chunks:[],replacementFileId:7,replacementGeneration:'a0000000-0000-4000-8000-000000000001',expectedSha256:'a'.repeat(64)}
    server.sessions.set(existing.uploadId,existing)
    const q=queue();await q.discover();const pending=q.getSnapshot()[0]
    expect(pending).toMatchObject({replacement:true,needsFile:true})
    const ordinary=await q.addOwnerFile(file('original.bin',3),2)
    expect(ordinary).not.toBe(pending.id)
    await vi.waitFor(()=>expect(state(q,ordinary!).state).toBe('completed'))
    expect(state(q,pending.id)).toMatchObject({replacement:true,needsFile:true,state:'needs-file'})
    expect(server.calls.find(call=>call.url==='/uploads/session')!.data).not.toHaveProperty('replacementFileId')
  })

  it('retains exact uncertain replacement across 429 and reload, cancels only the looked-up receipt',async()=>{
    const server=fixture(),original=request.getMockImplementation()!;
    vi.stubGlobal('crypto',{...crypto,randomUUID:()=> '12345678-4321-4000-8000-ccccdddd0001'});
    let attempts=0,recover=false,exact:unknown,uploadId='';
    const laterRefusal=deferred();
    request.mockImplementation(async cfg=>{
      if(cfg.url==='/uploads/limits')return {effectiveMaxFileBytes:1000,maxChunkBytes:3,maxChunks:1000,storageMode:'legacy',ownerAdmissionReplay:true}
      if(cfg.url==='/uploads/session/version-admit/complete'){
        expect(cfg.timeout).toBe(900_000)
        const stored=JSON.parse(window.localStorage.getItem('homecloud.uploads.v1.owner.42')!)
        expect(stored[0]).toMatchObject({creationUncertain:true,admissionPayload:cfg.data})
        if(++attempts===1){exact=cfg.data;const admitted=await original(cfg) as TestSession;uploadId=admitted.uploadId;throw new ApiError('lost ACK','network')}
        expect(cfg.data).toEqual(exact);laterRefusal.resolve();throw new ApiError('rate limited','rate-limit',429,'60')
      }
      if(cfg.url==='/uploads/version-session/recover'){expect(cfg.data).toEqual(exact);return recover?{found:true,uploadId,status:'pending'}:{found:false}}
      return original(cfg)
    })
    const q=queue(window.localStorage);const id=q.enqueueReplacement(ssdFile('different.bin',3),{fileId:7,name:'original.bin',generation:null,parentId:2})
    await laterRefusal.promise;q.cancel(id)
    await vi.waitFor(()=>expect(state(q,id)).toMatchObject({state:'error',cancellationPending:true}))
    expect(state(q,id).uploadId).toBeUndefined();expect(server.calls.some(call=>call.method==='DELETE')).toBe(false)
    const saved=JSON.parse(window.localStorage.getItem('homecloud.uploads.v1.owner.42')!);expect(saved[0]).toMatchObject({creationUncertain:true,cancellationPending:true,admissionPayload:exact})
    q.dispose();const restored=queue(window.localStorage);expect(state(restored,id)).toMatchObject({state:'error',cancellationPending:true});recover=true;restored.cancel(id)
    await vi.waitFor(()=>expect(state(restored,id).state).toBe('cancelled'))
    expect(server.calls.filter(call=>call.method==='DELETE').map(call=>call.url)).toEqual([`/uploads/session/${uploadId}`]);expect(server.creates()).toBe(1)
    expect(window.localStorage.getItem('homecloud.uploads.v1.owner.42')).toBeNull()
  });

  it('does not send a replacement without durable pre-admission metadata',async()=>{
    const server=fixture(),original=request.getMockImplementation()!;
    vi.stubGlobal('crypto',{...crypto,randomUUID:()=> '12345678-4321-4000-8000-ccccdddd0001'});
    request.mockImplementation(async cfg=>cfg.url==='/uploads/limits'?{effectiveMaxFileBytes:1000,maxChunkBytes:3,maxChunks:1000,storageMode:'legacy',ownerAdmissionReplay:true}:original(cfg));
    const q=queue(null),id=q.enqueueReplacement(ssdFile('different.bin',3),{fileId:7,name:'original.bin',generation:null,parentId:2})
    await vi.waitFor(()=>expect(state(q,id).state).toBe('error'));expect(server.creates()).toBe(0)
    q.cancel(id);await vi.waitFor(()=>expect(state(q,id).state).toBe('cancelled'));expect(server.calls.some(call=>call.method==='DELETE')).toBe(false)
  });

  async function heldFinalizer(guest: boolean, retryAfter?: string, code = 'SSD_FINALIZATION_BUSY', ttlMs?: number) {
    const server = fixture(), original = request.getMockImplementation()!
    const first = deferred(), releaseFirst = deferred()
    const proof = '/sharing/public/test-link'
    const observed: string[] = []
    let free = false, attempts = 0
    vi.stubGlobal('crypto', { ...crypto, randomUUID: () => '12345678-4321-4000-8000-ccccdddd0001' })
    request.mockImplementation(async (cfg) => {
      const url = cfg.url!.replace(proof, '')
      if (url === '/upload-authorizations') return { proof: 'fixture', expiresAt: '2030-01-01T00:00:00Z' }
      if (url === '/uploads/limits') return { effectiveMaxFileBytes: 1000, maxChunkBytes: 3, maxChunks: 1000, storageMode: 'ssd', ssdChunkConcurrency: 2 }
      observed.push(`${cfg.method} ${url}`)
      if (url.endsWith('/complete')) {
        if (++attempts === 1) { first.resolve(); await releaseFirst.promise }
        if (!free) throw new ApiError('SSD finalization is busy', 'busy', 503, retryAfter, code)
      }
      const result = await original({ ...cfg, url })
      if (ttlMs !== undefined && url === '/uploads/session') return { ...(result as TestSession), expiresAt: new Date(Date.now() + ttlMs).toISOString() }
      return result
    })
    const q = new UploadQueue(42, null, guest ? new PublicUploadTransport('test-link', '') : undefined)
    queues.push(q)
    const input = ssdFile('postavka.pdf', 3)
    const [id] = q.enqueue([input]); await first.promise
    vi.useFakeTimers(); releaseFirst.resolve(); await vi.advanceTimersByTimeAsync(0)
    return { q, id, server, input, observed, unlock: () => { free = true } }
  }
  it.each([false, true])('waits out a long HDD writer and retries only completion (guest=%s)', async (guest) => {
    const t = await heldFinalizer(guest)
    expect(state(t.q, t.id).state).toBe('waiting-hdd')
    const slices = vi.mocked(t.input.slice).mock.calls.length, cut = t.observed.indexOf('POST /uploads/session/u1/complete')
    await vi.advanceTimersByTimeAsync(180_000)
    expect(state(t.q, t.id)).toMatchObject({ state: 'waiting-hdd', committedBytes: 3 })
    t.unlock(); await vi.advanceTimersByTimeAsync(40_000)
    expect(state(t.q, t.id)).toMatchObject({ state: 'completed', committedBytes: 3 })
    expect(t.observed.slice(cut).length).toBeGreaterThan(3)
    expect(t.observed.slice(cut).every(r => r === 'POST /uploads/session/u1/complete')).toBe(true)
    expect(t.observed.slice(cut).length).toBeLessThan(20)
    expect(vi.mocked(t.input.slice).mock.calls.length).toBe(slices)
    expect(t.server.creates()).toBe(1); expect(t.server.chunkIndexes()).toEqual([0])
  })
  it('pauses after the bounded HDD wait; explicit resume respects Retry-After and never resends file data', async () => {
    const t = await heldFinalizer(true, '10800')
    const marker = t.observed.length, slices = vi.mocked(t.input.slice).mock.calls.length
    await vi.advanceTimersByTimeAsync(2 * 3600_000)
    expect(state(t.q, t.id)).toMatchObject({ state: 'paused', committedBytes: 3 })
    expect(state(t.q, t.id).error).toMatch(/части|частей/i)
    expect(t.observed.slice(marker)).toEqual([])
    t.unlock(); t.q.resume(t.id); await vi.advanceTimersByTimeAsync(3600_000 - 1)
    expect(t.observed.slice(marker)).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(state(t.q, t.id).state).toBe('completed')
    expect(t.observed.slice(marker)).toEqual(['POST /uploads/session/u1/complete'])
    expect(vi.mocked(t.input.slice).mock.calls.length).toBe(slices)
  })
  it('stops automatic completion polling at the server session expiry even within the two-hour window', async () => {
    const t = await heldFinalizer(false, '600', 'SSD_FINALIZATION_BUSY', 45_000)
    const n = t.observed.length
    await vi.advanceTimersByTimeAsync(46_000)
    expect(state(t.q, t.id)).toMatchObject({ state: 'paused', committedBytes: 3 })
    await vi.advanceTimersByTimeAsync(700_000)
    expect(t.observed).toHaveLength(n)
  })
  it('cancels the HDD timer on Pause and Cancel without re-entering /complete', async () => {
    const t = await heldFinalizer(false, '120')
    const start = t.observed.length
    t.q.pause(t.id); await vi.advanceTimersByTimeAsync(120_000)
    expect(state(t.q, t.id).state).toBe('paused'); expect(t.observed.slice(start)).toEqual([])
    t.q.resume(t.id); await vi.advanceTimersByTimeAsync(0)
    expect(state(t.q, t.id).state).toBe('waiting-hdd')
    t.q.cancel(t.id); await vi.advanceTimersByTimeAsync(600_000)
    expect(state(t.q, t.id).state).toBe('cancelled')
    expect(t.observed.slice(start).filter(r => r.endsWith('/complete'))).toHaveLength(1)
  })
  it('does not convert an untyped 503 into prolonged public HDD polling', async () => {
    const t = await heldFinalizer(true, undefined, 'OTHER_FAILURE')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(state(t.q, t.id).state).toBe('error')
    expect(t.observed.filter(r => r.endsWith('/complete'))).toHaveLength(3)
  })
  it('publishes in-flight bytes before HTTP ACK without persisting or crediting them twice', async () => {
    const server = fixture(true)
    const gate = deferred(), completed = deferred()
    server.onChunk = async () => gate.promise
    server.onComplete = async () => completed.promise
    const q = queue(window.localStorage)
    const [id] = q.enqueue([largeFile()])
    await vi.waitFor(() => expect(server.calls.filter(call => call.url?.endsWith('/chunk'))).toHaveLength(2))
    const [first, second] = server.calls.filter(call => call.url?.endsWith('/chunk'))
    const body = 25 * mib + 100
    const persist=vi.spyOn(Storage.prototype,'setItem')
    first.onUploadProgress?.({ loaded: 10*mib+100, total: body, bytes: 10*mib+100, lengthComputable: true })
    second.onUploadProgress?.({ loaded: 20*mib+100, total: body, bytes: 20*mib+100, lengthComputable: true })
    await vi.waitFor(() => expect(state(q,id)).toMatchObject({committedBytes:0, liveBytes:30*mib, percent:30}))
    expect(JSON.parse(window.localStorage.getItem('homecloud.uploads.v1.owner.42')!)[0]).toMatchObject({committedBytes:0})
    expect(persist).not.toHaveBeenCalled();persist.mockRestore()
    first.onUploadProgress?.({ loaded: body, total: body, bytes: 15*mib, lengthComputable: true })
    second.onUploadProgress?.({ loaded: body, total: body, bytes: 5*mib, lengthComputable: true })
    await vi.waitFor(() => expect(state(q,id)).toMatchObject({liveBytes:50*mib, percent:50, committedBytes:0}))
    gate.resolve()
    await vi.waitFor(() => expect(state(q,id)).toMatchObject({liveBytes:100*mib, committedBytes:100*mib, percent:99}))
    first.onUploadProgress?.({loaded:body,total:body,bytes:body,lengthComputable:true})
    expect(state(q,id).liveBytes).toBe(100*mib)
    completed.resolve()
    await vi.waitFor(() => expect(state(q,id)).toMatchObject({state:'completed',percent:100}))
  })

  it('discards speculative progress after a failed attempt and ignores stale callbacks', async () => {
    const server=fixture(), original=request.getMockImplementation()!
    const first=deferred(), second=deferred()
    let attempts=0
    const observed: AxiosRequestConfig[]=[]
    request.mockImplementation(async cfg=>{
      if(cfg.url?.endsWith('/chunk')) {
        observed.push(cfg)
        if (++attempts===1) { await first.promise; throw new ApiError('temporary busy','busy',503) }
        await second.promise
      }
      return original(cfg)
    })
    const q=queue();const [id]=q.enqueue([file('retry.bin',3)])
    await vi.waitFor(()=>expect(observed).toHaveLength(1))
    observed[0].onUploadProgress?.({loaded:102,total:103,bytes:102,lengthComputable:true})
    await vi.waitFor(()=>expect(state(q,id)).toMatchObject({committedBytes:0,liveBytes:2,measuredBytes:2}))
    first.resolve()
    await vi.waitFor(()=>expect(observed).toHaveLength(2))
    expect(state(q,id)).toMatchObject({committedBytes:0,liveBytes:0,measuredBytes:2})
    observed[0].onUploadProgress?.({loaded:103,total:103,bytes:1,lengthComputable:true})
    observed[1].onUploadProgress?.({loaded:102,total:103,bytes:102,lengthComputable:true})
    await vi.waitFor(()=>expect(state(q,id)).toMatchObject({committedBytes:0,liveBytes:2,measuredBytes:2}))
    second.resolve()
    await vi.waitFor(()=>expect(state(q,id)).toMatchObject({state:'completed',liveBytes:3,committedBytes:3,measuredBytes:3}))
    expect(server.creates()).toBe(1)
    expect(server.sessions.get('u1')?.chunks).toHaveLength(1)
  })

  it.each([false,true])('resumes only a server-maintenance waiting upload (guest=%s), without duplicate sessions', async (guest) => {
    const server = fixture(), original = request.getMockImplementation()!
    const proof = '/sharing/public/test-link'
    let paused = true
    vi.stubGlobal('crypto', { ...crypto, randomUUID: () => '12345678-4321-4000-8000-ccccdddd0001' })
    request.mockImplementation(async cfg => {
      const path=cfg.url!.replace(proof, '')
      if(path==='/upload-authorizations')return {proof:'fixture',expiresAt:'2030-01-01T00:00:00Z'}
      if(path==='/uploads/session' && paused)throw new ApiError('Maintenance','server',503,undefined,'UPLOAD_MAINTENANCE_PAUSED')
      return original({...cfg,url:path})
    })
    const q = new UploadQueue(42,null,guest?new PublicUploadTransport('test-link',''):undefined)
    queues.push(q)
    const source=guest ? ssdFile('fixture.bin') : file('fixture.bin',3)
    const [auto, manual, cancelled]=q.enqueue([source,guest?ssdFile('paused.bin'):file('paused.bin',3),guest?ssdFile('cancel.bin'):file('cancel.bin',3)])
    await vi.waitFor(() => expect(q.getSnapshot().every(i=>i.maintenanceWaiting)).toBe(true))
    q.pause(manual);q.cancel(cancelled);paused=false
    await vi.waitFor(() => expect(state(q,auto).state).toBe('completed'), {timeout:6000})
    expect(state(q,manual)).toMatchObject({state:'paused',maintenanceWaiting:false})
    expect(state(q,cancelled).state).toBe('cancelled')
    expect(server.creates()).toBe(1)
    expect(server.chunkIndexes()).toHaveLength(1)
  },8000)

  it('keeps waiting siblings eligible after a queued maintenance probe is manually stopped', async () => {
    const server=fixture(), original=request.getMockImplementation()!
    let paused=false
    request.mockImplementation(async cfg=>{
      if(cfg.url==='/uploads/session' && paused) throw new ApiError('Maintenance','server',503,undefined,'UPLOAD_MAINTENANCE_PAUSED')
      return original(cfg)
    })
    const chunkGate=deferred(), nextChunkGate=deferred()
    server.onChunk=async (session,index)=>{if(session.filename.startsWith('held')) await (index===0?chunkGate.promise:nextChunkGate.promise)}
    const q=queue();const held=q.enqueue([file('held-one.bin',6),file('held-two.bin',6)])
    await vi.waitFor(()=>expect(held.every(id=>state(q,id).state==='uploading')).toBe(true))
    for(const id of held)q.pause(id)
    chunkGate.resolve();await vi.waitFor(()=>expect(held.every(id=>state(q,id).state==='paused')).toBe(true))
    paused=true;const [probe,other]=q.enqueue([file('probe.bin',3),file('other.bin',3)])
    await vi.waitFor(()=>expect([probe,other].every(id=>state(q,id).maintenanceWaiting)).toBe(true))
    for(const id of held)q.resume(id)
    await vi.waitFor(()=>expect(held.every(id=>state(q,id).state==='uploading')).toBe(true))
    await vi.waitFor(()=>expect([probe,other].some(id=>state(q,id).state==='queued')).toBe(true),{timeout:5000})
    const queued=[probe,other].find(id=>state(q,id).state==='queued')!
    const waiting=queued===probe?other:probe
    q.pause(queued);paused=false;nextChunkGate.resolve()
    await vi.waitFor(()=>expect(state(q,waiting).state).toBe('completed'),{timeout:5000})
    expect(state(q,queued)).toMatchObject({state:'paused',maintenanceWaiting:false})
    expect(server.creates()).toBe(3)
  },12000)

  it('does not make automatic requests for an owner after the owner generation changes', async () => {
    const server=fixture(), original=request.getMockImplementation()!
    let refusals=0
    request.mockImplementation(async cfg=>{
      if(cfg.url==='/uploads/session'){refusals++;throw new ApiError('Maintenance','server',503,undefined,'UPLOAD_MAINTENANCE_PAUSED')}
      return original(cfg)
    })
    const q=queue();const [id]=q.enqueue([file('owner-change.bin',3)])
    await vi.waitFor(()=>expect(state(q,id).maintenanceWaiting).toBe(true))
    tokenStorage.clear()
    await new Promise(resolve=>setTimeout(resolve,3200))
    expect(refusals).toBe(1)
    expect(server.creates()).toBe(0)
  },5000)

  it('stops automatic maintenance waiting instead of exceeding a server retry interval', async () => {
    const server=fixture(), original=request.getMockImplementation()!
    request.mockImplementation(async cfg=>{
      if(cfg.url==='/uploads/session')throw new ApiError('Maintenance','server',503,'10800','UPLOAD_MAINTENANCE_PAUSED')
      return original(cfg)
    })
    const q=queue();const [id]=q.enqueue([file('long-maintenance.bin',3)])
    await vi.waitFor(()=>expect(state(q,id).state).toBe('paused'))
    expect(state(q,id)).toMatchObject({maintenanceWaiting:false})
    expect(server.creates()).toBe(0)
  })

  it.each(['guest','owner-legacy','owner-ssd'] as const)('resumes interrupted pre-admission whole hashing for %s with the exact digest', async mode => {
    const server=fixture(), original=request.getMockImplementation()!
    const prefix='/sharing/public/test-link', guest=mode==='guest'
    vi.stubGlobal('crypto', { ...crypto, randomUUID: () => '12345678-4321-4000-8000-ccccdddd0001' })
    request.mockImplementation(async cfg=>{
      const url=cfg.url!.replace(prefix,'')
      if(url==='/upload-authorizations')return {proof:'fixture',expiresAt:'2030-01-01T00:00:00Z'}
      if(url==='/uploads/limits')return {effectiveMaxFileBytes:10*mib,maxChunkBytes:10*mib,maxChunks:1000,wholeSha256Required:true,ownerAdmissionReplay:true,storageMode:mode==='owner-ssd'?'ssd':'legacy'}
      return original({...cfg,url})
    })
    const q=new UploadQueue(42,null,guest?new PublicUploadTransport('test-link',''):undefined);queues.push(q)
    const size=3*mib+1,source=ssdFile('paused-hash.bin',size)
    // Independent SHA-256 vector: bytes 00..ff repeated 12288 times, then 00.
    const expectedSha256='66820b42e61c698744779bbb4eb1acac3fb91071ba25e39f6421d67c5a61ca1c'
    let paused=false, resumedHash=false
    q.subscribe(()=>{
      const item=q.getSnapshot()[0]
      if(!paused&&item?.state==='hashing'&&(item.hashedBytes??0)>0&&(item.hashedBytes??0)<size){paused=true;q.pause(item.id)}
      else if(paused&&item?.state==='hashing'&&item.hashedBytes===0)resumedHash=true
    })
    const [id]=q.enqueue([source])
    await vi.waitFor(()=>expect(state(q,id).state).toBe('paused'))
    expect(paused).toBe(true);expect(server.creates()).toBe(0);expect(state(q,id).committedBytes).toBe(0)
    q.resume(id)
    await vi.waitFor(()=>expect(state(q,id).state).toBe('completed'),{timeout:5000})
    expect(server.creates()).toBe(1)
    expect(server.calls.find(call=>call.url==='/uploads/session')?.data).toMatchObject({expectedSha256})
    expect(resumedHash).toBe(true)
  },8000)

  it('never imports a late discovery response into a prior account queue after owner changes', async () => {
    const server=fixture(), arrived=deferred(), reply=deferred()
    server.sessions.set('foreign',{uploadId:'foreign',filename:'OTHER-ACCOUNT.bin',totalSize:3,chunkSize:3,totalChunks:1,uploadedSize:0,status:'pending',expiresAt:'2030-01-01T00:00:00Z',chunks:[]})
    server.onDiscovery=async()=>{arrived.resolve();await reply.promise}
    const q=queue(window.localStorage), ownerGeneration=tokenStorage.getOwnerGeneration()
    const discovery=q.discover();await arrived.promise
    tokenStorage.clear();reply.resolve();await discovery
    expect(q.getSnapshot()).toHaveLength(0)
    expect(window.localStorage.getItem('homecloud.uploads.v1.owner.42')).toBeNull()
    await q.discover()
    expect(server.calls.filter(call=>call.url==='/uploads/sessions')).toHaveLength(1)
    expect(server.calls.find(call=>call.url==='/uploads/sessions')?.ownerGenerationUsed).toEqual(ownerGeneration)
  })

  it('uses the captured account generation for limits and discovery', async () => {
    const server=fixture(), generation=tokenStorage.getOwnerGeneration(), q=queue()
    await q.discover()
    const [id]=q.enqueue([file('owner-context.bin',3)])
    await vi.waitFor(()=>expect(state(q,id).state).toBe('completed'))
    expect(server.calls.filter(call=>call.url==='/uploads/limits'||call.url==='/uploads/sessions').every(call=>call.ownerGenerationUsed===generation)).toBe(true)
  })

  it('never retries an automatic admission POST after the maintenance deadline crossed in backoff', async () => {
    const server=fixture(), original=request.getMockImplementation()!
    const realNow=Date.now.bind(Date);let offset=0,admissions=0
    const clock=vi.spyOn(Date,'now').mockImplementation(()=>realNow()+offset)
    vi.stubGlobal('crypto',{...crypto,randomUUID:()=> '12345678-4321-4000-8000-ccccdddd0001'})
    request.mockImplementation(async cfg=>{
      if(cfg.url==='/uploads/limits')return {effectiveMaxFileBytes:1000,maxChunkBytes:3,maxChunks:1000,ownerAdmissionReplay:true}
      if(cfg.url==='/uploads/session'){
        admissions++
        if(admissions===1)throw new ApiError('Maintenance','server',503,undefined,'UPLOAD_MAINTENANCE_PAUSED')
        if(admissions===2){offset=3*60*60_000;throw new ApiError('temporary busy','busy',503)}
      }
      return original(cfg)
    })
    try{
      const q=queue();const [id]=q.enqueue([file('deadline.bin',3)])
      await vi.waitFor(()=>expect(state(q,id).maintenanceWaiting).toBe(true))
      await vi.waitFor(()=>expect(admissions).toBe(2),{timeout:5000})
      await vi.waitFor(()=>expect(state(q,id)).toMatchObject({state:'paused',maintenanceWaiting:false}),{timeout:2500})
      expect(server.creates()).toBe(0);expect(admissions).toBe(2)
    }finally{clock.mockRestore()}
  },8000)

  it('starts on two SSD lanes, probes four on a sufficiently large file, and never overlaps the next file', async () => {
    const server = fixture()
    const original = request.getMockImplementation()!
    request.mockImplementation(async (config) => {
      if (config.url === '/uploads/limits') return { effectiveMaxFileBytes: 1000, maxChunkBytes: 3, maxChunks: 1000, storageMode: 'ssd', ssdChunkConcurrency: 4 }
      return original(config)
    })
    let active = 0
    let peak = 0
    const releaseFirst = deferred()
    const releaseProbe = deferred()
    const seen = new Set<string>()
    const started: number[] = []
    server.onChunk = async (session, index) => {
      active++
      peak = Math.max(peak, active)
      seen.add(session.uploadId)
      try {
        if (session.uploadId === 'u1') {
          started.push(index)
          if (index < 4) await releaseFirst.promise
          else if (index < 8) await releaseProbe.promise
        }
      } finally { active-- }
    }
    const q = queue()
    q.enqueue([ssdFile('one', 36), ssdFile('two', 12)])
    try {
      await vi.waitFor(() => expect(started.length).toBeGreaterThanOrEqual(2), { timeout: 2000 })
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(started).toEqual([0, 1])
      expect(peak).toBe(2)
      releaseFirst.resolve()
      await vi.waitFor(() => expect(peak).toBe(4), { timeout: 2000 })
      expect(seen.size).toBe(1)
      expect(server.creates()).toBe(1)
    } finally { releaseFirst.resolve(); releaseProbe.resolve() }
    await vi.waitFor(() => expect(q.getSnapshot().every(item => item.state === 'completed')).toBe(true), { timeout: 4000 })
    expect(server.creates()).toBe(2)
  })

  it('reduces four SSD lanes after temporary busy exhaustion and skips confirmed parts on resume', async () => {
    const server = fixture()
    const original = request.getMockImplementation()!
    request.mockImplementation(async (config) => {
      if (config.url === '/uploads/limits') return { effectiveMaxFileBytes: 1000, maxChunkBytes: 3, maxChunks: 1000, storageMode: 'ssd', ssdChunkConcurrency: 4 }
      return original(config)
    })
    let resumed = false
    let active = 0
    let resumedPeak = 0
    server.onDetail = async () => { resumed = true }
    server.onChunk = async (_session, index) => {
      if (!resumed && index >= 4) throw new ApiError('SSD ingress busy', 'busy', 503)
      if (resumed) {
        active++
        resumedPeak = Math.max(resumedPeak, active)
        try { await new Promise(resolve => setTimeout(resolve, 30)) } finally { active-- }
      }
    }
    const q = queue()
    const [id] = q.enqueue([ssdFile('backoff', 48)])
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'), { timeout: 5000 })
    expect(resumedPeak).toBe(2)
    expect(server.creates()).toBe(1)
    expect(server.chunkIndexes().filter(index => index === 0)).toEqual([0])
    expect(server.sessions.get('u1')?.chunks).toHaveLength(16)
  }, 6500)

  for (const submitTogether of [false, true]) {
    it(`does not contend with its own SSD workspace operation (batch=${submitTogether})`, async () => {
      const fixtureServer = fixture()
      const original = request.getMockImplementation()!
      let active = false
      let conflicts = 0
      const firstInComplete = deferred()
      const releaseFirst = deferred()
      request.mockImplementation(async (config) => {
        if (config.url === '/uploads/limits') return { effectiveMaxFileBytes: 1000, maxChunkBytes: 3, maxChunks: 1000, storageMode: 'ssd' }
        if (config.method !== 'POST') return original(config)
        if (active) {
          conflicts++
          throw new ApiError('SSD workspace unavailable or busy', 'busy', 503)
        }
        active = true
        try {
          if (config.url === '/uploads/session/u1/complete') {
            firstInComplete.resolve()
            await releaseFirst.promise
          }
          return await original(config)
        } finally { active = false }
      })
      const q = queue()
      q.enqueue(submitTogether ? [ssdFile('one'), ssdFile('two')] : [ssdFile('one')])
      try {
        await vi.waitFor(() => expect(q.getSnapshot().some(item => item.state === 'completing')).toBe(true))
        await firstInComplete.promise
        // Both readers can progress before the slow finalization releases its workspace.
        await new Promise(resolve => setTimeout(resolve, 300))
      } finally { releaseFirst.resolve() }
      if (!submitTogether) q.enqueue([ssdFile('two')])
      await vi.waitFor(() => expect(q.getSnapshot().every(item => item.state === 'completed')).toBe(true), { timeout: 3500 })
      expect(fixtureServer.creates()).toBe(2)
      expect(conflicts).toBe(0)
    }, 5000)
  }

  it('automatically reconciles an SSD file after short network retry exhaustion without resending accepted chunks', async () => {
    const server = fixture()
    const original = request.getMockImplementation()!
    request.mockImplementation(async (config) => {
      if (config.url === '/uploads/limits') return { effectiveMaxFileBytes: 1000, maxChunkBytes: 3, maxChunks: 1000, storageMode: 'ssd' }
      return original(config)
    })
    let outages = 0
    server.onChunk = async (_session, index) => {
      if (index === 1 && outages++ < 3) throw new ApiError('offline', 'network')
    }
    const q = queue()
    const [id] = q.enqueue([ssdFile('offline-and-resume', 6)])
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'), { timeout: 3500 })
    expect(server.creates()).toBe(1)
    expect(server.chunkIndexes()).toEqual([0, 1, 1, 1, 1])
  }, 4500)

  it('recovers a lost SSD create response with the same negotiated owner request key', async () => {
    const server = fixture()
    const original = request.getMockImplementation()!
    let accepted: unknown
    let admissionCalls = 0
    const keys: unknown[] = []
    vi.stubGlobal('crypto', { ...globalThis.crypto, randomUUID: () => '8d515c36-d0ed-42e5-b164-c0a4723393a8' })
    request.mockImplementation(async (config) => {
      if (config.url === '/uploads/limits') return { effectiveMaxFileBytes: 1000, maxChunkBytes: 3, maxChunks: 1000, storageMode: 'ssd', ownerAdmissionReplay: true }
      if (config.method === 'POST' && config.url === '/uploads/session') {
        keys.push(config.data.requestKey)
        if (++admissionCalls === 1) {
          accepted = await original(config)
          throw new ApiError('lost ACK', 'network')
        }
        if (typeof keys[0] !== 'string' || keys[0] !== keys[1]) throw new ApiError('missing operation key', 'validation', 422)
        return accepted
      }
      return original(config)
    })
    const q = queue()
    const [id] = q.enqueue([ssdFile('receipt-lost')])
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'), { timeout: 3500 })
    expect(keys).toHaveLength(2)
    expect(server.creates()).toBe(1)
  }, 4500)

  it('overlaps two finalizations with transfers while bounding both network calls and staged files', async () => {
    const server = fixture(true)
    const completions = deferred()
    const transfers = deferred()
    const handler = request.getMockImplementation()!
    let active = 0
    let peak = 0
    request.mockImplementation(async config => {
      active++
      peak = Math.max(peak, active)
      try { return await handler(config) } finally { active-- }
    })
    server.onComplete = () => completions.promise
    server.onChunk = async session => {
      if (!['a', 'b'].includes(session.filename)) await transfers.promise
    }
    const q = queue()
    q.enqueue(['a', 'b', 'c', 'd', 'e', 'f'].map(name => largeFile(name)))
    await vi.waitFor(() => {
      expect(q.getSnapshot().filter(item => item.state === 'completing')).toHaveLength(2)
      expect(active).toBe(4)
    })
    expect(peak).toBe(4)
    transfers.resolve()
    await vi.waitFor(() => expect(q.getSnapshot().filter(item => item.committedBytes === item.size)).toHaveLength(4))
    expect(server.creates()).toBe(4)
    expect(server.calls.filter(call => call.url?.endsWith('/complete'))).toHaveLength(2)
    expect(q.getSnapshot().every(item => item.percent < 100)).toBe(true)
    completions.resolve()
    await vi.waitFor(() => expect(q.getSnapshot().every(item => item.state === 'completed')).toBe(true))
    expect(peak).toBe(4)
    expect(server.calls.filter(call => call.url?.endsWith('/complete'))).toHaveLength(6)
  })

  it('cancels a staged file without publishing it, then drains the queue after a finalizer error', async () => {
    const server = fixture()
    const gate = deferred()
    server.onComplete = async session => {
      await gate.promise
      if (session.filename === 'a') throw new ApiError('invalid', 'validation', 400)
    }
    const q = queue()
    const ids = q.enqueue(['a', 'b', 'c', 'd', 'e'].map(name => file(name, 3)))
    await vi.waitFor(() => expect(state(q, ids[2]).committedBytes).toBe(3))
    const uploadId = state(q, ids[2]).uploadId
    q.cancel(ids[2])
    await vi.waitFor(() => expect(state(q, ids[2]).state).toBe('cancelled'))
    expect(server.sessions.has(uploadId!)).toBe(false)
    gate.resolve()
    await vi.waitFor(() => expect(state(q, ids[4]).state).toBe('completed'))
    expect(server.calls.some(call => call.url === `/uploads/session/${uploadId}/complete`)).toBe(false)
    expect(state(q, ids[0])).toMatchObject({ state: 'error', percent: 99 })
    expect(server.creates()).toBe(5)
  })

  it('can pause a staged job and resume it without sending accepted chunks twice', async () => {
    const server = fixture()
    const gate = deferred()
    server.onComplete = () => gate.promise
    const q = queue()
    const ids = q.enqueue(['a', 'b', 'c'].map(name => file(name, 3)))
    const id = ids[2]
    await vi.waitFor(() => expect(state(q, id)).toMatchObject({ state: 'queued', percent: 99 }))
    q.pause(id)
    await vi.waitFor(() => expect(state(q, id).state).toBe('paused'))
    gate.resolve()
    await vi.waitFor(() => expect(q.getSnapshot().filter(item => item.state === 'completed')).toHaveLength(2))
    expect(server.calls.filter(call => call.url?.endsWith('/complete'))).toHaveLength(2)
    q.resume(id)
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'))
    expect(server.creates()).toBe(3)
    expect(server.chunkIndexes()).toEqual([0, 0, 0])
    expect(server.calls.filter(call => call.url?.endsWith('/complete'))).toHaveLength(3)
  })

  it('does not start waiting finalizations after disposal and retains resumable sessions', async () => {
    const server = fixture()
    const gate = deferred()
    server.onComplete = () => gate.promise
    const q = queue(window.localStorage)
    const ids = q.enqueue(['a', 'b', 'c', 'd', 'e'].map(name => file(name, 3)))
    await vi.waitFor(() => expect(state(q, ids[3]).committedBytes).toBe(3))
    q.dispose()
    gate.resolve()
    await vi.waitFor(() => expect(q.getSnapshot().filter(item => item.state === 'completed')).toHaveLength(2))
    expect(server.calls.filter(call => call.url?.endsWith('/complete'))).toHaveLength(2)
    expect(server.creates()).toBe(4)
    expect(server.calls.some(call => call.method === 'DELETE')).toBe(false)
    const restored = queue(window.localStorage)
    expect(restored.getSnapshot().map(item => item.id)).toEqual(ids.slice(2, 4))
  })

  it('uses the adaptive size for a new session and respects the last partial chunk', async () => {
    const size = 201 * mib
    const input = largeFile('adaptive.bin', size)
    const server = fixture(true)
    const q = queue()
    const [id] = q.enqueue([input])
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'))
    expect(server.sessions.get('u1')?.chunkSize).toBe(50 * mib)
    expect(server.chunkIndexes()).toEqual([0, 1, 2, 3, 4])
    expect(input.slice).toHaveBeenLastCalledWith(200 * mib, size)
    expect(server.calls.filter(call => call.url?.endsWith('/chunk')).map(call => call.timeout))
      .toEqual([600000, 600000, 600000, 600000, 120000])
  })

  it('resumes with original offsets even when new sessions would use a different size', async () => {
    const server = fixture()
    server.sessions.set('existing', { uploadId: 'existing', filename: 'artifact.bin', totalSize: 10, chunkSize: 4,
      totalChunks: 3, uploadedSize: 4, status: 'uploading', expiresAt: '2030-01-01T00:00:00Z',
      chunks: [{ chunkIndex: 0, byteSize: 4, sha256: await hash(Uint8Array.from([0, 1, 2, 3]).buffer) }] })
    const q = queue()
    await q.discover()
    const id = q.getSnapshot()[0].id
    await q.reselect(id, file())
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'))
    expect(server.chunkIndexes()).toEqual([1, 2])
    expect(server.sessions.get('existing')?.chunks.map(chunk => chunk.byteSize)).toEqual([4, 4, 2])
    expect(server.calls.some(call => call.url === '/uploads/limits')).toBe(false)
  })

  it('bounds requests to two files and two chunks per file; failures and targets are isolated', async () => {
    const server = fixture(true)
    const gate = deferred()
    let active = 0
    let maximum = 0
    server.onChunk = async (session) => {
      active++; maximum = Math.max(maximum, active)
      await gate.promise
      active--
      if (session.filename === 'bad.bin') throw new ApiError('raw internal error', 'validation', 400)
    }
    const q = queue()
    const ids = q.enqueue(['good.bin', 'bad.bin', 'unknown.weird', 'noextension', 'photo.jpg'].map((name) => largeFile(name)), 19)
    await vi.waitFor(() => expect(active).toBe(4))
    expect(server.creates()).toBe(2)
    gate.resolve()
    await vi.waitFor(() => expect(q.getSnapshot().filter((item) => item.state === 'completed')).toHaveLength(4))
    expect(maximum).toBe(4)
    expect(state(q, ids[1])).toMatchObject({ state: 'error', committedBytes: 0 })
    expect(state(q, ids[1]).error).not.toContain('raw internal error')
    expect(q.getSnapshot().every((item) => item.parentId === 19)).toBe(true)
    expect(server.calls.filter((call) => call.url === '/uploads/session').every((call) => call.data.parentId === 19)).toBe(true)
  })

  it('fills a free slot after an out-of-order acknowledgement but waits for every part before completing', async () => {
    const server = fixture(true)
    const first = deferred()
    server.onChunk = async (_, index) => { if (index === 0) await first.promise }
    const q = queue()
    const [id] = q.enqueue([largeFile()])
    await vi.waitFor(() => expect(state(q, id).committedBytes).toBe(75 * mib))
    expect(server.chunkIndexes()).toEqual([0, 1, 2, 3])
    expect(server.calls.some(call => call.url?.endsWith('/complete'))).toBe(false)
    first.resolve()
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'))
    expect(server.calls.filter(call => call.url?.endsWith('/complete'))).toHaveLength(1)
  })

  it('drains an outstanding sibling after a permanent failure and reconciles the gap on resume', async () => {
    const server = fixture(true)
    const second = deferred()
    server.onChunk = async (_, index) => {
      if (index === 0) throw new ApiError('invalid', 'validation', 400)
      await second.promise
    }
    const q = queue()
    const [id] = q.enqueue([largeFile()])
    await vi.waitFor(() => expect(server.chunkIndexes()).toEqual([0, 1]))
    expect(state(q, id).state).toBe('uploading')
    second.resolve()
    await vi.waitFor(() => expect(state(q, id).state).toBe('error'))
    expect(state(q, id).committedBytes).toBe(25 * mib)
    expect(server.chunkIndexes()).toEqual([0, 1])
    expect(server.calls.some(call => call.url?.endsWith('/complete'))).toBe(false)
    server.onChunk = undefined
    q.resume(id)
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'))
    expect(server.chunkIndexes()).toEqual([0, 1, 0, 2, 3])
  })

  it('retains the retry deadline when a sibling succeeds during pause', async () => {
    const server = fixture(true)
    const second = deferred()
    server.onChunk = async (_, index) => {
      if (index === 0) throw new ApiError('limit', 'rate-limit', 429, '30')
      await second.promise
    }
    const q = queue(window.localStorage)
    const start = Date.now()
    const [id] = q.enqueue([largeFile()])
    await vi.waitFor(() => expect(state(q, id).state).toBe('retrying'))
    q.pause(id)
    second.resolve()
    await vi.waitFor(() => expect(state(q, id).state).toBe('paused'))
    expect(server.chunkIndexes()).toEqual([0, 1])
    expect(state(q, id).committedBytes).toBe(25 * mib)
    const [saved] = JSON.parse(window.localStorage.getItem('homecloud.uploads.v1.owner.42')!)
    expect(saved.notBefore).toBeGreaterThanOrEqual(start + 30_000)
  })

  it('does not delete a cancelled session while either chunk request is outstanding', async () => {
    const server = fixture(true)
    const gates = [deferred(), deferred()]
    server.onChunk = async (_, index) => gates[index].promise
    const q = queue()
    const [id] = q.enqueue([largeFile()])
    await vi.waitFor(() => expect(server.chunkIndexes()).toEqual([0, 1]))
    q.cancel(id)
    gates[1].resolve()
    await vi.waitFor(() => expect(state(q, id).committedBytes).toBe(25 * mib))
    expect(state(q, id).state).toBe('cancelling')
    expect(server.calls.some(call => call.method === 'DELETE')).toBe(false)
    gates[0].resolve()
    await vi.waitFor(() => expect(state(q, id).state).toBe('cancelled'))
    expect(server.chunkIndexes()).toEqual([0, 1])
    expect(server.calls.filter(call => call.method === 'DELETE')).toHaveLength(1)
    expect(server.calls.some(call => call.url?.endsWith('/complete'))).toBe(false)
  })

  it('supports manual selection/start; rejects empty files without affecting siblings', async () => {
    const server = fixture()
    const q = queue()
    const [first, empty] = q.enqueue([file(), file('empty.bin', 0)], undefined, false)
    expect(state(q, first).state).toBe('selected')
    expect(state(q, empty).state).toBe('error')
    expect(server.creates()).toBe(0)
    q.startAll()
    await vi.waitFor(() => expect(state(q, first).state).toBe('completed'))
    expect(server.creates()).toBe(1)
  })

  it('settles both in-flight chunks before paused; committed progress resumes the same session', async () => {
    const server = fixture(true)
    const gate = deferred()
    server.onChunk = async (_, index) => { if (index >= 1) await gate.promise }
    const q = queue()
    const [id] = q.enqueue([largeFile()])
    await vi.waitFor(() => expect(server.chunkIndexes()).toEqual([0, 1, 2]))
    expect(state(q, id).committedBytes).toBe(25 * mib)
    q.pause(id)
    expect(state(q, id).state).toBe('pausing')
    expect(state(q, id).committedBytes).toBe(25 * mib)
    gate.resolve()
    await vi.waitFor(() => expect(state(q, id).state).toBe('paused'))
    expect(state(q, id)).toMatchObject({ committedBytes: 75 * mib, percent: 75 })
    expect(server.calls.some((call) => call.method === 'DELETE')).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(server.chunkIndexes()).toEqual([0, 1, 2])
    q.resume(id)
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'))
    expect(server.creates()).toBe(1)
    expect(server.chunkIndexes()).toEqual([0, 1, 2, 3])
    expect(state(q, id)).toMatchObject({ percent: 100, committedBytes: 100 * mib })
  })

  it('paused jobs release slots so queued siblings finish', async () => {
    const server = fixture()
    const gate = deferred()
    server.onChunk = async (session, index) => { if (session.filename !== 'third.bin' && index === 0) await gate.promise }
    const q = queue()
    const ids = q.enqueue([file('first.bin'), file('second.bin'), file('third.bin')])
    await vi.waitFor(() => expect(server.chunkIndexes()).toHaveLength(2))
    q.pause(ids[0]); q.pause(ids[1]); gate.resolve()
    await vi.waitFor(() => expect(state(q, ids[2]).state).toBe('completed'))
    expect(state(q, ids[0]).state).toBe('paused')
    expect(state(q, ids[1]).state).toBe('paused')
  })

  it('exhausted network retries preserve reservation; explicit Resume reconciles accepted chunks', async () => {
    const server = fixture()
    let offline = true
    server.onChunk = async (_, index) => { if (index === 1 && offline) throw new ApiError('offline', 'network') }
    const q = queue()
    const [id] = q.enqueue([file()])
    await vi.waitFor(() => expect(state(q, id).state).toBe('error'), { timeout: 2000 })
    expect(state(q, id).committedBytes).toBe(3)
    expect(server.sessions.size).toBe(1)
    expect(server.calls.some((call) => call.method === 'DELETE')).toBe(false)
    offline = false
    q.resume(id)
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'), { timeout: 2000 })
    expect(server.creates()).toBe(1)
    expect(server.chunkIndexes().filter((index) => index === 0)).toHaveLength(1)
  })

  it('reload metadata contains no file bytes or token; reselection verifies identity and committed hashes', async () => {
    const server = fixture()
    const gate = deferred()
    server.onChunk = async (_, index) => { if (index === 1) await gate.promise }
    const original = queue(window.localStorage)
    const [id] = original.enqueue([file()], 5)
    await vi.waitFor(() => expect(server.chunkIndexes()).toEqual([0, 1]))
    original.pause(id); gate.resolve()
    await vi.waitFor(() => expect(state(original, id).state).toBe('paused'))
    original.dispose()
    const saved = window.localStorage.getItem('homecloud.uploads.v1.owner.42')!
    expect(saved).toContain('fingerprint')
    expect(saved).not.toMatch(/token|password|Authorization|fileBytes/)
    const restored = queue(window.localStorage)
    expect(state(restored, id)).toMatchObject({ state: 'needs-file', committedBytes: 6, needsFile: true })
    await expect(restored.reselect(id, file('wrong.bin'))).rejects.toThrow('исходный')
    const wrong = new File([new Uint8Array(10).fill(9)], 'artifact.bin')
    await expect(restored.reselect(id, wrong)).rejects.toThrow('отличается')
    await restored.reselect(id, file())
    await vi.waitFor(() => expect(state(restored, id).state).toBe('completed'))
    expect(server.creates()).toBe(1)
    expect(server.chunkIndexes()).toEqual([0, 1, 2, 3])
    expect(window.localStorage.getItem('homecloud.uploads.v1.owner.42')).toBeNull()
  })

  it('ordinary picker after reopening uses the old owner session and never sends confirmed parts again', async () => {
    const server = fixture(), gate = deferred(), saved = window.localStorage
    server.onChunk = async (_, n) => { if (n === 1) await gate.promise }
    const first = queue(saved)
    const [id] = first.enqueue([file()], 11)
    await vi.waitFor(() => expect(server.chunkIndexes()).toEqual([0, 1]))
    first.dispose(); gate.resolve()
    await vi.waitFor(() => expect(state(first, id).committedBytes).toBe(6))
    const restored = queue(saved)
    const otherOwner = new UploadQueue(77, saved); queues.push(otherOwner)
    expect(otherOwner.getSnapshot()).toEqual([])
    await expect(restored.addOwnerFile(new File([new Uint8Array(10).fill(85)], 'artifact.bin'), 11)).rejects.toThrow('отличается')
    expect(server.creates()).toBe(1)
    const same = file()
    const resolveConflict = vi.fn(async () => ({kind:'cancel'} as const))
    const picks = await Promise.all([restored.addOwnerFile(same, 11, undefined, resolveConflict), restored.addOwnerFile(same, 11, undefined, resolveConflict)])
    expect(resolveConflict).not.toHaveBeenCalled()
    expect(picks).toEqual([id, id])
    await vi.waitFor(() => expect(state(restored, id).state).toBe('completed'))
    expect(server.creates()).toBe(1)
    expect(server.chunkIndexes()).toEqual([0, 1, 2, 3])
    expect(saved.getItem('homecloud.uploads.v1.owner.42')).toBeNull()
  })

  it('waits for owner discovery and will not select an unverified server-only namesake by name and size', async () => {
    const server = fixture(), gate = deferred()
    server.sessions.set('found', { uploadId: 'found', filename: 'artifact.bin', totalSize: 10, chunkSize: 3,
      totalChunks: 4, uploadedSize: 0, parentId: 8, status: 'pending', expiresAt: '2030-01-01T00:00:00Z', chunks: [] })
    server.onDiscovery = () => gate.promise
    const q = queue(), discovery = q.discover(), picked = q.addOwnerFile(file(), 8)
    expect(server.creates()).toBe(0)
    gate.resolve(); await discovery
    await expect(picked).rejects.toThrow(/строке/)
    expect(server.creates()).toBe(0)
    const differentFolder = await q.addOwnerFile(file(), 9)
    await vi.waitFor(() => expect(state(q, differentFolder!).state).toBe('completed'))
    expect(server.creates()).toBe(1)
  })

  it.each([true, false])('after reopening, finish without a file only after authoritative manifest check (all=%s)', async (all) => {
    const server = fixture(), saved = window.localStorage
    saved.setItem('homecloud.uploads.v1.owner.42', JSON.stringify([{ id: 'old', name: 'artifact.bin', size: 3, uploadId: 'existing', committedBytes: 3 }]))
    server.sessions.set('existing', { uploadId: 'existing', filename: 'artifact.bin', totalSize: 3, chunkSize: 3,
      totalChunks: 1, uploadedSize: all ? 3 : 0, status: 'uploading', expiresAt: '2030-01-01T00:00:00Z',
      chunks: all ? [{ chunkIndex: 0, byteSize: 3, sha256: await hash(Uint8Array.from([0, 1, 2]).buffer) }] : [] })
    const q = queue(saved)
    expect(state(q, 'old').canFinishWithoutSource).toBe(true)
    q.resume('old')
    await vi.waitFor(() => expect(state(q, 'old')).toMatchObject(all
      ? { state: 'completed', committedBytes: 3 } : { state: 'needs-file', committedBytes: 0, needsFile: true }))
    expect(server.calls.filter(c => c.url?.endsWith('/complete'))).toHaveLength(all ? 1 : 0)
    expect(server.chunkIndexes()).toEqual([])
    expect(server.creates()).toBe(0)
  })

  it.each(['Finalization parent unavailable', 'Destination folder unavailable'])('retains the same accepted session on blocked destination: %s', async message => {
    const server=fixture(), saved=window.localStorage
    saved.setItem('homecloud.uploads.v1.owner.42',JSON.stringify([{id:'destination',name:'artifact.bin',size:3,uploadId:'existing',parentId:7,committedBytes:3}]))
    server.sessions.set('existing',{uploadId:'existing',filename:'artifact.bin',totalSize:3,chunkSize:3,totalChunks:1,uploadedSize:3,parentId:7,status:'uploading',expiresAt:'2030-01-01T00:00:00Z',chunks:[{chunkIndex:0,byteSize:3,sha256:await hash(Uint8Array.from([0,1,2]).buffer)}]})
    let hidden=true
    server.onComplete=async session=>{if(hidden){session.status='uploading';throw new ApiError(message,'unknown',404)}}
    const q=queue(saved)
    q.resume('destination')
    await vi.waitFor(()=>expect(state(q,'destination')).toMatchObject({state:'needs-file',canFinishWithoutSource:true,committedBytes:3}))
    expect(state(q,'destination').error).toContain('Восстановите исходную папку')
    expect(state(q,'destination').error).toContain('отмените')
    expect(state(q,'destination').error).not.toContain('новой загрузкой')
    expect(server.calls.filter(c=>c.url?.endsWith('/complete'))).toHaveLength(1)
    hidden=false
    q.resume('destination')
    await vi.waitFor(()=>expect(state(q,'destination').state).toBe('completed'))
    expect(server.calls.filter(c=>c.url?.endsWith('/complete'))).toHaveLength(2)
    expect(server.creates()).toBe(0)
    expect(server.chunkIndexes()).toEqual([])
  })

  it('cancels the same blocked destination session without a replacement admission', async () => {
    const server=fixture(), saved=window.localStorage
    saved.setItem('homecloud.uploads.v1.owner.42',JSON.stringify([{id:'destination',name:'artifact.bin',size:3,uploadId:'existing',parentId:7,committedBytes:3}]))
    server.sessions.set('existing',{uploadId:'existing',filename:'artifact.bin',totalSize:3,chunkSize:3,totalChunks:1,uploadedSize:3,parentId:7,status:'uploading',expiresAt:'2030-01-01T00:00:00Z',chunks:[{chunkIndex:0,byteSize:3,sha256:await hash(Uint8Array.from([0,1,2]).buffer)}]})
    server.onComplete=async session=>{session.status='uploading';throw new ApiError('Finalization parent unavailable','unknown',404)}
    const q=queue(saved)
    q.resume('destination')
    await vi.waitFor(()=>expect(state(q,'destination')).toMatchObject({state:'needs-file',canFinishWithoutSource:true,committedBytes:3}))
    q.cancel('destination')
    await vi.waitFor(()=>expect(state(q,'destination')).toMatchObject({state:'cancelled',committedBytes:0}))
    expect(server.calls.filter(c=>c.method==='DELETE').map(c=>c.url)).toEqual(['/uploads/session/existing'])
    expect(server.creates()).toBe(0)
    expect(server.chunkIndexes()).toEqual([])
  })

  it('large legacy namesakes require explicit source selection, and switching users during discovery never enqueues bytes', async () => {
    const server = fixture(), gate = deferred(), saved = window.localStorage
    saved.setItem('homecloud.uploads.v1.owner.42', JSON.stringify([{ id: 'legacy', name: 'large.bin', size: 130000,
      uploadId: 'old', committedBytes: 10, fingerprint: 'a'.repeat(64) }]))
    const q = queue(saved)
    await expect(q.addOwnerFile(file('large.bin', 130000))).rejects.toThrow('нужной строке')
    expect(server.creates()).toBe(0)
    server.onDiscovery = () => gate.promise
    const list = q.discover(), picked = q.addOwnerFile(file('other.txt'))
    q.dispose(); gate.resolve(); await list
    expect(await picked).toBeUndefined()
    expect(new UploadQueue(77, saved).getSnapshot()).toEqual([])
    expect(server.creates()).toBe(0)
  })

  it('isolates upload metadata by configured API server and owner, including private deployments sharing a UI origin', () => {
    const saved = window.localStorage
    saved.setItem('homecloud.uploads.v1.owner.42', JSON.stringify([{ id: 'my-file', name: 'local.txt', size: 5, uploadId: 'old', committedBytes: 2 }]))
    vi.stubEnv('VITE_API_URL', 'https://other.invalid/api/v1')
    try {
      expect(queue(saved).getSnapshot()).toEqual([])
      const scope = '.server.' + encodeURIComponent('https://other.invalid/api/v1')
      saved.setItem('homecloud.uploads.v1' + scope + '.owner.42', JSON.stringify([{ id: 'remote-file', name: 'remote.txt', size: 5, uploadId: 'old', committedBytes: 2 }]))
      expect(queue(saved).getSnapshot().map(item => item.name)).toEqual(['remote.txt'])
      vi.stubEnv('VITE_API_URL', '/api/v1')
      expect(queue(saved).getSnapshot().map(item => item.name)).toEqual(['local.txt'])
    } finally { vi.unstubAllEnvs() }
  })

  it('does not open a second admission when the normal picker follows an explicit source choice', async () => {
    const server = fixture(), gate = deferred(), q = queue()
    server.sessions.set('resume', { uploadId: 'resume', filename: 'artifact.bin', totalSize: 10, chunkSize: 3,
      totalChunks: 4, uploadedSize: 0, status: 'pending', expiresAt: '2030-01-01T00:00:00Z', chunks: [] })
    await q.discover()
    server.onChunk = async () => gate.promise
    await q.reselect('server-resume', file())
    await vi.waitFor(() => expect(server.chunkIndexes()).toEqual([0]))
    try {
      await expect(q.addOwnerFile(file())).rejects.toThrow('уже докачивается')
      expect(server.creates()).toBe(0)
    } finally { gate.resolve() }
    await vi.waitFor(() => expect(state(q, 'server-resume').state).toBe('completed'))
  })

  it('does not readmit a restored file while source-free completion is awaiting the disk', async () => {
    const server = fixture(), gate = deferred(), saved = window.localStorage
    saved.setItem('homecloud.uploads.v1.owner.42', JSON.stringify([{ id: 'old', name: 'artifact.bin', size: 3,
      uploadId: 'old', committedBytes: 3, fingerprint: await hash(Uint8Array.from([0, 1, 2]).buffer) }]))
    server.sessions.set('old', { uploadId: 'old', filename: 'artifact.bin', totalSize: 3, chunkSize: 3,
      totalChunks: 1, uploadedSize: 3, status: 'uploading', expiresAt: '2030-01-01T00:00:00Z',
      chunks: [{ chunkIndex: 0, byteSize: 3, sha256: await hash(Uint8Array.from([0, 1, 2]).buffer) }] })
    server.onComplete = () => gate.promise
    const q = queue(saved)
    q.resume('old')
    await vi.waitFor(() => expect(server.calls.filter(call => call.url?.endsWith('/complete'))).toHaveLength(1))
    try {
      await expect(q.addOwnerFile(file('artifact.bin', 3))).rejects.toThrow('уже докачивается')
      expect(server.creates()).toBe(0)
    } finally { gate.resolve() }
    await vi.waitFor(() => expect(state(q, 'old').state).toBe('completed'))
    expect(server.creates()).toBe(0)
    expect(server.chunkIndexes()).toEqual([])
    expect(server.calls.filter(call => call.url?.endsWith('/complete'))).toHaveLength(1)
  })

  it('does not silently create an unmatched upload when the discovery list reached its server limit', async () => {
    const server = fixture(), q = queue()
    for (let i = 0; i < 200; i++) {
      const uploadId = 'prior-' + i
      server.sessions.set(uploadId, { uploadId, filename: 'prior-' + i + '.bin', totalSize: 10, chunkSize: 3,
        totalChunks: 4, uploadedSize: 0, status: 'pending', expiresAt: '2030-01-01T00:00:00Z', chunks: [] })
    }
    await q.discover()
    await expect(q.addOwnerFile(file('not-in-list.bin'))).rejects.toThrow('200')
    expect(server.creates()).toBe(0)
    // The operator completed or cancelled another session; on retry the actual
    // owner list is no longer bounded and a real new upload is possible.
    server.sessions.delete('prior-199')
    const id = await q.addOwnerFile(file('not-in-list.bin'))
    await vi.waitFor(() => expect(state(q, id!).state).toBe('completed'))
    expect(server.creates()).toBe(1)
  })

  it('reflected final part acknowledged while the tab was closed needs neither the old file nor a new admission', async () => {
    const server = fixture(), saved = window.localStorage
    saved.setItem('homecloud.uploads.v1.owner.42', JSON.stringify([{ id: 'old', name: 'artifact.bin', size: 3, uploadId: 'old', committedBytes: 0 }]))
    server.sessions.set('old', { uploadId: 'old', filename: 'artifact.bin', totalSize: 3, chunkSize: 3, totalChunks: 1,
      uploadedSize: 3, status: 'uploading', expiresAt: '2030-01-01T00:00:00Z',
      chunks: [{ chunkIndex: 0, byteSize: 3, sha256: await hash(Uint8Array.from([0, 1, 2]).buffer) }] })
    const q = queue(saved); await q.discover()
    expect(state(q, 'old').canFinishWithoutSource).toBe(true)
    q.resume('old')
    await vi.waitFor(() => expect(state(q, 'old').state).toBe('completed'))
    expect(server.creates()).toBe(0)
    expect(server.chunkIndexes()).toEqual([])
  })

  it.each([404, 410, 400])('an unavailable session cannot implicitly create a new upload or promise saved progress (%s)', async (status) => {
    const server = fixture(), saved = window.localStorage
    saved.setItem('homecloud.uploads.v1.owner.42', JSON.stringify([{ id: 'old', name: 'artifact.bin', size: 3, uploadId: 'missing', committedBytes: 3 }]))
    server.onDetail = async () => { throw new ApiError(status === 400 ? 'Upload session expired' : 'Missing upload', 'validation', status) }
    const q = queue(saved); q.resume('old')
    await vi.waitFor(() => expect(state(q, 'old').state).toBe('unavailable'))
    expect(state(q, 'old').error).not.toContain('Прогресс сохранён')
    expect(saved.getItem('homecloud.uploads.v1.owner.42')).toBeNull()
    q.forgetUnavailable('old'); expect(q.getSnapshot()).toEqual([])
    expect(server.creates()).toBe(0)
  })

  it('expired cancellation after reopening can be forgotten without claiming a successful delete', async () => {
    const server = fixture(), saved = window.localStorage
    saved.setItem('homecloud.uploads.v1.owner.42', JSON.stringify([{ id: 'old', name: 'artifact.bin', size: 3,
      uploadId: 'old', committedBytes: 0, cancellationPending: true }]))
    server.onDelete = async () => { throw new ApiError('Missing upload', 'unknown', 404) }
    server.onDetail = async () => { throw new ApiError('Missing upload', 'unknown', 404) }
    const q = queue(saved); q.cancel('old')
    await vi.waitFor(() => expect(state(q, 'old')).toMatchObject({ state: 'unavailable', cancellationPending: false }))
    q.dispose(); expect(saved.getItem('homecloud.uploads.v1.owner.42')).toBeNull()
    expect(server.creates()).toBe(0)
  })

  it('reconnect resumes only recoverable network errors and never reopens an explicit pause', async () => {
    const server = fixture(), q = queue()
    let offline = true
    server.onChunk = async () => { if (offline) throw new ApiError('offline', 'network') }
    const [active] = q.enqueue([file('active.bin', 3)])
    const [manual] = q.enqueue([file('manual.bin', 3)], undefined, false)
    q.pause(manual)
    await vi.waitFor(() => expect(state(q, active).state).toBe('error'), { timeout: 2500 })
    offline = false; q.reconnect()
    await vi.waitFor(() => expect(state(q, active).state).toBe('completed'), { timeout: 3500 })
    expect(state(q, manual).state).toBe('paused')
    expect(server.creates()).toBe(1)
  })

  it('discovered sessions validate EVERY committed hash even without a saved fingerprint', async () => {
    const server = fixture()
    const expectedHash = await hash(Uint8Array.from([7, 8, 9]).buffer)
    server.sessions.set('existing', { uploadId: 'existing', filename: 'artifact.bin', totalSize: 10, chunkSize: 3,
      totalChunks: 4, uploadedSize: 3, parentId: 8, status: 'uploading', expiresAt: '2030-01-01T00:00:00Z',
      chunks: [{ chunkIndex: 0, byteSize: 3, sha256: expectedHash }] })
    const q = queue()
    await q.discover()
    const id = q.getSnapshot()[0].id
    await q.reselect(id, file())
    await vi.waitFor(() => expect(state(q, id).state).toBe('needs-file'))
    expect(state(q, id).error).toContain('не совпадают')
    expect(server.chunkIndexes()).toHaveLength(0)
    expect(server.creates()).toBe(0)
  })

  it('cancel isolates siblings and confirms DELETE; failed cancellation remains retryable after reload', async () => {
    const server = fixture()
    const gate = deferred()
    server.onChunk = async (session) => { if (session.filename === 'cancel.bin') await gate.promise }
    let failDelete = true
    server.onDelete = async () => { if (failDelete) throw new ApiError('no permission', 'authorization', 403) }
    const q = queue(window.localStorage)
    const [cancelId, siblingId] = q.enqueue([file('cancel.bin'), file('sibling.bin')])
    await vi.waitFor(() => expect(server.chunkIndexes().length).toBeGreaterThan(0))
    q.cancel(cancelId)
    gate.resolve()
    await vi.waitFor(() => expect(state(q, siblingId).state).toBe('completed'))
    await vi.waitFor(() => expect(state(q, cancelId).state).toBe('error'))
    q.dismissCompleted()
    expect(q.getSnapshot().map((item) => item.id)).toEqual([cancelId])
    expect(state(q, cancelId).error).toContain('Не удалось подтвердить отмену')
    expect(state(q, cancelId).committedBytes).toBeGreaterThan(0)
    expect(server.sessions.has(state(q, cancelId).uploadId!)).toBe(true)
    q.dispose()
    const restored = queue(window.localStorage)
    expect(state(restored, cancelId).error).toContain('Отмена не подтверждена')
    failDelete = false
    restored.cancel(cancelId)
    await vi.waitFor(() => expect(state(restored, cancelId).state).toBe('cancelled'))
    expect(state(restored, cancelId)).toMatchObject({ committedBytes: 0, percent: 0 })
    expect(server.sessions.has(state(q, cancelId).uploadId!)).toBe(false)
    restored.dismissCompleted()
    expect(restored.getSnapshot()).toHaveLength(0)
  })

  it('pause interrupts Retry-After wait; Resume retains server notBefore and committed progress', async () => {
    vi.useFakeTimers()
    // Disable sampling only here to make timers independent of FileReader tasks.
    vi.stubGlobal('crypto', undefined)
    const server = fixture()
    let limited = true
    server.onChunk = async () => { if (limited) throw new ApiError('limit', 'rate-limit', 429, '2') }
    const q = queue()
    const [id] = q.enqueue([file('rate.bin', 3)])
    await vi.advanceTimersByTimeAsync(0)
    expect(state(q, id).state).toBe('retrying')
    q.pause(id)
    await vi.advanceTimersByTimeAsync(0)
    expect(state(q, id).state).toBe('paused')
    expect(vi.getTimerCount()).toBe(0)
    limited = false
    // No committed chunks: reconciliation needs no digest, and sampling remains optional.
    q.resume(id)
    await vi.advanceTimersByTimeAsync(1999)
    expect(server.chunkIndexes()).toEqual([0])
    await vi.advanceTimersByTimeAsync(1)
    await vi.runAllTimersAsync()
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'))
    expect(server.chunkIndexes()).toEqual([0, 0])
    expect(server.creates()).toBe(1)
  })

  it('lost creation response discovers server session, refreshes quota and prevents duplicate creation on Resume', async () => {
    const quotaRefresh = vi.spyOn(storageChanges, 'notifyStorageChanged')
    try {
      const server = fixture()
      server.onCreate = async () => { throw new ApiError('lost response', 'network') }
      const q = queue()
      const [id] = q.enqueue([file()])
      await vi.waitFor(() => expect(q.getSnapshot()).toHaveLength(2))
      expect(state(q, id).state).toBe('error')
      expect(quotaRefresh).toHaveBeenCalledTimes(1)

      await q.discover()
      expect(quotaRefresh).toHaveBeenCalledTimes(1)

      q.resume(id)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(server.creates()).toBe(1)
      expect(q.getSnapshot().filter((item) => item.needsFile)).toHaveLength(1)
      expect(quotaRefresh).toHaveBeenCalledTimes(1)
    } finally {
      quotaRefresh.mockRestore()
    }
  })

  it('lost completion response never claims success early; Resume discovers finalized file without recreating it', async () => {
    const server = fixture()
    server.onComplete = async () => { throw new ApiError('lost ACK', 'network') }
    server.onDetail = async () => { throw new ApiError('receipt unavailable', 'network') }
    const q = queue()
    const [id] = q.enqueue([file()])
    await vi.waitFor(() => expect(state(q, id).state).toBe('error'))
    expect(state(q, id)).toMatchObject({ committedBytes: 10, percent: 99 })
    server.onDetail = undefined
    server.onComplete = undefined
    q.resume(id)
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'), { timeout: 2000 })
    expect(state(q, id)).toMatchObject({ percent: 100, completedFile: { id: 7 } })
    expect(server.creates()).toBe(1)
    expect(server.calls.filter((call) => call.url?.endsWith('/complete'))).toHaveLength(4)
  })

  it('sends DELETE and checks a rejected cancellation while four other chunks remain in flight', async () => {
    const server = fixture(true)
    const paused = deferred()
    const transferring = deferred()
    server.onChunk = session => session.filename === 'paused' ? paused.promise : transferring.promise
    const q = queue()
    const [id] = q.enqueue([largeFile('paused')])
    await vi.waitFor(() => expect(server.chunkIndexes()).toHaveLength(2))
    q.pause(id)
    paused.resolve()
    await vi.waitFor(() => expect(state(q, id).state).toBe('paused'))
    const url = `/uploads/session/${state(q, id).uploadId}`
    const others = q.enqueue([largeFile('a'), largeFile('b')])
    await vi.waitFor(() => expect(server.chunkIndexes()).toHaveLength(6))
    server.onDelete = async () => { throw new ApiError('denied', 'authorization', 403) }
    q.cancel(id)
    await vi.waitFor(() => expect(state(q, id).state).toBe('error'))
    expect(server.calls.filter(call => call.url === url).map(call => call.method)).toEqual(['DELETE', 'GET'])
    server.onDelete = undefined
    q.cancel(id)
    await vi.waitFor(() => expect(state(q, id).state).toBe('cancelled'))
    expect(others.every(other => state(q, other).committedBytes === 0)).toBe(true)
    transferring.resolve()
    await vi.waitFor(() => expect(others.every(other => state(q, other).state === 'completed')).toBe(true))
  })

  it('stuck DELETE is bounded and remains unconfirmed instead of falsely cancelled', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('crypto', undefined)
    const server = fixture()
    const gate = deferred()
    server.onChunk = async () => gate.promise
    server.onDelete = async () => new Promise<void>(() => {})
    const q = queue()
    const [id] = q.enqueue([file('stuck.bin', 3)])
    await vi.advanceTimersByTimeAsync(0)
    q.cancel(id)
    gate.resolve()
    await vi.runAllTimersAsync()
    expect(state(q, id).state).toBe('error')
    expect(state(q, id).error).toContain('Не удалось подтвердить отмену')
    expect(server.sessions.size).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('Pause before an in-flight 429 response still retains Retry-After when resumed', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('crypto', undefined)
    const server = fixture()
    const gate = deferred()
    let first = true
    server.onChunk = async () => {
      if (first) { first = false; await gate.promise; throw new ApiError('limit', 'rate-limit', 429, '2') }
    }
    const q = queue()
    const [id] = q.enqueue([file('late-limit.bin', 3)])
    await vi.advanceTimersByTimeAsync(0)
    expect(server.chunkIndexes()).toEqual([0])
    q.pause(id)
    gate.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(state(q, id)).toMatchObject({ state: 'paused', committedBytes: 0 })
    q.resume(id)
    await vi.advanceTimersByTimeAsync(1999)
    expect(server.chunkIndexes()).toEqual([0])
    await vi.advanceTimersByTimeAsync(1)
    await vi.runAllTimersAsync()
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'))
    expect(server.chunkIndexes()).toEqual([0, 0])
  })

  it('Cancel after a lost completion ACK reconciles the stored file instead of retaining impossible cancellation', async () => {
    const server = fixture()
    server.onComplete = async () => { throw new ApiError('lost completion', 'network') }
    server.onDetail = async () => { throw new ApiError('receipt unavailable', 'network') }
    server.onDelete = async () => { throw new ApiError('already completed', 'validation', 400) }
    const q = queue()
    const [id] = q.enqueue([file()])
    await vi.waitFor(() => expect(state(q, id).state).toBe('error'))
    server.onDetail = undefined
    server.onComplete = undefined
    q.cancel(id)
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'), { timeout: 2000 })
    expect(state(q, id)).toMatchObject({ committedBytes: 10, percent: 100, completedFile: { id: 7 } })
    expect(server.sessions.get(state(q, id).uploadId!)?.status).toBe('completed')
  })

  it('stale discovery cannot overwrite committed bytes or metadata after completion', async () => {
    const server = fixture()
    const chunkGate = deferred()
    const discoveryGate = deferred()
    server.onChunk = async (_, index) => { if (index === 1) await chunkGate.promise }
    const q = queue()
    const [id] = q.enqueue([file()])
    await vi.waitFor(() => expect(server.chunkIndexes()).toEqual([0, 1]))
    server.onDiscovery = async () => discoveryGate.promise
    const discovery = q.discover()
    chunkGate.resolve()
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'))
    expect(state(q, id)).toMatchObject({ committedBytes: 10, percent: 100, state: 'completed' })
    q.dismissCompleted()
    discoveryGate.resolve()
    await discovery
    expect(q.getSnapshot()).toHaveLength(0)
  })

  it('restores and retains more than 200 locally known sessions without HTTP or file reads', () => {
    const saved = Array.from({ length: 205 }, (_, index) => ({
      id: `saved-${index}`, name: `artifact-${index}.bin`, size: 10,
      uploadId: `session-${index}`, committedBytes: index % 10, parentId: 5,
    }))
    window.localStorage.setItem('homecloud.uploads.v1.owner.42', JSON.stringify(saved))
    const write = vi.spyOn(Storage.prototype, 'setItem')
    const q = queue(window.localStorage)
    expect(q.getSnapshot()).toHaveLength(205)
    expect(q.getSnapshot().every((item) => item.state === 'needs-file')).toBe(true)
    expect(q.getSnapshot().map((item) => item.id)).toEqual(saved.map((item) => item.id))
    expect(request).not.toHaveBeenCalled()
    expect(write).toHaveBeenCalledTimes(1)
    const persisted = JSON.parse(window.localStorage.getItem('homecloud.uploads.v1.owner.42')!) as unknown[]
    expect(persisted).toHaveLength(205)
    write.mockRestore()
  })

  it('explains unreadable local files (macOS package, iCloud placeholder) instead of raw browser text', async () => {
    const server = fixture()
    const q = queue()
    const unreadable = file('CoolApp.app', 10)
    // jsdom-Blob не имеет arrayBuffer: подменяем slice, чтобы readBlob пошёл по ветке arrayBuffer и упал, как браузер на пакете macOS.
    unreadable.slice = () => ({ arrayBuffer: () => Promise.reject(new DOMException('Path no longer exists or is no longer a directory', 'NotReadableError')) }) as unknown as Blob
    const [id] = q.enqueue([unreadable])
    await vi.waitFor(() => expect(state(q, id).state).toBe('error'))
    expect(state(q, id).error).toContain('сожмите его в ZIP или загрузите как папку')
    expect(state(q, id).error).toContain('iCloud')
    expect(state(q, id).error).not.toContain('Path no longer exists')
    expect(server.creates()).toBe(0)
  })

  it('localFileReadError explains raw browser read failures and ignores other errors', () => {
    const domException = new DOMException('Path no longer exists or is no longer a directory', 'NotReadableError')
    expect(localFileReadError(domException)).toContain('сожмите его в ZIP или загрузите как папку')
    // DOMException в jsdom может не наследовать Error — хелпер обязан работать и с такими объектами.
    const plainDomLike = { name: 'NotReadableError', message: 'A file could not be read' }
    expect(localFileReadError(plainDomLike)).toContain('iCloud')
    expect(localFileReadError(new Error('Network connection lost'))).toBeNull()
    expect(localFileReadError(new ApiError('not found', 'unknown', 404))).toBeNull()
    expect(localFileReadError(null)).toBeNull()
  })

  it('StrictMode authenticated discovery can remount a disposed queue without losing controls', async () => {
    fixture()
    const q = queue()
    q.dispose()
    await q.discover()
    const [id] = q.enqueue([file()])
    await vi.waitFor(() => expect(state(q, id).state).toBe('completed'))
  })
})
