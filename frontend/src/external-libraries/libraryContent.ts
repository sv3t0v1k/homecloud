import { apiRequest } from '../api/client'
import { nativeDownloadUrl } from '../files/download'
import { fetchOfficePdf, isOfficeCandidate, OFFICE_SOURCE_MAX } from '../files/officePreview'

type PreviewKind = 'text' | 'png' | 'jpeg' | 'pdf'
export type LibraryPreview = { kind: 'unsupported'; reason?: 'office-limit' } | { kind: 'text'; value: string }
  | { kind: 'image'; value: Blob } | { kind: 'pdf'; value: Uint8Array }
export type LibraryPreviewNode = { id: string; name: string; bytes: string | null }

const downloadBase = '/external-library-downloads'
const limits: Record<PreviewKind, number> = {
  text: 512 * 1024,
  png: 12 * 1024 ** 2,
  jpeg: 12 * 1024 ** 2,
  pdf: 16 * 1024 ** 2,
}

function kindFor(name: string): PreviewKind | undefined {
  const dot = name.lastIndexOf('.')
  if (dot === -1) return
  switch (name.slice(dot + 1).toLowerCase()) {
    case 'txt': case 'csv': return 'text'
    case 'png': return 'png'
    case 'jpg': case 'jpeg': return 'jpeg'
    case 'pdf': return 'pdf'
  }
}

async function prepare(libraryId: string, fileId: string, signal?: AbortSignal, favoriteVersion?: string): Promise<string> {
  const base = new URL(nativeDownloadUrl(downloadBase))
  if (base.pathname !== '/api/v1' + downloadBase || base.username || base.password || base.search || base.hash) {
    throw new Error('Invalid library download base')
  }
  for (const id of [libraryId, fileId]) {
    if (!id || id.length > 128 || /[^a-zA-Z0-9_-]/.test(id)) throw new Error('Invalid library entry')
  }
  signal?.throwIfAborted()
  const result = await apiRequest<{ downloadPath: string }>({
    method: 'POST', url: `${downloadBase}/${libraryId}/${fileId}/prepare`, withCredentials: true, signal,
    ...(favoriteVersion !== undefined ? { params: {favoriteVersion} } : {}),
  })
  signal?.throwIfAborted()
  if (typeof result.downloadPath !== 'string' || !/^\/external-library-downloads\/[a-f0-9]{32}$/.test(result.downloadPath)
      || result.downloadPath.length !== downloadBase.length + 33) throw new Error('Invalid download path')
  return nativeDownloadUrl(result.downloadPath)
}

export async function downloadLibraryFile(libraryId: string, fileId: string, signal?: AbortSignal, favoriteVersion?: string): Promise<void> {
  const url = await prepare(libraryId, fileId, signal, favoriteVersion)
  signal?.throwIfAborted()
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.rel = 'noreferrer'
  anchor.hidden = true
  document.body.append(anchor)
  try { anchor.click() } finally { anchor.remove() }
}

function invalid(): never { throw new Error('Invalid library preview content') }

async function readOriginal(url: string, size: number, signal: AbortSignal) {
  const response = await fetch(url, {
    method: 'GET', signal, credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
  })
  const body = response.body
  if (
    response.status !== 200 || response.headers.get('Content-Type') !== 'application/octet-stream' ||
    response.headers.get('Content-Length') !== String(size) || response.headers.has('Content-Encoding')
  ) {
    void body?.cancel().catch(() => undefined)
    invalid()
  }
  if (!body && size === 0) return new Uint8Array(0)
  if (!body) invalid()
  const reader = body.getReader()
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    const bytes = new Uint8Array(size)
    let offset = 0
    for (;;) {
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) break
      if (chunk.value.byteLength > size - offset) invalid()
      bytes.set(chunk.value, offset)
      offset += chunk.value.byteLength
    }
    if (offset !== size) invalid()
    return bytes
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

function rasterLimits(width: number, height: number) {
  if (width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 16_000_000) invalid()
}

function png(bytes: Uint8Array) {
  const start = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]
  if (bytes.length < 45 || !start.every((value, i) => value === bytes[i])) invalid()
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  rasterLimits(view.getUint32(16), view.getUint32(20))
  // Reject variable-frame images and malformed/trailing data before creating a URL.
  let seenData = false
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = view.getUint32(offset)
    const tag = view.getUint32(offset + 4)
    if (length > bytes.length - offset - 12 || tag === 0x6163544c || tag === 0x6663544c || tag === 0x66644154) invalid()
    if (tag === 0x49484452 && offset !== 8) invalid()
    if (tag === 0x49444154) seenData = true
    offset += length + 12
    if (tag === 0x49454e44) {
      if (!seenData || length !== 0 || offset !== bytes.length) invalid()
      return
    }
  }
  invalid()
}

function jpeg(bytes: Uint8Array) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) invalid()
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let frame = false
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset++] !== 0xff) invalid()
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (offset + 2 > bytes.length || marker === 0 || marker === 0xd8 || marker === 0xd9) invalid()
    const length = view.getUint16(offset)
    if (length < 2 || length > bytes.length - offset) invalid()
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (frame || length < 8) invalid()
      rasterLimits(view.getUint16(offset + 5), view.getUint16(offset + 3))
      frame = true
    } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4) invalid()
    if (marker === 0xda) {
      if (!frame) invalid()
      return
    }
    offset += length
  }
  invalid()
}

export async function fetchLibraryPreview(libraryId: string, file: LibraryPreviewNode, signal: AbortSignal, favoriteVersion?: string): Promise<LibraryPreview> {
  if (isOfficeCandidate(file.name)) {
    const size = Number(file.bytes)
    if (file.bytes === null || String(size) !== file.bytes || !Number.isSafeInteger(size) || size < 1 || size > OFFICE_SOURCE_MAX)
      return { kind: 'unsupported', reason: 'office-limit' }
    for (const id of [libraryId, file.id]) {
      if (!id || id.length > 128 || /[^a-zA-Z0-9_-]/.test(id)) throw new Error('Invalid library entry')
    }
    const value = await fetchOfficePdf(`${downloadBase}/${libraryId}/${file.id}/office`, signal, favoriteVersion)
    return { kind: 'pdf', value }
  }
  const kind = kindFor(file.name)
  const size = file.bytes === null ? NaN : Number(file.bytes)
  if (!kind || file.bytes === null || String(size) !== file.bytes ||
      !Number.isSafeInteger(size) || size < 0 || size > limits[kind] || (size === 0 && kind !== 'text')) {
    return { kind: 'unsupported' }
  }
  const bytes = await readOriginal(await prepare(libraryId, file.id, signal, favoriteVersion), size, signal)
  signal.throwIfAborted()
  if (kind === 'text') {
    const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i)
      if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || (code >= 127 && code <= 159)) invalid()
    }
    return { kind: 'text', value }
  }
  if (kind === 'pdf') {
    if (!/^%PDF-[12]\.[0-9][\r\n]/.test(new TextDecoder().decode(bytes.subarray(0, 9)))) invalid()
    return { kind: 'pdf', value: bytes }
  }
  if (kind === 'png') png(bytes)
  else jpeg(bytes)
  return { kind: 'image', value: new Blob([bytes], { type: kind === 'png' ? 'image/png' : 'image/jpeg' }) }
}
