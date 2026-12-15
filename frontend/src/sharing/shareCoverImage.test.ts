import { afterEach, describe, expect, it, vi } from 'vitest'
import { prepareShareCover } from './shareCoverImage'

const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
const jpegFile = new File([jpegBytes], 'cover.jpg', { type: 'image/jpeg' })

describe('prepareShareCover', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('preserves aspect ratio and reduces dimensions when JPEG quality alone cannot meet the JSON limit', async () => {
    const calls: [number, number, number | undefined][] = []
    const close = vi.fn()
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 4000, height: 2000, close }))
    stubCanvas()
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement, type, quality) {
      calls.push([this.width, this.height, quality])
      return this.width > 960 ? `data:${type};base64,${'A'.repeat(90_000)}` : `data:${type};base64,/9j/2Q==`
    })

    expect(await prepareShareCover(jpegFile)).toBe('data:image/jpeg;base64,/9j/2Q==')
    expect(calls.map(call => call.slice(0, 2))).toEqual([[1280, 640], [1280, 640], [1280, 640], [1280, 640], [960, 480]])
    expect(calls[0][2]).toBeGreaterThan(calls[1][2]!)
    expect(close).toHaveBeenCalledOnce()
  })

  it('rejects non-raster content disguised as an allowed image before browser decode', async () => {
    const decode = vi.fn()
    vi.stubGlobal('createImageBitmap', decode)
    await expect(prepareShareCover(new File(['<svg/>'], 'fake.jpg', { type: 'image/jpeg' }))).rejects.toThrow('Выберите изображение JPG, PNG или WebP.')
    expect(decode).not.toHaveBeenCalled()
  })

  it('rejects an oversized original before browser decode', async () => {
    const decode = vi.fn()
    vi.stubGlobal('createImageBitmap', decode)
    const oversized = new File([jpegBytes, new Uint8Array(20 * 1024 * 1024)], 'huge.jpg', { type: 'image/jpeg' })
    await expect(prepareShareCover(oversized)).rejects.toThrow('Размер исходного изображения не должен превышать 20 МБ.')
    expect(decode).not.toHaveBeenCalled()
  })

  it('rejects a decoded image with excessive dimensions and disposes the bitmap', async () => {
    const close = vi.fn()
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 8000, height: 6000, close }))
    const draw = stubCanvas()

    await expect(prepareShareCover(jpegFile)).rejects.toThrow('Разрешение исходного изображения слишком велико.')
    expect(draw).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
  })

  it('disposes a bitmap returned after the operation is aborted', async () => {
    const controller = new AbortController()
    const close = vi.fn()
    vi.stubGlobal('createImageBitmap', vi.fn(async () => {
      controller.abort()
      return { width: 1600, height: 900, close }
    }))

    await expect(prepareShareCover(jpegFile, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(close).toHaveBeenCalledOnce()
  })

  it('fails rather than uploading an oversized encoded result', async () => {
    const close = vi.fn()
    vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 800, height: 600, close }))
    stubCanvas()
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(`data:image/jpeg;base64,${'A'.repeat(90_000)}`)

    await expect(prepareShareCover(jpegFile)).rejects.toThrow('Не удалось уменьшить изображение.')
    expect(close).toHaveBeenCalledOnce()
  })
})

function stubCanvas() {
  const drawImage = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage, fillRect: vi.fn() } as unknown as CanvasRenderingContext2D)
  return drawImage
}
