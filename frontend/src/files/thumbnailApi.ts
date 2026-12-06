import { apiClient } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'

import { validatePreviewPngBlob } from './previewPng'

export async function fetchFileThumbnail(
  fileId: number,
  signal?: AbortSignal,
): Promise<Blob> {
  if (!Number.isSafeInteger(fileId) || fileId <= 0) {
    throw new RangeError('Invalid thumbnail file ID')
  }

  const ownerGeneration = tokenStorage.getOwnerGeneration()

  const response = await apiClient.get<Blob>(
    `/previews/${fileId}/thumbnail`,
    {
      responseType: 'blob',
      signal,
      ownerGenerationUsed: ownerGeneration,
    },
  )

  if (
    signal?.aborted ||
    ownerGeneration !== tokenStorage.getOwnerGeneration()
  ) {
    throw new Error('Thumbnail request belongs to an old session')
  }

  const blob = response.data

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
