import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import {
  HomeCloudPdfRangeTransport,
  MAX_PDF_RANGE_BYTES,
  readPdfRange,
} from './pdfRangeTransport'

const received = vi.hoisted(() => vi.fn())

vi.mock('pdfjs-dist', () => ({
  PDFDataRangeTransport: class {
    onDataRange(begin: number, bytes: Uint8Array) {
      received(begin, bytes)
    }
  },
}))

const url = new URL(
  '/api/v1/viewer/42/00000000-0000-4000-8000-000000000001/content',
  window.location.origin,
).href

function response(
  changes: {
    status?: number
    headers?: Record<string, string>
    body?: Uint8Array
    url?: string
  } = {},
) {
  const result = new Response(
    changes.body ?? new Uint8Array([37, 80, 68, 70]),
    {
      status: changes.status ?? 206,
      headers: {
        'Content-Range': 'bytes 0-3/100',
        'Content-Length': '4',
        'Content-Type': 'application/pdf',
        ...changes.headers,
      },
    },
  )

  Object.defineProperty(result, 'url', {
    value: changes.url ?? url,
  })

  return result
}

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('strict PDF range responses', () => {
  it('fetches only the requested range with scoped credentials', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response())

    vi.stubGlobal('fetch', fetchMock)

    const controller = new AbortController()

    const bytes = await readPdfRange(
      url, 100, 0, 4, controller.signal,
    )

    expect(bytes).toEqual(new Uint8Array([37, 80, 68, 70]))

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      url,
      {
        method: 'GET',
        headers: { Range: 'bytes=0-3' },
        credentials: 'same-origin',
        mode: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      },
    )
  })

  const invalidResponses: NonNullable<Parameters<typeof response>[0]>[] = [
    { status: 200 },
    { status: 404 },
    { status: 416 },
    { headers: { 'Content-Range': 'bytes 1-4/100' } },
    { headers: { 'Content-Range': 'bytes 0-3/101' } },
    { headers: { 'Content-Length': '100' } },
    { headers: { 'Content-Type': 'text/html' } },
    { headers: { 'Content-Encoding': 'gzip' } },
    { url: 'https://external.invalid/file.pdf' },
  ]

  it.each(invalidResponses)('rejects invalid HTTP responses without fallback: %j', async changes => {
    const fetchMock = vi.fn().mockResolvedValue(
      response(changes),
    )

    vi.stubGlobal('fetch', fetchMock)

    await expect(readPdfRange(
      url, 100, 0, 4,
      new AbortController().signal,
    )).rejects.toThrow('Invalid PDF range response')

    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it.each([
    new Uint8Array([1, 2, 3]),
    new Uint8Array([1, 2, 3, 4, 5]),
  ])('rejects a body with an incorrect byte count', async body => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(response({ body })),
    )

    await expect(readPdfRange(
      url, 100, 0, 4,
      new AbortController().signal,
    )).rejects.toThrow()
  })

  it.each([
    [-1, 4],
    [0, 0],
    [100, 101],
    [0.5, 4],
    [0, MAX_PDF_RANGE_BYTES + 1],
  ])('rejects invalid or oversized ranges before networking', async (begin, end) => {
    const fetchMock = vi.fn()

    vi.stubGlobal('fetch', fetchMock)

    const size = end > MAX_PDF_RANGE_BYTES
      ? end
      : 100

    await expect(readPdfRange(
      url, size, begin, end,
      new AbortController().signal,
    )).rejects.toThrow(RangeError)

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a foreign origin before networking', async () => {
    const fetchMock = vi.fn()

    vi.stubGlobal('fetch', fetchMock)

    await expect(readPdfRange(
      'https://external.invalid/file.pdf',
      100, 0, 4,
      new AbortController().signal,
    )).rejects.toThrow(TypeError)

    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('PDF range lifecycle', () => {
  it('delivers validated bytes to the PDF.js range reader', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(response()),
    )

    const onFailure = vi.fn()

    const transport = new HomeCloudPdfRangeTransport(
      url, 100, onFailure,
    )

    transport.requestDataRange(0, 4)

    await vi.waitFor(() => {
      expect(received).toHaveBeenCalledExactlyOnceWith(
        0,
        new Uint8Array([37, 80, 68, 70]),
      )
    })

    expect(onFailure).not.toHaveBeenCalled()

    transport.abort()
  })

  it('fails closed once without retrying a full GET', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      response({ status: 200 }),
    )

    vi.stubGlobal('fetch', fetchMock)

    const onFailure = vi.fn()
    const transport = new HomeCloudPdfRangeTransport(
      url, 100, onFailure,
    )

    transport.requestDataRange(0, 4)

    await vi.waitFor(() => {
      expect(onFailure).toHaveBeenCalledOnce()
    })

    transport.requestDataRange(4, 8)

    await Promise.resolve()

    expect(fetchMock).toHaveBeenCalledOnce()
    expect(received).not.toHaveBeenCalled()
  })

  it('limits concurrent requests and aborts active and queued work', async () => {
    const signals: AbortSignal[] = []

    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) => {
        void _url

        const signal = init.signal!

        signals.push(signal)

        return new Promise<Response>((_, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          )
        })
      },
    )

    vi.stubGlobal('fetch', fetchMock)

    const onFailure = vi.fn()
    const transport = new HomeCloudPdfRangeTransport(
      url, 100, onFailure,
    )

    for (let begin = 0; begin < 20; begin += 4) {
      transport.requestDataRange(begin, begin + 4)
    }

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    transport.abort()

    expect(signals.every(signal => signal.aborted)).toBe(true)

    await Promise.resolve()
    await Promise.resolve()

    transport.requestDataRange(24, 28)

    await Promise.resolve()

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(received).not.toHaveBeenCalled()
    expect(onFailure).not.toHaveBeenCalled()
  })

  it('aborts a stalled network request at its deadline', async () => {
    vi.useFakeTimers()

    let signal: AbortSignal | undefined

    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => {
        void _url

        signal = init.signal!

        return new Promise<Response>((_, reject) => {
          signal!.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true },
          )
        })
      }),
    )

    const onFailure = vi.fn()

    const transport = new HomeCloudPdfRangeTransport(
      url, 100, onFailure,
    )

    transport.requestDataRange(0, 4)

    await vi.advanceTimersByTimeAsync(20_000)

    expect(signal?.aborted).toBe(true)

    expect(onFailure).toHaveBeenCalledOnce()
    expect(received).not.toHaveBeenCalled()
  })
})
