export const MAX_PREVIEW_BYTES = 1024 * 1024
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]

/** Validate the bounded PNG envelope before handing bytes to the browser decoder. */
export function validatePreviewPng(bytes: Uint8Array): void {
  const invalid = () => { throw new TypeError('Invalid preview PNG') }
  if (bytes.length > MAX_PREVIEW_BYTES || bytes.length < 57 ||
    PNG_SIGNATURE.some((byte, index) => bytes[index] !== byte)) invalid()

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  let hasImageData = false
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset)
    if (length > bytes.length - offset - 12) invalid()
    const kind = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8))
    if (offset === 8) {
      if (kind !== 'IHDR' || length !== 13) invalid()
      const width = view.getUint32(offset + 8)
      const height = view.getUint32(offset + 12)
      if (width < 1 || height < 1 || width > 640 || height > 640) invalid()
    } else if (kind === 'IHDR') invalid()
    if (kind === 'IDAT') hasImageData = true
    offset += length + 12
    if (kind === 'IEND') {
      if (length !== 0 || !hasImageData || offset !== bytes.length) invalid()
      return
    }
  }
  invalid()
}

export async function validatePreviewPngBlob(blob: Blob): Promise<void> {
  if (!(blob instanceof Blob) || blob.type !== 'image/png' ||
    blob.size > MAX_PREVIEW_BYTES || blob.size === 0) {
    throw new TypeError('Invalid preview PNG')
  }
  // FileReader also supports browsers/test environments without Blob.arrayBuffer.
  const buffer = typeof blob.arrayBuffer === 'function'
    ? await blob.arrayBuffer()
    : await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as ArrayBuffer)
      reader.onerror = () => reject(new TypeError('Invalid preview PNG'))
      reader.readAsArrayBuffer(blob)
    })
  validatePreviewPng(new Uint8Array(buffer))
}

export function supportsThumbnail(mimeType?: string | null): boolean {
  return ['image/jpeg', 'image/png', 'image/webp', 'image/gif',
    'video/mp4', 'video/webm', 'video/quicktime'].includes(mimeType ?? '')
}
