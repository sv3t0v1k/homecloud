import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError, AxiosHeaders, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { apiClient } from '../api/client'
import { ShareDialog } from './ShareDialog'

describe('ShareDialog', () => {
  beforeEach(() => {
    apiClient.defaults.adapter = undefined
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('prepares an optional photo before creating the share and sends only the prepared JPEG', async () => {
    const payloads: unknown[] = []
    apiClient.defaults.adapter = async (config) => {
      if (config.method === 'get') return ok(config, [])
      payloads.push(JSON.parse(String(config.data)))
      return ok(config, share(1, 'photo-token', 12))
    }
    let finishDecoding!: (bitmap: unknown) => void
    vi.stubGlobal('createImageBitmap', vi.fn(() => new Promise(resolve => { finishDecoding = resolve })))
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn(), fillRect: vi.fn() } as unknown as CanvasRenderingContext2D)
    const jpeg = 'data:image/jpeg;base64,/9j/2Q=='
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(jpeg)

    render(<ShareDialog onClose={vi.fn()} target={{ fileId: 12, name: 'photo.png', isFolder: false }} />)
    await screen.findByText('Для этого объекта пока нет ссылок.')
    expect(document.querySelector('.share-target-icon[data-file-kind]')).toHaveAttribute('data-file-kind', 'image')
    const create = screen.getByRole('button', { name: 'Создать ссылку' })
    const input = screen.getByLabelText('Своя обложка (необязательно)')
    await userEvent.upload(input, new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], 'cover.jpg', { type: 'image/jpeg' }))

    expect(create).toBeDisabled()
    fireEvent.submit(create.closest('form')!)
    expect(payloads).toEqual([])
    await waitFor(() => expect(finishDecoding).toBeTypeOf('function'))
    finishDecoding({ width: 2400, height: 1200, close: vi.fn() })

    expect(await screen.findByRole('img', { name: 'Предпросмотр обложки' })).toHaveAttribute('src', jpeg)
    expect(create).toBeEnabled()
    await userEvent.click(create)
    await screen.findByText('Ссылка создана.')
    expect(payloads).toEqual([{ fileId: 12, isFolder: false, expiresInDays: 7, coverImage: jpeg }])
    expect(screen.queryByRole('img', { name: 'Предпросмотр обложки' })).not.toBeInTheDocument()
  })

  it('requires an invalid photo to be removed or replaced before saving the share', async () => {
    const payloads: unknown[] = []
    apiClient.defaults.adapter = async (config) => {
      if (config.method === 'get') return ok(config, [])
      payloads.push(JSON.parse(String(config.data)))
      return ok(config, share(1, 'no-cover-token', 12))
    }
    render(<ShareDialog onClose={vi.fn()} target={{ fileId: 12, name: 'photo.png', isFolder: false }} />)
    await screen.findByText('Для этого объекта пока нет ссылок.')
    await userEvent.upload(screen.getByLabelText('Своя обложка (необязательно)'), new File(['<svg/>'], 'fake.jpg', { type: 'image/jpeg' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Выберите изображение JPG, PNG или WebP.')
    const create = screen.getByRole('button', { name: 'Создать ссылку' })
    expect(create).toBeDisabled()
    fireEvent.submit(create.closest('form')!)
    expect(payloads).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Убрать обложку' }))
    await userEvent.click(create)
    await screen.findByText('Ссылка создана.')
    expect(payloads).toEqual([{ fileId: 12, isFolder: false, expiresInDays: 7 }])
  })

  it('keeps the custom cover after a server rendering failure and explains how to retry', async () => {
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 900, height: 600, close: vi.fn() })))
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn(), fillRect: vi.fn() } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,/9j/2Q==')
    const payloads: unknown[] = []
    apiClient.defaults.adapter = async (config) => {
      if (config.method === 'get') return ok(config, [])
      payloads.push(JSON.parse(String(config.data)))
      throw new AxiosError('failed', undefined, config, undefined, {
        config, status: 503, statusText: '', headers: new AxiosHeaders(),
        data: { statusCode: 503, code: 'SHARE_COVER_UNAVAILABLE', message: 'raw renderer detail' },
      })
    }
    render(<ShareDialog onClose={vi.fn()} target={{ fileId: 12, name: 'photo.png', isFolder: false }} />)
    await screen.findByText('Для этого объекта пока нет ссылок.')
    await userEvent.upload(screen.getByLabelText('Своя обложка (необязательно)'), new File([bytes], 'cover.jpg', { type: 'image/jpeg' }))
    await screen.findByRole('img', { name: 'Предпросмотр обложки' })
    await userEvent.click(screen.getByRole('button', { name: 'Создать ссылку' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось обработать обложку. Попробуйте другое фото или создайте ссылку без обложки.')
    expect(screen.queryByText(/raw renderer detail/)).not.toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Предпросмотр обложки' })).toBeVisible()
    expect(payloads).toHaveLength(1)
  })

  it('creates a protected file share with exact policy fields and never renders the password', async () => {
    const payloads: unknown[] = []
    let shares: unknown[] = []
    apiClient.defaults.adapter = async (config) => {
      if (config.method === 'get' && config.url === '/sharing') return ok(config, shares)
      if (config.method === 'post' && config.url === '/sharing') {
        payloads.push(JSON.parse(String(config.data)))
        shares = [share(5, 'token-5', 12)]
        return ok(config, shares[0])
      }
      throw new Error(`Unexpected request: ${config.method} ${config.url}`)
    }

    render(<ShareDialog onClose={() => undefined} target={{ fileId: 12, name: 'photo.png', isFolder: false }} />)
    const user = userEvent.setup()
    await screen.findByText('Для этого объекта пока нет ссылок.')
    expect(screen.getByRole('heading', {
      name: 'Поделиться',
    })).toBeInTheDocument()

    expect(screen.getByRole('dialog', {
      name: 'Поделиться photo.png',
    })).toBeInTheDocument()

    expect(screen.getByText('photo.png')).toHaveAttribute(
      'title', 'photo.png',
    )

    await user.clear(screen.getByLabelText('Срок действия, дней'))
    await user.type(screen.getByLabelText('Срок действия, дней'), '30')
    await user.type(screen.getByLabelText('Лимит скачиваний (необязательно)'), '4')
    await user.type(screen.getByLabelText('Пароль (необязательно)'), 'secret phrase')
    await user.click(screen.getByRole('button', { name: 'Создать ссылку' }))

    expect(await screen.findByText('Ссылка создана.')).toBeInTheDocument()
    const result = screen.getByRole('region', { name: 'Новая ссылка' })
    expect(within(result).getByRole('button', { name: 'Копировать ссылку' })).toHaveFocus()
    expect(within(result).getByRole('button', { name: 'Копировать ссылку' })).toHaveClass('button--primary')
    expect(within(result).getByRole('button', { name: 'Открыть' })).toHaveClass('button--ghost')
    expect(payloads).toEqual([{ fileId: 12, isFolder: false, expiresInDays: 30, password: 'secret phrase', maxDownloads: 4 }])
    expect(screen.getByLabelText('Пароль (необязательно)')).toHaveValue('')
    expect(screen.queryByText('secret phrase')).not.toBeInTheDocument()
  })

  it('moves focus inside, traps it in both directions, closes with Escape, and restores the trigger', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, [])
    const user = userEvent.setup()
    render(<ShareHarness />)

    const trigger = screen.getByRole('button', { name: 'Open sharing' })
    await user.click(trigger)
    const close = screen.getByRole('button', { name: 'Закрыть общий доступ' })
    expect(close).toHaveFocus()

    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'Создать ссылку' })).toHaveFocus()
    await user.tab()
    expect(close).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('closes during loading and restores safely when the trigger disappears', async () => {
    apiClient.defaults.adapter = async () => await new Promise<AxiosResponse>(() => undefined)
    const user = userEvent.setup()
    render(<ShareHarness removeTriggerOnClose />)

    await user.click(screen.getByRole('button', { name: 'Open sharing' }))
    expect(screen.getByRole('button', { name: 'Закрыть общий доступ' })).toHaveFocus()
    expect(screen.getByText('Загружаем ссылки…')).toBeInTheDocument()
    await user.keyboard('{Escape}')

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Open sharing' })).not.toBeInTheDocument()
  })

  it('keeps focus trapped and closes while a share mutation is pending', async () => {
    apiClient.defaults.adapter = async (config) => {
      if (config.method === 'get') return ok(config, [])
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      return await new Promise<AxiosResponse>(() => undefined)
    }
    const user = userEvent.setup()
    render(<ShareHarness />)

    const trigger = screen.getByRole('button', { name: 'Open sharing' })
    await user.click(trigger)
    await screen.findByText('Для этого объекта пока нет ссылок.')
    await user.click(screen.getByRole('button', { name: 'Создать ссылку' }))

    const close = screen.getByRole('button', { name: 'Закрыть общий доступ' })
    await waitFor(() => expect(close).toHaveFocus())
    await user.tab({ shift: true })
    expect(screen.getByLabelText('Пароль (необязательно)')).toHaveFocus()
    await user.tab()
    expect(close).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('sends an opt-in showcase with a file from the actual folder, not the mirror ID', async () => {
    const payloads: unknown[] = []
    const folderIds: unknown[] = []
    apiClient.defaults.adapter = async (config) => {
      if (config.method === 'get') {
        if (config.url === '/files') {
          folderIds.push(config.params.parentId)
          return ok(config, [{ id: 17, name: 'Проект.pdf' }])
        }
        return ok(config, [])
      }
      payloads.push(JSON.parse(String(config.data)))
      return ok(config, share(6, 'folder-token', 91, true))
    }
    const target = { fileId: 91, folderId: 5, name: 'Docs', isFolder: true }
    render(<ShareDialog onClose={() => undefined} target={target} />)
    const user = userEvent.setup()
    const mode = await screen.findByRole('combobox', { name: 'Оформление ссылки' })
    expect(mode).toHaveValue('list')
    expect(folderIds).toEqual([])
    await user.selectOptions(mode, 'showcase')
    await user.type(screen.getByLabelText('Вступление (необязательно)'), '  Наш проект  ')
    await screen.findByRole('option', { name: 'Проект.pdf' })
    await user.selectOptions(screen.getByRole('combobox', { name: 'Главный файл (необязательно)' }), '17')
    await user.click(screen.getByRole('button', { name: 'Создать ссылку' }))
    await screen.findByText('Ссылка создана.')
    expect(folderIds).toEqual([5])
    expect(payloads).toEqual([{ fileId: 91, isFolder: true, allowUpload: false, expiresInDays: 7,
      showcase: true, showcaseIntro: 'Наш проект', showcaseFeaturedFileId: 17 }])
  })

  it('creates a folder share with the mirror file id', async () => {
    let payload: unknown
    apiClient.defaults.adapter = async (config) => {
      if (config.method === 'get') return ok(config, [])
      payload = JSON.parse(String(config.data))
      return ok(config, share(6, 'folder-token', 91, true))
    }
    render(<ShareDialog onClose={() => undefined} target={{ fileId: 91, name: 'Docs', isFolder: true }} />)
    const user = userEvent.setup()
    await screen.findByText('Для этого объекта пока нет ссылок.')
    await user.click(screen.getByRole('button', { name: 'Создать ссылку' }))
    await screen.findByText('Ссылка создана.')
    expect(payload).toEqual({ fileId: 91, isFolder: true, allowUpload: false, expiresInDays: 7 })
    expect(screen.getByRole('dialog', {
      name: 'Поделиться Docs',
    })).toBeInTheDocument()
    expect(screen.getByText('Папка', {
      exact: true,
    })).toBeInTheDocument()
  })

  it('passes upload permission only for folder links while retaining other options', async () => {
    let payload: unknown
    apiClient.defaults.adapter = async (config) => {
      if (config.method === 'get') return ok(config, [])
      payload = JSON.parse(String(config.data)); return ok(config, share(6, 'folder-token', 91, true))
    }
    render(<ShareDialog onClose={() => undefined} target={{ fileId: 91, name: 'Docs', isFolder: true }} />)
    const user = userEvent.setup()
    const toggle = await screen.findByRole('checkbox', { name: /Разрешить загрузку/ })
    expect(toggle).not.toBeChecked()
    await user.click(toggle)
    await user.type(screen.getByLabelText('Пароль (необязательно)'), 'secret')
    await user.type(screen.getByLabelText('Лимит скачиваний (необязательно)'), '3')
    await user.click(screen.getByRole('button', { name: 'Создать ссылку' }))
    await screen.findByText('Ссылка создана.')
    expect(payload).toEqual({ fileId: 91, isFolder: true, allowUpload: true, expiresInDays: 7, password: 'secret', maxDownloads: 3 })
    expect(toggle).not.toBeChecked()
  })

  it('copies, opens, and revokes an existing share before refreshing', async () => {
    let shares = [share(7, 'copy-token', 12)]
    let deleteCalls = 0
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    apiClient.defaults.adapter = async (config) => {
      if (config.method === 'get') return ok(config, shares)
      if (config.method === 'delete' && config.url === '/sharing/7') {
        deleteCalls += 1
        shares = []
        return ok(config, { message: 'revoked' })
      }
      throw new Error(`Unexpected request: ${config.method} ${config.url}`)
    }
    render(<ShareDialog onClose={() => undefined} target={{ fileId: 12, name: 'photo.png', isFolder: false }} />)
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    await user.click(await screen.findByRole('button', { name: 'Копировать ссылку' }))
    expect(writeText).toHaveBeenCalledWith('http://localhost:3000/share/copy-token')
    await user.click(screen.getByRole('button', { name: 'Открыть' }))
    expect(open).toHaveBeenCalledWith('http://localhost:3000/share/copy-token', '_blank', 'noopener,noreferrer')
    await user.click(screen.getByRole('button', { name: 'Закрыть доступ' }))
    await waitFor(() => expect(screen.getByText('Для этого объекта пока нет ссылок.')).toBeInTheDocument())
    expect(deleteCalls).toBe(1)
  })

  it('keeps the created link and revocation visible when list refresh fails', async () => {
    const dto = share(10, 'confirmed-token', 12)
    let reads = 0
    let writes = 0
    apiClient.defaults.adapter = async (config) => {
      if (config.method === 'get') {
        reads += 1
        if (reads === 1) return ok(config, [])
        if (reads === 4) return ok(config, [{ ...dto, isActive: false }])
        throw failure(config, 500, 'list request failed')
      }
      writes += 1
      return ok(config, config.method === 'post' ? dto : { message: 'revoked' })
    }
    render(<ShareDialog onClose={() => undefined} target={{ fileId: 12, name: 'photo.png', isFolder: false }} />)
    const user = userEvent.setup()
    await screen.findByText('Для этого объекта пока нет ссылок.')
    await user.click(screen.getByRole('button', { name: 'Создать ссылку' }))
    expect(await screen.findByText('Ссылка создана.')).toBeInTheDocument()
    expect(screen.getByDisplayValue(/confirmed-token$/)).toBeInTheDocument()
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось загрузить список ссылок')
    await user.click(screen.getByRole('button', { name: 'Закрыть доступ' }))
    expect(await screen.findByText('Доступ по ссылке закрыт.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Закрыть доступ' })).toBeDisabled()
    await user.click(await screen.findByRole('button', { name: 'Повторить загрузку ссылок' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Закрыть доступ' })).toBeDisabled()
    expect(writes).toBe(2)
  })

  it('separates a failed initial list load from an empty list', async () => {
    apiClient.defaults.adapter = async (config) => { throw failure(config, 500, 'list request failed') }
    render(<ShareDialog onClose={() => undefined} target={{ fileId: 12, name: 'photo.png', isFolder: false }} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось загрузить список ссылок')
    expect(screen.queryByText('Для этого объекта пока нет ссылок.')).not.toBeInTheDocument()
  })

  it('reports clipboard failure while leaving the URL visible', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, [share(9, 'still-visible', 12)])
    render(<ShareDialog onClose={() => undefined} target={{ fileId: 12, name: 'photo.png', isFolder: false }} />)
    const user = userEvent.setup()
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } })
    await user.click(await screen.findByRole('button', { name: 'Копировать ссылку' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось скопировать ссылку')
    expect(screen.getByDisplayValue(/still-visible$/)).toBeInTheDocument()
  })

  it.each([
    [400, 'File exceeds maximum shareable size', 'Размер файла превышает лимит для общего доступа'],
    [400, 'File type not allowed for sharing', 'Для этого типа файлов общий доступ недоступен'],
    [403, 'private authorization details', 'У вас нет разрешения'],
    [404, 'Share link not found', 'больше недоступны'],
    [500, 'database /private/path failed', 'Не удалось обновить доступ'],
  ])('maps sharing HTTP %s errors without exposing backend details', async (status, backendMessage, expected) => {
    apiClient.defaults.adapter = async (config) => {
      if (config.method === 'get') return ok(config, [])
      throw failure(config, status, backendMessage)
    }
    render(<ShareDialog onClose={() => undefined} target={{ fileId: 12, name: 'photo.png', isFolder: false }} />)
    const user = userEvent.setup()
    await screen.findByText('Для этого объекта пока нет ссылок.')
    await user.type(screen.getByLabelText('Пароль (необязательно)'), 'discard me')
    await user.click(screen.getByRole('button', { name: 'Создать ссылку' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(expected)
    expect(alert).not.toHaveTextContent(backendMessage)
    expect(screen.getByLabelText('Пароль (необязательно)')).toHaveValue('')
    expect(screen.queryByText('discard me')).not.toBeInTheDocument()
  })

  it('guards synchronous duplicate form submits before React renders the busy state', async () => {
    let posts = 0
    apiClient.defaults.adapter = async (config) => {
      if (config.method === 'get') return ok(config, [])
      posts += 1
      return await new Promise<AxiosResponse>(() => undefined)
    }
    render(<ShareDialog onClose={() => undefined} target={{ fileId: 12, name: 'photo.png', isFolder: false }} />)
    await screen.findByText('Для этого объекта пока нет ссылок.')
    const form = screen.getByRole('button', { name: 'Создать ссылку' }).closest('form')!
    fireEvent.submit(form); fireEvent.submit(form)
    await waitFor(() => expect(posts).toBe(1))
  })

  it('reports revoked shares and correctly disables repeated revocation', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, [{ ...share(1, 'revoked', 12), isActive: false }])
    render(<ShareDialog onClose={() => undefined} target={{ fileId: 12, name: 'photo.png', isFolder: false }} />)
    expect(await screen.findByText('Доступ закрыт')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Закрыть доступ' })).toBeDisabled()
  })

  it('uses the existing session-expiry error model for owner share listing', async () => {
    apiClient.defaults.adapter = async (config) => { throw failure(config, 401, 'raw token failure') }

    render(<ShareDialog onClose={() => undefined} target={{ fileId: 12, name: 'photo.png', isFolder: false }} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Сеанс завершён')
    expect(alert).not.toHaveTextContent('raw token failure')
  })
})

function ShareHarness({ removeTriggerOnClose = false }: { removeTriggerOnClose?: boolean }) {
  const [open, setOpen] = useState(false)
  const [showTrigger, setShowTrigger] = useState(true)
  return <>{showTrigger ? <button onClick={() => setOpen(true)} type="button">Open sharing</button> : null}{open ? (
    <ShareDialog
      onClose={() => { if (removeTriggerOnClose) setShowTrigger(false); setOpen(false) }}
      target={{ fileId: 12, name: 'photo.png', isFolder: false }}
    />
  ) : null}</>
}

function share(id: number, token: string, fileId: number, isFolder = false) {
  return { id, token, fileId, isFolder, isActive: true, expiresAt: '2099-01-01T00:00:00.000Z', downloadCount: 0, maxDownloads: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }
}

function ok<T>(config: InternalAxiosRequestConfig, data: T): AxiosResponse {
  return { data: { success: true, data }, status: 200, statusText: 'OK', headers: {}, config }
}

function failure(config: InternalAxiosRequestConfig, status: number, message: string) {
  return new AxiosError('failed', undefined, config, undefined, {
    config, status, statusText: 'Error', headers: new AxiosHeaders(), data: { statusCode: status, message },
  })
}
