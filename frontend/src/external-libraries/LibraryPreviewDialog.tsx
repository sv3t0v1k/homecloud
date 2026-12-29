import { useEffect, useId, useRef, useState } from 'react'
import { useDialogFocus } from '../accessibility/useDialogFocus'
import { PdfViewer } from '../files/PdfViewer'
import { tokenStorage } from '../auth/tokenStorage'
import { isOfficeCandidate, OFFICE_PREVIEW_LIMIT_TEXT } from '../files/officePreview'
import { LiquidCloseButton } from '../ui/LiquidCloseButton'
import { Icon } from '../ui/Icon'
import { PreviewLayer } from '../ui/PreviewLayer'
import { loadPdfRuntime, PreviewBuildChangedError, PREVIEW_BUILD_CHANGED_MESSAGE } from '../files/loadPdfRuntime'
import type { PdfDocumentHandle } from '../files/pdfRuntime'
import { downloadLibraryFile, fetchLibraryPreview, type LibraryPreview, type LibraryPreviewNode } from './libraryContent'
import './library-preview.css'

const PREVIEW_TIMEOUT_MS = 30_000
const failureText = 'Не удалось открыть файл. Проверьте подключение библиотеки и права доступа или попробуйте скачать оригинал.'

type Props = { libraryId: string; node: LibraryPreviewNode; favoriteVersion?: string; onClose: () => void }
type LoadState = { loading: true } | { error: true } | { content: LibraryPreview }
type PdfDocument = Awaited<PdfDocumentHandle['ready']>

export function LibraryPreviewDialog(props: Props) {
  // Library changes must not flash the preceding file even for one frame.
  return <LibraryPreviewBody key={JSON.stringify([props.libraryId, props.node.id, props.node.name, props.node.bytes, props.favoriteVersion])} {...props} />
}

function LibraryPreviewBody({ libraryId, node: { id, name, bytes }, favoriteVersion, onClose }: Props) {
  const titleId = useId()
  const closeButton = useRef<HTMLButtonElement>(null)
  const dialog = useDialogFocus(onClose, closeButton)
  const downloadRequest = useRef<AbortController | null>(null)
  const [load, setLoad] = useState<LoadState>({ loading: true })
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    const stopOwner = tokenStorage.onOwnerChange(() => { controller.abort(); setLoad({ error: true }); downloadRequest.current?.abort() })
    const timer = setTimeout(() => {
      controller.abort()
      setLoad({ error: true })
    }, isOfficeCandidate(name) ? 58_000 : PREVIEW_TIMEOUT_MS)
    void fetchLibraryPreview(libraryId, { id, name, bytes }, controller.signal, ...(favoriteVersion !== undefined ? [favoriteVersion] : [])).then(
      (content) => { if (!controller.signal.aborted) setLoad({ content }) },
      () => { if (!controller.signal.aborted) setLoad({ error: true }) },
    ).finally(() => clearTimeout(timer))
    return () => {
      clearTimeout(timer)
      stopOwner()
      controller.abort()
      downloadRequest.current?.abort()
    }
  }, [libraryId, id, name, bytes, favoriteVersion])

  async function download() {
    if (downloadRequest.current) return
    const controller = new AbortController()
    downloadRequest.current = controller
    setDownloading(true)
    setDownloadError(false)
    try {
      await downloadLibraryFile(libraryId, id, controller.signal, ...(favoriteVersion !== undefined ? [favoriteVersion] : []))
    } catch {
      if (!controller.signal.aborted) setDownloadError(true)
    } finally {
      if (!controller.signal.aborted) setDownloading(false)
      if (downloadRequest.current === controller) downloadRequest.current = null
    }
  }

  return <PreviewLayer><div className="dialog-overlay preview-overlay">
    <div ref={dialog} className="dialog-surface preview-dialog ql-window library-preview" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
      <header className="ql-titlebar library-preview__header">
        <h2 id={titleId} className="ql-heading" title={name}><span className="ql-filename">{name}</span></h2>
        <div className="library-preview__controls">
          <button className="ql-command liquid-icon-control library-preview__download" type="button" aria-label="Скачать оригинал" title="Скачать оригинал" aria-busy={downloading} disabled={downloading} onClick={() => void download()}><Icon name="download" /></button>
          <LiquidCloseButton className="ql-command ql-close" ref={closeButton} aria-label="Закрыть просмотр" title="Закрыть просмотр" onClick={onClose} />
        </div>
      </header>
      <div className="library-preview__surface">
        {'loading' in load && <p role="status">Загружаем предпросмотр…</p>}
        {'error' in load && <p role="alert">{failureText}{isOfficeCandidate(name) ? ' ' + OFFICE_PREVIEW_LIMIT_TEXT : ''}</p>}
        {'content' in load && <LibraryContent content={load.content} name={name} />}
      </div>
      {(downloadError||downloading)&&<footer className="library-preview__footer">
        {downloadError && <p role="alert">Не удалось начать скачивание. Возможно, файл или права изменились.</p>}
        {downloading&&<p role="status">Готовим файл…</p>}
      </footer>}
    </div>
  </div></PreviewLayer>
}

function LibraryContent({ content, name }: { content: LibraryPreview; name: string }) {
  switch (content.kind) {
    case 'unsupported': return <p>Нет предпросмотра для этого формата или размера файла. Можно скачать оригинал. {content.reason === 'office-limit' ? OFFICE_PREVIEW_LIMIT_TEXT : ''}</p>
    case 'text': return content.value ? <pre tabIndex={0}>{content.value}</pre> : <p>Файл пуст.</p>
    case 'image': return <LibraryImage blob={content.value} name={name} />
    case 'pdf': return <LibraryPdf data={content.value} />
  }
}

function LibraryImage({ blob, name }: { blob: Blob; name: string }) {
  const image = useRef<HTMLImageElement>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const element = image.current
    if (!element || failed) return
    const url = URL.createObjectURL(blob)
    element.src = url
    return () => {
      element.removeAttribute('src')
      URL.revokeObjectURL(url)
    }
  }, [blob, failed])
  return <>
    {failed && <p role="alert">{failureText}</p>}
    <img ref={image} alt={name} hidden={failed} decoding="async" onError={() => setFailed(true)} />
  </>
}

function LibraryPdf({ data }: { data: Uint8Array }) {
  const [document, setDocument] = useState<PdfDocument>()
  const [failure, setFailure] = useState<string>()
  const activeDocument = useRef<PdfDocumentHandle | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    // PDF.js transfers/detaches its buffer; StrictMode may open the effect twice.
    void loadPdfRuntime(controller.signal).then(async ({ createBufferedPdfDocument }) => {
      if (controller.signal.aborted) return
      const handle = createBufferedPdfDocument(data.slice(), controller.signal, () => {
        if (!controller.signal.aborted) setFailure(failureText)
      })
      activeDocument.current = handle
      const ready = await handle.ready
      if (!controller.signal.aborted) setDocument(ready)
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setFailure(error instanceof PreviewBuildChangedError ? PREVIEW_BUILD_CHANGED_MESSAGE : failureText)
    })
    return () => {
      controller.abort()
      activeDocument.current = null
    }
  }, [data])

  if (failure) return <p role="alert">{failure}</p>
  if (!document) return <p role="status">Открываем PDF…</p>
  return <PdfViewer pdf={document} onError={() => { activeDocument.current?.close(); setFailure(failureText) }} />
}
