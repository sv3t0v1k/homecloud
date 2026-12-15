export const SHARE_COVER_ACCEPT = 'image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp'

const MAX_SOURCE_BYTES = 20 * 1024 * 1024
const MAX_SOURCE_EDGE = 12_000
const MAX_SOURCE_PIXELS = 40_000_000
const MAX_DATA_URL_LENGTH = 90_000
const JPEG_PREFIX = 'data:image/jpeg;base64,'
const OUTPUT_EDGES = [1280, 960, 720, 540, 400]
const JPEG_QUALITIES = [0.86, 0.74, 0.62, 0.5]
const FILE_TYPE_ERROR = 'Выберите изображение JPG, PNG или WebP.'

export class ShareCoverImageError extends Error {}

/** Rasterize the local file; never send the original file, its metadata or name. */
export async function prepareShareCover(file: File, signal?: AbortSignal): Promise<string> {
  if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new ShareCoverImageError(FILE_TYPE_ERROR)
  if (file.size > MAX_SOURCE_BYTES) throw new ShareCoverImageError('Размер исходного изображения не должен превышать 20 МБ.')
  const header = new Uint8Array(await readBytes(file.slice(0, 16), signal))
  const type = rasterMimeType(header)
  // Some browser/file providers omit MIME. In that case the signature alone sets it.
  if (!type || (file.type && file.type !== type)) throw new ShareCoverImageError(FILE_TYPE_ERROR)
  checkAbort(signal)
  const image = await decodeRaster(file.slice(0, file.size, type), signal)
  try {
    checkAbort(signal)
    const { width, height } = image
    const longest = Math.max(width, height)
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 ||
        longest > MAX_SOURCE_EDGE || width * height > MAX_SOURCE_PIXELS) {
      throw new ShareCoverImageError('Разрешение исходного изображения слишком велико.')
    }
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) throw new ShareCoverImageError('Браузер не смог подготовить обложку.')

    let previousEdge = 0
    for (const limit of OUTPUT_EDGES) {
      const edge = Math.min(longest, limit)
      if (edge === previousEdge) continue
      previousEdge = edge
      canvas.width = Math.max(1, Math.round(width * edge / longest))
      canvas.height = Math.max(1, Math.round(height * edge / longest))
      context.fillStyle = '#161715'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(image.source, 0, 0, canvas.width, canvas.height)

      for (const quality of JPEG_QUALITIES) {
        checkAbort(signal)
        // The small bounded canvas makes synchronous JPEG attempts cheap. It
        // avoids queuing every retry as a separate document-idle canvas task.
        const cover = canvas.toDataURL('image/jpeg', quality)
        if (cover.length > JPEG_PREFIX.length && cover.length <= MAX_DATA_URL_LENGTH && cover.startsWith(JPEG_PREFIX)) return cover
      }
    }
    throw new ShareCoverImageError('Не удалось уменьшить изображение. Попробуйте выбрать другое фото.')
  } finally {
    image.dispose()
  }
}

function rasterMimeType(bytes: Uint8Array): string | undefined {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => bytes[i] === value)) return 'image/png'
  if (bytes.length >= 16 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' &&
      String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP' &&
      ['VP8 ', 'VP8L', 'VP8X'].includes(String.fromCharCode(...bytes.slice(12, 16)))) return 'image/webp'
  return undefined
}

async function decodeRaster(blob: Blob, signal?: AbortSignal) {
  const decodeError = new ShareCoverImageError('Не удалось открыть выбранное изображение. Попробуйте другое фото.')
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob).catch(() => { throw decodeError })
    return { source: bitmap, width: bitmap.width, height: bitmap.height, dispose: () => bitmap.close() }
  }

  const image = new Image()
  const url = URL.createObjectURL(blob)
  try {
    await new Promise<void>((resolve, reject) => {
      checkAbort(signal)
      const cleanup = () => {
        image.onload = null
        image.onerror = null
        signal?.removeEventListener('abort', cancel)
      }
      const cancel = () => { cleanup(); reject(abortError()) }
      image.onload = () => { cleanup(); resolve() }
      image.onerror = () => { cleanup(); reject(decodeError) }
      signal?.addEventListener('abort', cancel, { once: true })
      image.src = url
    })
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, dispose: () => image.removeAttribute('src') }
  } catch (cause) {
    image.removeAttribute('src')
    throw cause
  } finally {
    URL.revokeObjectURL(url)
  }
}

function readBytes(blob: Blob, signal?: AbortSignal) {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    checkAbort(signal)
    const reader = new FileReader()
    const cancel = () => reader.abort()
    reader.onload = () => {
      if (!reader.result || typeof reader.result === 'string') reject(new ShareCoverImageError('Не удалось прочитать изображение.'))
      else resolve(reader.result)
    }
    reader.onerror = () => reject(new ShareCoverImageError('Не удалось прочитать изображение.'))
    reader.onabort = () => reject(abortError())
    reader.onloadend = () => signal?.removeEventListener('abort', cancel)
    reader.readAsArrayBuffer(blob)
    signal?.addEventListener('abort', cancel, { once: true })
  })
}

function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError()
}

function abortError() { return new DOMException('Aborted', 'AbortError') }
