import type { RefObject } from 'react'

import { Icon } from '../ui/Icon'
import { LiquidCloseButton } from '../ui/LiquidCloseButton'

type TitlebarProps = {
  fileName: string
  typeLabel: string
  kind: 'text' | 'image' | 'file-video' | 'file-audio' | 'file'
  siblings?: {
    id: string; index: number; total: number; open: boolean
    toggle(): void; trigger: RefObject<HTMLButtonElement>
  }
  documentLabel: string
  canExpand: boolean
  expanded: boolean
  onExpand(): void
  canDownload: boolean
  downloadBusy: boolean
  onDownload(): void
  closeRef: RefObject<HTMLButtonElement>
  onClose(): void
}

// The title itself opens the folder shelf. A solo document is just a heading,
// not a dead navigation button. The sibling counter never denotes PDF pages.
export function PreviewTitlebar({
  fileName, typeLabel, kind, siblings, documentLabel, canExpand, expanded, onExpand,
  canDownload, downloadBusy, onDownload, closeRef, onClose,
}: TitlebarProps) {
  const identity = <>
    <Icon className="ql-file-glyph" name={kind} />
    <span className="ql-file-text">
      <span className="ql-filename">{fileName}</span>
      <span className="ql-file-meta">
        <span>{typeLabel}</span>
        {siblings && <><i aria-hidden="true">·</i><span>Файл <span className="preview-counter-numeric" style={{minInlineSize: `calc(${String(siblings.total).length * 2}ch + 1.65em)`}}>{siblings.index} из {siblings.total}</span></span></>}
      </span>
    </span>
    {siblings && <Icon className="ql-caret" name="chevron" />}
  </>
  return <header className="ql-titlebar">
    <h3 id="preview-title" aria-label={`Просмотр: ${fileName}`} className="ql-heading">
      {siblings
        ? <button className="ql-identity" type="button" ref={siblings.trigger}
            title={`${fileName} · ${siblings.open ? 'Скрыть' : 'Показать'} файлы в папке`}
            aria-label={`${siblings.open ? 'Скрыть' : 'Показать'} файлы в папке: ${fileName}, ${siblings.index} из ${siblings.total}`}
            aria-expanded={siblings.open} aria-controls={siblings.open ? siblings.id : undefined} onClick={siblings.toggle}
            onKeyDown={event => {
              if (siblings.open && event.key === 'Escape') {
                event.preventDefault(); event.stopPropagation(); siblings.toggle()
              }
            }}>
            {identity}
          </button>
        : <span className="ql-identity" title={fileName}>{identity}</span>}
    </h3>
    {(canExpand || canDownload) && <div role="group" aria-label={documentLabel} className="ql-file-actions">
      {canExpand && <button className="ql-command liquid-icon-control" type="button" onClick={onExpand}
        aria-pressed={expanded} aria-label={expanded ? 'Свернуть' : 'На весь экран'} title={expanded ? 'Свернуть' : 'На весь экран'}>
        <Icon name={expanded ? 'fullscreen-exit' : 'fullscreen'} />
      </button>}
      {canDownload && <button className="ql-command liquid-icon-control" type="button" disabled={downloadBusy} onClick={onDownload}
        aria-label={downloadBusy ? 'Готовим скачивание…' : 'Скачать оригинал'} title={downloadBusy ? 'Готовим скачивание…' : 'Скачать оригинал'}>
        <Icon name="download" />
      </button>}
    </div>}
    <LiquidCloseButton className="ql-command ql-close" aria-label="Закрыть просмотр" ref={closeRef} onClick={onClose} />
  </header>
}
