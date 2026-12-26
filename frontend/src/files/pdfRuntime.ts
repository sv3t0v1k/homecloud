import { getDocument, PDFWorker } from 'pdfjs-dist'
import type { ViewerSession } from './viewerSession'
import { HomeCloudPdfRangeTransport } from './pdfRangeTransport'
import { MAX_PDF_BYTES, MAX_BUFFERED_PDF_BYTES } from './pdfLimits'
export { MAX_PDF_BYTES, MAX_BUFFERED_PDF_BYTES } from './pdfLimits'

export const PDFJS_VERSION = '6.5.438'
export const MAX_PDF_PAGES = 2000

const RANGE_CHUNK_BYTES = 1024 ** 2
const OPEN_DEADLINE_MS = 30_000
const DESTROY_DEADLINE_MS = 2000

const CONTENT_ROUTE =
  /^\/api\/v1\/viewer\/[1-9][0-9]*\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/content$/

type DocumentTask = ReturnType<typeof getDocument>
type DocumentProxy = Awaited<DocumentTask['promise']>

export interface PdfDocumentHandle {
  readonly ready: Promise<DocumentProxy>
  close(): void
}

export class PdfViewerLimitError extends Error {
  constructor() {
    super('PDF exceeds viewer resource policy')
    this.name = 'PdfViewerLimitError'
  }
}

function cancelled() {
  return new DOMException('PDF viewer closed', 'AbortError')
}

function assetRoot(): string {
  return new URL(
    `/pdfjs/${PDFJS_VERSION}/`,
    window.location.origin,
  ).href
}

function validateSession(session: ViewerSession) {
  const url = new URL(session.contentUrl)
  const match = CONTENT_ROUTE.exec(url.pathname)

  if (
    session.mimeType !== 'application/pdf' ||
    url.origin !== window.location.origin ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    match?.[1] !== session.sessionId
  ) {
    throw new TypeError('Invalid PDF viewer session')
  }

  if (
    !Number.isSafeInteger(session.size) ||
    session.size <= 0 ||
    session.size > MAX_PDF_BYTES
  ) {
    throw new PdfViewerLimitError()
  }

  return url.href
}

/**
 * A dedicated parser worker belongs to a single document.
 *
 * The application does not enable scripting, annotation DOM,
 * XFA, attachments, printing or interactive form handling.
 */
export function createPdfDocument(
  session: ViewerSession,
  signal?: AbortSignal,
  onFailure?: (error: unknown) => void,
): PdfDocumentHandle {
  return openPdf({ session }, signal, onFailure)
}

/** The authenticated library download is single-use, not a range session. */
export function createBufferedPdfDocument(
  data: Uint8Array,
  signal?: AbortSignal,
  onFailure?: (error: unknown) => void,
): PdfDocumentHandle {
  if (data.byteLength < 1 || data.byteLength > MAX_BUFFERED_PDF_BYTES) throw new PdfViewerLimitError()
  return openPdf({ data }, signal, onFailure)
}

function openPdf(
  source: { session: ViewerSession } | { data: Uint8Array },
  signal?: AbortSignal,
  onFailure?: (error: unknown) => void,
): PdfDocumentHandle {
  const session = 'session' in source ? source.session : undefined
  let port: Worker | undefined
  let worker: PDFWorker | undefined
  let task: DocumentTask | undefined
  let transport: HomeCloudPdfRangeTransport | undefined

  try {
    if (signal?.aborted) throw cancelled()

    const url = session ? validateSession(session) : undefined
    const assets = assetRoot()

    // Explicit Worker port avoids PDF.js automatic fake-worker setup.
    port = new Worker(`${assets}pdf.worker.min.mjs`, {
      type: 'module',
      name: 'homecloud-pdf-parser',
    })

    worker = PDFWorker.create({ port })

    if (session && url) transport = new HomeCloudPdfRangeTransport(url, session.size, onTransportFailure)

    task = getDocument({
      ...('data' in source ? { data: source.data } : { range: transport }),
      worker,
      withCredentials: session !== undefined,
      disableRange: session === undefined,
      disableStream: true,
      disableAutoFetch: true,
      rangeChunkSize: RANGE_CHUNK_BYTES,

      enableXfa: false,
      useWasm: false,
      disableWorkerRendering: true,
      stopAtErrors: true,

      maxImageSize: 64_000_000,
      canvasMaxAreaInBytes: 64 * 1024 ** 2,

      cMapUrl: `${assets}cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${assets}standard_fonts/`,
      iccUrl: `${assets}iccs/`,
      wasmUrl: `${assets}wasm/`,
      useWorkerFetch: true,

      verbosity: 0,
    })
  } catch (error) {
    transport?.abort()

    try {
      worker?.destroy()
    } finally {
      port?.terminate()
      void session?.close()
    }

    throw error
  }

  const ownedPort = port
  const ownedWorker = worker
  const ownedTask = task
  const ownedTransport = transport

  let closed = false
  let documentReady = false
  let stopped!: (reason: unknown) => void

  const interrupted = new Promise<never>((_, reject) => {
    stopped = reject
  })

  const deadline = setTimeout(() => {
    stop(new Error('PDF preparation deadline exceeded'))
  }, OPEN_DEADLINE_MS)

  const onAbort = () => close()
  const onWorkerError = () => {
    if (closed) return

    const error = new Error('PDF parser worker unavailable')
    const notify = documentReady

    stop(error)

    if (notify) onFailure?.(error)
  }

  function onTransportFailure(error: unknown) {
    if (closed) return

    const notify = documentReady

    stop(error)

    if (notify) onFailure?.(error)
  }

  function stop(reason: unknown) {
    if (closed) return

    closed = true
    clearTimeout(deadline)

    signal?.removeEventListener('abort', onAbort)
    ownedPort.removeEventListener('error', onWorkerError)
    ownedPort.removeEventListener('messageerror', onWorkerError)

    stopped(reason)
    ownedTransport?.abort()

    // Revocation does not wait for parser destruction.
    void session?.close()

    let finished = false
    const forceDeadline = setTimeout(
      finish, DESTROY_DEADLINE_MS,
    )

    function finish() {
      if (finished) return

      finished = true
      clearTimeout(forceDeadline)

      try {
        ownedWorker.destroy()
      } catch {
        // Terminate the dedicated port even if PDF.js cleanup fails.
      } finally {
        ownedPort.terminate()
      }
    }

    // PDF.js first gets an opportunity to cancel network activity
    // and finish orderly cleanup. A stuck worker is terminated.
    void Promise.resolve()
      .then(() => ownedTask.destroy())
      .then(finish, finish)
  }

  function close() {
    stop(cancelled())
  }

  const ready = Promise.race([
    ownedTask.promise,
    interrupted,
  ]).then(document => {
    if (closed) throw cancelled()

    if (
      !Number.isSafeInteger(document.numPages) ||
      document.numPages < 1 ||
      document.numPages > MAX_PDF_PAGES
    ) {
      throw new PdfViewerLimitError()
    }

    clearTimeout(deadline)

    documentReady = true

    return document
  }).catch(error => {
    stop(error)
    throw error
  })

  // Consumers can attach their own error handler after construction.
  void ready.catch(() => undefined)

  ownedPort.addEventListener('error', onWorkerError)
  ownedPort.addEventListener('messageerror', onWorkerError)
  signal?.addEventListener('abort', onAbort, { once: true })

  if (signal?.aborted) close()

  return { ready, close }
}
