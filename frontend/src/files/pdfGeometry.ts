export const MAX_PDF_CANVAS_PIXELS = 8_000_000
export const MAX_PDF_CANVAS_EDGE = 4096
export const MAX_ZOOM = 3

const MAX_CSS_EDGE = 8192

export function pdfCanvasGeometry(
  baseWidth: number,
  baseHeight: number,
  requestedScale: number,
  deviceScale: number,
  maxPixels = MAX_PDF_CANVAS_PIXELS,
) {
  if (
    !Number.isSafeInteger(maxPixels) ||
    maxPixels < 1 ||
    maxPixels > MAX_PDF_CANVAS_PIXELS
  ) {
    throw new RangeError('Invalid PDF canvas budget')
  }

  const values = [baseWidth, baseHeight, requestedScale, deviceScale]

  if (values.some(value => !Number.isFinite(value) || value <= 0)) {
    throw new RangeError('Invalid PDF page geometry')
  }

  const scale = Math.min(
    requestedScale,
    MAX_ZOOM,
    MAX_CSS_EDGE / baseWidth,
    MAX_CSS_EDGE / baseHeight,
  )

  const cssWidth = baseWidth * scale
  const cssHeight = baseHeight * scale

  if (
    !Number.isFinite(cssWidth) ||
    !Number.isFinite(cssHeight) ||
    cssWidth < 1 ||
    cssHeight < 1
  ) {
    throw new RangeError('Invalid PDF viewport')
  }

  const density = Math.min(
    deviceScale,
    2,
    MAX_PDF_CANVAS_EDGE / cssWidth,
    MAX_PDF_CANVAS_EDGE / cssHeight,
    Math.sqrt(maxPixels / (cssWidth * cssHeight)),
  )

  const width = Math.max(1, Math.floor(cssWidth * density))
  const height = Math.max(1, Math.floor(cssHeight * density))

  if (
    width > MAX_PDF_CANVAS_EDGE ||
    height > MAX_PDF_CANVAS_EDGE ||
    width * height > maxPixels
  ) {
    throw new RangeError('PDF canvas exceeds viewer budget')
  }

  return {
    scale,
    cssWidth,
    cssHeight,
    width,
    height,
  }
}


export const PDF_CONTINUOUS_WINDOW = 3

export const PDF_CONTINUOUS_PAGE_PIXELS = Math.floor(
  MAX_PDF_CANVAS_PIXELS / PDF_CONTINUOUS_WINDOW,
)

export interface PdfPageSize {
  width: number
  height: number
}

export interface PdfPageSlot {
  page: number
  top: number
  height: number
  width: number
}

export interface PdfContinuousLayout {
  slots: PdfPageSlot[]
  height: number
  width: number
}

export function pdfContinuousLayout(
  count: number,
  sizes: ReadonlyMap<number, PdfPageSize>,
  availableWidth: number,
  zoom: number | null,
  automatic = false,
): PdfContinuousLayout {
  if (
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 2000
  ) {
    throw new RangeError('Invalid PDF page count')
  }

  const slots: PdfPageSlot[] = []

  let top = 0
  let width = availableWidth + 24

  for (let page = 1; page <= count; page++) {
    // Unvisited pages use a lightweight estimated geometry.
    const size = sizes.get(page) ?? {
      width: 816,
      height: 1056,
    }

    const geometry = pdfCanvasGeometry(
      size.width,
      size.height,
      zoom ?? Math.min(automatic ? 1 : Infinity, availableWidth / size.width),
      1,
      PDF_CONTINUOUS_PAGE_PIXELS,
    )

    const slot = {
      page,
      top,
      height: Math.max(240, Math.ceil(geometry.cssHeight) + 24),
      width: Math.ceil(geometry.cssWidth) + 24,
    }

    slots.push(slot)

    top += slot.height
    width = Math.max(width, slot.width)
  }

  return { slots, height: top, width }
}

export function pdfPageAtOffset(
  layout: PdfContinuousLayout,
  offset: number,
): number {
  let low = 0
  let high = layout.slots.length - 1

  const target = Math.max(0, offset)

  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    const slot = layout.slots[middle]

    if (target >= slot.top + slot.height) {
      low = middle + 1
    } else {
      high = middle
    }
  }

  return low + 1
}

export function pdfPageWindow(
  current: number,
  count: number,
): number[] {
  const length = Math.min(PDF_CONTINUOUS_WINDOW, count)

  const start = Math.max(
    1,
    Math.min(current - 1, count - length + 1),
  )

  return Array.from(
    { length },
    (_, index) => start + index,
  )
}
