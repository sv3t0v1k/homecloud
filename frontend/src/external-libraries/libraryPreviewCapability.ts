import { isOfficeCandidate, OFFICE_SOURCE_MAX } from '../files/officePreview'
import { MAX_BUFFERED_PDF_BYTES } from '../files/pdfLimits'

export type LibraryPreviewKind = 'text' | 'png' | 'jpeg' | 'pdf' | 'office'
export type LibraryPreviewMetadata = { name: string; bytes: string | null }

const limits: Record<LibraryPreviewKind, number> = {
  text: 512 * 1024,
  png: 12 * 1024 ** 2,
  jpeg: 12 * 1024 ** 2,
  pdf: MAX_BUFFERED_PDF_BYTES,
  office: OFFICE_SOURCE_MAX,
}

/** External library entries have no sniffed MIME; use the existing bounded
 * downloader/decoder contract both for UI affordances and content fetch. */
export function libraryPreviewKind(file: LibraryPreviewMetadata): LibraryPreviewKind | undefined {
  const dot = file.name.lastIndexOf('.')
  const ext = dot === -1 ? '' : file.name.slice(dot + 1).toLowerCase()
  let kind: LibraryPreviewKind | undefined
  if (isOfficeCandidate(file.name)) kind = 'office'
  else switch (ext) {
    case 'txt': case 'csv': kind = 'text'; break
    case 'png': kind = 'png'; break
    case 'jpg': case 'jpeg': kind = 'jpeg'; break
    case 'pdf': kind = 'pdf'; break
  }
  const size = file.bytes === null ? NaN : Number(file.bytes)
  if (!kind || file.bytes === null || String(size) !== file.bytes || !Number.isSafeInteger(size) ||
    size < 0 || size > limits[kind] || (size === 0 && kind !== 'text')) return undefined
  return kind
}

export function canPreviewLibraryFile(file: LibraryPreviewMetadata): boolean {
  return libraryPreviewKind(file) !== undefined
}
