import { tokenStorage } from '../auth/tokenStorage'
import { downloadHandoffs } from '../files/transferHandoffs'
import { afterEach, expect, it, vi } from 'vitest'
import { apiRequest } from '../api/client'
import { downloadLibraryFile, fetchLibraryPreview } from './libraryContent'

vi.mock('../api/client', () => ({ API_BASE_URL: '/api/v1', apiRequest: vi.fn() }))

const target = { id: 'opaque-file', name: 'readme.txt', bytes: '5' }
const path = '/external-library-downloads/' + 'a'.repeat(32)
const controller = new AbortController()

function stream(payload = 'hello', length = '5', mime = 'application/octet-stream') {
  return new Response(new TextEncoder().encode(payload), {
    headers: { 'Content-Type': mime, 'Content-Length': length },
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('previews text literally without handing off to browser download', async () => {
  vi.mocked(apiRequest).mockResolvedValue({ downloadPath: path })
  const fetcher = vi.fn().mockResolvedValue(stream())
  vi.stubGlobal('fetch', fetcher)
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
  await expect(fetchLibraryPreview('opaque-library', target, controller.signal)).resolves.toEqual({ kind: 'text', value: 'hello' })
  expect(fetcher).toHaveBeenCalledWith(expect.stringContaining('/api/v1' + path), expect.objectContaining({ credentials: 'same-origin', redirect: 'error' }))
  expect(click).not.toHaveBeenCalled()
})

it('does not open a preview for unsupported or oversized files', async () => {
  vi.mocked(apiRequest).mockClear()
  await expect(fetchLibraryPreview('opaque-library', { ...target, name: 'picture.svg' }, controller.signal)).resolves.toEqual({ kind: 'unsupported' })
  await expect(fetchLibraryPreview('opaque-library', { ...target, bytes: '9999999999999' }, controller.signal)).resolves.toEqual({ kind: 'unsupported' })
  expect(apiRequest).not.toHaveBeenCalled()
})

it.each([
  () => stream('hello', '6'), () => stream('hell', '5'), () => stream('hello!', '5'),
  () => stream('hello', '5', 'text/html'), () => stream('hell\u0000', '5'),
])('rejects mismatched transport and bodies', async (response) => {
  vi.mocked(apiRequest).mockResolvedValue({ downloadPath: path })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response()))
  await expect(fetchLibraryPreview('opaque-library', target, controller.signal)).rejects.toBeInstanceOf(Error)
})

it('does not follow a rejected permission check or accept a foreign endpoint', async () => {
  const fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  vi.mocked(apiRequest).mockRejectedValueOnce(new Error('Forbidden')).mockResolvedValueOnce({ downloadPath: 'https://other.invalid/file' })
  await expect(fetchLibraryPreview('opaque-library', target, controller.signal)).rejects.toThrow('Forbidden')
  await expect(fetchLibraryPreview('opaque-library', target, controller.signal)).rejects.toBeInstanceOf(Error)
  expect(fetcher).not.toHaveBeenCalled()
})

it('explicit download hands the file to the browser and does not fetch into JS', async () => {
  vi.mocked(apiRequest).mockResolvedValue({ downloadPath: path })
  const fetcher = vi.fn()
  vi.stubGlobal('fetch', fetcher)
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
  await downloadLibraryFile('opaque-library', target.id)
  expect(click).toHaveBeenCalledOnce()
  expect(fetcher).not.toHaveBeenCalled()
})

it('records only the native library handoff, never its capability or private identifiers', async () => {
  tokenStorage.set({ accessToken:'owner', refreshToken:'secret' })
  try {
    vi.mocked(apiRequest).mockResolvedValue({ downloadPath: path })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    await downloadLibraryFile('opaque-library', target.id)
    expect(downloadHandoffs.getSnapshot()).toEqual([expect.objectContaining({ name:'Файл внешней библиотеки', state:'handed-off' })])
    expect(JSON.stringify(downloadHandoffs.getSnapshot())).not.toContain('opaque')
  } finally { tokenStorage.clear() }
})

it('uses the pinned identity for preview and download and never falls back to the replacement path', async () => {
  const version = 'b'.repeat(64)
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
  vi.mocked(apiRequest).mockClear().mockResolvedValueOnce({ downloadPath: path }).mockRejectedValueOnce(new Error('Favorite changed'))
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(stream()))
  await expect(fetchLibraryPreview('opaque-library', target, controller.signal, version)).resolves.toEqual({ kind: 'text', value: 'hello' })
  await expect(downloadLibraryFile('opaque-library', target.id, controller.signal, version)).rejects.toThrow('Favorite changed')
  expect(apiRequest).toHaveBeenCalledTimes(2)
  for(const [request] of vi.mocked(apiRequest).mock.calls) expect(request.params).toEqual({ favoriteVersion: version })
  expect(click).not.toHaveBeenCalled()
})

it('rejects invalid UTF-8 rather than inserting replacement characters', async () => {
  vi.mocked(apiRequest).mockResolvedValue({ downloadPath: path })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(Uint8Array.of(0xff), {
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '1' },
  })))
  await expect(fetchLibraryPreview('opaque-library', { ...target, bytes: '1' }, controller.signal)).rejects.toBeInstanceOf(Error)
})

it('rejects mislabeled PDF before constructing a parser', async () => {
  vi.mocked(apiRequest).mockResolvedValue({ downloadPath: path })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(stream('readable!\n', '10')))
  await expect(fetchLibraryPreview('opaque-library', { ...target, name: 'x.pdf', bytes: '10' }, controller.signal)).rejects.toBeInstanceOf(Error)
})

it('checks image dimensions and chooses safe local MIME rather than trusting the suffix alone', async () => {
  const source = atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lUUAAAAASUVORK5CYII=')
  const data = Uint8Array.from(source, char => char.charCodeAt(0))
  const large = data.slice()
  new DataView(large.buffer).setUint32(16, 20000)
  const image = { ...target, name: 'x.png', bytes: String(data.length) }
  const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': image.bytes }
  vi.mocked(apiRequest).mockResolvedValue({ downloadPath: path })
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response(data, { headers }))
    .mockResolvedValueOnce(new Response(large, { headers })))
  await expect(fetchLibraryPreview('opaque-library', image, controller.signal)).resolves.toMatchObject({ kind: 'image', value: { type: 'image/png' } })
  await expect(fetchLibraryPreview('opaque-library', image, controller.signal)).rejects.toBeInstanceOf(Error)
})

it('cancels the outstanding body read when the modal aborts', async () => {
  const request = new AbortController()
  let started!: () => void
  const reading = new Promise<void>(resolve => { started = resolve })
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>({ pull: () => started(), cancel }, { highWaterMark: 0 })
  vi.mocked(apiRequest).mockResolvedValue({ downloadPath: path })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, {
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '5' },
  })))
  const preview = fetchLibraryPreview('opaque-library', target, request.signal)
  await reading
  request.abort()
  await expect(preview).rejects.toMatchObject({ name: 'AbortError' })
  expect(cancel).toHaveBeenCalledOnce()
})
