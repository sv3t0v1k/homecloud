import { apiRequest } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { validatePreviewPngBlob } from './previewPng'
import { openViewerSession, type ViewerSession } from './viewerSession'

// A real viewer may already use the media decoder. One silent thumbnail job
// is enough even with four active ordinary thumbnail requests.
const NATIVE_FRAME_MIMES = new Set(['video/mp4', 'video/webm'])
const MAX_EDGE = 320
const MAX_VIDEO_WIDTH = 4096
const MAX_VIDEO_HEIGHT = 2304
const CAPTURE_TIMEOUT = 10_000
const WAIT_TIMEOUT = 25_000
const MAX_WAITING = 3
const unavailable = () => new DOMException('Video thumbnail unavailable', 'AbortError')
let occupied = false
const waiters: Array<() => void> = []

function acquire(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(unavailable())
  if (!occupied) { occupied = true; return Promise.resolve() }
  if (waiters.length >= MAX_WAITING) return Promise.reject(unavailable())
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', cancel) }
    const grant = () => { cleanup(); resolve() }
    const cancel = () => {
      const index = waiters.indexOf(grant)
      if (index >= 0) waiters.splice(index, 1)
      cleanup(); reject(unavailable())
    }
    const timer = setTimeout(cancel, WAIT_TIMEOUT)
    waiters.push(grant)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
  })
}
function release() {
  const next = waiters.shift()
  if (next) next()
  else occupied = false
}

function pauseBackground(): boolean {
  return document.hidden || Boolean(document.querySelector('[aria-modal="true"]'))
}

function waitForFrame(video: HTMLVideoElement, url: string, signal: AbortSignal): Promise<Blob> {
  return new Promise((resolve, reject) => {
    let settled = false
    let drawing = false
    let seekRequested = false
    let firstPaint: number | undefined
    let secondPaint: number | undefined
    let frameCallback: number | undefined
    const canvas = document.createElement('canvas')
    function cleanup() {
      signal.removeEventListener('abort', abort)
      video.removeEventListener('error', abort)
      video.removeEventListener('loadedmetadata', metadata)
      video.removeEventListener('progress', progressed)
      video.removeEventListener('loadeddata', schedule)
      video.removeEventListener('seeked', schedule)
      video.removeEventListener('canplay', schedule)
      if (firstPaint !== undefined) cancelAnimationFrame(firstPaint)
      if (secondPaint !== undefined) cancelAnimationFrame(secondPaint)
      if (frameCallback !== undefined) video.cancelVideoFrameCallback?.(frameCallback)
      canvas.width = canvas.height = 0
    }
    function fail(error: unknown) {
      if (settled) return
      settled = true; cleanup(); reject(error)
    }
    function abort() { fail(unavailable()) }
    function sized() {
      const width = video.videoWidth, height = video.videoHeight
      return Number.isInteger(width) && width > 0 && width <= MAX_VIDEO_WIDTH &&
        Number.isInteger(height) && height > 0 && height <= MAX_VIDEO_HEIGHT
    }
    function metadata() {
      if (settled || signal.aborted || !sized()) return abort()
      // Seek to a concrete frame, even when loadeddata reported a surface at t=0:
      // on some browsers that early surface has not yet been rendered.
      const start = video.seekable.length ? video.seekable.start(0) : 0
      const end = video.seekable.length ? video.seekable.end(0) : video.duration
      if (!seekRequested && Number.isFinite(start) && Number.isFinite(end) && end > start) {
        seekRequested = true
        try {
          if (typeof video.requestVideoFrameCallback === 'function') {
            frameCallback = video.requestVideoFrameCallback(() => { frameCallback = undefined; schedule() })
          }
          video.currentTime = start + Math.min(0.1, (end - start) / 2)
        } catch { abort(); return }
      }
      schedule()
    }
    function progressed() {
      if (video.readyState >= HTMLMediaElement.HAVE_METADATA) metadata()
    }
    function ready() {
      return !settled && !drawing && !video.seeking && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
    }
    function schedule() {
      if (!ready() || firstPaint !== undefined || secondPaint !== undefined) return
      // Standard paint fallback for engines without requestVideoFrameCallback
      // or offscreen surfaces whose frame callback is delayed until playback.
      firstPaint = requestAnimationFrame(() => {
        firstPaint = undefined
        secondPaint = requestAnimationFrame(() => { secondPaint = undefined; draw() })
      })
    }
    function draw() {
      if (!ready()) return
      if (signal.aborted || !sized()) return abort()
      drawing = true
      try {
        video.pause()
        const scale = Math.min(1, MAX_EDGE / Math.max(video.videoWidth, video.videoHeight))
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
        const context = canvas.getContext('2d', { alpha: false, willReadFrequently: true })
        if (!context) throw unavailable()
        context.drawImage(video, 0, 0, canvas.width, canvas.height)
        // Materialize the small RGBA surface before detaching the video. A
        // retained hardware-backed texture may otherwise turn into a black PNG.
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height)
        context.putImageData(pixels, 0, 0)
        video.removeEventListener('error', abort)
        video.removeAttribute('src'); video.load()
        canvas.toBlob(blob => {
          if (settled) return
          if (!blob || signal.aborted) return abort()
          settled = true; cleanup(); resolve(blob)
        }, 'image/png')
      } catch (error) { fail(error) }
    }
    signal.addEventListener('abort', abort, { once: true })
    video.addEventListener('error', abort)
    video.addEventListener('loadedmetadata', metadata)
    video.addEventListener('progress', progressed)
    video.addEventListener('loadeddata', schedule)
    video.addEventListener('seeked', schedule)
    video.addEventListener('canplay', schedule)
    if (signal.aborted) return abort()
    video.src = url
    video.load()
  })
}

/** Only called after the authorized server refuses the 5 MiB decoder budget. */
export async function captureVideoThumbnail(fileId: number, signal?: AbortSignal, isVisible: () => boolean = () => true): Promise<Blob> {
  const controller = new AbortController()
  const owner = tokenStorage.getOwnerGeneration()
  const stop = () => controller.abort()
  const stopOwner = tokenStorage.onOwnerChange(stop)
  signal?.addEventListener('abort', stop, { once: true })
  if (signal?.aborted) stop()
  let slot = false
  let session: ViewerSession | undefined
  let video: HTMLVideoElement | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let visibilityTimer: ReturnType<typeof setInterval> | undefined
  let result: Blob | undefined
  let observer: MutationObserver | undefined
  const foreground = () => { if (!isVisible() || pauseBackground()) stop() }
  const assertActive = () => {
    if (controller.signal.aborted || tokenStorage.getOwnerGeneration() !== owner || !isVisible() || pauseBackground()) throw unavailable()
  }
  try {
    assertActive()
    // The existing thumbnail queue promotes priority but demotion is not an abort
    // while still in the prefetch band. Poll the live viewport predicate only
    // during this bounded video task, including while waiting for the decoder.
    visibilityTimer = setInterval(foreground, 100)
    await acquire(controller.signal); slot = true
    assertActive()
    timer = setTimeout(stop, CAPTURE_TIMEOUT)
    document.addEventListener('visibilitychange', foreground)
    observer = new MutationObserver(foreground)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-modal'] })
    session = await openViewerSession(fileId, controller.signal, stop)
    assertActive()
    if (!NATIVE_FRAME_MIMES.has(session.mimeType)) throw unavailable()
    video = document.createElement('video')
    if (!video.canPlayType(session.mimeType)) throw unavailable()
    video.preload = 'metadata'; video.muted = true; video.defaultMuted = true; video.playsInline = true; video.autoplay = false
    video.setAttribute('aria-hidden', 'true'); video.tabIndex = -1
    // Connected but offscreen surfaces can produce a real frame in Safari/Chromium.
    video.style.cssText = 'position:fixed;left:-4px;top:0;width:1px;height:1px;pointer-events:none'
    document.body.appendChild(video)
    const png = await waitForFrame(video, session.contentUrl, controller.signal)
    assertActive()
    await validatePreviewPngBlob(png)
    // Repeat authenticated viewer admission after capture so a buffered frame
    // is not delivered if its owner, family, visibility or file changed.
    const receipt = await apiRequest<{expiresInSeconds: number}>({ method: 'POST',
      url: `/viewer/${fileId}/${session.sessionId}/renew`, withCredentials: true,
      ownerGenerationUsed: owner, signal: controller.signal, timeout: CAPTURE_TIMEOUT })
    if (!Number.isSafeInteger(receipt?.expiresInSeconds) || receipt.expiresInSeconds <= 0) throw unavailable()
    assertActive()
    result = png
  } finally {
    clearTimeout(timer); clearInterval(visibilityTimer); observer?.disconnect(); document.removeEventListener('visibilitychange', foreground)
    try {
      if (video) {
        try { video.pause(); video.removeAttribute('src'); video.load() } finally { video.remove() }
      }
    } finally {
      // Existing viewer API observes late prepare ACKs and revokes their ticket.
      try { await session?.close() } finally {
        signal?.removeEventListener('abort', stop); stopOwner()
        if (slot) release()
      }
    }
  }
  // Closing a ticket may take time. A late successful frame still belongs
  // only to the original owner/visible row; never return it after a change.
  assertActive()
  if (!result) throw unavailable()
  return result
}
