import { PDFDataRangeTransport } from 'pdfjs-dist'

export const MAX_PDF_RANGE_BYTES = 16 * 1024 ** 2

const MAX_CONCURRENT = 2
const MAX_PENDING = 32
const REQUEST_DEADLINE_MS = 20_000

interface ByteRange {
  begin: number
  end: number
}

function rangeError() {
  return new Error('Invalid PDF range response')
}

function assertRange(
  size: number,
  begin: number,
  end: number,
) {
  if (
    !Number.isSafeInteger(size) ||
    !Number.isSafeInteger(begin) ||
    !Number.isSafeInteger(end) ||
    begin < 0 ||
    end <= begin ||
    end > size ||
    end - begin > MAX_PDF_RANGE_BYTES
  ) {
    throw new RangeError('PDF range exceeds transport policy')
  }
}

export async function readPdfRange(
  url: string,
  size: number,
  begin: number,
  end: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  assertRange(size, begin, end)

  const target = new URL(url)

  if (
    target.origin !== window.location.origin ||
    target.username ||
    target.password ||
    target.search ||
    target.hash
  ) {
    throw new TypeError('Invalid PDF range URL')
  }

  const length = end - begin

  const response = await fetch(target.href, {
    method: 'GET',
    headers: {
      Range: `bytes=${begin}-${end - 1}`,
    },
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    signal,
  })

  const encoding = response.headers.get('Content-Encoding')

  if (
    response.status !== 206 ||
    response.redirected ||
    response.url !== target.href ||
    response.headers.get('Content-Range') !==
      `bytes ${begin}-${end - 1}/${size}` ||
    response.headers.get('Content-Length') !== String(length) ||
    response.headers.get('Content-Type')?.toLowerCase() !==
      'application/pdf' ||
    (encoding !== null && encoding.toLowerCase() !== 'identity') ||
    !response.body
  ) {
    void response.body?.cancel().catch(() => undefined)
    throw rangeError()
  }

  const reader = response.body.getReader()
  const bytes = new Uint8Array(length)

  let offset = 0

  try {
    while (true) {
      signal.throwIfAborted()

      const { done, value } = await reader.read()

      signal.throwIfAborted()

      if (done) break

      if (!value || value.byteLength > length - offset) {
        throw rangeError()
      }

      bytes.set(value, offset)
      offset += value.byteLength
    }

    if (offset !== length) {
      throw rangeError()
    }

    return bytes
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export class HomeCloudPdfRangeTransport
  extends PDFDataRangeTransport {
  private readonly pending: ByteRange[] = []
  private readonly active = new Set<AbortController>()

  private closed = false

  constructor(
    private readonly contentUrl: string,
    private readonly size: number,
    private readonly onFailure: (error: unknown) => void,
  ) {
    // All document bytes must arrive through explicit Range requests.
    super(size, null, true)
  }

  override requestDataRange(begin: number, end: number) {
    if (this.closed) return

    // Schedule validation asynchronously so PDF.js may complete
    // installation of its range reader before a failure is reported.
    void Promise.resolve().then(() => {
      if (this.closed) return

      try {
        assertRange(this.size, begin, end)

        if (this.pending.length >= MAX_PENDING) {
          throw new RangeError('PDF range queue exhausted')
        }

        this.pending.push({ begin, end })
        this.pump()
      } catch (error) {
        this.fail(error)
      }
    })
  }

  private pump() {
    while (
      !this.closed &&
      this.active.size < MAX_CONCURRENT &&
      this.pending.length > 0
    ) {
      const range = this.pending.shift()

      if (range) {
        void this.load(range)
      }
    }
  }

  private async load({ begin, end }: ByteRange) {
    const controller = new AbortController()

    this.active.add(controller)

    const deadline = setTimeout(() => {
      controller.abort()
      this.fail(new Error('PDF range request deadline exceeded'))
    }, REQUEST_DEADLINE_MS)

    try {
      const bytes = await readPdfRange(
        this.contentUrl,
        this.size,
        begin,
        end,
        controller.signal,
      )

      if (!this.closed) {
        this.onDataRange(begin, bytes)
      }
    } catch (error) {
      this.fail(error)
    } finally {
      clearTimeout(deadline)
      this.active.delete(controller)
      this.pump()
    }
  }

  private fail(error: unknown) {
    if (this.closed) return

    this.abort()
    this.onFailure(error)
  }

  override abort() {
    if (this.closed) return

    this.closed = true
    this.pending.length = 0

    for (const controller of this.active) {
      controller.abort()
    }
  }
}
