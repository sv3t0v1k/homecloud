import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ViewerSession } from './viewerSession'
import {
  createBufferedPdfDocument,
  createPdfDocument,
  MAX_PDF_BYTES,
  MAX_PDF_PAGES,
  PdfViewerLimitError,
} from './pdfRuntime'

const mocks = vi.hoisted(() => ({
  getDocument: vi.fn(),
  createWorker: vi.fn(),
  destroyTask: vi.fn(),
  destroyWorker: vi.fn(),
  terminate: vi.fn(),
}))

vi.mock('pdfjs-dist', () => ({
  getDocument: mocks.getDocument,
  PDFWorker: { create: mocks.createWorker },
  PDFDataRangeTransport: class {
    onDataRange() {}
  },
}))

const SESSION = '00000000-0000-4000-8000-000000000001'

let ports: FakeWorker[] = []

class FakeWorker extends EventTarget {
  constructor(
    readonly url: string,
    readonly options?: WorkerOptions,
  ) {
    super()
    ports.push(this)
  }

  terminate() {
    mocks.terminate()
  }
}

function fixture(
  changes: Partial<ViewerSession> = {},
): ViewerSession {
  return {
    sessionId: SESSION,
    contentUrl: new URL(
      `/api/v1/viewer/42/${SESSION}/content`,
      window.location.origin,
    ).href,
    mimeType: 'application/pdf',
    name: 'document.pdf',
    size: 72 * 1024 ** 2,
    expiresInSeconds: 900,
    close: vi.fn().mockResolvedValue(undefined),
    ...changes,
  }
}

function pendingDocument() {
  return new Promise<never>(() => undefined)
}

async function flush() {
  await vi.advanceTimersByTimeAsync(0)
}

describe('PDF viewer runtime', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('Worker', FakeWorker)
    ports = []

    mocks.destroyTask.mockReset().mockResolvedValue(undefined)
    mocks.destroyWorker.mockReset()
    mocks.createWorker.mockReset().mockReturnValue({
      destroy: mocks.destroyWorker,
    })

    mocks.getDocument.mockReset().mockReturnValue({
      promise: Promise.resolve({ numPages: 12 }),
      destroy: mocks.destroyTask,
    })
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('uses only supplied bytes with the same dedicated worker and restrictions', async () => {
    const data = new TextEncoder().encode('%PDF-1.7')
    const handle = createBufferedPdfDocument(data)
    await handle.ready
    const args = mocks.getDocument.mock.calls[0][0]
    expect(args).toMatchObject({
      data, disableRange: true, withCredentials: false,
      enableXfa: false, useWasm: false, disableWorkerRendering: true,
    })
    expect(args).not.toHaveProperty('url')
    expect(args).not.toHaveProperty('range')
    handle.close()
    await flush()
    expect(mocks.terminate).toHaveBeenCalledOnce()
  })

  it('uses a dedicated same-origin parser and range loading', async () => {
    const session = fixture()
    const handle = createPdfDocument(session)

    try {
      expect(await handle.ready).toEqual({ numPages: 12 })
      expect(ports).toHaveLength(1)

      expect(ports[0].url).toBe(
        `${window.location.origin}/pdfjs/6.5.438/pdf.worker.min.mjs`,
      )

      expect(ports[0].options?.type).toBe('module')

      expect(mocks.createWorker).toHaveBeenCalledWith({
        port: ports[0],
      })

      expect(mocks.getDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          range: expect.any(Object),
          withCredentials: true,
          disableRange: false,
          disableStream: true,
          disableAutoFetch: true,
          rangeChunkSize: 1024 ** 2,
          enableXfa: false,
          useWasm: false,
          disableWorkerRendering: true,
          stopAtErrors: true,
          maxImageSize: 64_000_000,
          useWorkerFetch: true,
        }),
      )

      const options = mocks.getDocument.mock.calls[0][0]

      expect(options).not.toHaveProperty('url')
      expect(options).not.toHaveProperty('data')
      expect(options).not.toHaveProperty('httpHeaders')
      expect(options).not.toHaveProperty('docBaseUrl')
    } finally {
      handle.close()
      await flush()
    }

    expect(session.close).toHaveBeenCalledOnce()
    expect(mocks.destroyTask).toHaveBeenCalledOnce()
    expect(mocks.destroyWorker).toHaveBeenCalledOnce()
    expect(mocks.terminate).toHaveBeenCalledOnce()
  })

  it.each([
    { mimeType: 'text/html' },
    { contentUrl: 'https://external.invalid/file.pdf' },
    { contentUrl: '/unexpected/file.pdf' },
    { sessionId: 'incorrect' },
  ])('rejects invalid session metadata: %j', changes => {
    const session = fixture(changes)

    expect(() => createPdfDocument(session)).toThrow()
    expect(ports).toHaveLength(0)
    expect(mocks.getDocument).not.toHaveBeenCalled()
    expect(session.close).toHaveBeenCalledOnce()
  })

  it('accepts a grant-bound PDF range path only for the exact private scope', async () => {
    const grantId='c0d0e0f0-1234-4abc-8def-123456789abc'
    const contentUrl=new URL(`/api/v1/uploads/session/hc-private-v1-${grantId}.42.${SESSION}/complete`,window.location.origin).href
    const scoped={...fixture({contentUrl}),privateGrantId:grantId,privateFileId:42,previewKind:'office' as const}
    const handle=createPdfDocument(scoped);await handle.ready;handle.close();await flush()
    expect(()=>createPdfDocument({...scoped,privateFileId:43})).toThrow(TypeError)
    expect(()=>createPdfDocument({...scoped,privateGrantId:undefined})).toThrow(TypeError)
  })

  it('rejects a capability URL containing a query', () => {
    const session = fixture()

    expect(() => createPdfDocument({
      ...session,
      contentUrl: `${session.contentUrl}?token=unexpected`,
    })).toThrow(TypeError)

    expect(ports).toHaveLength(0)
  })

  it.each([0, -1, MAX_PDF_BYTES + 1])(
    'rejects a PDF outside the file size budget: %s',
    size => {
      const session = fixture({ size })

      expect(() => createPdfDocument(session))
        .toThrow(PdfViewerLimitError)

      expect(ports).toHaveLength(0)
      expect(session.close).toHaveBeenCalledOnce()
    },
  )

  it('rejects documents above the page budget', async () => {
    mocks.getDocument.mockReturnValue({
      promise: Promise.resolve({
        numPages: MAX_PDF_PAGES + 1,
      }),
      destroy: mocks.destroyTask,
    })

    const session = fixture()
    const handle = createPdfDocument(session)

    await expect(handle.ready).rejects.toBeInstanceOf(
      PdfViewerLimitError,
    )

    await flush()

    expect(session.close).toHaveBeenCalledOnce()
    expect(mocks.terminate).toHaveBeenCalledOnce()
  })

  it('cancels a pending document on navigation', async () => {
    mocks.getDocument.mockReturnValue({
      promise: pendingDocument(),
      destroy: mocks.destroyTask,
    })

    const session = fixture()
    const controller = new AbortController()

    const handle = createPdfDocument(
      session, controller.signal,
    )

    controller.abort()

    await expect(handle.ready).rejects.toMatchObject({
      name: 'AbortError',
    })

    handle.close()
    await flush()

    expect(session.close).toHaveBeenCalledOnce()
    expect(mocks.destroyTask).toHaveBeenCalledOnce()
    expect(mocks.terminate).toHaveBeenCalledOnce()
  })

  it('enforces a preparation deadline', async () => {
    mocks.getDocument.mockReturnValue({
      promise: pendingDocument(),
      destroy: mocks.destroyTask,
    })

    const session = fixture()
    const handle = createPdfDocument(session)

    const rejected = expect(handle.ready).rejects.toThrow(
      'PDF preparation deadline exceeded',
    )

    await vi.advanceTimersByTimeAsync(30_000)
    await rejected

    expect(session.close).toHaveBeenCalledOnce()
    expect(mocks.terminate).toHaveBeenCalledOnce()
  })

  it('terminates a parser that does not complete destruction', async () => {
    mocks.destroyTask.mockReturnValue(pendingDocument())

    const session = fixture()
    const handle = createPdfDocument(session)

    await handle.ready
    handle.close()

    expect(session.close).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(2000)

    expect(mocks.terminate).toHaveBeenCalledOnce()
    expect(mocks.destroyWorker).toHaveBeenCalledOnce()

    handle.close()

    await vi.advanceTimersByTimeAsync(5000)

    expect(mocks.terminate).toHaveBeenCalledOnce()
  })

  it('fails closed when the parser worker reports an error', async () => {
    mocks.getDocument.mockReturnValue({
      promise: pendingDocument(),
      destroy: mocks.destroyTask,
    })

    const session = fixture()
    const handle = createPdfDocument(session)

    ports[0].dispatchEvent(new Event('error'))

    await expect(handle.ready).rejects.toThrow(
      'PDF parser worker unavailable',
    )

    await flush()

    expect(session.close).toHaveBeenCalledOnce()
    expect(mocks.terminate).toHaveBeenCalledOnce()
  })

  it.each(['error', 'messageerror'])(
    'reports a worker failure after document readiness: %s',
    eventName => {
      return (async () => {
        const session = fixture()
        const onFailure = vi.fn()

        const handle = createPdfDocument(
          session, undefined, onFailure,
        )

        await handle.ready

        ports[0].dispatchEvent(new Event(eventName))

        await flush()

        expect(onFailure).toHaveBeenCalledOnce()
        expect(session.close).toHaveBeenCalledOnce()
        expect(mocks.terminate).toHaveBeenCalledOnce()

        ports[0].dispatchEvent(new Event(eventName))
        handle.close()

        expect(onFailure).toHaveBeenCalledOnce()
      })()
    },
  )

  it('does not construct a worker after cancellation', () => {
    const session = fixture()
    const controller = new AbortController()

    controller.abort()

    expect(() => createPdfDocument(
      session, controller.signal,
    )).toThrow()

    expect(ports).toHaveLength(0)
    expect(session.close).toHaveBeenCalledOnce()
  })
})
