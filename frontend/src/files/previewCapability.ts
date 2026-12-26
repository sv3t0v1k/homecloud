import { isOfficeCandidate, OFFICE_SOURCE_MAX } from './officePreview'
import { MAX_PDF_BYTES } from './pdfLimits'
import { isViewerImageMime, isViewerMediaMime } from './viewerSession'

export type PreviewMetadata = { name: string; mimeType?: string | null; size?: string | number | null }
const imageMax = 128 * 1024 ** 2 // backend viewer-content.ts; dimensions checked on the actual original
const gifMax = 32 * 1024 ** 2
const mediaAliases = new Set(['audio/x-m4a', 'audio/opus', 'audio/vnd.wave', 'audio/x-wav', 'application/ogg'])

function withinKnownSize(size: PreviewMetadata['size'], max = Number.MAX_SAFE_INTEGER): boolean {
  // Old entries may have absent metadata. The viewer still verifies original bytes.
  if (size === undefined || size === null) return true
  const bytes = Number(size)
  return Number.isSafeInteger(bytes) && bytes > 0 && bytes <= max
}

/** A conservative UI hint using recorded metadata and real supported viewer routes.
 * It is not content admission: the existing server/decoder checks the original again.
 * A binary extension can legitimately have text/plain after the upload's UTF-8 sniff.
 */
export function canPreviewOwnedFile(file: PreviewMetadata): boolean {
  if (isOfficeCandidate(file.name)) return withinKnownSize(file.size, OFFICE_SOURCE_MAX)
  const mime = file.mimeType?.split(';', 1)[0].trim().toLowerCase() ?? ''
  const name = file.name.toLowerCase()
  const unknownMime = !mime || mime === 'application/octet-stream'
  if (mime === 'application/pdf' || (unknownMime && name.endsWith('.pdf'))) return withinKnownSize(file.size, MAX_PDF_BYTES)
  if (Boolean(isViewerImageMime(mime)) || (unknownMime && /\.(?:jpe?g|png|gif|webp)$/.test(name))) {
    return withinKnownSize(file.size, mime === 'image/gif' || (unknownMime && name.endsWith('.gif')) ? gifMax : imageMax)
  }
  if (Boolean(isViewerMediaMime(mime)) || mediaAliases.has(mime) || (unknownMime && /\.(?:mp4|m4v|webm|ogv|mp3|m4a|wav|wave|ogg|oga|opus|flac)$/.test(name))) {
    return withinKnownSize(file.size)
  }
  // Legacy text endpoint accepts literal text and safely truncates big files.
  return mime.startsWith('text/') || ['application/json', 'application/javascript', 'application/xml'].includes(mime)
}
