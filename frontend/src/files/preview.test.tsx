import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError, AxiosHeaders, CanceledError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { apiClient } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import type { FileItem } from '../types/files'
import { pngBytes } from './previewFixtures.test-support'
import { PreviewModal } from './PreviewModal'
import { getFolderContents } from './api'
import { searchFiles } from './searchApi'
import { getFilePreview, previewImageBlob, previewVideoBlob } from './preview'

const pdfRuntimeMock = vi.hoisted(() => ({
  create: vi.fn(),
  buffered: vi.fn(),
}))

vi.mock('./pdfRuntime', () => ({
  createPdfDocument: pdfRuntimeMock.create,
  createBufferedPdfDocument: pdfRuntimeMock.buffered,
}))

describe('file preview API', () => {
  beforeEach(() => {
    apiClient.defaults.adapter = undefined
  })

  it('requests the authenticated preview contract by exact file id', async () => {
    let request: InternalAxiosRequestConfig | undefined
    apiClient.defaults.adapter = async (config) => {
      request = config
      return ok(config, { type: 'text', content: 'hello', mimeType: 'text/plain' })
    }

    await expect(getFilePreview(42)).resolves.toEqual({
      type: 'text', content: 'hello', mimeType: 'text/plain',
    })
    expect(request?.method).toBe('get')
    expect(request?.url).toBe('/previews/42')
    expect(request?.skipAuth).not.toBe(true)
  })

  it('converts the backend Buffer JSON shape without changing its MIME type', async () => {
    const blob = previewImageBlob({
      type: 'image', mimeType: 'image/png', content: { type: 'Buffer', data: pngBytes() },
    })

    expect(blob.type).toBe('image/png')
    expect(blob.size).toBe(pngBytes().length)
  })

  it.each([
    ['wrong MIME', 'image/svg+xml', pngBytes()],
    ['truncated signature', 'image/png', [137, 80, 78, 71]],
    ['non integer', 'image/png', [...pngBytes().slice(0, -1), 1.5]],
    ['wrapped byte', 'image/png', [...pngBytes().slice(0, -1), 256]],
    ['negative byte', 'image/png', [...pngBytes().slice(0, -1), -1]],
    ['sparse bytes', 'image/png', (() => { const data = pngBytes(); delete data[9]; return data })()],
    ['oversized bytes', 'image/png', new Array(1024 * 1024 + 1).fill(0)],
    ['oversized width', 'image/png', pngBytes().map((byte, index) => index === 18 ? 3 : byte)],
    ['zero width', 'image/png', pngBytes().map((byte, index) => index === 19 ? 0 : byte)],
  ])('rejects unsafe PNG DTO: %s', (_label, mimeType, data) => {
    expect(() => previewImageBlob({ type: 'image', mimeType, content: { type: 'Buffer', data } })).toThrow(TypeError)
    expect(() => previewVideoBlob({ type: 'video', mimeType, content: { type: 'Buffer', data } })).toThrow(TypeError)
  })

  it('converts the backend Buffer JSON shape for video preview', async () => {
    const blob = previewVideoBlob({
      type: 'video', mimeType: 'image/png', content: { type: 'Buffer', data: pngBytes() },
    })

    expect(blob.type).toBe('image/png')
    expect(blob.size).toBe(pngBytes().length)
  })
})

describe('PreviewModal', () => {
  const createObjectURL = vi.fn((blob: Blob | MediaSource) => { void blob; return 'blob:preview' })
  const revokeObjectURL = vi.fn()

  beforeEach(() => {
    apiClient.defaults.adapter = undefined
    vi.spyOn(HTMLMediaElement.prototype, 'pause')
      .mockImplementation(() => undefined)

    vi.spyOn(HTMLMediaElement.prototype, 'load')
      .mockImplementation(() => undefined)

    pdfRuntimeMock.create.mockReset().mockImplementation(
      (_session: unknown, signal: AbortSignal) => {
        void _session

        const close = vi.fn()

        signal.addEventListener('abort', close, { once: true })

        return {
          close,
          ready: Promise.resolve({
            numPages: 12,
            getPage: async () => ({
              getViewport: ({ scale }: { scale: number }) => ({
                width: 600 * scale,
                height: 800 * scale,
              }),
              render: () => ({
                promise: Promise.resolve(),
                cancel: vi.fn(),
              }),
              cleanup: vi.fn(),
            }),
          }),
        }
      },
    )

    pdfRuntimeMock.buffered.mockReset().mockImplementation(
      (data: Uint8Array, signal: AbortSignal) => pdfRuntimeMock.create(data, signal),
    )

    // Конструктор URL должен остаться рабочим: nativeDownloadUrl создаёт new URL().
    vi.stubGlobal('URL', class extends URL {
      static override createObjectURL(blob: Blob | MediaSource) { return createObjectURL(blob) }
      static override revokeObjectURL(url: string) { revokeObjectURL(url) }
    })
  })

  afterEach(async () => {
    cleanup()
    await new Promise(resolve => setTimeout(resolve, 0))
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  it('renders text and closes through the explicit control', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, {
      type: 'text', content: 'preview body', mimeType: 'text/plain',
    })
    const onClose = vi.fn()
    render(<PreviewModal file={file(3, 'notes.txt')} onClose={onClose} />)

    expect(await screen.findByText('preview body')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Закрыть просмотр' }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('renders active text literally and shows truncation outside the file contents', async () => {
    const content = '<script>document.title = "changed"</script>\n' +
      '<a href="https://example.test/">ссылка</a>\nhttps://example.test/'
    apiClient.defaults.adapter = async config => ok(config, {
      type: 'text', content, mimeType: 'text/html', truncated: true,
    })
    const { container } = render(<PreviewModal file={file(3, 'notes.html', 'text/html')} onClose={() => undefined} />)

    expect(await screen.findByText(/Показано начало файла/)).toBeVisible()
    expect(container.querySelector('pre')?.textContent).toBe(content)
    expect(container.querySelector('pre script, pre a')).toBeNull()
  })

  it('reports an empty text preview', async () => {
    apiClient.defaults.adapter = async config => ok(config, {
      type: 'text', content: '', mimeType: 'text/plain', truncated: false,
    })
    render(<PreviewModal file={file(3, 'empty.txt')} onClose={() => undefined} />)

    expect(await screen.findByText('Файл не содержит текста.')).toBeVisible()
  })

  it('downloads the original text through the authenticated download route', async () => {
    const calls: string[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    apiClient.defaults.adapter = async config => {
      calls.push(config.url!)
      if (config.url === '/native-downloads/3/prepare') {
        expect(config.skipAuth).not.toBe(true)
        return ok(config, { downloadPath: '/native-downloads/3' })
      }
      return ok(config, { type: 'text', content: 'preview body', mimeType: 'text/plain' })
    }
    render(<PreviewModal file={file(3, 'notes.txt')} onClose={() => undefined} />)

    await userEvent.click(await screen.findByRole('button', { name: 'Скачать оригинал' }))
    expect(calls).toEqual(['/previews/3', '/native-downloads/3/prepare'])
    expect(click).toHaveBeenCalledOnce()
  })

  it('moves focus inside, traps it in both directions, closes with Escape, and restores the trigger', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, {
      type: 'text', content: 'preview body', mimeType: 'text/plain',
    })
    const user = userEvent.setup()
    render(<PreviewHarness file={file(30, 'keyboard.txt')} />)

    const trigger = screen.getByRole('button', { name: 'Open preview' })
    await user.click(trigger)
    const close = screen.getByRole('button', { name: 'Закрыть просмотр' })
    expect(close).toHaveFocus()

    const download = await screen.findByRole('button', { name: 'Скачать оригинал' })
    await user.tab()
    expect(download).toHaveFocus()
    await user.tab()
    expect(close).toHaveFocus()
    await user.tab({ shift: true })
    expect(download).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()

    await user.click(trigger)

    const reopened = screen.getByRole('dialog')
    await user.click(reopened)

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('restores safely when the trigger disappears while the request is still loading', async () => {
    apiClient.defaults.adapter = async () => await new Promise<AxiosResponse>(() => undefined)
    const user = userEvent.setup()
    render(<PreviewHarness file={file(31, 'slow.txt')} removeTriggerOnClose />)

    await user.click(screen.getByRole('button', { name: 'Open preview' }))
    expect(screen.getByRole('button', { name: 'Закрыть просмотр' })).toHaveFocus()
    await user.keyboard('{Escape}')

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open preview' })).not.toBeInTheDocument()
  })

  it('loads the original image without Blob allocation and revokes its session', async () => {
    const requests: InternalAxiosRequestConfig[] = []

    apiClient.defaults.adapter = async config => {
      requests.push(config)
      return ok(config, config.method === 'delete' ? undefined : originalImageMetadata(4))
    }

    const view = render(<PreviewModal
      file={{ ...file(4, 'photo.png', 'image/png'), size: 72 * 1024 ** 2 }}
      onClose={() => undefined}
    />)

    const image = await screen.findByRole('img', { name: 'Предпросмотр: photo.png' })

    expect(image).toHaveAttribute('src', originalImageUrl(4))
    expect(image).toHaveAttribute('referrerpolicy', 'no-referrer')
    expect(createObjectURL).not.toHaveBeenCalled()
    expect(requests.map(request => request.url)).toEqual(['/viewer/4/prepare'])
    expect(screen.getByRole('status')).toHaveTextContent('Загружаем предпросмотр')
    expect(image).toHaveAttribute('data-image-pending', 'true')

    fireEvent.load(image)

    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(image).not.toHaveAttribute('data-image-pending')

    view.unmount()

    await waitFor(() => expect(requests).toHaveLength(2))
    expect(requests[1].method).toBe('delete')
    expect(requests[1].url).toBe(originalImageEndUrl(4))
    expect(requests[1].headers.Authorization).toBeUndefined()
    expect(revokeObjectURL).not.toHaveBeenCalled()
  })

  it.each(['image', 'video'] as const)(
    'L-01: reloads a completed %s when only content generation changes',
    async type => {
      const released: string[] = []

      let calls = 0
      let release!: () => void

      const hold = new Promise<void>(resolve => { release = resolve })
      const originalMetadata = {
        ...file(91, 'same-file', type === 'image' ? 'image/png' : 'video/mp4'),
        previewVersion: '00000000-0000-4000-8000-000000000001',
      }

      let metadata = originalMetadata

      apiClient.defaults.adapter = async config => {
        if (config.method === 'delete') {
          released.push(config.url!)
          return ok(config, undefined)
        }

        // JSON wire contract: contentGeneration отсутствует.
        const files = JSON.parse(JSON.stringify([metadata]))

        if (config.url === '/files/folders') {
          return ok(config, [])
        }

        if (config.url === '/files') {
          return ok(config, files)
        }

        if (config.url === '/files/search') {
          return ok(config, {
            files, folders: [], limit: 20, offset: 0, hasMore: false,
          })
        }

        const expectedPath = '/viewer/91/prepare'
        if (config.url !== expectedPath) {
          throw new Error(`Unexpected request: ${config.url}`)
        }

        if (++calls > 1) await hold

        return ok(config, {
          ...originalImageMetadata(91, calls),
          mimeType: type === 'image' ? 'image/png' : 'video/mp4',
        })
      }

      const readMetadata = async () => type === 'image'
        ? (await getFolderContents()).files[0]
        : (await searchFiles('same-file')).files[0]

      const original = await readMetadata()

      expect(original.previewVersion).toBe(originalMetadata.previewVersion)
      expect(original).not.toHaveProperty('contentGeneration')

      const onClose = vi.fn()

      const view = render(<PreviewModal
        file={original}
        siblings={[original]}
        latestFiles={[original]}
        onClose={onClose}
      />)

      try {
        const selector = type === 'image' ? 'img.preview-image' : 'video'

        await waitFor(() => {
          expect(view.container.querySelector(selector))
            .toHaveAttribute('src', originalImageUrl(91, 1))
        })

        const previous = view.container.querySelector(selector)!

        if (type === 'image') fireEvent.load(previous)

        // Новый объект с прежними примитивными полями не создаёт запрос.
        view.rerender(<PreviewModal
          file={{ ...original }}
          siblings={[{ ...original }]}
          latestFiles={[{ ...original }]}
          onClose={onClose}
        />)

        expect(calls).toBe(1)
        expect(revokeObjectURL).not.toHaveBeenCalled()

        metadata = {
          ...originalMetadata,
          previewVersion: '00000000-0000-4000-8000-000000000002',
        }

        const replacement = await readMetadata()

        expect(replacement).toEqual({
          ...original,
          previewVersion: metadata.previewVersion,
        })

        expect(replacement).not.toHaveProperty('contentGeneration')

        // Старый selection/siblings не должен перекрывать latestFiles.
        view.rerender(<PreviewModal
          file={original}
          siblings={[original]}
          latestFiles={[replacement]}
          onClose={onClose}
        />)

        await waitFor(() => expect(released).toContain(originalImageEndUrl(91, 1)))

        expect(previous.isConnected).toBe(false)
        expect(view.container.querySelector(selector)).toBeNull()

        if (type === 'video') {
          expect(previous).not.toHaveAttribute('src')
        }

        expect(screen.getByRole('status'))
          .toHaveTextContent('Загружаем предпросмотр')

        await waitFor(() => expect(calls).toBe(2))

        release()

        await waitFor(() => {
          expect(view.container.querySelector(selector))
            .toHaveAttribute('src', originalImageUrl(91, 2))
        })

        expect(onClose).not.toHaveBeenCalled()

        view.unmount()

        await waitFor(() => expect(released).toEqual([
          originalImageEndUrl(91, 1),
          originalImageEndUrl(91, 2),
        ]))
        expect(createObjectURL).not.toHaveBeenCalled()
        expect(revokeObjectURL).not.toHaveBeenCalled()
      } finally {
        release()
      }
    },
  )

  it('L-01: revokes a late Viewer grant from the previous generation', async () => {
    let calls = 0
    const released: string[] = []
    let release!: () => void

    const hold = new Promise<void>(resolve => { release = resolve })

    apiClient.defaults.adapter = async config => {
      if (config.method === 'delete') {
        released.push(config.url!)
        return ok(config, undefined)
      }

      const generation = ++calls
      if (generation === 1) await hold

      return ok(config, originalImageMetadata(92, generation))
    }

    const original = {
      ...file(92, 'same.png', 'image/png'),
      previewVersion: '00000000-0000-4000-8000-000000000001',
    }

    const replacement = {
      ...original,
      previewVersion: '00000000-0000-4000-8000-000000000002',
    }

    const view = render(<PreviewModal file={original} onClose={() => undefined} />)

    try {
      await waitFor(() => expect(calls).toBe(1))

      view.rerender(<PreviewModal file={replacement} onClose={() => undefined} />)

      const latestImage = await screen.findByRole('img')
      expect(latestImage).toHaveAttribute('src', originalImageUrl(92, 2))
      expect(calls).toBe(2)

      await act(async () => {
        release()
        await new Promise(resolve => setTimeout(resolve, 0))
      })

      await waitFor(() => expect(released).toContain(originalImageEndUrl(92, 1)))
      expect(screen.getByRole('img')).toBe(latestImage)
      expect(createObjectURL).not.toHaveBeenCalled()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    } finally {
      release()
      view.unmount()
    }
  })

  it('L-01: uses updatedAt for legacy files without a content generation', async () => {
    let calls = 0

    apiClient.defaults.adapter = async config => ok(config, {
      type: 'text',
      mimeType: 'text/plain',
      content: `revision ${++calls}`,
    })

    const original = file(93, 'legacy.txt')

    const view = render(<PreviewModal
      file={original}
      onClose={() => undefined}
    />)

    expect(await screen.findByText('revision 1')).toBeInTheDocument()

    view.rerender(<PreviewModal
      file={{ ...original, updatedAt: '2026-01-02T00:00:00Z' }}
      onClose={() => undefined}
    />)

    expect(await screen.findByText('revision 2')).toBeInTheDocument()
    expect(screen.queryByText('revision 1')).not.toBeInTheDocument()
    expect(calls).toBe(2)
  })

  it('revokes a completed private media session on owner change', async () => {
    const released: string[] = []

    tokenStorage.set({
      accessToken: 'media-owner',
      refreshToken: 'media-refresh',
    })

    apiClient.defaults.adapter = async config => {
      if (config.method === 'delete') {
        released.push(config.url!)
        expect(config.headers.Authorization).toBeUndefined()
        return ok(config, undefined)
      }

      return ok(config, {
        ...originalImageMetadata(42),
        mimeType: 'video/mp4',
      })
    }

    render(<PreviewModal
      file={file(42, 'private.mp4', 'video/mp4')}
      onClose={() => undefined}
    />)

    await waitFor(() => {
      expect(document.querySelector('video'))
        .toHaveAttribute('src', originalImageUrl(42))
    })

    const video = document.querySelector('video')!

    act(() => {
      tokenStorage.setIfCurrent({
        accessToken: 'rotated',
        refreshToken: 'rotated',
      }, tokenStorage.getEpoch())
    })

    expect(video).toHaveAttribute('src', originalImageUrl(42))
    expect(released).toEqual([])

    act(() => tokenStorage.clear())

    expect(video).not.toHaveAttribute('src')
    expect(video.isConnected).toBe(false)
    expect(screen.getByRole('alert')).toHaveTextContent('Сеанс завершён')

    await waitFor(() => expect(released).toEqual([
      originalImageEndUrl(42),
    ]))
  })

  it('revokes a late media grant after owner change', async () => {
    let finish!: () => void

    const hold = new Promise<void>(resolve => { finish = resolve })
    const requests: InternalAxiosRequestConfig[] = []

    tokenStorage.set({
      accessToken: 'media-owner',
      refreshToken: 'media-refresh',
    })

    apiClient.defaults.adapter = async config => {
      requests.push(config)

      if (config.method === 'delete') return ok(config, undefined)

      await hold

      return ok(config, {
        ...originalImageMetadata(42),
        mimeType: 'video/mp4',
      })
    }

    render(<PreviewModal
      file={file(42, 'private.mp4', 'video/mp4')}
      onClose={() => undefined}
    />)

    try {
      await waitFor(() => expect(requests).toHaveLength(1))

      act(() => tokenStorage.clear())

      expect(screen.getByRole('alert'))
        .toHaveTextContent('Сеанс завершён')

      await act(async () => { finish() })

      await waitFor(() => {
        expect(requests.map(request => request.method))
          .toEqual(['post', 'delete'])
      })

      expect(requests[1].url).toBe(originalImageEndUrl(42))
      expect(document.querySelector('video')).toBeNull()
      expect(createObjectURL).not.toHaveBeenCalled()
    } finally {
      finish()
    }
  })

  it('streams original video without requesting a poster or Blob', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const requests: InternalAxiosRequestConfig[] = []

    apiClient.defaults.adapter = async config => {
      requests.push(config)

      if (config.method === 'delete') return ok(config, undefined)

      expect(config.url).toBe('/viewer/42/prepare')

      return ok(config, {
        ...originalImageMetadata(42),
        mimeType: 'video/mp4',
        size: 5 * 1024 ** 3,
      })
    }

    const view = render(<PreviewModal
      file={{ ...file(42, 'clip.mp4', 'video/mp4'), size: 5 * 1024 ** 3 }}
      onClose={() => undefined}
    />)

    await waitFor(() => {
      expect(view.container.querySelector('video'))
        .toHaveAttribute('src', originalImageUrl(42))
    })

    const video = view.container.querySelector('video')!

    expect(video.controls).toBe(true)
    expect(video.preload).toBe('metadata')
    expect(view.container.querySelector('img.preview-image')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'На весь экран' }))

    expect(view.container.querySelector('.preview-dialog'))
      .toHaveAttribute('data-viewer-expanded', 'true')

    expect(requests).toHaveLength(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(createObjectURL).not.toHaveBeenCalled()

    view.unmount()

    expect(video).not.toHaveAttribute('src')

    await waitFor(() => {
      expect(requests.map(request => request.method))
        .toEqual(['post', 'delete'])
    })
  })

  it('leaves the loading state when the image cannot be displayed', async () => {
    const released: string[] = []
    apiClient.defaults.adapter = async config => {
      if (config.method === 'delete') {
        released.push(config.url!)
        return ok(config, undefined)
      }
      return ok(config, originalImageMetadata(40))
    }

    render(<PreviewModal
      file={file(40, 'broken.png', 'image/png')}
      onClose={() => undefined}
    />)

    const image = await screen.findByRole('img', {
      name: 'Предпросмотр: broken.png',
    })

    fireEvent.error(image)

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Не удалось отобразить изображение.',
    )
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(image).not.toBeInTheDocument()
    await waitFor(() => expect(released).toEqual([originalImageEndUrl(40)]))
  })

  it('aborts an outstanding request when closed by its parent', async () => {
    let aborted = false
    apiClient.defaults.adapter = async (config) => await new Promise<AxiosResponse>((_resolve, reject) => {
      config.signal?.addEventListener?.('abort', () => {
        aborted = true
        reject(new CanceledError('cancelled', config))
      }, { once: true })
    })
    const view = render(<PreviewModal file={file(5, 'slow.txt')} onClose={() => undefined} />)
    await screen.findByText('Загружаем предпросмотр…')

    view.unmount()
    expect(aborted).toBe(true)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('cancels a stale request when switching files and shows only the current preview', async () => {
    let firstAborted = false
    let firstStarted = false
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/previews/6') {
        firstStarted = true
        return await new Promise<AxiosResponse>((_resolve, reject) => {
          config.signal?.addEventListener?.('abort', () => {
            firstAborted = true
            reject(new CanceledError('cancelled', config))
          }, { once: true })
        })
      }
      return ok(config, { type: 'text', content: 'second file', mimeType: 'text/plain' })
    }
    const view = render(<PreviewModal file={file(6, 'first.txt')} onClose={() => undefined} />)
    await waitFor(() => expect(firstStarted).toBe(true))
    view.rerender(<PreviewModal file={file(7, 'second.txt')} onClose={() => undefined} />)

    expect(await screen.findByText('second file')).toBeInTheDocument()
    expect(firstAborted).toBe(true)
    expect(screen.getByRole('heading')).toHaveTextContent('second.txt')
  })

  it('cancels a pending text preview when the owner changes', async () => {
    tokenStorage.set({ accessToken: 'text-owner', refreshToken: 'text-owner-refresh' })
    let signal: AbortSignal | undefined
    let complete!: () => void
    apiClient.defaults.adapter = async config => await new Promise<AxiosResponse>(resolve => {
      signal = config.signal as AbortSignal
      complete = () => resolve(ok(config, { type: 'text', content: 'private text', mimeType: 'text/plain' }))
    })
    render(<PreviewModal file={file(6, 'private.txt')} onClose={() => undefined} />)
    await waitFor(() => expect(signal).toBeDefined())

    await act(async () => {
      tokenStorage.clear()
      complete()
    })
    expect(signal?.aborted).toBe(true)
    expect(screen.getByRole('alert')).toHaveTextContent('Сеанс завершён')
    expect(screen.queryByText('private text')).not.toBeInTheDocument()
  })

  it('shows the backend unsupported result as an explicit bounded state', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, {
      type: 'unsupported', content: 'internal backend wording', mimeType: 'text/plain',
    })
    render(<PreviewModal file={file(8, 'archive.zip', 'application/zip')} onClose={() => undefined} />)

    expect(await screen.findByText('Предпросмотр недоступен для этого типа файлов.')).toBeInTheDocument()
    expect(screen.queryByText('internal backend wording')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Скачать оригинал' })).toBeVisible()
  })

  it('offers the original download for unsupported text encoding', async () => {
    apiClient.defaults.adapter = async config => ok(config, {
      type: 'unsupported', content: '', mimeType: 'text/plain', reason: 'invalid-text',
    })
    render(<PreviewModal file={file(8, 'legacy.txt')} onClose={() => undefined} />)

    expect(await screen.findByText(/нужен файл в кодировке UTF-8/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Скачать оригинал' })).toBeVisible()
  })

  it('retries a temporary failure for the current file', async () => {
    let calls = 0
    apiClient.defaults.adapter = async (config) => {
      if (++calls === 1) throw failure(config, 503, 'unavailable')
      return ok(config, { type: 'text', content: 'Восстановлено', mimeType: 'text/plain' })
    }
    render(<PreviewModal file={file(12, 'notes.txt')} onClose={() => undefined} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Повторить просмотр' }))
    expect(await screen.findByText('Восстановлено')).toBeVisible()
    expect(calls).toBe(2)
  })

  it('aborts native download preparation when switching to another file', async () => {
    let release!: () => void
    let signal: AbortSignal | undefined
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/native-downloads/80/prepare') {
        signal = config.signal as AbortSignal
        await new Promise<void>((done) => { release = done })
        return ok(config, { downloadPath: '/native-downloads/80' })
      }
      return ok(config, { type: 'unsupported', content: '', mimeType: 'application/zip' })
    }
    try {
      const siblings = [file(80, 'one.zip'), file(81, 'two.zip')]
      render(<PreviewModal file={siblings[0]} siblings={siblings} onClose={() => undefined} />)
      await userEvent.click(await screen.findByRole('button', { name: 'Скачать оригинал' }))
      expect(signal?.aborted).toBe(false)
      await userEvent.click(screen.getByRole('button', {name:/Показать файлы/}))
      await userEvent.click(screen.getByRole('button', { name: 'Следующий файл' }))
      expect(signal?.aborted).toBe(true)
      release()
      expect(await screen.findByRole('button', { name: 'Скачать оригинал' })).toBeEnabled()
      expect(click).not.toHaveBeenCalled()
    } finally { click.mockRestore() }
  })

  it.each([
    [400, 'Image exceeds maximum preview size', 'слишком большой для предпросмотра'],
    [404, 'File not found on storage', 'больше недоступен'],
    [403, 'Forbidden', 'У вас нет разрешения'],
    [500, 'private /srv/storage/path', 'не смог подготовить предпросмотр'],
  ])('maps HTTP %s without exposing backend details', async (status, backendMessage, expected) => {
    apiClient.defaults.adapter = async (config) => { throw failure(config, status, backendMessage) }
    render(<PreviewModal file={file(9, 'problem.png', 'image/png')} onClose={() => undefined} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(expected)
    expect(alert).not.toHaveTextContent(backendMessage)
    if (status === 403 || status === 404) expect(screen.queryByRole('button', { name: 'Скачать оригинал' })).toBeNull()
  })

  it('uses the existing session-expiry flow for an authentication failure', async () => {
    apiClient.defaults.adapter = async (config) => { throw failure(config, 401, 'token rejected') }
    render(<PreviewModal file={file(10, 'private.txt')} onClose={() => undefined} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Сеанс завершён')
  })

  it('navigates between siblings with buttons, arrow keys and a counter', async () => {
    apiClient.defaults.adapter = async (config) => {
      const id = Number(config.url?.split('/').pop())
      return ok(config, { type: 'text', content: `file ${id} body`, mimeType: 'text/plain' })
    }
    const siblings = [file(20, 'one.txt'), file(21, 'two.txt'), file(22, 'three.txt')]
    const user = userEvent.setup()
    render(<PreviewModal file={siblings[1]} siblings={siblings} onClose={() => undefined} />)

    expect(await screen.findByText('file 21 body')).toBeInTheDocument()
    expect(screen.getByText('2 из 3')).toBeInTheDocument()
    expect(screen.getByText('2 из 3')).toHaveClass('preview-counter-numeric')
    const files = screen.getByRole('button', { name: /Показать файлы/ })
    expect(files).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('group', {name:'Лента кадров'})).toBeNull()
    await user.click(files)
    expect(files).toHaveAttribute('aria-expanded', 'true')
    files.focus()
    await user.keyboard('{Escape}')
    expect(files).toHaveAttribute('aria-expanded', 'false')
    expect(files).toHaveFocus()
    await user.click(files)
    expect(screen.getByRole('button', { name: 'Предыдущий файл' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Следующий файл' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: 'Следующий файл' }))
    expect(await screen.findByText('file 22 body')).toBeInTheDocument()
    expect(screen.getByText('3 из 3')).toBeInTheDocument()
    expect(screen.getByRole('heading')).toHaveTextContent('three.txt')
    expect(screen.getByRole('button', { name: 'Следующий файл' })).toBeDisabled()

    await user.keyboard('{ArrowLeft}')
    expect(await screen.findByText('file 21 body')).toBeInTheDocument()
    await user.keyboard('{ArrowLeft}')
    expect(await screen.findByText('file 20 body')).toBeInTheDocument()
    expect(screen.getByText('1 из 3')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Предыдущий файл' })).toBeDisabled()
  })

  it('shows a bounded filmstrip and requests only the sibling explicitly selected', async () => {
    const urls: string[] = []
    apiClient.defaults.adapter = async (config) => {
      urls.push(config.url!)
      if (config.url === '/previews/47') throw failure(config, 403, 'Forbidden')
      return ok(config, { type: 'text', content: 'Доступный файл', mimeType: 'text/plain' })
    }
    const siblings = Array.from({ length: 12 }, (_, index) => file(40 + index, `frame-${index}.txt`))
    const user = userEvent.setup()
    render(<PreviewModal file={siblings[5]} siblings={siblings} onClose={() => undefined} />)

    expect(await screen.findByText('Доступный файл')).toBeVisible()
    expect(screen.queryByRole('group', {name:'Лента кадров'})).toBeNull()
    const disclose = screen.getByRole('button', {name:/Показать файлы/})
    await user.click(disclose)
    const rail = screen.getByRole('group', { name: 'Лента кадров' })
    expect(rail.querySelectorAll('button')).toHaveLength(7)
    expect(rail.querySelector('img, video, audio')).toBeNull()
    expect(screen.getByRole('button', { name: '6. frame-5.txt' })).toHaveAttribute('aria-current', 'true')
    expect(urls).toEqual(['/previews/45'])

    const target = screen.getByRole('button', { name: '8. frame-7.txt' })
    await user.click(target)
    expect(await screen.findByRole('alert')).toHaveTextContent('У вас нет разрешения')
    expect(target).toHaveAttribute('aria-current', 'true')
    expect(target).toHaveFocus()
    expect(screen.queryByText('Доступный файл')).not.toBeInTheDocument()
    expect(urls).toEqual(['/previews/45', '/previews/47'])
  })

  it('swipes only a fitted original image with one decisive horizontal touch', async () => {
    apiClient.defaults.adapter = async config => {
      if (config.method === 'delete') return ok(config, undefined)
      return ok(config, originalImageMetadata(Number(config.url?.split('/')[2])))
    }
    const siblings = [file(71, 'first.png', 'image/png'), file(72, 'second.png', 'image/png')]
    const user = userEvent.setup()
    render(<PreviewModal file={siblings[0]} siblings={siblings} onClose={() => undefined} />)

    fireEvent.load(await screen.findByRole('img', { name: 'Предпросмотр: first.png' }))
    const surface = screen.getByRole('region', { name: 'Область просмотра изображения' })
    const finger = (clientX: number, clientY: number, identifier = 1) => ({ clientX, clientY, identifier })
    const start = () => fireEvent.touchStart(surface, { touches: [finger(155, 90)] })
    const end = (x: number, y: number) => fireEvent.touchEnd(surface, { touches: [], changedTouches: [finger(x, y)] })

    start()
    end(125, 10)
    start()
    fireEvent.touchStart(surface, { touches: [finger(155, 90), finger(132, 93, 2)] })
    end(65, 87)
    start()
    fireEvent.touchCancel(surface)
    end(65, 87)
    await user.click(screen.getByRole('button', { name: 'Исходный размер 1:1' }))
    start()
    end(65, 87)
    expect(screen.getByRole('heading', { name: 'Просмотр: first.png' })).toBeVisible()

    await user.click(screen.getByRole('button', { name: '100%' }))
    await user.click(screen.getByRole('button', { name: 'На весь экран' }))
    expect(screen.getByRole('dialog').querySelector('[data-cinema-expanded="true"]')).not.toBeNull()
    start()
    end(65, 87)
    expect(await screen.findByRole('img', { name: 'Предпросмотр: second.png' })).toBeVisible()
    await user.click(screen.getByRole('button', {name:/Показать файлы/}))
    expect(screen.getByRole('button', { name: 'Следующий файл' })).toBeDisabled()
  })

  it('does not render navigation controls without siblings', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, {
      type: 'text', content: 'solo', mimeType: 'text/plain',
    })
    render(<PreviewModal file={file(25, 'solo.txt')} onClose={() => undefined} />)

    expect(await screen.findByText('solo')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Следующий файл' })).not.toBeInTheDocument()
    expect(screen.queryByText(/из \d+/)).not.toBeInTheDocument()
  })

  it('opens the read-only Office derivative in the PDF viewer and never retrieves the original', async () => {
    const urls: string[] = []
    const bytes = new TextEncoder().encode('%PDF-1.4\n%%EOF\n').buffer
    apiClient.defaults.adapter = async config => {
      urls.push(config.url ?? '')
      return { config, data: bytes, headers: { 'content-type': 'application/pdf', 'content-length': String(bytes.byteLength) }, status: 200, statusText: 'OK' }
    }
    render(<PreviewModal file={file(94, 'office.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')} onClose={() => undefined} />)
    expect(await screen.findByText('Office · только чтение')).toBeInTheDocument()
    expect(await screen.findByRole('img', { name: 'Страница PDF 1' })).toBeInTheDocument()
    expect(pdfRuntimeMock.buffered).toHaveBeenCalledOnce()
    expect(urls).toEqual(['/previews/94/office'])
    expect(screen.getByRole('button', { name: 'Скачать оригинал' })).toBeEnabled()
  })

  it('renders an original PDF larger than the old Blob limit', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const requests: InternalAxiosRequestConfig[] = []

    apiClient.defaults.adapter = async config => {
      requests.push(config)

      if (config.method === 'delete') return ok(config, undefined)

      expect(config.url).toBe('/viewer/30/prepare')

      return ok(config, {
        ...originalImageMetadata(30),
        name: 'doc.pdf',
        mimeType: 'application/pdf',
      })
    }

    const view = render(<PreviewModal
      file={{
        ...file(30, 'doc.pdf', 'application/pdf'),
        size: 72 * 1024 ** 2,
      }}
      onClose={() => undefined}
    />)

    const canvas = await screen.findByRole('img', {
      name: 'Страница PDF 1',
    }) as HTMLCanvasElement

    const toolbar = screen.getByRole('group', {name:'Управление PDF'})
    expect(toolbar).toContainElement(screen.getByRole('group', {name:'Страницы PDF'}))
    const settings = screen.getByRole('button', {name:/Настройки вида/})
    expect(settings).toHaveAttribute('aria-expanded','false')
    fireEvent.click(settings)
    expect(toolbar).toContainElement(screen.getByRole('group', {name:'Масштаб и вид PDF'}))
    expect(toolbar).not.toContainElement(screen.getByRole('group', {name:'Действия с PDF'}))
    expect(screen.getByRole('group', {name:'Действия с PDF'}).closest('header')).not.toBeNull()
    for (const name of ['Предыдущая страница', 'Следующая страница', 'Уменьшить PDF', 'Увеличить PDF', 'По ширине', '100%', 'Непрерывно', 'На весь экран', 'Скачать оригинал']) {
      const button = screen.getByRole('button', {name})
      expect(button).toHaveAttribute('title', name)
      expect(button.querySelector('svg')).not.toBeNull()
    }
    expect(screen.getByRole('group', {name:'Действия с PDF'})).toContainElement(screen.getByRole('button', {name:'На весь экран'}))
    expect(screen.getByRole('group', {name:'Действия с PDF'})).toContainElement(screen.getByRole('button', {name:'Скачать оригинал'}))

    expect(document.querySelector('iframe')).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(createObjectURL).not.toHaveBeenCalled()

    expect(pdfRuntimeMock.create).toHaveBeenCalledWith(
      expect.objectContaining({
        contentUrl: originalImageUrl(30),
        mimeType: 'application/pdf',
        size: 72 * 1024 ** 2,
      }),
      expect.any(AbortSignal),
      expect.any(Function),
    )

    fireEvent.click(screen.getByRole('button', {
      name: 'Следующая страница',
    }))

    await screen.findByRole('img', {
      name: 'Страница PDF 2',
    })

    expect(canvas.width).toBe(0)

    fireEvent.click(screen.getByRole('button', {
      name: 'На весь экран',
    }))

    expect(view.container.querySelector('.preview-dialog'))
      .toHaveAttribute('data-viewer-expanded', 'true')

    expect(requests).toHaveLength(1)

    view.unmount()

    await waitFor(() => {
      expect(requests.map(request => request.method))
        .toEqual(['post', 'delete'])
    })
  })

  it('streams large audio without the old Blob download limit', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const requests: InternalAxiosRequestConfig[] = []

    apiClient.defaults.adapter = async config => {
      requests.push(config)

      if (config.method === 'delete') return ok(config, undefined)

      expect(config.url).toBe('/viewer/31/prepare')

      return ok(config, {
        ...originalImageMetadata(31),
        mimeType: 'audio/mpeg',
        size: 256 * 1024 ** 2,
      })
    }

    const view = render(<PreviewModal
      file={{ ...file(31, 'song.mp3', 'audio/mpeg'), size: 256 * 1024 ** 2 }}
      onClose={() => undefined}
    />)

    await waitFor(() => {
      expect(document.querySelector('audio'))
        .toHaveAttribute('src', originalImageUrl(31))
    })

    const audio = document.querySelector('audio')!

    expect(audio.controls).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(createObjectURL).not.toHaveBeenCalled()

    view.unmount()

    expect(audio).not.toHaveAttribute('src')

    await waitFor(() => {
      expect(requests.map(request => request.method))
        .toEqual(['post', 'delete'])
    })
  })

  it('uses the authorized MIME instead of untrusted media metadata', async () => {
    apiClient.defaults.adapter = async config => ok(
      config,
      config.method === 'delete' ? undefined : {
        ...originalImageMetadata(32),
        mimeType: 'audio/mp4',
      },
    )

    render(<PreviewModal
      file={file(32, 'clip.mp4', 'video/mp4')}
      onClose={() => undefined}
    />)

    await waitFor(() => {
      expect(document.querySelector('audio'))
        .toHaveAttribute('src', originalImageUrl(32))
    })

    expect(document.querySelector('video')).toBeNull()
  })

  it('rejects a non-media capability returned for a media candidate', async () => {
    const released: string[] = []

    apiClient.defaults.adapter = async config => {
      if (config.method === 'delete') {
        released.push(config.url!)
        return ok(config, undefined)
      }

      return ok(config, originalImageMetadata(35))
    }

    render(<PreviewModal
      file={file(35, 'clip.mp4', 'video/mp4')}
      onClose={() => undefined}
    />)

    expect(await screen.findByRole('alert')).toHaveTextContent('недоступен')
    expect(document.querySelector('video, audio')).toBeNull()

    await waitFor(() => {
      expect(released).toEqual([originalImageEndUrl(35)])
    })
  })

  it('uses the old video preview only as a routing hint', async () => {
    const requests: string[] = []

    apiClient.defaults.adapter = async config => {
      requests.push(config.url!)

      if (config.method === 'delete') return ok(config, undefined)

      if (config.url === '/previews/36') {
        return ok(config, {
          type: 'video',
          mimeType: 'image/png',
          content: { type: 'Buffer', data: pngBytes() },
        })
      }

      expect(config.url).toBe('/viewer/36/prepare')

      return ok(config, {
        ...originalImageMetadata(36),
        mimeType: 'video/webm',
      })
    }

    render(<PreviewModal
      file={file(36, 'legacy', 'application/octet-stream')}
      onClose={() => undefined}
    />)

    await waitFor(() => {
      expect(document.querySelector('video'))
        .toHaveAttribute('src', originalImageUrl(36))
    })

    expect(requests).toEqual(['/previews/36', '/viewer/36/prepare'])
    expect(createObjectURL).not.toHaveBeenCalled()
  })

  it('releases the media session when the codec cannot be decoded', async () => {
    const released: string[] = []

    apiClient.defaults.adapter = async config => {
      if (config.method === 'delete') {
        released.push(config.url!)
        return ok(config, undefined)
      }

      return ok(config, {
        ...originalImageMetadata(37),
        mimeType: 'video/mp4',
      })
    }

    render(<PreviewModal
      file={file(37, 'broken.mp4', 'video/mp4')}
      onClose={() => undefined}
    />)

    await waitFor(() => {
      expect(document.querySelector('video'))
        .toHaveAttribute('src', originalImageUrl(37))
    })

    const video = document.querySelector('video')!

    Object.defineProperty(video, 'error', {
      configurable: true,
      value: { code: 4 },
    })

    fireEvent.error(video)

    expect(video).not.toHaveAttribute('src')
    expect(screen.getByRole('alert')).toHaveTextContent('кодек')
    expect(screen.getByRole('button', { name: 'Скачать оригинал' })).toBeVisible()

    await waitFor(() => {
      expect(released).toEqual([originalImageEndUrl(37)])
    })
  })

  it('keeps keyboard seeking inside media and stops playback when navigating', async () => {
    const requests: string[] = []
    const first = file(38, 'clip.mp4', 'video/mp4')
    const second = file(39, 'notes.txt')

    apiClient.defaults.adapter = async config => {
      requests.push(config.url!)

      if (config.method === 'delete') return ok(config, undefined)

      if (config.url === '/viewer/38/prepare') {
        return ok(config, {
          ...originalImageMetadata(38),
          mimeType: 'video/mp4',
        })
      }

      expect(config.url).toBe('/previews/39')

      return ok(config, {
        type: 'text',
        mimeType: 'text/plain',
        content: 'next file',
      })
    }

    render(<PreviewModal
      file={first}
      siblings={[first, second]}
      onClose={() => undefined}
    />)

    await waitFor(() => {
      expect(document.querySelector('video'))
        .toHaveAttribute('src', originalImageUrl(38))
    })

    const video = document.querySelector('video')!

    fireEvent.keyDown(video, { key: 'ArrowRight' })

    expect(requests).toEqual(['/viewer/38/prepare'])
    expect(video).toHaveAttribute('src', originalImageUrl(38))

    fireEvent.click(screen.getByRole('button', {name:/Показать файлы/}))
    fireEvent.click(screen.getByRole('button', { name: 'Следующий файл' }))

    expect(await screen.findByText('next file')).toBeInTheDocument()
    expect(video).not.toHaveAttribute('src')

    await waitFor(() => {
      expect(requests).toContain(originalImageEndUrl(38))
    })
  })

  it('does not request a legacy thumbnail after media admission is denied', async () => {
    const requests: string[] = []

    apiClient.defaults.adapter = async config => {
      requests.push(config.url!)
      throw failure(config, 415, 'Unsupported viewer format')
    }

    render(<PreviewModal
      file={file(41, 'unsupported.mov', 'video/quicktime')}
      onClose={() => undefined}
    />)

    expect(await screen.findByRole('alert')).toHaveTextContent('недоступен')
    expect(document.querySelector('video, audio')).toBeNull()
    expect(screen.getByRole('button', { name: 'Скачать оригинал' })).toBeVisible()
    expect(requests).toEqual(['/viewer/41/prepare'])
  })

  it('reports the PDF runtime resource limit and revokes its session', async () => {
    const released: string[] = []
    const error = new Error('PDF exceeds viewer resource policy')
    error.name = 'PdfViewerLimitError'

    pdfRuntimeMock.create.mockImplementationOnce(() => {
      throw error
    })

    apiClient.defaults.adapter = async config => {
      if (config.method === 'delete') {
        released.push(config.url!)
        return ok(config, undefined)
      }

      return ok(config, {
        ...originalImageMetadata(32),
        mimeType: 'application/pdf',
        size: 257 * 1024 ** 2,
      })
    }

    render(<PreviewModal
      file={file(32, 'huge.pdf', 'application/pdf')}
      onClose={() => undefined}
    />)

    expect(await screen.findByRole('alert'))
      .toHaveTextContent('Файл слишком большой для предпросмотра.')

    expect(screen.getByRole('button', {
      name: 'Скачать оригинал',
    })).toBeEnabled()

    expect(document.querySelector('canvas')).toBeNull()

    await waitFor(() => {
      expect(released).toEqual([originalImageEndUrl(32)])
    })
  })

  it('rejects an image capability returned for a PDF candidate', async () => {
    const released: string[] = []

    apiClient.defaults.adapter = async config => {
      if (config.method === 'delete') {
        released.push(config.url!)
        return ok(config, undefined)
      }

      return ok(config, originalImageMetadata(32))
    }

    render(<PreviewModal
      file={file(32, 'wrong.pdf', 'application/pdf')}
      onClose={() => undefined}
    />)

    expect(await screen.findByRole('alert'))
      .toHaveTextContent('недоступен')

    expect(pdfRuntimeMock.create).not.toHaveBeenCalled()

    await waitFor(() => {
      expect(released).toEqual([originalImageEndUrl(32)])
    })
  })

  it('removes the PDF canvas and releases its session on owner change', async () => {
    const released: string[] = []

    tokenStorage.set({
      accessToken: 'pdf-owner',
      refreshToken: 'pdf-owner-refresh',
    })

    apiClient.defaults.adapter = async config => {
      if (config.method === 'delete') {
        released.push(config.url!)
        expect(config.headers.Authorization).toBeUndefined()
        return ok(config, undefined)
      }

      return ok(config, {
        ...originalImageMetadata(33),
        mimeType: 'application/pdf',
      })
    }

    render(<PreviewModal
      file={file(33, 'private.pdf', 'application/pdf')}
      onClose={() => undefined}
    />)

    const canvas = await screen.findByRole('img', {
      name: 'Страница PDF 1',
    }) as HTMLCanvasElement

    act(() => tokenStorage.clear())

    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)
    expect(canvas.isConnected).toBe(false)

    expect(screen.getByRole('alert'))
      .toHaveTextContent('Сеанс завершён')

    await waitFor(() => {
      expect(released).toEqual([originalImageEndUrl(33)])
    })
  })

  it('closes the PDF renderer when its worker fails after readiness', async () => {
    const released: string[] = []

    apiClient.defaults.adapter = async config => {
      if (config.method === 'delete') {
        released.push(config.url!)
        return ok(config, undefined)
      }

      return ok(config, {
        ...originalImageMetadata(34),
        mimeType: 'application/pdf',
      })
    }

    render(<PreviewModal
      file={file(34, 'worker.pdf', 'application/pdf')}
      onClose={() => undefined}
    />)

    const canvas = await screen.findByRole('img', {
      name: 'Страница PDF 1',
    }) as HTMLCanvasElement

    const onFailure = pdfRuntimeMock.create.mock.calls[0][2]

    act(() => onFailure(new Error('PDF parser worker unavailable')))

    expect(canvas.width).toBe(0)
    expect(canvas.isConnected).toBe(false)

    expect(screen.getByRole('button', {
      name: 'Повторить просмотр',
    })).toBeEnabled()

    await waitFor(() => {
      expect(released).toEqual([originalImageEndUrl(34)])
    })
  })

  it('removes the original when renewal fails and allows reopening', async () => {
    vi.useFakeTimers()

    const requests: InternalAxiosRequestConfig[] = []

    apiClient.defaults.adapter = async config => {
      requests.push(config)

      if (config.url?.endsWith('/renew')) {
        throw failure(config, 404, 'Viewer session unavailable')
      }

      return ok(
        config,
        config.method === 'delete' ? undefined : originalImageMetadata(99),
      )
    }

    const view = render(<PreviewModal
      file={file(99, 'original.png', 'image/png')}
      onClose={() => undefined}
    />)

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })

      const image = screen.getByRole('img')

      fireEvent.load(image)

      expect(image).toHaveAttribute('src', originalImageUrl(99))

      await act(async () => {
        await vi.advanceTimersByTimeAsync(300_000)
      })

      expect(screen.queryByRole('img')).not.toBeInTheDocument()

      expect(screen.getByRole('alert'))
        .toHaveTextContent('Сеанс просмотра завершён')

      expect(screen.getByRole('button', { name: 'Повторить просмотр' }))
        .toBeEnabled()

      expect(requests.map(request => request.method))
        .toEqual(['post', 'post', 'delete'])
    } finally {
      view.unmount()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })

      vi.useRealTimers()
    }
  })

  it('removes the original image and releases its session on owner change', async () => {
    const released: string[] = []
    tokenStorage.set({ accessToken: 'owner', refreshToken: 'owner-refresh' })

    apiClient.defaults.adapter = async config => {
      if (config.method === 'delete') {
        released.push(config.url!)
        expect(config.headers.Authorization).toBeUndefined()
        return ok(config, undefined)
      }
      return ok(config, originalImageMetadata(94))
    }

    render(<PreviewModal file={file(94, 'private.png', 'image/png')} onClose={() => undefined} />)
    await screen.findByRole('img')

    act(() => tokenStorage.clear())

    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Сеанс завершён')
    await waitFor(() => expect(released).toEqual([originalImageEndUrl(94)]))
  })

  it('does not render a PDF returned for an image candidate', async () => {
    const released: string[] = []

    apiClient.defaults.adapter = async config => {
      if (config.method === 'delete') {
        released.push(config.url!)
        return ok(config, undefined)
      }
      return ok(config, {
        ...originalImageMetadata(95),
        mimeType: 'application/pdf',
      })
    }

    render(<PreviewModal file={file(95, 'wrong.png', 'image/png')} onClose={() => undefined} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('недоступен')
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(document.querySelector('iframe')).toBeNull()
    await waitFor(() => expect(released).toEqual([originalImageEndUrl(95)]))
  })

  it('does not fall back to a thumbnail when the server rejects an image format', async () => {
    const requests: string[] = []
    apiClient.defaults.adapter = async config => {
      requests.push(config.url!)
      throw failure(config, 415, 'Unsupported viewer format')
    }

    render(<PreviewModal file={file(96, 'unsafe.svg', 'image/svg+xml')} onClose={() => undefined} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('недоступен')
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Скачать оригинал' })).toBeVisible()
    expect(requests).toEqual(['/viewer/96/prepare'])
  })

  it('fits a large original, zooms proportionally, selects 1:1 and resets', async () => {
    apiClient.defaults.adapter = async config => ok(
      config, config.method === 'delete' ? undefined : originalImageMetadata(33),
    )

    const user = userEvent.setup()
    render(<PreviewModal file={file(33, 'photo.png', 'image/png')} onClose={() => undefined} />)

    const image = await screen.findByRole('img', { name: 'Предпросмотр: photo.png' })
    const surface = screen.getByRole('region', { name: 'Область просмотра изображения' })

    Object.defineProperties(image, {
      naturalWidth: { configurable: true, value: 4000 },
      naturalHeight: { configurable: true, value: 2000 },
    })

    Object.defineProperties(surface, {
      clientWidth: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 600 },
    })

    fireEvent.load(image)

    expect(image).toHaveStyle({ width: '1000px' })
    expect(screen.getByText('4000 × 2000')).toBeVisible()
    expect(screen.getByRole('button', { name: 'По размеру' })).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Увеличить' }))
    expect(image).toHaveStyle({ width: '1250px', maxHeight: 'none' })
    expect(screen.getByRole('button', { name: '31%' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: 'Уменьшить' }))
    expect(image).toHaveStyle({ width: '1000px' })

    await user.click(screen.getByRole('button', { name: 'Исходный размер 1:1' }))
    expect(image).toHaveStyle({ width: '4000px', maxHeight: 'none' })
    expect(screen.getByRole('button', { name: '100%' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: '100%' }))
    expect(image).toHaveStyle({ width: '1000px' })
    expect(screen.getByRole('button', { name: 'По размеру' })).toBeDisabled()
  })

  it('expands and restores the image viewer without issuing another capability', async () => {
    const requests: string[] = []

    apiClient.defaults.adapter = async config => {
      requests.push(config.method!)
      return ok(config, config.method === 'delete' ? undefined : originalImageMetadata(97))
    }

    const user = userEvent.setup()
    render(<PreviewModal file={file(97, 'photo.png', 'image/png')} onClose={() => undefined} />)

    const image = await screen.findByRole('img')
    fireEvent.load(image)

    const dialog = document.querySelector('.preview-dialog')
    expect(dialog).not.toHaveAttribute('data-viewer-expanded')

    await user.click(screen.getByRole('button', { name: 'На весь экран' }))
    expect(dialog).toHaveAttribute('data-viewer-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Свернуть' })).toHaveAttribute('aria-pressed', 'true')

    await user.click(screen.getByRole('button', { name: 'Свернуть' }))
    expect(dialog).not.toHaveAttribute('data-viewer-expanded')
    expect(screen.getByRole('img')).toBe(image)
    expect(requests).toEqual(['post'])
  })

  it('pans an overflowing original and stops on pointer release', async () => {
    vi.stubGlobal('PointerEvent', class extends MouseEvent {
      pointerId = 1
      pointerType = 'mouse'
    })

    apiClient.defaults.adapter = async config => ok(
      config, config.method === 'delete' ? undefined : originalImageMetadata(98),
    )

    render(<PreviewModal file={file(98, 'photo.png', 'image/png')} onClose={() => undefined} />)

    const image = await screen.findByRole('img')
    const surface = screen.getByRole('region', { name: 'Область просмотра изображения' })

    Object.defineProperties(surface, {
      clientWidth: { configurable: true, value: 1000 },
      clientHeight: { configurable: true, value: 600 },
      scrollWidth: { configurable: true, value: 4000 },
      scrollHeight: { configurable: true, value: 2000 },
    })

    fireEvent.load(image)

    surface.scrollLeft = 300
    surface.scrollTop = 200

    fireEvent.pointerDown(surface, { button: 0, clientX: 100, clientY: 100 })
    expect(surface).toHaveAttribute('data-dragging', 'true')

    fireEvent.pointerMove(surface, { clientX: 150, clientY: 120 })
    expect(surface.scrollLeft).toBe(250)
    expect(surface.scrollTop).toBe(180)

    fireEvent.pointerUp(surface)
    expect(surface).not.toHaveAttribute('data-dragging')

    fireEvent.pointerMove(surface, { clientX: 200, clientY: 200 })
    expect(surface.scrollLeft).toBe(250)
    expect(surface.scrollTop).toBe(180)
  })

})

function originalImageMetadata(id: number, generation = 1) {
  const sessionId = `00000000-0000-4000-8000-${String(generation).padStart(12, '0')}`

  return {
    sessionId,
    contentPath: `/viewer/${id}/${sessionId}/content`,
    name: 'photo.png',
    mimeType: 'image/png',
    size: 72 * 1024 ** 2,
    expiresInSeconds: 900,
  }
}

function originalImageUrl(id: number, generation = 1) {
  return new URL(
    `/api/v1${originalImageMetadata(id, generation).contentPath}`,
    window.location.origin,
  ).href
}

function originalImageEndUrl(id: number, generation = 1) {
  return originalImageUrl(id, generation).replace(/\/content$/, '/session')
}

function PreviewHarness({ file: target, removeTriggerOnClose = false }: { file: FileItem; removeTriggerOnClose?: boolean }) {
  const [open, setOpen] = useState(false)
  const [showTrigger, setShowTrigger] = useState(true)
  return <>{showTrigger ? <button onClick={() => setOpen(true)} type="button">Open preview</button> : null}{open ? (
    <PreviewModal file={target} onClose={() => { if (removeTriggerOnClose) setShowTrigger(false); setOpen(false) }} />
  ) : null}</>
}

function file(id: number, name: string, mimeType = 'text/plain'): FileItem {
  return { id, name, mimeType, size: 1, isDeleted: false, isStarred: false, parentId: null, updatedAt: '2026-01-01T00:00:00Z' }
}

function ok(config: InternalAxiosRequestConfig, data: unknown): AxiosResponse {
  return { config, status: 200, statusText: 'OK', headers: new AxiosHeaders(), data: { success: true, data } }
}

function failure(config: InternalAxiosRequestConfig, status: number, message: string) {
  return new AxiosError('failed', undefined, config, undefined, {
    config, status, statusText: 'Error', headers: new AxiosHeaders(), data: { statusCode: status, message },
  })
}
