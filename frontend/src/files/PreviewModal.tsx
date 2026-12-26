import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type TouchEvent as ReactTouchEvent } from 'react'

import { tokenStorage } from '../auth/tokenStorage'
import { ApiError } from '../api/errors'
import { useDialogFocus } from '../accessibility/useDialogFocus'
import type { FileItem } from '../types/files'
import { getFilePreview, type PreviewPayload } from './preview'
import {
  isViewerImageMime,
  openViewerSession,
  viewerMediaKind,
  type ViewerSession,
} from './viewerSession'
import { MediaViewer, MediaViewerError } from './MediaViewer'
import { downloadOriginalFile } from './download'
import { safeOperationError } from './operationErrors'
import { Icon } from '../ui/Icon'
import { LiquidCloseButton } from '../ui/LiquidCloseButton'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { PdfViewer } from './PdfViewer'
import { fetchOfficePdf, isOfficeCandidate, OFFICE_PREVIEW_LIMIT_TEXT, OFFICE_SOURCE_MAX } from './officePreview'

export type PreviewFile = Pick<FileItem, 'id' | 'name'> &
  Partial<Pick<FileItem, 'mimeType' | 'size' | 'updatedAt' | 'previewVersion'>>

type PreviewState =
  | { status: 'loading' }
  | {
      status: 'ready'
      preview: PreviewPayload | {
        type: 'original-image' | 'original-pdf' | 'original-media'
        mimeType: string
      }
      pdf?: PDFDocumentProxy
      onPdfError?: (error: unknown) => void
      imageUrl?: string
      naturalWidth?: number
      naturalHeight?: number
      closeOriginal?: () => Promise<void>
      imageLoaded?: boolean
      media?: {
        session: ViewerSession
        signal: AbortSignal
        onError: (error: MediaViewerError) => void
      }
    }
  | { status: 'error'; message: string; action?: 'retry' | 'download' }

const MIN_ZOOM = 0.2
const MAX_ZOOM = 5
const ZOOM_STEP = 1.25
const FILMSTRIP_SIZE = 7
const SWIPE_THRESHOLD = 48

export function PreviewModal({
  file,
  siblings,
  latestFiles,
  onClose,
}: {
  file: PreviewFile
  /** Упорядоченный список файлов для листания стрелками (обычно содержимое папки). */
  siblings?: PreviewFile[]
  /** Актуальные метаданные независимо от фильтра и списка листания. */
  latestFiles?: PreviewFile[]
  onClose(): void
}) {
  const [state, setState] = useState<PreviewState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [downloadBusy, setDownloadBusy] = useState(false)
  const [downloadError, setDownloadError] = useState('')
  const downloadRequest = useRef<AbortController | null>(null)
  const [currentId, setCurrentId] = useState(file.id)
  const [zoom, setZoom] = useState<number | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [viewport, setViewport] = useState({ width: 0, height: 0 })
  const panRef = useRef<{
    pointerId: number
    x: number
    y: number
    left: number
    top: number
  } | null>(null)
  const swipeRef = useRef<{ id: number; x: number; y: number } | null>(null)
  const filmstripRef = useRef<HTMLDivElement>(null)
  const activeFrameRef = useRef<HTMLButtonElement>(null)
  const previewRequest = useRef<AbortController | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const zoomSurfaceRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setCurrentId(file.id)
  }, [file.id])

  const siblingMatch = siblings?.find((item) => item.id === currentId)
  const latestMatch = latestFiles?.find((item) => item.id === currentId)
  const current: PreviewFile = latestMatch ?? siblingMatch ??
    (currentId === file.id ? file : { ...file, id: currentId })
  const index = siblings ? siblings.findIndex((item) => item.id === currentId) : -1
  const canNavigatePrev = index > 0
  const canNavigateNext = siblings !== undefined && index >= 0 && index < siblings.length - 1

  const filmstripStart = siblings && index >= 0
    ? Math.max(0, Math.min(index - Math.floor(FILMSTRIP_SIZE / 2), siblings.length - FILMSTRIP_SIZE))
    : 0
  const frames = siblings && siblings.length > 1 && index >= 0
    ? siblings.slice(filmstripStart, filmstripStart + FILMSTRIP_SIZE)
    : []

  useLayoutEffect(() => {
    const rail = filmstripRef.current
    const activeFrame = activeFrameRef.current
    if (!rail || !activeFrame) return

    // Scroll the strip only; do not scroll the dialog or the underlying folder.
    const frame = activeFrame.getBoundingClientRect()
    const bounds = rail.getBoundingClientRect()
    const inset = 4
    if (frame.left < bounds.left + inset) rail.scrollLeft += frame.left - bounds.left - inset
    else if (frame.right > bounds.right - inset) rail.scrollLeft += frame.right - bounds.right + inset
  }, [index, siblings])

  const waitingForImage =
    state.status === 'ready' &&
    state.preview.type === 'original-image' &&
    Boolean(state.imageUrl) &&
    !state.imageLoaded
  const closingAnimation = useRef<Animation | null>(null)
  const dialogRef = useDialogFocus(close, closeButtonRef)

  useEffect(() => {
    return () => {
      const animation = closingAnimation.current
      closingAnimation.current = null
      animation?.cancel()
    }
  }, [currentId])

  function close() {
    downloadRequest.current?.abort()
    if (closingAnimation.current) return
    previewRequest.current?.abort()

    if (state.status === 'ready' &&
        (state.preview.type === 'original-pdf' ||
         state.preview.type === 'original-media')) {
      setState({ status: 'loading' })
    }

    const overlay = dialogRef.current

    if (
      !overlay ||
      typeof overlay.animate !== 'function' ||
      window.matchMedia?.(
        '(prefers-reduced-motion: reduce)',
      ).matches
    ) {
      onClose()
      return
    }

    try {
      // Fade the entire preview, including its backdrop.
      const animation = overlay.animate(
        [{ opacity: 1 }, { opacity: 0 }],
        {
          duration: 450,
          easing: 'cubic-bezier(.4,0,.3,1)',
          fill: 'both',
        },
      )

      closingAnimation.current = animation

      const finish = () => {
        if (closingAnimation.current !== animation) return
        onClose()
      }

      void animation.finished.then(finish, finish)
    } catch {
      onClose()
    }
  }

  function navigate(step: number) {
    if (closingAnimation.current || !siblings || index < 0 || step === 0) return
    const target = siblings[index + step]
    if (target) {
      downloadRequest.current?.abort()
      setCurrentId(target.id)
    }
  }

  async function download() {
    if (downloadRequest.current) return
    const controller = new AbortController()
    downloadRequest.current = controller
    setDownloadBusy(true)
    setDownloadError('')
    try {
      await downloadOriginalFile({ ...current, size: current.size ?? 0 }, controller.signal)
    } catch (error) {
      if (!controller.signal.aborted) setDownloadError(safeOperationError(error, 'Не удалось скачать оригинал. Попробуйте ещё раз.'))
    } finally {
      if (!controller.signal.aborted) {
        setDownloadBusy(false)
        downloadRequest.current = null
      }
    }
  }

  const originalImage = state.status === 'ready' &&
    state.preview.type === 'original-image'

  const originalPdf = state.status === 'ready' &&
    state.preview.type === 'original-pdf'

  const originalMedia = state.status === 'ready' &&
    state.preview.type === 'original-media'

  const mediaKind = originalMedia && state.status === 'ready'
    ? viewerMediaKind(state.preview.mimeType)
    : null

  const dimensions = originalImage && state.status === 'ready'
    ? { width: state.naturalWidth ?? 0, height: state.naturalHeight ?? 0 }
    : { width: 0, height: 0 }

  const fitScale = dimensions.width > 0 && dimensions.height > 0 &&
    viewport.width > 0 && viewport.height > 0
    ? Math.min(
        1,
        viewport.width / dimensions.width,
        viewport.height / dimensions.height,
      )
    : 1

  const minZoom = Math.min(MIN_ZOOM, fitScale)
  const effectiveZoom = zoom ?? fitScale
  const imageWidth = dimensions.width > 0 &&
    (zoom !== null || viewport.width > 0)
    ? Math.max(1, Math.round(dimensions.width * effectiveZoom))
    : undefined

  const adjustZoom = useCallback((direction: 1 | -1) => {
    setZoom(current => {
      const base = current ?? fitScale
      const next = direction > 0 ? base * ZOOM_STEP : base / ZOOM_STEP
      return Math.min(MAX_ZOOM, Math.max(minZoom, next))
    })
  }, [fitScale, minZoom])

  function startPan(event: ReactPointerEvent<HTMLDivElement>) {
    const surface = event.currentTarget

    // Touch devices keep native scrolling and touch gestures.
    if (event.pointerType === 'touch' || event.button !== 0 ||
        panRef.current ||
        (surface.scrollWidth <= surface.clientWidth &&
         surface.scrollHeight <= surface.clientHeight)) return

    event.preventDefault()
    surface.focus({ preventScroll: true })
    surface.setPointerCapture?.(event.pointerId)

    panRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: surface.scrollLeft,
      top: surface.scrollTop,
    }

    surface.dataset.dragging = 'true'
  }

  function movePan(event: ReactPointerEvent<HTMLDivElement>) {
    const pan = panRef.current
    if (!pan || pan.pointerId !== event.pointerId) return

    event.currentTarget.scrollLeft = pan.left - (event.clientX - pan.x)
    event.currentTarget.scrollTop = pan.top - (event.clientY - pan.y)
  }

  function endPan(event: ReactPointerEvent<HTMLDivElement>) {
    if (panRef.current?.pointerId !== event.pointerId) return
    panRef.current = null
    delete event.currentTarget.dataset.dragging
  }

  const showZoomToolbar =
    state.status === 'ready' &&
    state.preview.type === 'original-image' &&
    Boolean(state.imageUrl) &&
    Boolean(state.imageLoaded)

  const cinemaExpanded = expanded && (originalImage ||
    (state.status === 'loading' && isImageCandidate(current)))
  const swipeEnabled = showZoomToolbar && zoom === null && (canNavigatePrev || canNavigateNext)

  function allowsSwipe(surface: HTMLDivElement) {
    return swipeEnabled && (window.visualViewport?.scale ?? 1) === 1 && imageFits(surface)
  }

  function startSwipe(event: ReactTouchEvent<HTMLDivElement>) {
    const touch = event.touches[0]
    swipeRef.current = event.touches.length === 1 && allowsSwipe(event.currentTarget)
      ? { id: touch.identifier, x: touch.clientX, y: touch.clientY }
      : null
  }

  function finishSwipe(event: ReactTouchEvent<HTMLDivElement>) {
    const start = swipeRef.current
    swipeRef.current = null
    if (!start || event.touches.length !== 0 || !allowsSwipe(event.currentTarget)) return
    const touch = Array.from(event.changedTouches).find(({ identifier }) => identifier === start.id)
    if (!touch) return
    const dx = touch.clientX - start.x
    const dy = touch.clientY - start.y
    if (Math.abs(dx) >= SWIPE_THRESHOLD && Math.abs(dx) >= Math.abs(dy) * 1.5) {
      navigate(dx < 0 ? 1 : -1)
    }
  }

  // Листание стрелками ловим на документе: после навигации кнопка может стать
  // disabled и потерять фокус, поэтому keydown на оверлее не сработает.
  useEffect(() => {
    if (!siblings || siblings.length < 2) return
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return

      // Native media controls own their keyboard navigation.
      if (event.composedPath().some(target =>
        target instanceof HTMLMediaElement ||
        (target instanceof Element &&
          Boolean(target.closest('.media-viewer')))
      )) return

      if (event.key === 'ArrowLeft' && canNavigatePrev) {
        event.preventDefault()
        navigate(-1)
      } else if (event.key === 'ArrowRight' && canNavigateNext) {
        event.preventDefault()
        navigate(1)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siblings, index, canNavigatePrev, canNavigateNext])

  useLayoutEffect(() => {
    if (!showZoomToolbar) return

    const surface = zoomSurfaceRef.current
    if (!surface) return

    const measure = () => {
      const width = surface.clientWidth
      const height = surface.clientHeight

      setViewport(current =>
        current.width === width && current.height === height
          ? current
          : { width, height },
      )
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
  }, [showZoomToolbar, currentId, expanded])

  // Ctrl+колесо масштабирует изображение, обычная прокрутка скроллит область.
  useEffect(() => {
    if (!showZoomToolbar) return
    const surface = zoomSurfaceRef.current
    if (!surface) return
    function onWheel(event: WheelEvent) {
      if (!event.ctrlKey) return
      event.preventDefault()
      adjustZoom(event.deltaY < 0 ? 1 : -1)
    }
    surface.addEventListener('wheel', onWheel, { passive: false })
    return () => surface.removeEventListener('wheel', onWheel)
  }, [showZoomToolbar, adjustZoom])

  // При смене поколения прежний просмотр отменяется до отрисовки.
  // Cleanup завершает запросы и отзывает разрешение просмотра.
  useLayoutEffect(() => {
    const controller = new AbortController()
    previewRequest.current = controller
    const ownerGeneration = tokenStorage.getOwnerGeneration()
    const stopForOwnerChange = tokenStorage.onOwnerChange(() => {
      controller.abort()
      downloadRequest.current?.abort()
      setState({ status: 'error', message: 'Сеанс завершён. Войдите снова.' })
    })
    const stale = () => controller.signal.aborted ||
      ownerGeneration !== tokenStorage.getOwnerGeneration()
    setState({ status: 'loading' })
    setDownloadBusy(false)
    setDownloadError('')
    setZoom(null)
    setViewport({ width: 0, height: 0 })
    panRef.current = null
    swipeRef.current = null

    const fail = (error: unknown) => {
      if (!stale()) setState(previewFailure(error))
    }

    async function loadOriginalImage() {
      const session = await openViewerSession(
        current.id,
        controller.signal,
        () => {
          if (!stale()) {
            setState({
              status: 'error',
              action: 'retry',
              message: 'Сеанс просмотра завершён. Откройте файл повторно.',
            })
          }
        },
      )

      if (stale()) {
        void session.close()
        return
      }

      if (!isViewerImageMime(session.mimeType)) {
        void session.close()
        throw new ApiError('Unsupported image format', 'unknown', 415)
      }

      setState({
        status: 'ready',
        preview: { type: 'original-image', mimeType: session.mimeType },
        imageUrl: session.contentUrl,
        closeOriginal: session.close,
      })
    }

    function failPdf(error: unknown) {
      if (stale()) return

      controller.abort()
      setState(pdfFailure(error))
    }

    async function loadOriginalPdf() {
      // PDF.js is not part of the initial application bundle.
      const runtime = await import('./pdfRuntime')

      if (stale()) return

      const session = await openViewerSession(
        current.id,
        controller.signal,
        () => {
          if (stale()) return

          controller.abort()

          setState({
            status: 'error',
            action: 'retry',
            message: 'Сеанс просмотра завершён. Откройте файл повторно.',
          })
        },
      )

      if (stale()) {
        void session.close()
        return
      }

      if (session.mimeType !== 'application/pdf') {
        void session.close()
        throw new ApiError('Unsupported PDF format', 'unknown', 415)
      }

      const handle = runtime.createPdfDocument(
        session,
        controller.signal,
        failPdf,
      )

      const pdf = await handle.ready

      if (stale()) {
        handle.close()
        return
      }

      setState({
        status: 'ready',
        preview: {
          type: 'original-pdf',
          mimeType: session.mimeType,
        },
        pdf,
        onPdfError: failPdf,
      })
    }

    function failOffice(error: unknown) {
      if (stale()) return
      controller.abort()
      if (error instanceof ApiError && [401, 403, 404, 410].includes(error.status ?? 0)) {
        setState(previewFailure(error))
        return
      }
      setState({ status: 'error', action: 'download', message: `Не удалось подготовить документ. ${OFFICE_PREVIEW_LIMIT_TEXT}` })
    }

    async function loadOfficePdf() {
      if (Number(current.size) > OFFICE_SOURCE_MAX) throw new Error('Office size limit')
      const runtime = await import('./pdfRuntime')
      if (stale()) return
      const data = await fetchOfficePdf(`/previews/${current.id}/office`, controller.signal)
      if (stale()) return
      const handle = runtime.createBufferedPdfDocument(data, controller.signal, failOffice)
      const pdf = await handle.ready
      if (stale()) { handle.close(); return }
      setState({ status: 'ready', preview: { type: 'original-pdf', mimeType: 'application/pdf' }, pdf, onPdfError: failOffice })
    }

    function failMedia(error: unknown) {
      if (stale()) return

      controller.abort()

      if (error instanceof MediaViewerError) {
        const unsupported = error.reason === 'decode' ||
          error.reason === 'unsupported'

        setState({
          status: 'error',
          action: unsupported ? 'download' : 'retry',
          message: unsupported
            ? 'Не удалось воспроизвести медиафайл. Возможно, браузер не поддерживает его кодек.'
            : 'Не удалось воспроизвести медиафайл. Попробуйте ещё раз.',
        })

        return
      }

      setState(previewFailure(error))
    }

    async function loadOriginalMedia() {
      const session = await openViewerSession(
        current.id,
        controller.signal,
        () => {
          if (stale()) return

          controller.abort()

          setState({
            status: 'error',
            action: 'retry',
            message: 'Сеанс просмотра завершён. Откройте файл повторно.',
          })
        },
      )

      if (stale()) {
        void session.close()
        return
      }

      // Only the MIME of the authorized original selects a renderer.
      if (!viewerMediaKind(session.mimeType)) {
        void session.close()
        throw new ApiError('Unsupported media format', 'unknown', 415)
      }

      setState({
        status: 'ready',
        preview: {
          type: 'original-media',
          mimeType: session.mimeType,
        },
        media: {
          session,
          signal: controller.signal,
          onError: failMedia,
        },
      })
    }

    if (isOfficeCandidate(current.name)) {
      void loadOfficePdf().catch(failOffice)
    } else if (isPdfCandidate(current)) {
      void loadOriginalPdf().catch(failPdf)
    } else if (isImageCandidate(current)) {
      void loadOriginalImage().catch(fail)
    } else if (isMediaCandidate(current)) {
      void loadOriginalMedia().catch(failMedia)
    } else {
      getFilePreview(current.id, controller.signal)
        .then(async preview => {
          if (stale()) return

          // Legacy preview DTOs are routing hints only.
          if (preview.type === 'image') {
            await loadOriginalImage()
            return
          }

          if (preview.type === 'video') {
            await loadOriginalMedia()
            return
          }

          setState({ status: 'ready', preview })
        })
        .catch(fail)
    }

    return () => {
      stopForOwnerChange()
      controller.abort()
      if (previewRequest.current === controller) previewRequest.current = null
      downloadRequest.current?.abort()
      downloadRequest.current = null
    }
    // Зависимости — примитивные поля current: сам объект собирается заново каждый рендер.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    current.id,
    current.mimeType,
    current.name,
    current.size,
    current.previewVersion,
    current.updatedAt,
    attempt,
  ])

  return (
    <div
      aria-labelledby="preview-title"
      aria-modal="true"
      className="dialog-overlay preview-overlay"
      ref={dialogRef}
      role="dialog"
      tabIndex={-1}
    >
      <div
        className="dialog-surface preview-dialog"
        data-original-image={originalImage ? 'true' : undefined}
        data-original-pdf={originalPdf ? 'true' : undefined}
        data-original-media={originalMedia ? 'true' : undefined}
        data-cinema-expanded={cinemaExpanded ? 'true' : undefined}
        data-viewer-expanded={cinemaExpanded || (originalPdf || mediaKind === 'video') && expanded ? 'true' : undefined}
        data-preview-image={
          current.mimeType?.startsWith('image/') ||
          current.mimeType?.startsWith('video/') ||
          (state.status === 'ready' &&
            (state.preview.type === 'original-image' ||
              state.preview.type === 'original-media'))
            ? 'true'
            : undefined
        }
      >
        <div className="dialog-header">
          <div className="preview-heading">
            <h3 className="preview-title" id="preview-title" title={current.name}>Просмотр: {current.name}</h3>
            {originalPdf && isOfficeCandidate(current.name) ? <span className="preview-counter">Office · только чтение</span> : null}
            {siblings && siblings.length > 1 && index >= 0 ? (
              <span className="preview-counter">{index + 1} из {siblings.length}</span>
            ) : null}
          </div>
          {siblings && siblings.length > 1 ? (
            <div className="preview-nav" role="group" aria-label="Листание файлов">
              <button
                aria-label="Предыдущий файл"
                className="icon-button"
                disabled={!canNavigatePrev}
                onClick={() => navigate(-1)}
                title="Предыдущий файл (←)"
                type="button"
              >
                <Icon name="chevron-left" />
              </button>
              <button
                aria-label="Следующий файл"
                className="icon-button"
                disabled={!canNavigateNext}
                onClick={() => navigate(1)}
                title="Следующий файл (→)"
                type="button"
              >
                <Icon name="chevron" />
              </button>
            </div>
          ) : null}
          <LiquidCloseButton
            aria-label="Закрыть просмотр"
            onClick={close}
            ref={closeButtonRef}
            title="Закрыть просмотр"
          />
        </div>
        <div className="dialog-body preview-content" data-recovery={state.status === 'error' || (state.status === 'ready' && state.preview.type === 'unsupported') ? 'true' : undefined}>
        {state.status === 'loading' || waitingForImage ? (
          <div className="preview-loader" role="status">
            <span className="preview-loader-orbit" aria-hidden="true">
              <Icon name="cloud" width={32} height={32} />
            </span>
            <p className="preview-loader-label">
              Загружаем предпросмотр…
            </p>
          </div>
        ) : null}
        {state.status === 'error' ? <p className="alert alert--danger" role="alert">{state.message}</p> : null}
        {state.status === 'error' && state.action === 'retry' ? <button className="button button--primary" type="button" onClick={() => { closeButtonRef.current?.focus(); setAttempt((value) => value + 1) }}>Повторить просмотр</button> : null}
        {showZoomToolbar ? (
          <div className="preview-zoom-toolbar preview-control-group" role="group" aria-label="Масштаб изображения">
            <button
              aria-label="Уменьшить"
              className="icon-button"
              disabled={effectiveZoom <= minZoom}
              onClick={() => adjustZoom(-1)}
              type="button"
            >
              <Icon name="zoom-out" />
            </button>
            <button
              className="preview-zoom-reset"
              disabled={zoom === null}
              onClick={() => setZoom(null)}
              title="Вписать в окно"
              type="button"
            >
              {zoom === null ? 'По размеру' : `${Math.round(zoom * 100)}%`}
            </button>
            <button
              aria-label="Увеличить"
              className="icon-button"
              disabled={effectiveZoom >= MAX_ZOOM}
              onClick={() => adjustZoom(1)}
              type="button"
            >
              <Icon name="zoom-in" />
            </button>
            <button
              className="preview-zoom-reset"
              aria-label="Исходный размер 1:1"
              disabled={zoom === 1}
              onClick={() => setZoom(1)}
              title="Один пиксель изображения на один CSS-пиксель"
              type="button"
            >
              1:1
            </button>
            <button
              className="preview-zoom-reset"
              aria-pressed={expanded}
              onClick={() => setExpanded(current => !current)}
              type="button"
            >
              {expanded ? 'Свернуть' : 'На весь экран'}
            </button>
            <span className="preview-image-dimensions">
              {dimensions.width > 0 && dimensions.height > 0
                ? `${dimensions.width} × ${dimensions.height}`
                : ''}
            </span>
          </div>
        ) : null}
        {state.status === 'ready' && state.preview.type === 'text' ? (
          <div className="preview-text-document">
            {state.preview.truncated ? (
              <p role="status">Показано начало файла (до 5 МиБ). Полный текст доступен в оригинале.</p>
            ) : null}
            {state.preview.content === '' && !state.preview.truncated
              ? <p className="empty-state" role="status">Файл не содержит текста.</p>
              : <pre className="preview-text mono">{state.preview.content}</pre>}
            <button className="button button--primary" type="button" disabled={downloadBusy} onClick={() => void download()}>
              {downloadBusy ? 'Готовим скачивание…' : 'Скачать оригинал'}
            </button>
          </div>
        ) : null}
        {state.status === 'ready' && state.preview.type === 'original-image' && state.imageUrl ? (
          <div
            className="preview-zoom-surface"
            ref={zoomSurfaceRef}
            data-zoomed={zoom !== null ? 'true' : undefined}
            data-swipe-enabled={swipeEnabled ? 'true' : undefined}
            onTouchStart={startSwipe}
            onTouchEnd={finishSwipe}
            onTouchCancel={() => { swipeRef.current = null }}
            role="region"
            aria-label="Область просмотра изображения"
            tabIndex={showZoomToolbar ? 0 : -1}
            onPointerDown={startPan}
            onPointerMove={movePan}
            onPointerUp={endPan}
            onPointerCancel={endPan}
            onLostPointerCapture={endPan}
            onPointerLeave={event => {
              if (!event.currentTarget.hasPointerCapture?.(event.pointerId)) endPan(event)
            }}
            onKeyDown={event => {
              const surface = event.currentTarget
              const horizontal = surface.scrollWidth > surface.clientWidth
              const vertical = surface.scrollHeight > surface.clientHeight

              if (horizontal && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
                event.preventDefault()
                surface.scrollLeft += event.key === 'ArrowLeft' ? -80 : 80
              } else if (vertical && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
                event.preventDefault()
                surface.scrollTop += event.key === 'ArrowUp' ? -80 : 80
              }
            }}
          >
          <div className="preview-image-stage">
          <img
            alt={`Предпросмотр: ${current.name}`}
            key={state.imageUrl}
            className="preview-image"
            src={state.imageUrl}
            referrerPolicy="no-referrer"
            draggable={false}
            style={imageWidth !== undefined
              ? { width: imageWidth, maxWidth: 'none', maxHeight: 'none' }
              : undefined}
            data-image-pending={waitingForImage ? 'true' : undefined}
            onLoad={(event) => {
              const width = event.currentTarget.naturalWidth || undefined
              const height = event.currentTarget.naturalHeight || undefined
              setState(current =>
                current.status === 'ready' &&
                current.imageUrl === state.imageUrl
                  ? { ...current, imageLoaded: true, naturalWidth: width, naturalHeight: height }
                  : current,
              )
            }}
            onError={() => {
              void state.closeOriginal?.()
              setState(current =>
                current.status === 'ready' &&
                current.imageUrl === state.imageUrl
                  ? {
                      status: 'error',
                      action: 'download',
                      message: 'Не удалось отобразить изображение.',
                    }
                  : current,
              )
            }}
          />
          </div>
          </div>
        ) : null}
        {state.status === 'ready' &&
          state.preview.type === 'original-pdf' &&
          state.pdf && state.onPdfError ? (
          <>
            <PdfViewer
              pdf={state.pdf}
              onError={state.onPdfError}
              toolbarActions={(
                <div className="preview-control-group pdf-viewer-actions" role="group" aria-label="Действия с PDF">
                  <button
                    className="preview-zoom-reset"
                    aria-pressed={expanded}
                    onClick={() => setExpanded(value => !value)}
                    type="button"
                  >
                    {expanded ? 'Свернуть' : 'На весь экран'}
                  </button>

                  <button
                    className="preview-zoom-reset"
                    disabled={downloadBusy}
                    onClick={() => void download()}
                    type="button"
                  >
                    {downloadBusy ? 'Готовим скачивание…' : 'Скачать оригинал'}
                  </button>
                </div>
              )}
            />
          </>
        ) : null}
        {state.status === 'ready' &&
          state.preview.type === 'original-media' &&
          state.media ? (
          <>
            <div className="preview-control-group media-viewer-actions" role="group" aria-label="Действия с медиа">
              {mediaKind === 'video' ? (
                <button
                  className="preview-zoom-reset"
                  aria-pressed={expanded}
                  onClick={() => setExpanded(value => !value)}
                  type="button"
                >
                  {expanded ? 'Свернуть' : 'На весь экран'}
                </button>
              ) : null}
              <button
                className="preview-zoom-reset"
                disabled={downloadBusy}
                onClick={() => void download()}
                type="button"
              >
                {downloadBusy ? 'Готовим скачивание…' : 'Скачать оригинал'}
              </button>
            </div>

            <MediaViewer
              session={state.media.session}
              signal={state.media.signal}
              onError={state.media.onError}
            />
          </>
        ) : null}
        {state.status === 'ready' && state.preview.type === 'unsupported' ? (
          <p className="empty-state preview-unsupported" role="status">
            {state.preview.reason === 'invalid-text'
              ? 'Для текстового предпросмотра нужен файл в кодировке UTF-8.'
              : 'Предпросмотр недоступен для этого типа файлов.'}
          </p>
        ) : null}
        {(state.status === 'ready' && state.preview.type === 'unsupported') ||
          (state.status === 'error' && state.action === 'download') ? (
          <button className="button button--primary" type="button" disabled={downloadBusy} onClick={() => void download()}>
            {downloadBusy ? 'Готовим скачивание…' : 'Скачать оригинал'}
          </button>
        ) : null}
        {downloadError ? <p className="alert alert--danger" role="alert">{downloadError}</p> : null}
        </div>
        {frames.length > 0 ? (
          <div className="preview-filmstrip" aria-label="Лента кадров" ref={filmstripRef} role="group">
            {frames.map((frame, offset) => {
              const frameIndex = filmstripStart + offset
              const isCurrent = frameIndex === index
              const title = isCurrent ? current.name : frame.name
              return (
                <button
                  aria-current={isCurrent ? 'true' : undefined}
                  aria-label={`${frameIndex + 1}. ${title}`}
                  className="preview-filmstrip-frame"
                  key={frame.id}
                  ref={isCurrent ? activeFrameRef : undefined}
                  onClick={() => navigate(frameIndex - index)}
                  title={title}
                  type="button"
                >
                  <span className="preview-filmstrip-mark" aria-hidden="true">
                    <Icon name={isImageCandidate(frame) ? 'image' : 'file'} width={15} height={15} />
                    {String(frameIndex + 1).padStart(2, '0')}
                  </span>
                  <span className="preview-filmstrip-name">{title}</span>
                </button>
              )
            })}
          </div>
        ) : null}
      </div>
    </div>
  )
}

function imageFits(surface: HTMLDivElement): boolean {
  return surface.scrollWidth <= surface.clientWidth && surface.scrollHeight <= surface.clientHeight
}

function isImageCandidate(file: PreviewFile): boolean {
  const mime = file.mimeType?.toLowerCase()
  if (mime?.startsWith('image/')) return true
  return (!mime || mime === 'application/octet-stream') &&
    /\.(?:jpe?g|png|gif|webp)$/i.test(file.name)
}

function isPdfCandidate(file: PreviewFile): boolean {
  const mime = file.mimeType?.toLowerCase()

  return mime === 'application/pdf' ||
    ((!mime || mime === 'application/octet-stream') &&
      file.name.toLowerCase().endsWith('.pdf'))
}

function isMediaCandidate(file: PreviewFile): boolean {
  const mime = file.mimeType?.toLowerCase()

  if (
    mime?.startsWith('video/') ||
    mime?.startsWith('audio/') ||
    mime === 'application/ogg'
  ) return true

  return (!mime || mime === 'application/octet-stream') &&
    /\.(?:mp4|m4v|webm|ogv|mp3|m4a|wav|wave|ogg|oga|opus|flac)$/i.test(file.name)
}

function pdfFailure(error: unknown): PreviewState {
  if (error instanceof Error) {
    if (error.name === 'PdfViewerLimitError') {
      return {
        status: 'error',
        action: 'download',
        message: 'Файл слишком большой для предпросмотра.',
      }
    }

    if (error.name === 'PasswordException') {
      return {
        status: 'error',
        action: 'download',
        message: 'PDF защищён паролем. Скачайте оригинал для открытия.',
      }
    }

    if (error.name === 'InvalidPDFException') {
      return {
        status: 'error',
        action: 'download',
        message: 'Не удалось прочитать PDF. Скачайте оригинал.',
      }
    }
  }

  return previewFailure(error)
}

function previewFailure(error: unknown): PreviewState {
  const status = error instanceof ApiError ? error.status : undefined
  const unavailable = status === 401 || status === 403 || status === 404 || status === 410
  return { status: 'error', message: previewErrorMessage(error), action: unavailable ? undefined : status === 400 || status === 413 || status === 415 ? 'download' : 'retry' }
}

function previewErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Не удалось загрузить предпросмотр. Попробуйте ещё раз.'
  const message = error.message.toLowerCase()
  if (error.kind === 'network') return 'Не удалось загрузить предпросмотр: сервер недоступен.'
  if (error.kind === 'authentication') return 'Сеанс завершён. Войдите снова.'
  if (error.kind === 'authorization') return 'У вас нет разрешения на просмотр этого файла.'
  if (error.status === 404) return 'Этот файл больше недоступен.'
  if (error.status === 413) return 'Файл слишком большой для предпросмотра.'
  if (error.status === 415) return 'Предпросмотр этого файла недоступен.'
  if (error.status === 400 && (message.includes('maximum preview size') || message.includes('exceeds'))) {
    return 'Файл слишком большой для предпросмотра.'
  }
  if (error.status === 400) return 'Предпросмотр этого файла недоступен.'
  if (error.kind === 'server') return 'Сервер не смог подготовить предпросмотр. Попробуйте ещё раз.'
  return 'Не удалось загрузить предпросмотр. Попробуйте ещё раз.'
}
