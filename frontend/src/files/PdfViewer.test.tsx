import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react'

import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import type { PDFDocumentProxy } from 'pdfjs-dist'

import { PdfViewer } from './PdfViewer'

import {
  MAX_PDF_CANVAS_EDGE,
  MAX_PDF_CANVAS_PIXELS,
  pdfCanvasGeometry,
  pdfContinuousLayout,
  pdfPageAtOffset,
  pdfPageWindow,
  PDF_CONTINUOUS_PAGE_PIXELS,
} from './pdfGeometry'

function deferred() {
  let resolve!: () => void

  const promise = new Promise<void>(done => {
    resolve = done
  })

  return { promise, resolve }
}

function fixture() {
  const page = {
    getViewport: vi.fn(({ scale }: { scale: number }) => ({
      width: 600 * scale,
      height: 800 * scale,
    })),
    render: vi.fn(() => ({
      promise: Promise.resolve(),
      cancel: vi.fn(),
    })),
    cleanup: vi.fn(),
  }

  const getPage = vi.fn(async (_number: number) => {
    void _number
    return page
  })

  const pdf = {
    numPages: 12,
    getPage,
  } as unknown as PDFDocumentProxy

  return { pdf, getPage, page }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('PDF canvas resource policy', () => {
  it('limits backing store area and edge on high-DPI screens', () => {
    const geometry = pdfCanvasGeometry(
      6000, 8000, 3, 4,
    )

    expect(geometry.width).toBeLessThanOrEqual(MAX_PDF_CANVAS_EDGE)
    expect(geometry.height).toBeLessThanOrEqual(MAX_PDF_CANVAS_EDGE)

    expect(geometry.width * geometry.height)
      .toBeLessThanOrEqual(MAX_PDF_CANVAS_PIXELS)

    expect(geometry.width).toBeGreaterThan(0)
    expect(geometry.height).toBeGreaterThan(0)
  })

  it.each([
    [0, 800, 1, 1],
    [600, Infinity, 1, 1],
    [600, 800, NaN, 1],
    [600, 800, 1, -1],
  ])('rejects invalid page geometry', (width, height, zoom, density) => {
    expect(() => pdfCanvasGeometry(
      width, height, zoom, density,
    )).toThrow(RangeError)
  })
})

describe('PDF page viewer', () => {
  it('renders only the selected page without an iframe', async () => {
    const { pdf, getPage, page } = fixture()

    const view = render(
      <PdfViewer pdf={pdf} onError={vi.fn()} />,
    )

    const canvas = await screen.findByRole('img', {
      name: 'Страница PDF 1',
    }) as HTMLCanvasElement

    expect(getPage).toHaveBeenCalledExactlyOnceWith(1)
    expect(canvas.width * canvas.height)
      .toBeLessThanOrEqual(MAX_PDF_CANVAS_PIXELS)

    expect(view.container.querySelector('iframe')).toBeNull()

    expect(page.render).toHaveBeenCalledWith(
      expect.objectContaining({
        canvas,
        annotationMode: 0,
      }),
    )

    expect(screen.getByText('из 12')).toBeInTheDocument()
    expect(screen.getByRole('spinbutton', {name:'Номер страницы'})).toHaveAttribute('inputmode', 'numeric')
    expect(screen.getByText('из 12')).toHaveClass('pdf-page-total')

    fireEvent.click(screen.getByRole('button', {
      name: 'Следующая страница',
    }))

    await screen.findByRole('img', {
      name: 'Страница PDF 2',
    })

    expect(getPage).toHaveBeenLastCalledWith(2)
    expect(view.container.querySelectorAll('canvas')).toHaveLength(1)

    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)
  })

  it('keeps secondary PDF tools behind one disclosure and returns keyboard focus on Escape', async () => {
    const { pdf } = fixture()
    render(<PdfViewer pdf={pdf} onError={vi.fn()} />)
    const trigger = screen.getByRole('button', {name: /Настройки вида/})
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', {name: '100%'})).toBeNull()
    fireEvent.click(trigger)
    const reset = screen.getByRole('button', {name: '100%'})
    reset.focus()
    fireEvent.keyDown(reset, {key:'Escape'})
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('button', {name: '100%'})).toBeNull()
    await screen.findByRole('img', {name:'Страница PDF 1'})
  })

  it('uses the original paper size on wide surfaces and keeps fit-to-width available', async () => {
    const { pdf } = fixture()
    const {container} = render(<PdfViewer pdf={pdf} onError={vi.fn()} />)
    const surface = screen.getByRole('region', {name:'Область страниц PDF'})
    Object.defineProperty(surface,'clientWidth',{configurable:true,value:1400})
    fireEvent(window, new Event('resize'))
    await screen.findByRole('img',{name:'Страница PDF 1'})
    const canvasWidth = () => parseFloat(container.querySelector('canvas')!.style.width)
    expect(canvasWidth()).toBe(800)
    fireEvent.click(screen.getByRole('button',{name:/Настройки вида/}))
    const widthButton=screen.getByRole('button',{name:'По ширине'})
    widthButton.focus()
    fireEvent.click(widthButton)
    await screen.findByRole('img',{name:'Страница PDF 1'})
    expect(canvasWidth()).toBe(1376)
    expect(widthButton).toHaveFocus()
    expect(widthButton).toHaveAttribute('aria-pressed','true')
    fireEvent.click(screen.getByRole('button',{name:'Автомасштаб'}))
    await screen.findByRole('img',{name:'Страница PDF 1'})
    expect(canvasWidth()).toBe(800)
  })

  it('fits a complete page into the short viewport in automatic mode, preserving fit-to-width', async () => {
    const { pdf } = fixture()
    const { container } = render(<PdfViewer pdf={pdf} onError={vi.fn()} />)
    const surface = screen.getByRole('region', {name:'Область страниц PDF'})
    Object.defineProperties(surface,{clientWidth:{configurable:true,value:1400},clientHeight:{configurable:true,value:424}})
    fireEvent(window,new Event('resize'))
    await screen.findByRole('img',{name:'Страница PDF 1'})
    const canvas=()=>container.querySelector('canvas')!
    expect(parseFloat(canvas().style.height)).toBeLessThanOrEqual(400)
    fireEvent.click(screen.getByRole('button',{name:/Настройки вида/}))
    fireEvent.click(screen.getByRole('button',{name:'По ширине'}))
    await screen.findByRole('img',{name:'Страница PDF 1'})
    expect(parseFloat(canvas().style.width)).toBe(1376)
  })

  it('supports direct page navigation and rejects invalid input', async () => {
    const { pdf, getPage } = fixture()

    render(<PdfViewer pdf={pdf} onError={vi.fn()} />)

    await screen.findByRole('img', {
      name: 'Страница PDF 1',
    })

    const input = screen.getByRole('spinbutton', {
      name: 'Номер страницы',
    })

    fireEvent.change(input, {
      target: { value: '12' },
    })

    fireEvent.click(screen.getByRole('button', {
      name: 'Перейти',
    }))

    await screen.findByRole('img', {
      name: 'Страница PDF 12',
    })

    expect(getPage).toHaveBeenLastCalledWith(12)

    expect(screen.getByRole('button', {
      name: 'Следующая страница',
    })).toBeDisabled()

    fireEvent.change(input, {
      target: { value: '13' },
    })

    fireEvent.submit(input.closest('form')!)

    expect(input).toHaveValue(12)
    expect(getPage).toHaveBeenCalledTimes(2)
  })

  it('releases the old canvas when changing zoom', async () => {
    const { pdf } = fixture()

    render(<PdfViewer pdf={pdf} onError={vi.fn()} />)

    const oldCanvas = await screen.findByRole('img', {
      name: 'Страница PDF 1',
    }) as HTMLCanvasElement

    fireEvent.click(screen.getByRole('button', {name:/Настройки вида/}))
    fireEvent.click(screen.getByRole('button', {
      name: 'Увеличить PDF',
    }))

    const currentCanvas = await screen.findByRole('img', {
      name: 'Страница PDF 1',
    })

    expect(currentCanvas).not.toBe(oldCanvas)
    expect(oldCanvas.width).toBe(0)
    expect(oldCanvas.height).toBe(0)
  })

  it('cancels a late render when navigating to another page', async () => {
    const { pdf, page } = fixture()

    const gate = deferred()
    const cancel = vi.fn()

    page.render.mockImplementationOnce(() => ({
      promise: gate.promise,
      cancel,
    }))

    render(<PdfViewer pdf={pdf} onError={vi.fn()} />)

    await act(async () => {
      await Promise.resolve()
    })

    expect(page.render).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByRole('button', {
      name: 'Следующая страница',
    }))

    await screen.findByRole('img', {
      name: 'Страница PDF 2',
    })

    expect(cancel).toHaveBeenCalledOnce()

    await act(async () => {
      gate.resolve()
      await gate.promise
    })

    expect(screen.queryByRole('img', {
      name: 'Страница PDF 1',
    })).not.toBeInTheDocument()
  })

  it('frees the rendered canvas on unmount', async () => {
    const { pdf } = fixture()

    const view = render(
      <PdfViewer pdf={pdf} onError={vi.fn()} />,
    )

    const canvas = await screen.findByRole('img', {
      name: 'Страница PDF 1',
    }) as HTMLCanvasElement

    view.unmount()

    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)
    expect(canvas.isConnected).toBe(false)
  })

  it('reports a page loading failure without keeping a canvas', async () => {
    const { pdf, getPage } = fixture()

    const onError = vi.fn()
    const error = new Error('PDF page unavailable')

    getPage.mockRejectedValueOnce(error)

    const view = render(
      <PdfViewer pdf={pdf} onError={onError} />,
    )

    await act(async () => {
      await Promise.resolve()
    })

    expect(onError).toHaveBeenCalledExactlyOnceWith(error)
    expect(view.container.querySelector('canvas')).toBeNull()
  })

  it('enforces a deadline for a stuck page render', async () => {
    vi.useFakeTimers()

    const { pdf, page } = fixture()
    const onError = vi.fn()
    const gate = deferred()
    const cancel = vi.fn()

    page.render.mockImplementationOnce(() => ({
      promise: gate.promise,
      cancel,
    }))

    const view = render(
      <PdfViewer pdf={pdf} onError={onError} />,
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })

    expect(cancel).toHaveBeenCalledOnce()
    expect(onError).toHaveBeenCalledOnce()
    expect(view.container.querySelector('canvas')).toBeNull()

    await act(async () => {
      gate.resolve()
      await gate.promise
    })

    expect(view.container.querySelector('canvas')).toBeNull()
  })
})


describe('PDF continuous viewer', () => {
  it('builds a bounded window for a 2000-page document', () => {
    expect(pdfPageWindow(1, 2000)).toEqual([1, 2, 3])
    expect(pdfPageWindow(1000, 2000)).toEqual([999, 1000, 1001])
    expect(pdfPageWindow(2000, 2000)).toEqual([1998, 1999, 2000])
    expect(pdfPageWindow(1, 1)).toEqual([1])
    expect(pdfPageWindow(2, 2)).toEqual([1, 2])
  })

  it('maps scroll positions across mixed page geometries', () => {
    const sizes = new Map([
      [1, { width: 800, height: 1000 }],
      [2, { width: 1200, height: 600 }],
      [3, { width: 800, height: 1600 }],
    ])

    const layout = pdfContinuousLayout(
      3, sizes, 720, null,
    )

    expect(layout.slots[0].top).toBe(0)

    expect(layout.slots[1].height)
      .toBeLessThan(layout.slots[0].height)

    expect(pdfPageAtOffset(layout, 0)).toBe(1)

    expect(pdfPageAtOffset(
      layout, layout.slots[1].top,
    )).toBe(2)

    expect(pdfPageAtOffset(
      layout, layout.slots[2].top,
    )).toBe(3)

    expect(pdfPageAtOffset(layout, layout.height)).toBe(3)
  })

  it('keeps three continuous page buffers within the aggregate budget', () => {
    const geometry = pdfCanvasGeometry(
      8000, 12000, 3, 4,
      PDF_CONTINUOUS_PAGE_PIXELS,
    )

    expect(geometry.width * geometry.height * 3)
      .toBeLessThanOrEqual(MAX_PDF_CANVAS_PIXELS)
  })

  it('switches modes and releases canvases outside the active window', async () => {
    const { pdf } = fixture()

    const view = render(
      <PdfViewer pdf={pdf} onError={vi.fn()} />,
    )

    const single = await screen.findByRole('img', {
      name: 'Страница PDF 1',
    }) as HTMLCanvasElement

    fireEvent.click(screen.getByRole('button', {name:/Настройки вида/}))
    fireEvent.click(screen.getByRole('button', {
      name: 'Непрерывно',
    }))

    await screen.findByRole('img', {
      name: 'Страница PDF 3',
    })

    expect(single.width).toBe(0)

    const oldCanvases = Array.from(
      view.container.querySelectorAll('canvas'),
    )

    expect(oldCanvases).toHaveLength(3)

    expect(oldCanvases.reduce(
      (sum, canvas) => sum + canvas.width * canvas.height,
      0,
    )).toBeLessThanOrEqual(MAX_PDF_CANVAS_PIXELS)

    const input = screen.getByRole('spinbutton', {
      name: 'Номер страницы',
    })

    fireEvent.change(input, {
      target: { value: '12' },
    })

    fireEvent.submit(input.closest('form')!)

    await screen.findByRole('img', {
      name: 'Страница PDF 12',
    })

    expect(view.container.querySelectorAll('canvas'))
      .toHaveLength(3)

    expect(oldCanvases.every(
      canvas => canvas.width === 0 && canvas.height === 0,
    )).toBe(true)

    const continuousCanvases = Array.from(
      view.container.querySelectorAll('canvas'),
    )

    fireEvent.click(screen.getByRole('button', {
      name: 'Постранично',
    }))

    await screen.findByRole('img', {
      name: 'Страница PDF 12',
    })

    expect(view.container.querySelectorAll('canvas'))
      .toHaveLength(1)

    expect(continuousCanvases.every(
      canvas => canvas.width === 0 && canvas.height === 0,
    )).toBe(true)
  })

  it('updates the active window when the user scrolls', async () => {
    const { pdf } = fixture()

    const view = render(
      <PdfViewer pdf={pdf} onError={vi.fn()} />,
    )

    await screen.findByRole('img', {
      name: 'Страница PDF 1',
    })

    fireEvent.click(screen.getByRole('button', {name:/Настройки вида/}))
    fireEvent.click(screen.getByRole('button', {
      name: 'Непрерывно',
    }))

    await screen.findByRole('img', {
      name: 'Страница PDF 3',
    })

    const surface = screen.getByRole('region', {
      name: 'Область страниц PDF',
    })

    const third = view.container.querySelector<HTMLElement>(
      '[data-page-number="3"]',
    )!

    surface.scrollTop = Number.parseFloat(third.style.top) + 1

    fireEvent.scroll(surface)

    await screen.findByRole('img', {
      name: 'Страница PDF 4',
    })

    expect(screen.getByRole('spinbutton', {
      name: 'Номер страницы',
    })).toHaveValue(3)

    expect(screen.queryByRole('img', {
      name: 'Страница PDF 1',
    })).not.toBeInTheDocument()

    expect(view.container.querySelectorAll('canvas'))
      .toHaveLength(3)
  })
})
