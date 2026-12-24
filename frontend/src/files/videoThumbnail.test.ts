import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiRequest } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { openViewerSession } from './viewerSession'
import { captureVideoThumbnail } from './videoThumbnail'
import { pngBytes } from './previewFixtures.test-support'

vi.mock('../api/client', () => ({ apiRequest: vi.fn() }))
vi.mock('./viewerSession', () => ({ openViewerSession: vi.fn() }))
const open = vi.mocked(openViewerSession)
const renew = vi.mocked(apiRequest)
const close = vi.fn(async () => {})
const png = () => new Blob([new Uint8Array(pngBytes())], {type:'image/png'})
function fixture(automatic = true) {
  const create = document.createElement.bind(document)
  const videos: HTMLVideoElement[] = []
  const draws = vi.fn()
  const play = vi.fn()
  const pause = vi.fn()
  const dimensions: number[][] = []
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
    const node = create(tag)
    if (node instanceof HTMLVideoElement) {
      videos.push(node)
      Object.defineProperties(node, { videoWidth:{value:1920},videoHeight:{value:1080}, readyState:{value:2}, seeking:{value:false} })
      vi.spyOn(node,'canPlayType').mockReturnValue('maybe')
      vi.spyOn(node,'pause').mockImplementation(pause)
      vi.spyOn(node,'play').mockImplementation(play)
      vi.spyOn(node,'load').mockImplementation(() => {
        if (automatic && node.hasAttribute('src')) queueMicrotask(() => node.dispatchEvent(new Event('loadeddata')))
      })
    } else if (node instanceof HTMLCanvasElement) {
      vi.spyOn(node,'getContext').mockReturnValue({ drawImage: draws, getImageData: vi.fn(() => ({} as ImageData)), putImageData: vi.fn() } as unknown as CanvasRenderingContext2D)
      vi.spyOn(node,'toBlob').mockImplementation(callback => { dimensions.push([node.width,node.height]); callback(png()) })
    }
    return node
  })
  return {videos,draws,play,pause,dimensions}
}

describe('bounded native video thumbnail', () => {
  beforeEach(() => {
    tokenStorage.set({accessToken:'fixture',refreshToken:'fixture'}); close.mockClear()
    open.mockReset();renew.mockReset()
    open.mockImplementation(async fileId => ({sessionId:'a41e9702-33b9-4aea-9407-fc1b59002124',contentUrl:`${location.origin}/api/v1/viewer/${fileId}/content`,mimeType:'video/mp4',name:'fixture.mp4',size:10*1024*1024,expiresInSeconds:600,close}))
    renew.mockResolvedValue({expiresInSeconds:600})
  })
  afterEach(() => {vi.restoreAllMocks();tokenStorage.clear()})
  it('draws one silent bounded frame, repeats admission and closes the capability', async () => {
    const f=fixture()
    const result=await captureVideoThumbnail(42)
    expect(result.type).toBe('image/png'); expect(f.dimensions).toEqual([[320,180]])
    expect(f.videos[0].muted).toBe(true); expect(f.videos[0].preload).toBe('metadata')
    expect(f.play).not.toHaveBeenCalled();expect(f.draws).toHaveBeenCalledOnce();expect(f.pause).toHaveBeenCalled()
    expect(f.videos[0].hasAttribute('src')).toBe(false)
    expect(renew).toHaveBeenCalledWith(expect.objectContaining({url:'/viewer/42/a41e9702-33b9-4aea-9407-fc1b59002124/renew',method:'POST'}))
    expect(close).toHaveBeenCalledOnce()
  })
  it('never delivers a buffered frame if final authorization is revoked', async () => {
    const f=fixture();renew.mockRejectedValueOnce(new Error('revoked'))
    await expect(captureVideoThumbnail(42)).rejects.toThrow('revoked')
    expect(f.draws).toHaveBeenCalledOnce();expect(close).toHaveBeenCalledOnce()
  })
  it.each(['abort','owner','modal'] as const)('cancels the media and releases its ticket on %s', async which => {
    const f=fixture(false),controller=new AbortController()
    const pending=captureVideoThumbnail(42,controller.signal)
    const rejected=expect(pending).rejects.toThrow('unavailable')
    await vi.waitFor(()=>expect(f.videos).toHaveLength(1))
    const modal=document.createElement('div')
    if(which==='abort')controller.abort()
    else if(which==='owner')tokenStorage.clear()
    else {modal.setAttribute('aria-modal','true');document.body.appendChild(modal)}
    try { await rejected } finally {modal.remove()}
    expect(f.videos[0].hasAttribute('src')).toBe(false);expect(close).toHaveBeenCalledOnce();expect(renew).not.toHaveBeenCalled()
  })
  it('stops when the row leaves the real viewport even if still prefetched', async () => {
    const f=fixture(false)
    let visible=true
    const result=captureVideoThumbnail(42,undefined,()=>visible)
    const rejected=expect(result).rejects.toThrow('unavailable')
    await vi.waitFor(()=>expect(f.videos).toHaveLength(1))
    visible=false
    await rejected
    expect(close).toHaveBeenCalledOnce();expect(renew).not.toHaveBeenCalled()
  })
  it('holds the decoder until a late prepare is observed and its ticket closed', async () => {
    const f=fixture(),controller=new AbortController()
    let provide!:()=>void
    let release!:()=>void
    open.mockImplementationOnce(async fileId=>{
      await new Promise<void>(r=>{provide=r})
      return {sessionId:'a41e9702-33b9-4aea-9407-fc1b59002124',contentUrl:`${location.origin}/fixture/${fileId}`,mimeType:'video/mp4',name:'fixture',size:10*1024*1024,expiresInSeconds:600,close}
    })
    close.mockImplementationOnce(()=>new Promise<void>(r=>{release=r}))
    const a=captureVideoThumbnail(42,controller.signal),b=captureVideoThumbnail(43)
    const rejected=expect(a).rejects.toThrow('unavailable')
    await vi.waitFor(()=>expect(provide).toBeTypeOf('function'))
    controller.abort();provide()
    await vi.waitFor(()=>expect(release).toBeTypeOf('function'))
    expect(open).toHaveBeenCalledTimes(1);expect(f.videos).toHaveLength(0)
    release();await rejected;await b
    expect(open).toHaveBeenCalledTimes(2);expect(close).toHaveBeenCalledTimes(2)
  })
  it('discards the encoded frame if the account changes during awaited release', async () => {
    fixture()
    let release!:()=>void
    close.mockImplementationOnce(()=>new Promise<void>(r=>{release=r}))
    const pending=captureVideoThumbnail(42)
    const rejected=expect(pending).rejects.toThrow('unavailable')
    await vi.waitFor(()=>expect(release).toBeTypeOf('function'))
    tokenStorage.clear();release();await rejected
    expect(close).toHaveBeenCalledOnce()
  })
  it('admits only one native decode at a time', async () => {
    const f=fixture(false)
    const a=captureVideoThumbnail(42),b=captureVideoThumbnail(43)
    await vi.waitFor(()=>expect(f.videos).toHaveLength(1));expect(open).toHaveBeenCalledTimes(1)
    f.videos[0].dispatchEvent(new Event('loadeddata'));await a
    await vi.waitFor(()=>expect(f.videos).toHaveLength(2));expect(open).toHaveBeenCalledTimes(2)
    f.videos[1].dispatchEvent(new Event('loadeddata'));await b
    expect(close).toHaveBeenCalledTimes(2)
  })
})
