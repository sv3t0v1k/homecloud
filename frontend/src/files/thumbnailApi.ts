import { isAxiosError } from 'axios'
import { apiClient } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'

import { validatePreviewPngBlob } from './previewPng'
import { captureVideoThumbnail } from './videoThumbnail'

async function requiresNativeFrame(error: unknown): Promise<boolean> {
  if (!isAxiosError(error) || error.response?.status !== 400) return false
  const data = error.response.data
  if (!(data instanceof Blob) || data.size > 4096 || !/^application\/json(?:;|$)/i.test(data.type)) return false
  try {
    const text = typeof data.text === 'function' ? await data.text() : await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = reject
      reader.readAsText(data)
    })
    return JSON.parse(text)?.code === 'VIDEO_THUMBNAIL_RANGE_REQUIRED'
  } catch { return false }
}

export async function fetchFileThumbnail(
  fileId: number,
  signal?: AbortSignal,
  isVisible: () => boolean = () => true,
): Promise<Blob> {
  if (!Number.isSafeInteger(fileId) || fileId <= 0) {
    throw new RangeError('Invalid thumbnail file ID')
  }

  const ownerGeneration = tokenStorage.getOwnerGeneration()

  let blob: Blob
  try {
    const response = await apiClient.get<Blob>(`/previews/${fileId}/thumbnail`, {
      responseType: 'blob', signal, ownerGenerationUsed: ownerGeneration,
    })
    blob = response.data
  } catch (error) {
    if (!await requiresNativeFrame(error) || !isVisible() || signal?.aborted ||
        ownerGeneration !== tokenStorage.getOwnerGeneration()) throw error
    blob = await captureVideoThumbnail(fileId, signal, isVisible)
  }

  if (
    signal?.aborted ||
    ownerGeneration !== tokenStorage.getOwnerGeneration()
  ) {
    throw new Error('Thumbnail request belongs to an old session')
  }

  try {
    await validatePreviewPngBlob(blob)
  } catch {
    throw new TypeError('Invalid thumbnail response')
  }

  // Validation is asynchronous: cancellation/ownership can change while reading.
  if (signal?.aborted || ownerGeneration !== tokenStorage.getOwnerGeneration()) {
    throw new Error('Thumbnail request belongs to an old session')
  }

  return blob
}
