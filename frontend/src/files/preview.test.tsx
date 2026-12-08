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
    // Конструктор URL должен остаться рабочим: nativeDownloadUrl создаёт new URL().
    vi.stubGlobal('URL', class extends URL {
      static override createObjectURL(blob: Blob | MediaSource) { return createObjectURL(blob) }
      static override revokeObjectURL(url: string) { revokeObjectURL(url) }
    })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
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

    await user.tab()
    expect(close).toHaveFocus()
    await user.tab({ shift: true })
    expect(close).toHaveFocus()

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

  it('creates one image object URL and revokes it on close/unmount', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, {
      type: 'image', content: { type: 'Buffer', data: pngBytes() }, mimeType: 'image/png',
    })
    const view = render(<PreviewModal file={file(4, 'photo.png', 'image/png')} onClose={() => undefined} />)

    expect(await screen.findByRole('img', { name: 'Предпросмотр: photo.png' })).toHaveAttribute('src', 'blob:preview')
    expect(createObjectURL).toHaveBeenCalledOnce()

    const image = screen.getByRole('img', {
      name: 'Предпросмотр: photo.png',
    })

    expect(screen.getByRole('status')).toHaveTextContent(
      'Загружаем предпросмотр…',
    )
    expect(image).toHaveAttribute('data-image-pending', 'true')

    fireEvent.load(image)

    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(image).not.toHaveAttribute('data-image-pending')

    view.unmount()
    expect(revokeObjectURL).toHaveBeenCalledOnce()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview')
  })

  it.each(['image', 'video'] as const)(
    'L-01: reloads a completed %s when only content generation changes',
    async type => {
      createObjectURL
        .mockReturnValueOnce('blob:old-generation')
        .mockReturnValueOnce('blob:new-generation')

      let calls = 0
      let oldSignal: AbortSignal | undefined
      let release!: () => void

      const hold = new Promise<void>(resolve => { release = resolve })
      const payload = {
        type,
        mimeType: 'image/png',
        content: { type: 'Buffer', data: pngBytes() },
      }

      const originalMetadata = {
        ...file(91, 'same-file', type === 'image' ? 'image/png' : 'video/mp4'),
        previewVersion: '00000000-0000-4000-8000-000000000001',
      }

      let metadata = originalMetadata

      apiClient.defaults.adapter = async config => {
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

        if (config.url !== '/previews/91') {
          throw new Error(`Unexpected request: ${config.url}`)
        }

        if (++calls === 1) oldSignal = config.signal as AbortSignal
        else await hold

        return ok(config, payload)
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
        expect(await screen.findByRole('img'))
          .toHaveAttribute('src', 'blob:old-generation')

        fireEvent.load(screen.getByRole('img'))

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

        expect(oldSignal?.aborted).toBe(true)
        expect(revokeObjectURL).toHaveBeenCalledWith('blob:old-generation')
        expect(screen.queryByRole('img')).not.toBeInTheDocument()

        expect(screen.getByRole('status'))
          .toHaveTextContent('Загружаем предпросмотр')

        await waitFor(() => expect(calls).toBe(2))

        release()

        expect(await screen.findByRole('img'))
          .toHaveAttribute('src', 'blob:new-generation')

        expect(onClose).not.toHaveBeenCalled()

        view.unmount()

        expect(revokeObjectURL.mock.calls).toEqual([
          ['blob:old-generation'],
          ['blob:new-generation'],
        ])
      } finally {
        release()
      }
    },
  )

  it('L-01: ignores a late response from the previous generation', async () => {
    let calls = 0
    let oldSignal: AbortSignal | undefined
    let release!: () => void

    const hold = new Promise<void>(resolve => { release = resolve })

    apiClient.defaults.adapter = async config => {
      if (++calls === 1) {
        oldSignal = config.signal as AbortSignal
        // Намеренно возвращаем результат даже после abort.
        await hold
      }

      return ok(config, {
        type: 'image',
        mimeType: 'image/png',
        content: { type: 'Buffer', data: pngBytes() },
      })
    }

    const original = {
      ...file(92, 'same.png', 'image/png'),
      previewVersion: '00000000-0000-4000-8000-000000000001',
    }

    const replacement = {
      ...original,
      previewVersion: '00000000-0000-4000-8000-000000000002',
    }

    const view = render(<PreviewModal
      file={original}
      onClose={() => undefined}
    />)

    try {
      await waitFor(() => expect(calls).toBe(1))

      view.rerender(<PreviewModal
        file={replacement}
        onClose={() => undefined}
      />)

      expect(oldSignal?.aborted).toBe(true)

      const latestImage = await screen.findByRole('img')

      expect(calls).toBe(2)
      expect(createObjectURL).toHaveBeenCalledOnce()

      await act(async () => {
        release()
        await new Promise(resolve => setTimeout(resolve, 0))
      })

      expect(screen.getByRole('img')).toBe(latestImage)
      expect(createObjectURL).toHaveBeenCalledOnce()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    } finally {
      release()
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

  it('revokes a completed private preview immediately when the owner changes', async () => {
    apiClient.defaults.adapter = async config => ok(config, {
      type: 'video', content: { type: 'Buffer', data: pngBytes() }, mimeType: 'image/png',
    })
    render(<PreviewModal file={file(42, 'private.mp4', 'video/mp4')} onClose={() => undefined} />)
    await screen.findByRole('img', { name: 'Предпросмотр: private.mp4' })
    act(() => { tokenStorage.setIfCurrent({ accessToken: 'rotated', refreshToken: 'rotated' }, tokenStorage.getEpoch()) })
    expect(screen.getByRole('img')).toBeInTheDocument()
    expect(revokeObjectURL).not.toHaveBeenCalled()
    act(() => tokenStorage.clear())
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview')
    expect(screen.getByRole('alert')).toHaveTextContent('Сеанс завершён')
  })

  it('aborts an in-flight preview immediately on owner change', async () => {
    let signal: AbortSignal | undefined
    apiClient.defaults.adapter = async config => {
      signal = config.signal as AbortSignal
      return await new Promise<AxiosResponse>(() => undefined)
    }
    render(<PreviewModal file={file(42, 'private.mp4', 'video/mp4')} onClose={() => undefined} />)
    await waitFor(() => expect(signal).toBeDefined())
    act(() => tokenStorage.clear())
    expect(signal?.aborted).toBe(true)
  })

  it('creates one video object URL and renders img for video preview', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, {
      type: 'video', content: { type: 'Buffer', data: pngBytes() }, mimeType: 'image/png',
    })
    const view = render(<PreviewModal file={file(42, 'clip.mp4', 'video/mp4')} onClose={() => undefined} />)

    const poster = await screen.findByRole('img', { name: 'Предпросмотр: clip.mp4' })
    expect(poster).toHaveAttribute('src', 'blob:preview')
    fireEvent.load(poster)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(createObjectURL).toHaveBeenCalledOnce()

    view.unmount()
    expect(revokeObjectURL).toHaveBeenCalledOnce()
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:preview')
  })

  it('leaves the loading state when the image cannot be displayed', async () => {
    apiClient.defaults.adapter = async config => ok(config, {
      type: 'image',
      content: { type: 'Buffer', data: pngBytes() },
      mimeType: 'image/png',
    })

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

  it('shows the backend unsupported result as an explicit bounded state', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, {
      type: 'unsupported', content: 'internal backend wording', mimeType: 'text/plain',
    })
    render(<PreviewModal file={file(8, 'archive.zip', 'application/zip')} onClose={() => undefined} />)

    expect(await screen.findByText('Предпросмотр недоступен для этого типа файлов.')).toBeInTheDocument()
    expect(screen.queryByText('internal backend wording')).not.toBeInTheDocument()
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

  it('does not render navigation controls without siblings', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, {
      type: 'text', content: 'solo', mimeType: 'text/plain',
    })
    render(<PreviewModal file={file(25, 'solo.txt')} onClose={() => undefined} />)

    expect(await screen.findByText('solo')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Следующий файл' })).not.toBeInTheDocument()
    expect(screen.queryByText(/из \d+/)).not.toBeInTheDocument()
  })

  it('renders a PDF inside a frame loaded through the native download capability', async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([37, 80, 68, 70]), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/native-downloads/30/prepare') return ok(config, { downloadPath: '/native-downloads/30' })
      throw new Error(`Unexpected request: ${config.url}`)
    }
    render(<PreviewModal file={file(30, 'doc.pdf', 'application/pdf')} onClose={() => undefined} />)

    const frame = await screen.findByTitle('Предпросмотр: doc.pdf')
    expect(frame.tagName).toBe('IFRAME')
    expect(frame).toHaveAttribute('src', 'blob:preview')
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(screen.queryByText('Предпросмотр недоступен для этого типа файлов.')).not.toBeInTheDocument()
  })

  it('renders an audio player for audio files', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })))
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/native-downloads/31/prepare') return ok(config, { downloadPath: '/native-downloads/31' })
      throw new Error(`Unexpected request: ${config.url}`)
    }
    render(<PreviewModal file={file(31, 'song.mp3', 'audio/mpeg')} onClose={() => undefined} />)

    await waitFor(() => expect(document.querySelector('audio')).toHaveAttribute('src', 'blob:preview'))
  })

  it('rejects oversized PDF files before fetching them', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    apiClient.defaults.adapter = async (config) => { throw new Error(`Unexpected request: ${config.url}`) }
    const oversized = { ...file(32, 'huge.pdf', 'application/pdf'), size: 60 * 1024 * 1024 }
    render(<PreviewModal file={oversized} onClose={() => undefined} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Файл слишком большой для предпросмотра.')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Скачать оригинал' })).toBeEnabled()
  })

  it('zooms an image with toolbar buttons and resets to fit', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, {
      type: 'image', content: { type: 'Buffer', data: pngBytes() }, mimeType: 'image/png',
    })
    const user = userEvent.setup()
    render(<PreviewModal file={file(33, 'photo.png', 'image/png')} onClose={() => undefined} />)

    const image = await screen.findByRole('img', { name: 'Предпросмотр: photo.png' })
    fireEvent.load(image)

    const reset = screen.getByRole('button', { name: 'По размеру' })
    expect(reset).toBeDisabled()

    await user.click(screen.getByRole('button', { name: 'Увеличить' }))
    expect(screen.getByRole('button', { name: '125%' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: 'Уменьшить' }))
    expect(screen.getByRole('button', { name: '100%' })).toBeEnabled()

    await user.click(screen.getByRole('button', { name: '100%' }))
    expect(screen.getByRole('button', { name: 'По размеру' })).toBeDisabled()
  })
})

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
