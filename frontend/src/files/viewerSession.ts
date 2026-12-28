import { privateReadTransportPath } from "./privateReadTransportPath"
import { apiClient, apiRequest } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { nativeDownloadUrl } from './download'

const SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const REQUEST_TIMEOUT_MS = 15_000
const RENEW_INTERVAL_MS = 5 * 60_000
const MAX_SESSION_TTL_SECONDS = 900

const IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
])

export function isViewerImageMime(value: unknown): value is string {
  return typeof value === 'string' && IMAGE_MIMES.has(value)
}

const VIDEO_MIMES = new Set([
  'video/mp4',
  'video/webm',
  'video/ogg',
])

const AUDIO_MIMES = new Set([
  'audio/mp4',
  'audio/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/wav',
  'audio/flac',
])

export type ViewerMediaKind = 'video' | 'audio'

export function viewerMediaKind(
  value: unknown,
): ViewerMediaKind | null {
  if (typeof value !== 'string') return null

  if (VIDEO_MIMES.has(value)) return 'video'
  if (AUDIO_MIMES.has(value)) return 'audio'

  return null
}

export function isViewerMediaMime(
  value: unknown,
): value is string {
  return viewerMediaKind(value) !== null
}

export interface ViewerSession {
  readonly sessionId: string
  readonly contentUrl: string
  readonly mimeType: string
  readonly name: string
  readonly size: number
  readonly expiresInSeconds: number
  readonly previewKind?: 'native'|'text'|'office'
  readonly truncated?: boolean
  readonly privateGrantId?: string
  readonly privateFileId?: number
  close(): Promise<void>
}

/** Restrict both canonical PDF and native media renderers to the exact issued scope. */
export function isViewerContentPath(path:string,sessionId:string,privateGrantId?:string,privateFileId?:number):boolean {
  if(!SESSION_ID.test(sessionId))return false
  if(privateGrantId!==undefined||privateFileId!==undefined){
    return typeof privateGrantId==='string'&&SESSION_ID.test(privateGrantId)&&typeof privateFileId==='number'&&Number.isSafeInteger(privateFileId)&&privateFileId>0&&privateFileId<=2147483647&&path===`/api/v1${privateReadTransportPath(privateGrantId,privateFileId,sessionId)}/complete`
  }
  const match=/^\/api\/v1\/viewer\/([1-9][0-9]{0,9})\/([^/]+)\/content$/.exec(path)
  return Boolean(match&&Number(match[1])<=2147483647&&match[2]===sessionId)
}

function viewerUrl(path: string): string {
  const url = new URL(nativeDownloadUrl(path))

  if (
    url.pathname !== `/api/v1${path}` ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new TypeError('Invalid viewer endpoint')
  }

  return url.href
}

function aborted(): DOMException {
  return new DOMException('Viewer session cancelled', 'AbortError')
}

/**
 * Prepare returns metadata only. The original file is loaded
 * directly by a browser renderer using its scoped HttpOnly cookie.
 */
export async function openViewerSession(
  fileId: number,
  signal?: AbortSignal,
  onInvalidated?: () => void,
  privateGrantId?: string,
): Promise<ViewerSession> {
  if (
    !Number.isSafeInteger(fileId) ||
    fileId <= 0 ||
    fileId > 2147483647
  ) {
    throw new RangeError('Invalid viewer file id')
  }

  if (signal?.aborted) throw aborted()

  const ownerGeneration = tokenStorage.getOwnerGeneration()
  if(privateGrantId!==undefined&&!SESSION_ID.test(privateGrantId))throw new TypeError('Invalid private grant id')
  const scope = privateGrantId===undefined ? `/viewer/${fileId}` : `/private-shares/${privateGrantId}/files/${fileId}`
  const preparePath = `${scope}/prepare`

  // Validate the same-origin API before issuing a capability.
  viewerUrl(preparePath)

  const stale = () =>
    signal?.aborted ||
    tokenStorage.getOwnerGeneration() !== ownerGeneration

  // Do not abort this request on navigation: a late successful
  // response must be observed so its capability can be revoked.
  const preparedAt = Date.now()
  const preparedMonotonic = performance.now()

  const response = await apiRequest<unknown>({
    method: 'POST',
    url: preparePath,
    ...(privateGrantId===undefined?{}:{data:{purpose:'preview'}}),
    withCredentials: true,
    timeout: privateGrantId===undefined?REQUEST_TIMEOUT_MS:58_000,
    ownerGenerationUsed: ownerGeneration,
  })

  if (!response || typeof response !== 'object') {
    throw new TypeError('Invalid viewer metadata')
  }

  const metadata = response as Record<string, unknown>
  const sessionId = metadata.sessionId

  if (
    typeof sessionId !== 'string' ||
    sessionId.length !== 36 ||
    !SESSION_ID.test(sessionId)
  ) {
    throw new TypeError('Invalid viewer session id')
  }

  const root = privateGrantId===undefined ? `${scope}/${sessionId}` : privateReadTransportPath(privateGrantId,fileId,sessionId)
  const contentPath = `${root}/${privateGrantId===undefined?"content":"complete"}`
  const endPath = `${root}/session`

  let releasePromise: Promise<void> | undefined

  function release(): Promise<void> {
    // Cleanup is intentionally cookie-only. Never attach the
    // credentials of a subsequently authenticated account.
    if(privateGrantId!==undefined && tokenStorage.getOwnerGeneration()!==ownerGeneration)return Promise.resolve()
    releasePromise ??= apiClient.request({
      method: 'DELETE',
      url: viewerUrl(endPath),
      withCredentials: true,
      ...(privateGrantId===undefined?{skipAuth:true}:{ownerGenerationUsed:ownerGeneration}),
      skipRefresh: true,
      timeout: REQUEST_TIMEOUT_MS,
    }).then(
      () => undefined,
      () => undefined,
    )

    return releasePromise
  }

  if (stale()) {
    await release()
    throw aborted()
  }

  const { mimeType, name, size, expiresInSeconds, previewKind, truncated } = metadata
  const nativeMime = isViewerImageMime(mimeType)||mimeType==='application/pdf'||isViewerMediaMime(mimeType)
  const supported = privateGrantId===undefined ? nativeMime : (previewKind==='native'&&nativeMime)||(previewKind==='office'&&mimeType==='application/pdf')||(previewKind==='text'&&mimeType==='text/plain'&&typeof truncated==='boolean')

  if (
    metadata.contentPath !== contentPath ||
    !supported || typeof mimeType!=='string' ||
    typeof name !== 'string' ||
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    (isViewerMediaMime(mimeType) && size === 0) ||
    typeof expiresInSeconds !== 'number' ||
    !Number.isSafeInteger(expiresInSeconds) ||
    expiresInSeconds <= 0 ||
    expiresInSeconds > MAX_SESSION_TTL_SECONDS
  ) {
    await release()
    throw new TypeError('Invalid viewer metadata')
  }

  const contentUrl = viewerUrl(contentPath)

  let closed = false
  let renewalRequest: AbortController | undefined
  let renewalTimer: ReturnType<typeof setTimeout> | undefined
  let expiryTimer: ReturnType<typeof setTimeout> | undefined

  // Use the beginning of each request as a conservative
  // deadline, accounting for latency and clock changes.
  let expiresAt = preparedAt + expiresInSeconds * 1000
  let expiresMonotonic = preparedMonotonic + expiresInSeconds * 1000
  let renewAt = 0
  let renewMonotonic = 0

  const remaining = () => Math.min(
    expiresAt - Date.now(),
    expiresMonotonic - performance.now(),
  )

  const onAbort = () => { void close() }
  const stopOwnerListener = tokenStorage.onOwnerChange(onAbort)

  function close(): Promise<void> {
    if (!closed) {
      closed = true
      clearTimeout(renewalTimer)
      clearTimeout(expiryTimer)

      renewalRequest?.abort()

      stopOwnerListener()
      signal?.removeEventListener('abort', onAbort)
      document.removeEventListener('visibilitychange', onResume)
      window.removeEventListener('focus', onResume)
      window.removeEventListener('pageshow', onResume)
    }

    return release()
  }

  function invalidate() {
    if (closed) return

    const notify = !stale()

    void close()

    if (notify) onInvalidated?.()
  }

  function schedule() {
    clearTimeout(renewalTimer)
    clearTimeout(expiryTimer)

    if (closed) return

    const left = remaining()

    if (left <= 0) {
      invalidate()
      return
    }

    const delay = Math.max(
      1, Math.min(privateGrantId===undefined?RENEW_INTERVAL_MS:30_000, Math.floor(left / 2)),
    )

    renewAt = Date.now() + delay
    renewMonotonic = performance.now() + delay

    renewalTimer = setTimeout(() => { void renew() }, delay)

    // This timer remains active while a renewal is in flight.
    expiryTimer = setTimeout(invalidate, Math.ceil(left))
  }

  async function renew() {
    if (closed || renewalRequest) return

    if (stale()) {
      void close()
      return
    }

    if (remaining() <= 0) {
      invalidate()
      return
    }

    clearTimeout(renewalTimer)

    const request = new AbortController()
    renewalRequest = request

    const started = Date.now()
    const startedMonotonic = performance.now()

    try {
      const result = await apiRequest<unknown>({
        method: 'POST',
        url: `${root}/renew`,
        withCredentials: true,
        timeout: REQUEST_TIMEOUT_MS,
        ownerGenerationUsed: ownerGeneration,
        signal: request.signal,
      })

      if (closed || stale()) {
        void close()
        return
      }

      // A late response cannot restore an expired local viewer.
      if (remaining() <= 0) {
        invalidate()
        return
      }

      const ttl = result && typeof result === 'object'
        ? (result as Record<string, unknown>).expiresInSeconds
        : undefined

      if (
        typeof ttl !== 'number' ||
        !Number.isSafeInteger(ttl) ||
        ttl <= 0 ||
        ttl > MAX_SESSION_TTL_SECONDS
      ) {
        invalidate()
        return
      }

      expiresAt = started + ttl * 1000
      expiresMonotonic = startedMonotonic + ttl * 1000

      schedule()
    } catch {
      if (!closed) invalidate()
    } finally {
      if (renewalRequest === request) {
        renewalRequest = undefined
      }
    }
  }

  function onResume() {
    if (closed) return

    if (stale()) {
      void close()
      return
    }

    if (remaining() <= 0) {
      invalidate()
      return
    }

    if (
      Date.now() >= renewAt ||
      performance.now() >= renewMonotonic
    ) {
      void renew()
    }
  }

  signal?.addEventListener('abort', onAbort, { once: true })

  document.addEventListener('visibilitychange', onResume)
  window.addEventListener('focus', onResume)
  window.addEventListener('pageshow', onResume)

  if (stale()) {
    await close()
    throw aborted()
  }

  if (remaining() <= 0) {
    await close()
    throw new Error('Viewer session expired during preparation')
  }

  schedule()

  return {
    sessionId,
    contentUrl,
    mimeType,
    name,
    size,
    expiresInSeconds,
    ...(privateGrantId!==undefined?{previewKind:previewKind as ViewerSession['previewKind'], truncated:truncated===true,privateGrantId,privateFileId:fileId}:{}),
    close,
  }
}
