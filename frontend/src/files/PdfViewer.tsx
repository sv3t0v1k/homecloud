import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import { PdfReaderControls } from './PdfReaderControls'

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
  automatic: boolean
  availableWidth: number
  availableHeight?: number
  maxPixels: number
  onMeasure(page: number, size: PdfPageSize): void
}

function PdfPageCanvas({
  pdf,
  pageNumber,
  zoom,
  automatic,
  availableWidth,
  availableHeight = Infinity,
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
          zoom ?? Math.min(automatic ? Math.min(1, availableHeight / base.height) : Infinity, availableWidth / base.width),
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
    automatic,
    availableWidth,
    availableHeight,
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
  const [automatic, setAutomatic] = useState(true)
  const [availableWidth, setAvailableWidth] = useState(720)
  const [availableHeight, setAvailableHeight] = useState(Infinity)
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
    ? pdfContinuousLayout(pdf.numPages, sizes, availableWidth, zoom, automatic)
    : null,
  [continuous, pdf.numPages, sizes, availableWidth, zoom, automatic])

  const currentSize = sizes.get(pageNumber)

  const fitScale = currentSize
    ? pdfCanvasGeometry(
        currentSize.width,
        currentSize.height,
        availableWidth / currentSize.width,
        1,
      ).scale
    : 1

  const autoScale = !continuous && currentSize ? availableHeight / currentSize.height : Infinity
  const effectiveZoom = zoom ?? Math.min(automatic ? Math.min(1, autoScale) : Infinity, fitScale)
  const minZoom = Math.min(MIN_ZOOM, fitScale, automatic ? autoScale : Infinity)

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
      if (surface.clientHeight > 0) setAvailableHeight(Math.max(1, surface.clientHeight - 24))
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
                    zoom={zoom} automatic={automatic}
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
            zoom={zoom} automatic={automatic}
            availableWidth={availableWidth}
            availableHeight={availableHeight}
            maxPixels={maxPixels}
            onMeasure={onMeasure}
            onError={onError}
          />
        )}
      </div>
      <PdfReaderControls page={pageNumber} count={pdf.numPages}
        draft={pageInput} setDraft={setPageInput} go={goToPage}
        zoom={zoom} effectiveZoom={effectiveZoom}
        canZoomIn={effectiveZoom < MAX_ZOOM} canZoomOut={effectiveZoom > minZoom}
        zoomIn={() => setZoom(Math.min(MAX_ZOOM, effectiveZoom * 1.25))}
        zoomOut={() => setZoom(Math.max(minZoom, effectiveZoom / 1.25))}
        automatic={automatic && zoom === null} setAutomatic={() => {setAutomatic(true); setZoom(null)}}
        setZoom={value => {setAutomatic(false); setZoom(value)}} continuous={continuous}
        toggleContinuous={() => {
          if (!continuous) pendingJump.current = pageNumber
          setContinuous(value => !value)
        }}
      />
    </section>
  )
}
