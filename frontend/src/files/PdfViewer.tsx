import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import { Icon } from '../ui/Icon'

import type {
  PDFDocumentProxy,
  PDFPageProxy,
  RenderTask,
} from 'pdfjs-dist'

import {
  MAX_ZOOM,
  MAX_PDF_CANVAS_PIXELS,
  PDF_CONTINUOUS_PAGE_PIXELS,
  pdfCanvasGeometry,
  pdfContinuousLayout,
  pdfPageAtOffset,
  pdfPageWindow,
  type PdfPageSize,
  type PdfContinuousLayout,
} from './pdfGeometry'

const PDF_CSS_UNITS = 96 / 72
const MIN_ZOOM = 0.25
const RENDER_DEADLINE_MS = 30_000

interface PdfViewerProps {
  pdf: PDFDocumentProxy
  onError(error: unknown): void
  /** Optional viewer-specific actions rendered with the existing controls. */
}

interface PageProps extends PdfViewerProps {
  pageNumber: number
  zoom: number | null
  availableWidth: number
  maxPixels: number
  onMeasure(page: number, size: PdfPageSize): void
}

function PdfPageCanvas({
  pdf,
  pageNumber,
  zoom,
  availableWidth,
  maxPixels,
  onMeasure,
  onError,
}: PageProps) {
  const [busy, setBusy] = useState(true)
  const canvasHostRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const target = canvasHostRef.current

    if (!target) return

    const host: HTMLDivElement = target

    let active = true
    let canvas: HTMLCanvasElement | undefined
    let page: PDFPageProxy | undefined
    let task: RenderTask | undefined

    host.replaceChildren()
    setBusy(true)

    function discardCanvas() {
      if (!canvas) return

      canvas.remove()
      canvas.width = 0
      canvas.height = 0
      canvas = undefined
    }

    function cancelTask() {
      const current = task
      task = undefined

      try {
        current?.cancel()
      } catch {
        // Resource cleanup must continue.
      }
    }

    function fail(error: unknown) {
      if (!active) return

      active = false

      clearTimeout(deadline)

      cancelTask()
      discardCanvas()
      setBusy(false)

      onError(error)
    }

    const deadline = setTimeout(() => {
      fail(new Error('PDF page rendering deadline exceeded'))
    }, RENDER_DEADLINE_MS)

    async function renderPage() {
      try {
        page = await pdf.getPage(pageNumber)

        if (!active) return

        const base = page.getViewport({
          scale: PDF_CSS_UNITS,
        })

        const geometry = pdfCanvasGeometry(
          base.width,
          base.height,
          zoom ?? availableWidth / base.width,
          window.devicePixelRatio || 1,
          maxPixels,
        )

        onMeasure(pageNumber, {
          width: base.width,
          height: base.height,
        })

        if (!active) return

        const viewport = page.getViewport({
          scale: PDF_CSS_UNITS * geometry.scale,
        })

        canvas = document.createElement('canvas')

        canvas.width = geometry.width
        canvas.height = geometry.height

        canvas.style.width = `${geometry.cssWidth}px`
        canvas.style.height = `${geometry.cssHeight}px`

        canvas.setAttribute('role', 'img')
        canvas.setAttribute('aria-label', `Страница PDF ${pageNumber}`)

        task = page.render({
          canvas,
          viewport,
          transform: [
            geometry.width / viewport.width,
            0,
            0,
            geometry.height / viewport.height,
            0,
            0,
          ],
          annotationMode: 0,
          background: '#ffffff',
        })

        await task.promise

        task = undefined

        if (!active) return

        clearTimeout(deadline)

        host.replaceChildren(canvas)
        setBusy(false)
      } catch (error) {
        fail(error)
      } finally {
        try {
          page?.cleanup()
        } catch {
          // The document may already have been destroyed.
        }
      }
    }

    void renderPage()

    return () => {
      active = false
      clearTimeout(deadline)

      cancelTask()
      discardCanvas()
    }
  }, [
    pdf,
    pageNumber,
    zoom,
    availableWidth,
    maxPixels,
    onMeasure,
    onError,
  ])

  return (
    <div className="pdf-page-renderer" aria-busy={busy}>
      {busy ? (
        <p role="status" className="pdf-viewer-status">
          Загружаем страницу {pageNumber}…
        </p>
      ) : null}

      <div
        ref={canvasHostRef}
        className="pdf-viewer-page"
      />
    </div>
  )
}

export function PdfViewer({
  pdf,
  onError,
}: PdfViewerProps) {
  const [pageNumber, setPageNumber] = useState(1)
  const [pageInput, setPageInput] = useState('1')
  const [zoom, setZoom] = useState<number | null>(null)
  const [availableWidth, setAvailableWidth] = useState(720)
  const [continuous, setContinuous] = useState(false)
  const [sizes, setSizes] = useState(
    () => new Map<number, PdfPageSize>(),
  )

  const surfaceRef = useRef<HTMLDivElement>(null)
  const previousLayout = useRef<PdfContinuousLayout | null>(null)
  const pendingJump = useRef<number | null>(null)

  const onMeasure = useCallback((page: number, size: PdfPageSize) => {
    setSizes(previous => {
      const existing = previous.get(page)

      if (
        existing?.width === size.width &&
        existing.height === size.height
      ) {
        return previous
      }

      const next = new Map(previous)
      next.set(page, size)

      return next
    })
  }, [])

  const layout = useMemo(() => continuous
    ? pdfContinuousLayout(pdf.numPages, sizes, availableWidth, zoom)
    : null,
  [continuous, pdf.numPages, sizes, availableWidth, zoom])

  const currentSize = sizes.get(pageNumber)

  const fitScale = currentSize
    ? pdfCanvasGeometry(
        currentSize.width,
        currentSize.height,
        availableWidth / currentSize.width,
        1,
      ).scale
    : 1

  const effectiveZoom = zoom ?? fitScale
  const minZoom = Math.min(MIN_ZOOM, fitScale)

  function goToPage(value: number) {
    if (
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > pdf.numPages
    ) {
      setPageInput(String(pageNumber))
      return
    }

    setPageNumber(value)
    setPageInput(String(value))

    if (layout && surfaceRef.current) {
      surfaceRef.current.scrollTop = layout.slots[value - 1].top
    }
  }

  useLayoutEffect(() => {
    const surface = surfaceRef.current
    if (!surface) return

    const measure = () => {
      if (surface.clientWidth > 0) {
        setAvailableWidth(Math.max(1, surface.clientWidth - 24))
      }
    }

    measure()

    const observer = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(measure)
      : undefined

    observer?.observe(surface)
    window.addEventListener('resize', measure)

    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [])

  useLayoutEffect(() => {
    const surface = surfaceRef.current

    if (!surface) return

    const old = previousLayout.current

    if (!layout) {
      previousLayout.current = null
      pendingJump.current = null
      surface.scrollTop = 0
      return
    }

    if (pendingJump.current !== null) {
      surface.scrollTop = layout.slots[pendingJump.current - 1].top
      pendingJump.current = null
    } else if (old && old !== layout) {
      // Preserve the scroll anchor when real page geometry replaces
      // an estimate, or the document is resized or zoomed.
      const offset = surface.scrollTop
      const anchor = pdfPageAtOffset(old, offset)
      const before = old.slots[anchor - 1]
      const after = layout.slots[anchor - 1]

      const fraction = Math.min(
        1,
        Math.max(0, (offset - before.top) / before.height),
      )

      surface.scrollTop = after.top + after.height * fraction
    }

    previousLayout.current = layout
  }, [layout, pageNumber])

  function onScroll() {
    const surface = surfaceRef.current

    if (!surface || !layout) return

    const bottom =
      surface.scrollHeight > surface.clientHeight &&
      surface.scrollTop + surface.clientHeight >= surface.scrollHeight - 2

    const visiblePage = bottom
      ? pdf.numPages
      : pdfPageAtOffset(layout, surface.scrollTop + 1)

    if (visiblePage !== pageNumber) {
      setPageNumber(visiblePage)
      setPageInput(String(visiblePage))
    }
  }

  const visiblePages = continuous
    ? pdfPageWindow(pageNumber, pdf.numPages)
    : [pageNumber]

  const maxPixels = continuous
    ? PDF_CONTINUOUS_PAGE_PIXELS
    : MAX_PDF_CANVAS_PIXELS

  return (
    <section
      className="pdf-viewer"
      aria-label="Просмотр PDF"
      onKeyDown={event => {
        if (event.key.startsWith('Arrow')) {
          event.stopPropagation()
        }
      }}
    >
      <div
        className="pdf-viewer-toolbar"
        role="group"
        aria-label="Управление PDF"
      >
        <div className="preview-control-group pdf-page-controls" role="group" aria-label="Страницы PDF">
          <button
            className="preview-zoom-reset"
            type="button"
            disabled={pageNumber === 1}
            onClick={() => goToPage(pageNumber - 1)}
            aria-label="Предыдущая страница" title="Предыдущая страница"
          >
            <Icon name="chevron-left" />
          </button>

          <form
            className="pdf-viewer-page-form"
            onSubmit={event => {
              event.preventDefault()
              goToPage(Number(pageInput))
            }}
          >
            <input
              aria-label="Номер страницы"
              type="number"
              inputMode="numeric"
              min={1}
              max={pdf.numPages}
              step={1}
              value={pageInput}
              onChange={event => setPageInput(event.target.value)}
            />

            <span className="pdf-page-total">из {pdf.numPages}</span>

            <button
              className="preview-zoom-reset"
              type="submit"
              aria-label="Перейти" title="Перейти"
            >
              <Icon name="enter" />
            </button>
          </form>

          <button
            className="preview-zoom-reset"
            type="button"
            disabled={pageNumber === pdf.numPages}
            onClick={() => goToPage(pageNumber + 1)}
            aria-label="Следующая страница" title="Следующая страница"
          >
            <Icon name="chevron" />
          </button>
        </div>

        <div className="preview-control-group pdf-zoom-controls" role="group" aria-label="Масштаб и вид PDF">
          <button
            className="preview-zoom-reset"
            type="button"
            aria-label="Уменьшить PDF" title="Уменьшить PDF"
            disabled={effectiveZoom <= minZoom}
            onClick={() => setZoom(
              Math.max(minZoom, effectiveZoom / 1.25),
            )}
          >
            <Icon name="zoom-out" />
          </button>

          <button
            className="preview-zoom-reset"
            type="button"
            aria-label="По ширине" title="По ширине"
            disabled={zoom === null}
            onClick={() => setZoom(null)}
          >
            <Icon name="fit-width" />
          </button>

          <button
            className="preview-zoom-reset"
            type="button"
            aria-label="Увеличить PDF" title="Увеличить PDF"
            disabled={effectiveZoom >= MAX_ZOOM}
            onClick={() => setZoom(
              Math.min(MAX_ZOOM, effectiveZoom * 1.25),
            )}
          >
            <Icon name="zoom-in" />
          </button>

          <button
            className="preview-zoom-reset"
            type="button"
            aria-label="100%" title="100%"
            disabled={zoom === 1}
            onClick={() => setZoom(1)}
          >
            <Icon name="actual-size" />
          </button>

          <button
            className="preview-zoom-reset"
            type="button"
            aria-label={continuous ? 'Постранично' : 'Непрерывно'}
            title={continuous ? 'Постранично' : 'Непрерывно'}
            aria-pressed={continuous}
            onClick={() => {
              if (!continuous) pendingJump.current = pageNumber
              setContinuous(value => !value)
            }}
          >
            <Icon name={continuous ? 'page-single' : 'pages-continuous'} />
          </button>
        </div>
      </div>

      <div
        ref={surfaceRef}
        className="pdf-viewer-surface"
        role="region"
        aria-label="Область страниц PDF"
        tabIndex={0}
        onScroll={onScroll}
      >
        {layout ? (
          <div
            className="pdf-viewer-continuous"
            style={{
              height: layout.height,
              width: layout.width,
            }}
          >
            {visiblePages.map(number => {
              const slot = layout.slots[number - 1]

              return (
                <div
                  className="pdf-viewer-slot"
                  key={number}
                  data-page-number={number}
                  style={{
                    top: slot.top,
                    height: slot.height,
                  }}
                >
                  <PdfPageCanvas
                    pdf={pdf}
                    pageNumber={number}
                    zoom={zoom}
                    availableWidth={availableWidth}
                    maxPixels={maxPixels}
                    onMeasure={onMeasure}
                    onError={onError}
                  />
                </div>
              )
            })}
          </div>
        ) : (
          <PdfPageCanvas
            key={pageNumber}
            pdf={pdf}
            pageNumber={pageNumber}
            zoom={zoom}
            availableWidth={availableWidth}
            maxPixels={maxPixels}
            onMeasure={onMeasure}
            onError={onError}
          />
        )}
      </div>
    </section>
  )
}
