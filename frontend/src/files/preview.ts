import { apiRequest } from '../api/client'
import { MAX_PREVIEW_BYTES, validatePreviewPng } from './previewPng'

export type PreviewPayload =
  | { type: 'text'; content: string; mimeType: string; truncated?: boolean }
  | { type: 'image'; content: { type: 'Buffer'; data: number[] }; mimeType: string }
  | { type: 'video'; content: { type: 'Buffer'; data: number[] }; mimeType: string }
  | { type: 'unsupported'; content: string; mimeType: string; reason?: 'invalid-text' }

export function getFilePreview(fileId: number, signal?: AbortSignal) {
  return apiRequest<PreviewPayload>({
    method: 'GET',
    url: `/previews/${fileId}`,
    signal,
  })
}

export function previewImageBlob(preview: Extract<PreviewPayload, { type: 'image' | 'video' }>): Blob {
  const bytes = preview.content
  if (preview.mimeType !== 'image/png' || bytes?.type !== 'Buffer' ||
    !Array.isArray(bytes.data) || bytes.data.length > MAX_PREVIEW_BYTES) {
    throw new TypeError('The preview image response is invalid.')
  }
  for (const byte of bytes.data) {
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
      throw new TypeError('The preview image response is invalid.')
    }
  }
  const data = new Uint8Array(bytes.data)
  validatePreviewPng(data)
  return new Blob([data], { type: 'image/png' })
}

export function previewVideoBlob(preview: Extract<PreviewPayload, { type: 'video' }>): Blob {
  return previewImageBlob(preview)
}
