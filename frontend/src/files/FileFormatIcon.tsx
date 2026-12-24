import type { ComponentProps } from 'react'
import { Icon } from '../ui/Icon'
import { classifyFileFormat, type FileFormat } from './fileFormat'
import './FileFormatIcon.css'

const glyphs: Record<FileFormat, ComponentProps<typeof Icon>['name']> = {
  folder: 'folder',
  document: 'text',
  pdf: 'file-pdf',
  spreadsheet: 'file-spreadsheet',
  presentation: 'file-presentation',
  archive: 'file-archive',
  audio: 'file-audio',
  video: 'file-video',
  image: 'image',
  code: 'file-code',
  cad: 'file-cad',
  file: 'file',
}

export function FileFormatGlyph({ kind, size = 20 }: { kind: FileFormat; size?: number }) {
  return <Icon name={glyphs[kind]} width={size} height={size} />
}

export function FileFormatIcon({ name, mimeType, isFolder = false, className, size }: {
  name: string
  mimeType?: string | null
  isFolder?: boolean
  className?: string
  size?: number
}) {
  const kind = classifyFileFormat(name, mimeType, isFolder)
  return (
    <span className={`file-format-icon ${className ?? `file-icon file-icon-${kind}`}`} data-file-kind={kind} aria-hidden="true">
      <FileFormatGlyph kind={kind} size={size} />
    </span>
  )
}
