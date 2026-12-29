import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type TouchEvent as ReactTouchEvent } from 'react'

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
import { PreviewTitlebar } from './PreviewTitlebar'
import { PreviewLayer } from '../ui/PreviewLayer'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { PdfViewer } from './PdfViewer'
import { loadPdfRuntime, PreviewBuildChangedError, PREVIEW_BUILD_CHANGED_MESSAGE } from './loadPdfRuntime'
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
  privateGrantId,
  privateDownload,
}: {
  file: PreviewFile
  /** Упорядоченный список файлов для листания стрелками (обычно содержимое папки). */
  siblings?: PreviewFile[]
  /** Актуальные метаданные независимо от фильтра и списка листания. */
  latestFiles?: PreviewFile[]
  onClose(): void
  privateGrantId?: string
  privateDownload?(signal:AbortSignal):Promise<void>
}) {
  const [state, setState] = useState<PreviewState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [downloadBusy, setDownloadBusy] = useState(false)
  const [downloadError, setDownloadError] = useState('')
  const downloadRequest = useRef<AbortController | null>(null)
  const [currentId, setCurrentId] = useState(file.id)
  const [zoom, setZoom] = useState<number | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [shelfOpen, setShelfOpen] = useState(false)
  const shelfId = useId()
  const shelfTrigger = useRef<HTMLButtonElement>(null)
  const windowRef = useRef<HTMLDivElement>(null)
  const nativeFullscreen = useRef(false)
  const [compact, setCompact] = useState(() => Boolean(window.matchMedia?.('(max-width: 600px)').matches))
  useEffect(() => {
    const query = window.matchMedia?.('(max-width: 600px)')
    const syncWidth = () => setCompact(Boolean(query?.matches))
    query?.addEventListener?.('change', syncWidth)
    const syncNative = () => {
      if (windowRef.current && document.fullscreenElement === windowRef.current) {
        nativeFullscreen.current = true
        setExpanded(true)
      } else if (nativeFullscreen.current) {
        nativeFullscreen.current = false
        setExpanded(false)
      }
    }
    document.addEventListener('fullscreenchange', syncNative)
    return () => {
      query?.removeEventListener?.('change', syncWidth)
      document.removeEventListener('fullscreenchange', syncNative)
    }
  }, [])

  // On handsets the sheet already fills the layout viewport. Only offer a
  // second expansion when the browser can actually remove its own chrome.
  function toggleDocumentExpanded() {
    const surface = windowRef.current
    if (surface && document.fullscreenElement === surface) {
      void document.exitFullscreen().catch(() => undefined)
    } else if (compact && !expanded && surface?.requestFullscreen && document.fullscreenEnabled) {
      void surface.requestFullscreen().catch(() => undefined)
    } else {
      setExpanded(value => !value)
    }
  }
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
  }, [index, siblings, shelfOpen])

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
      if(privateGrantId!==undefined){if(!privateDownload)throw new Error('Missing scoped download');await privateDownload(controller.signal)}
      else await downloadOriginalFile({ ...current, size: current.size ?? 0 }, controller.signal)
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
      const runtime = await loadPdfRuntime(controller.signal)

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
      if (error instanceof PreviewBuildChangedError) { setState(previewFailure(error)); return }
      if (error instanceof ApiError && [401, 403, 404, 410].includes(error.status ?? 0)) {
        setState(previewFailure(error))
        return
      }
      setState({ status: 'error', action: 'download', message: `Не удалось подготовить документ. ${OFFICE_PREVIEW_LIMIT_TEXT}` })
    }

    async function loadOfficePdf() {
      if (Number(current.size) > OFFICE_SOURCE_MAX) throw new Error('Office size limit')
      const runtime = await loadPdfRuntime(controller.signal)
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

    async function loadPrivatePreview() {
      const session=await openViewerSession(current.id,controller.signal,()=>{
        if(stale())return
        controller.abort()
        setState({status:'error',action:'retry',message:'Сеанс просмотра завершён. Откройте файл повторно.'})
      },privateGrantId)
      if(stale()){void session.close();return}
      if(session.previewKind==='text'){
        const content=await readPrivateText(session,controller.signal)
        if(!stale())setState({status:'ready',preview:{type:'text',mimeType:'text/plain',content,truncated:session.truncated}})
      }else if(session.mimeType==='application/pdf'){
        const runtime=await loadPdfRuntime(controller.signal)
        if(stale()){void session.close();return}
        const handle=runtime.createPdfDocument(session,controller.signal,failPdf)
        const pdf=await handle.ready
        if(stale()){handle.close();return}
        setState({status:'ready',preview:{type:'original-pdf',mimeType:session.mimeType},pdf,onPdfError:failPdf})
      } else if(isViewerImageMime(session.mimeType)){
        setState({status:'ready',preview:{type:'original-image',mimeType:session.mimeType},imageUrl:session.contentUrl,closeOriginal:session.close})
      }else if(viewerMediaKind(session.mimeType)){
        setState({status:'ready',preview:{type:'original-media',mimeType:session.mimeType},media:{session,signal:controller.signal,onError:failMedia}})
      }else{void session.close();throw new ApiError('Unsupported private preview','unknown',415)}
    }
    if(privateGrantId!==undefined){
      void loadPrivatePreview().catch(error=>{if(stale())return;controller.abort();setState(previewFailure(error))})
    } else if (isOfficeCandidate(current.name)) {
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
    privateGrantId,
  ])

  return (
    <PreviewLayer><div
      aria-labelledby="preview-title"
      aria-modal="true"
      className="dialog-overlay preview-overlay"
      ref={dialogRef}
      role="dialog"
      tabIndex={-1}
    >
      <div
        className="dialog-surface preview-dialog ql-window"
        ref={windowRef}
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
        <PreviewTitlebar
          fileName={current.name}
          typeLabel={originalPdf ? (isOfficeCandidate(current.name) ? 'Office · только чтение' : 'PDF') :
            originalImage ? 'Изображение' : originalMedia ? (mediaKind === 'video' ? 'Видео' : 'Аудио') :
            state.status === 'ready' && state.preview.type === 'text' ? 'Текст' : 'Предпросмотр'}
          kind={originalPdf || originalImage || originalMedia ? (originalPdf ? 'text' : originalImage ? 'image' : mediaKind === 'video' ? 'file-video' : 'file-audio') : 'file'}
          siblings={siblings && frames.length > 0 ? { index: index + 1, total: siblings.length, id: shelfId, open: shelfOpen, toggle: () => setShelfOpen(open => !open), trigger: shelfTrigger } : undefined}
          documentLabel={originalPdf ? 'Действия с PDF' : originalMedia ? 'Действия с медиа' : 'Действия с файлом'}
          canExpand={(originalPdf || mediaKind === 'video') && (!compact || expanded || (document.fullscreenEnabled && typeof document.documentElement.requestFullscreen === 'function'))}
          expanded={expanded}
          onExpand={toggleDocumentExpanded}
          canDownload={originalPdf || originalMedia || (state.status === 'ready' && state.preview.type === 'text')}
          downloadBusy={downloadBusy} onDownload={() => void download()}
          closeRef={closeButtonRef} onClose={close}
        />
        {frames.length > 0 && shelfOpen ? (
          <section className="ql-shelf" id={shelfId} aria-label="Листание файлов"
            onKeyDown={event => {
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                setShelfOpen(false)
                shelfTrigger.current?.focus()
              }
            }}>
            <button type="button" className="ql-command" disabled={!canNavigatePrev} onClick={() => navigate(-1)}
              aria-label="Предыдущий файл" title="Предыдущий файл (←)"><Icon name="chevron-left" /></button>
            <div className="ql-shelf-list" aria-label="Лента кадров" ref={filmstripRef} role="group">
              {frames.map((frame, offset) => {
                const frameIndex = filmstripStart + offset
                const isCurrent = frameIndex === index
                const title = isCurrent ? current.name : frame.name
                return <button type="button" key={frame.id} ref={isCurrent ? activeFrameRef : undefined}
                  aria-current={isCurrent ? 'true' : undefined} aria-label={`${frameIndex + 1}. ${title}`}
                  onClick={() => navigate(frameIndex - index)} title={title}>
                  <Icon name={isImageCandidate(frame) ? 'image' : 'file'} />
                  <span>{title}</span>
                </button>
              })}
            </div>
            <button type="button" className="ql-command" disabled={!canNavigateNext} onClick={() => navigate(1)}
              aria-label="Следующий файл" title="Следующий файл (→)"><Icon name="chevron" /></button>
          </section>
        ) : null}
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
            />
          </>
        ) : null}
        {state.status === 'ready' &&
          state.preview.type === 'original-media' &&
          state.media ? (
          <>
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

      </div>
    </div></PreviewLayer>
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
  if (error instanceof PreviewBuildChangedError) return { status: 'error', message: PREVIEW_BUILD_CHANGED_MESSAGE }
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


// A private text view is a bounded literal prefix, never executable markup.
async function readPrivateText(session:ViewerSession,signal:AbortSignal):Promise<string>{
  const max=5*1024*1024
  if(session.size>max)throw new Error('Private text preview limit exceeded')
  const url=new URL(session.contentUrl)
  if(url.origin!==window.location.origin||url.search||url.hash)throw new Error('Invalid text preview URL')
  const response=await fetch(url.href,{signal,credentials:'same-origin',cache:'no-store',redirect:'error'})
  if(!response.ok)throw new ApiError('Private text unavailable','unknown',response.status)
  if(response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='text/plain'||!response.body)throw new Error('Invalid private text type')
  const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true})
  let received=0,content=''
  try{for(;;){const {done,value}=await reader.read();if(done)break;received+=value.byteLength;if(received>max||received>session.size)throw new Error('Private text preview limit exceeded');content+=decoder.decode(value,{stream:true})}if(received!==session.size)throw new Error('Incomplete private text preview');return content+decoder.decode()}finally{await reader.cancel().catch(()=>undefined);reader.releaseLock()}
}
