import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'

import { apiClient, refreshSession, sessionClient } from '../api/client'
import { FileBrowserPage, FileWorkspaceProvider, UploadQueueProvider, TransferCenter, TransferLauncher } from './FileBrowserPage'
import { WorkspaceDockProvider } from '../ui/WorkspaceDock'
import { tokenStorage } from '../auth/tokenStorage'
import { ITEMS_MIME } from './dragItems'
import { UploadSpeedTracker } from './uploadSpeed'
import { useExternalTransferStatus } from './externalTransferStatus'
import { rememberNfsCaptureTarget } from '../external-libraries/nfsCaptureTargets'

describe('FileBrowserPage', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks() })
  beforeEach(() => {
    apiClient.defaults.adapter = undefined
  })

  it('reveals and locates a restored object even when the current folder has a conflicting name filter', async () => {
    apiClient.defaults.adapter = async config => ok(config, config.url === '/files/folders' ? [] : [file(11, 'отчёт.txt', 1), file(12, 'другой.txt', 1)])
    function NavigateToRestored() {
      const navigate = useNavigate()
      return <button type="button" onClick={() => navigate('/files/personal', { state: { target: { kind: 'file', id: 11 } } })}>Перейти к восстановленному</button>
    }
    render(<MemoryRouter initialEntries={['/files/personal']}><FileWorkspaceProvider><NavigateToRestored /><Routes><Route path="/files/personal" element={<FileBrowserPage />} /></Routes></FileWorkspaceProvider></MemoryRouter>)
    const user = userEvent.setup()
    await screen.findByRole('button', { name: 'отчёт.txt' })
    const filter = screen.getByRole('searchbox', { name: 'Фильтр по имени в этой папке' })
    await user.type(filter, 'другой')
    expect(screen.queryByRole('button', { name: 'отчёт.txt' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Перейти к восстановленному' }))
    const item = await screen.findByRole('button', { name: 'отчёт.txt' })
    await waitFor(() => expect(item.closest('tr')).toHaveClass('is-located'))
    expect(filter).toHaveValue('')
    expect(item).toHaveFocus()
  })

  it('offers preview only for metadata-backed supported files, including content-sniffed .bin text', async () => {
    const fixtures = [
      { ...file(900, 'raw.bin', 4096), mimeType: 'application/octet-stream' },
      { ...file(901, 'safe-text.bin', 4096), mimeType: 'text/plain' },
      { ...file(902, 'paper.pdf', 4096), mimeType: 'application/pdf' },
      { ...file(903, 'photo.png', 4096), mimeType: 'image/png' },
      { ...file(904, 'clip.mp4', 4096), mimeType: 'video/mp4' },
      { ...file(905, 'archive.zip', 4096), mimeType: 'application/zip' },
      { ...file(906, 'book.docx', 4096), mimeType: 'application/zip' },
      { ...file(907, 'big.docx', 6 * 1024 ** 2), mimeType: 'application/zip' },
    ]
    let previewRequests = 0
    apiClient.defaults.adapter = async config => {
      if (config.url === '/files') return ok(config, fixtures)
      if (config.url === '/files/folders') return ok(config, [])
      if ((config.url?.includes('/previews/') && !config.url.endsWith('/thumbnail')) || config.url?.includes('/viewer/')) { previewRequests++; throw Error('Unexpected preview request') }
      throw Error(`Unexpected request: ${config.url}`)
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    const raw = await screen.findByRole('button', { name: 'raw.bin' })
    for (const n of ['raw.bin', 'archive.zip', 'big.docx']) expect(screen.queryByRole('button', { name: `Просмотреть ${n}` })).toBeNull()
    for (const n of ['safe-text.bin', 'paper.pdf', 'photo.png', 'clip.mp4', 'book.docx']) expect(screen.getByRole('button', { name: `Просмотреть ${n}` })).toBeInTheDocument()
    await user.dblClick(raw)
    raw.focus()
    await user.keyboard('{Enter}')
    expect(screen.queryByRole('dialog')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Действия: raw.bin' }))
    expect(screen.queryByRole('menuitem', { name: 'Просмотр' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Скачать' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    fireEvent.contextMenu(raw.closest('tr')!)
    expect(screen.queryByRole('menuitem', { name: 'Просмотр' })).toBeNull()
    expect(screen.getByRole('menuitem', { name: 'Скачать' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: 'Вид плиткой' }))
    expect(screen.queryByRole('button', { name: 'Просмотреть raw.bin' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Просмотреть safe-text.bin' })).toHaveAttribute('data-open-kind', 'preview')
    expect(previewRequests).toBe(0)
  })

  it('opens one unified version window from both file action menus', async () => {
    apiClient.defaults.adapter = async config => {
      if (config.url === '/files') return ok(config, [file(7, 'report.txt', 10)])
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/file-versions/7') return ok(config, {fileId:7,name:'report.txt',parentId:null,generation:null,size:10,limit:3,busy:false,versions:[]})
      throw Error(`Unexpected ${config.url}`)
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', {name:'Действия: report.txt'}))
    expect(screen.queryByRole('menuitem',{name:'История версий'})).toBeNull()
    expect(screen.queryByRole('menuitem',{name:'Заменить файл'})).toBeNull()
    await user.click(screen.getByRole('menuitem',{name:'Версии файла'}))
    expect(await screen.findByRole('button',{name:'Загрузить новую версию'})).toBeEnabled()
    expect(screen.getByRole('dialog',{name:'Версии файла'})).toHaveTextContent('Текущая версия')
    await user.click(screen.getByRole('button',{name:'Закрыть'}))
    fireEvent.contextMenu(screen.getByRole('button',{name:'report.txt'}).closest('tr')!)
    expect(screen.getByRole('menuitem',{name:'Версии файла'})).toBeInTheDocument()
    expect(screen.queryByRole('menuitem',{name:'Заменить файл'})).toBeNull()
  })

  it('asks before admission for a same-name upload, and cancellation creates no session', async () => {
    const calls: string[] = []
    apiClient.defaults.adapter = async config => {
      calls.push(config.url!)
      if (config.url === '/files') return ok(config, [file(7, 'report.txt', 10)])
      if (config.url === '/files/folders' || config.url === '/uploads/sessions') return ok(config, [])
      if (config.url === '/file-versions/7') return ok(config, {fileId:7,name:'report.txt',parentId:null,generation:null,size:10,limit:3,busy:false,versions:[]})
      throw Error(`Unexpected ${config.url}`)
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByRole('button',{name:'report.txt'})
    await user.upload(screen.getByLabelText('Выбрать файл для загрузки'), new File(['updated'],'report.txt'))
    const dialog = await screen.findByRole('dialog',{name:'Файл с таким именем уже есть'})
    expect(within(dialog).getByRole('button',{name:'Сохранить новой версией'})).toBeEnabled()
    expect(within(dialog).getByRole('button',{name:'Сохранить оба'})).toBeEnabled()
    expect(calls.filter(x=>x.startsWith('/uploads/session/'))).toEqual([])
    await user.click(within(dialog).getByRole('button',{name:'Отмена'}))
    await waitFor(()=>expect(screen.queryByRole('dialog',{name:'Файл с таким именем уже есть'})).toBeNull())
    expect(calls).not.toContain('/uploads/session')
    expect(calls).not.toContain('/uploads/session/version-admit/complete')
  })

  it('uses lazy thumbnails for GIF and supported videos while leaving other formats as icons', async () => {
    const formats = ['image/gif', 'video/mp4', 'video/webm', 'video/quicktime', 'video/x-msvideo', 'image/svg+xml']
    const observe = vi.fn()
    vi.stubGlobal('IntersectionObserver', class {
      observe = observe
      disconnect() {}
    })
    apiClient.defaults.adapter = async config => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, formats.map((mimeType, index) => ({
        ...file(100 + index, `media-${index}`, '100'), mimeType,
      })))
      throw new Error(`Thumbnail should stay lazy: ${config.url}`)
    }
    try {
      renderPage('/files/personal')
      for (let index = 0; index < formats.length; index++) {
        const row = (await screen.findByRole('button', { name: `media-${index}` })).closest('tr')!
        expect(Boolean(row.querySelector('[data-thumbnail-status]'))).toBe(index < 4)
      }
      expect(observe).toHaveBeenCalledTimes(8)
    } finally { cleanup(); vi.unstubAllGlobals() }
  })

  it('uses the same local format icon in list and tile views with no thumbnail traffic', async () => {
    const formats = [['Смета.xlsx','spreadsheet'],['Дом.vwx','cad'],['archive.zip','archive'],['notes.txt','document'],['unknown.bin','file']] as const
    apiClient.defaults.adapter = async config => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, formats.map(([name], index) => ({
        ...file(220 + index, name, '100'), mimeType: 'application/octet-stream',
      })))
      throw new Error(`Unexpected request for local icon: ${config.url}`)
    }
    renderPage('/files/personal')
    const check = async () => {
      for (const [name, kind] of formats) {
        const row = (await screen.findByRole('button', { name })).closest('tr')!
        const icon = row.querySelector('[data-file-kind]')
        expect(icon).toHaveAttribute('data-file-kind', kind)
        expect(icon).toHaveAttribute('aria-hidden', 'true')
        expect(icon?.querySelector('svg')).toBeInTheDocument()
        expect(row.querySelector('[data-thumbnail-status]')).toBeNull()
      }
    }
    await check()
    await userEvent.click(screen.getByRole('button', { name: 'Вид плиткой' }))
    await check()
  })

  it('loads root folders and files, then navigates with the FolderEntity id', async () => {
    const nestedParentIds: number[] = []
    apiClient.defaults.adapter = async (config) => {
      const parentId = config.params?.parentId as number | undefined
      if (parentId !== undefined) nestedParentIds.push(parentId)
      if (config.url === '/files/folders/7') return ok(config, folder(7, 'Documents', null))
      if (config.url === '/files/folders') {
        return ok(config, parentId ? [] : [folder(7, 'Documents', null)])
      }
      if (config.url === '/files') {
        return ok(config, parentId ? [] : [file(11, 'report.txt', '2048')])
      }
      throw new Error(`Unexpected request: ${config.url}`)
    }

    renderPage('/files/personal')
    const user = userEvent.setup()
    expect(await screen.findByText('report.txt')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Documents' }).closest('tr')).not.toHaveTextContent(/0 Б|байт/)
    expect(screen.getByRole('button', { name: 'report.txt' }).closest('tr')).toHaveTextContent('2 КБ')
    await user.dblClick(screen.getByRole('button', { name: 'Documents' }))

    expect(await screen.findByText('В этой папке пока пусто')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Documents' })).toBeInTheDocument()
    expect(nestedParentIds).toEqual([7, 7])
  })

  it('opens a folder on its first double click after the first click selects it', async () => {
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders/7') return ok(config, folder(7, 'Documents', null))
      if (config.url === '/files/folders') return ok(config, config.params?.parentId ? [] : [folder(7, 'Documents', null)])
      if (config.url === '/files') return ok(config, [])
      throw new Error(`Unexpected request: ${config.url}`)
    }
    renderPage('/files/personal')
    const button = await screen.findByRole('button', { name: 'Documents' })
    await userEvent.setup().dblClick(button)
    expect(await screen.findByRole('heading', { name: 'Documents' })).toBeInTheDocument()
  })

  it.each(['{Enter}', ' '])('opens the focused folder with %s and leaves the selection empty', async (key) => {
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders/7') return ok(config, folder(7, 'Documents', null))
      return ok(config, config.url === '/files/folders' && !config.params?.parentId ? [folder(7, 'Documents', null)] : [])
    }
    renderPage('/files/personal')
    const button = await screen.findByRole('button', { name: 'Documents' })
    button.focus()
    await userEvent.keyboard(key)
    expect(await screen.findByRole('heading', { name: 'Documents' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Выделенные объекты' })).not.toBeInTheDocument()
  })

  it('keeps modifier selection and the folder context menu available', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files/folders'
      ? [folder(7, 'A', null), folder(8, 'B', null), folder(9, 'C', null)] : [])
    renderPage('/files/personal')
    const user = userEvent.setup()
    const first = await screen.findByRole('button', { name: 'A' })
    await user.click(first)
    expect(screen.getByText('Выбрано: 1')).toBeInTheDocument()
    await user.keyboard('{Control>}')
    await user.click(screen.getByRole('button', { name: 'C' }))
    await user.keyboard('{/Control}')
    expect(screen.getByText('Выбрано: 2')).toBeInTheDocument()
    await user.keyboard('{Meta>}')
    await user.click(first)
    await user.keyboard('{/Meta}')
    expect(screen.getByText('Выбрано: 1')).toBeInTheDocument()
    await user.keyboard('{Shift>}')
    await user.click(screen.getByRole('button', { name: 'B' }))
    await user.keyboard('{/Shift}')
    expect(screen.getByText('Выбрано: 3')).toBeInTheDocument()
    fireEvent.contextMenu(first.closest('tr')!)
    expect(screen.getByRole('menuitem', { name: 'Открыть' })).toBeInTheDocument()
  })

  it('exposes Liquid Selection Dock actions and clears selection without deleting files', async () => {
    apiClient.defaults.adapter = async config => ok(
      config,
      config.url === '/files/folders'
        ? [folder(7, 'A', null), folder(8, 'B', null)]
        : [],
    )

    renderPage('/files/personal')
    const user = userEvent.setup()

    const first = await screen.findByRole('button', {
      name: 'A',
    })

    expect(screen.queryByRole('region', {
      name: 'Выделенные объекты',
    })).not.toBeInTheDocument()

    await user.click(first)

    const dock = screen.getByRole('region', {
      name: 'Выделенные объекты',
    })

    expect(dock).toHaveClass('liquid-selection-dock')

    expect(within(dock).getByText('Выбрано: 1')).toBeInTheDocument()

    expect(within(dock).queryByRole('button', {
      name: 'Скачать ZIP',
    })).not.toBeInTheDocument()

    const selectAll = within(dock).getByRole('button', { name: 'Выбрать всё' })
    expect(selectAll.querySelector('svg')).toHaveClass('lucide-check-check')
    await user.click(selectAll)

    expect(within(dock).getByText('Выбрано: 2')).toBeInTheDocument()

    expect(within(dock).getByRole('button', {
      name: 'Скачать ZIP',
    })).toBeEnabled()

    await user.click(within(dock).getByRole('button', {
      name: 'Снять выделение',
    }))

    expect(screen.queryByRole('region', {
      name: 'Выделенные объекты',
    })).not.toBeInTheDocument()

    expect(screen.getByRole('button', {
      name: 'A',
    })).toBeInTheDocument()

    expect(screen.getByRole('button', {
      name: 'B',
    })).toBeInTheDocument()

    expect(screen.getByRole('checkbox', {
      name: 'Выбрать A',
    })).not.toBeChecked()

    expect(screen.getByRole('checkbox', {
      name: 'Выбрать B',
    })).not.toBeChecked()
  })

  it('clears selection on empty workspace clicks without affecting files or modal actions', async () => {
    apiClient.defaults.adapter = async config => ok(
      config,
      config.url === '/files/folders'
        ? [folder(7, 'A', null), folder(8, 'B', null)]
        : [],
    )

    renderPage('/files/personal')
    const user = userEvent.setup()

    const first = await screen.findByRole('button', {
      name: 'A',
    })

    const page = screen.getByRole('region', {
      name: 'Мои файлы',
    })

    await user.click(first)

    expect(screen.getByText('Выбрано: 1')).toBeInTheDocument()

    // Interactive toolbar actions must preserve selection.
    await user.click(screen.getByRole('button', {
      name: 'Вид плиткой',
    }))

    expect(screen.getByText('Выбрано: 1')).toBeInTheDocument()

    // Empty grid space clears the selected object.
    await user.click(page.querySelector('tbody')!)

    expect(screen.queryByRole('region', {
      name: 'Выделенные объекты',
    })).not.toBeInTheDocument()

    await user.click(first)

    await user.click(screen.getByRole('button', {
      name: 'В корзину',
    }))

    const dialog = screen.getByRole('dialog', {
      name: 'Переместить выбранное в корзину?',
    })

    // Clicking inside the dialog does not dismiss it.
    await user.click(within(dialog).getByRole('heading'))

    expect(dialog).toBeInTheDocument()

    // Backdrop dismisses only the dialog.
    await user.click(dialog.closest('.dialog-overlay')!)

    expect(dialog).not.toBeInTheDocument()
    expect(screen.getByText('Выбрано: 1')).toBeInTheDocument()

    // A separate background click clears the selection.
    await user.click(page)

    expect(screen.queryByRole('region', {
      name: 'Выделенные объекты',
    })).not.toBeInTheDocument()

    expect(screen.getByRole('checkbox', {
      name: 'Выбрать A',
    })).not.toBeChecked()

    expect(screen.getByRole('button', {
      name: 'A',
    })).toBeInTheDocument()

    expect(screen.getByRole('button', {
      name: 'B',
    })).toBeInTheDocument()
  })

  it('reconstructs named breadcrumbs on a direct nested load', async () => {
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders/9') return ok(config, folder(9, 'Child', 3))
      if (config.url === '/files/folders/3') return ok(config, folder(3, 'Parent', null))
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, [file(20, 'inside.txt', 12)])
      throw new Error(`Unexpected request: ${config.url}`)
    }

    renderPage('/files/folders/9')

    const breadcrumb = await screen.findByRole('navigation', { name: 'Путь к папке' })
    expect(breadcrumb).toHaveTextContent('Мои файлы/Parent/Child')
    expect(screen.getByText('inside.txt')).toBeInTheDocument()
  })

  it('shows a recoverable whole-directory error and retries both lists', async () => {
    let fileCalls = 0
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') {
        fileCalls += 1
        if (fileCalls === 1) throw serverError(config)
        return ok(config, [])
      }
      throw new Error(`Unexpected request: ${config.url}`)
    }

    renderPage('/files/personal')
    const user = userEvent.setup()
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось выполнить операцию')
    await user.click(screen.getByRole('button', { name: 'Повторить' }))

    expect(await screen.findByText('В этой папке пока пусто')).toBeInTheDocument()
    expect(fileCalls).toBe(2)
  })

  it('rejects malformed folder ids without making a request', async () => {
    let calls = 0
    apiClient.defaults.adapter = async (config) => {
      calls += 1
      return ok(config, [])
    }

    renderPage('/files/folders/12junk')

    expect(await screen.findByRole('alert')).toHaveTextContent('Некорректный адрес папки')
    expect(calls).toBe(0)
  })

  it.each([
    [404, 'не существует или недоступна'],
    [403, 'нет доступа'],
  ])('renders a distinct access state for HTTP %s', async (status, message) => {
    apiClient.defaults.adapter = async (config) => {
      throw responseFailure(config, status)
    }

    renderPage('/files/folders/7')

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.queryByRole('button', { name: 'Повторить' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'К моим файлам' })).toBeInTheDocument()
  })

  it('uploads into the current folder and refreshes its listing after completion', async () => {
    let completed = false
    const sessionPayloads: unknown[] = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders/9') return ok(config, folder(9, 'Child', null))
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') {
        return ok(config, completed ? [file(31, 'new.png', 4, 9)] : [])
      }
      if (config.url === '/uploads/limits') return ok(config, { maxFileBytes: 1099511627776, maxActiveBytes: 2199023255552, maxChunkBytes: 52428800, maxChunks: 100000, remainingActiveBytes: 2199023255552, quotaRemainingBytes: 107374182400, effectiveMaxFileBytes: 107374182400 })
      if (config.url === '/uploads/session') {
        sessionPayloads.push(JSON.parse(String(config.data)))
        return created(config, { uploadId: 'upload-1', totalChunks: 1 })
      }
      if (config.url === '/uploads/session/upload-1/chunk') return ok(config, {})
      if (config.url === '/uploads/session/upload-1/complete') {
        completed = true
        return ok(config, file(31, 'new.png', 4, 9))
      }
      throw new Error(`Unexpected request: ${config.url}`)
    }

    renderPage('/files/folders/9')
    const user = userEvent.setup()
    await screen.findByText('В этой папке пока пусто')
    const selected = new File([new Uint8Array([1, 2, 3, 4])], 'new.png', { type: 'image/png' })
    await user.upload(screen.getByLabelText('Выбрать файл для загрузки'), selected)

    await waitFor(() => expect(screen.getByRole('listitem', { name: 'Загрузка: new.png' })).toHaveTextContent('Готово'))
    expect(screen.getByRole('listitem', { name: 'Загрузка: new.png' })).toHaveTextContent('Готово')
    const completedCard = screen.getByRole('listitem', {
      name: 'Загрузка: new.png',
    })

    expect(completedCard).toHaveAttribute(
      'data-upload-state', 'completed',
    )
    expect(completedCard).toHaveTextContent('· 4 Б')
    expect(completedCard).toHaveTextContent('Куда: Мои файлы / ')

    expect(screen.getByRole('progressbar', {
      name: 'Прогресс: new.png',
    })).toHaveAttribute('value', '100')
    expect(screen.queryByText(/Принято сервером:/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Очистить завершённые' }))
    expect(screen.queryByLabelText('Загрузки')).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'new.png' })).toBeInTheDocument()
    expect(sessionPayloads).toEqual([{ filename: 'new.png', totalSize: 4, chunkSize: 10 * 1024 * 1024, parentId: 9 }])
    await user.upload(screen.getByLabelText('Выбрать файл для загрузки'), selected)
    const conflict = await screen.findByRole('dialog',{name:'Файл с таким именем уже есть'})
    expect(sessionPayloads).toHaveLength(1)
    await user.click(within(conflict).getByRole('button',{name:'Сохранить оба'}))
    await waitFor(() => expect(sessionPayloads).toHaveLength(2))
    expect(sessionPayloads[1]).not.toHaveProperty('replacementFileId')
  })

  it('resolves each restored destination once and keeps identical filenames distinguishable', async () => {
    const lookups: string[] = []
    const storageKey = 'homecloud.uploads.v1.owner.971'
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/uploads/sessions') return ok(config, [71, 72, 71].map((parentId, index) => ({
        parentId, uploadId: `session-${index}`, filename: 'report.txt', totalSize: 1, totalChunks: 1, chunkSize: 10, uploadedSize: 0,
      })))
      lookups.push(config.url!)
      if (config.url === '/files/folders/71') return ok(config, folder(71, 'Архив', 90))
      throw responseFailure(config, 404)
    }
    const view = render(<UploadQueueProvider ownerId={971}><span /></UploadQueueProvider>)
    try {
      await waitFor(() => expect(screen.getAllByText('Куда: Архив · №71')).toHaveLength(2))
      expect(screen.getByText('Куда: Папка №72')).toBeVisible()
      expect(lookups).toEqual(['/files/folders/71', '/files/folders/72'])
      expect(localStorage.getItem(storageKey)).not.toContain('Архив')
    } finally { view.unmount(); localStorage.removeItem(storageKey) }
  })

  it('keeps restored transfer totals and distinguishes bytes accepted from actual publication', async () => {
    const owner=972, storageKey='homecloud.uploads.v1.owner.'+owner
    const base={chunkSize:5,status:'uploading',expiresAt:'2030-01-01T00:00:00Z'}
    const sessions=[
      {...base,uploadId:'accepted',filename:'complete.bin',totalSize:10,totalChunks:2,uploadedSize:10},
      {...base,uploadId:'partial',filename:'partial.bin',totalSize:20,totalChunks:4,uploadedSize:5},
    ]
    apiClient.defaults.adapter = async config => {
      if(config.url==='/uploads/sessions') return ok(config,sessions)
      throw new Error('Unexpected request '+config.url)
    }
    const view=render(<UploadQueueProvider ownerId={owner}><span/></UploadQueueProvider>)
    try {
      const row=await screen.findByRole('listitem',{name:'Загрузка: complete.bin'})
      const summary=screen.getByRole('button',{name:'Пульт загрузок'})
      expect(summary).toHaveTextContent('15 Б из 30 Б')
      expect(summary).toHaveTextContent('50%')
      expect(summary).toHaveTextContent('Готово: 0 из 2')
      expect(row).toHaveTextContent('Все части переданы')
      expect(within(row).getByRole('progressbar')).toHaveValue(99)
      expect(row).toHaveTextContent('Сохранение ещё не подтверждено')
      expect(within(row).getByRole('button',{name:'Завершить сохранение: complete.bin'})).toBeEnabled()
      const partial=screen.getByRole('listitem',{name:'Загрузка: partial.bin'})
      expect(within(partial).getByRole('progressbar')).toHaveValue(25)
      expect(partial).toHaveTextContent('5 Б из 20 Б')
      expect(within(partial).getByLabelText('Исходный файл: partial.bin')).toBeEnabled()
      expect(summary).not.toHaveTextContent('Мбит/с')
    } finally {view.unmount();localStorage.removeItem(storageKey)}
  })

  it('accepts a mixed multi-select batch and isolates an empty-file failure', async () => {
    const sessions = new Map<string, { name: string; size: number }>()
    const createdNames: string[] = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files' || config.url === '/files/folders') return ok(config, [])
      if (config.url === '/uploads/limits') return ok(config, { effectiveMaxFileBytes: 1000, maxChunkBytes: 10485760, maxChunks: 100000 })
      if (config.url === '/uploads/session') {
        const payload = JSON.parse(String(config.data)) as { filename: string; totalSize: number }
        createdNames.push(payload.filename)
        const uploadId = `batch-${createdNames.length}`
        sessions.set(uploadId, { name: payload.filename, size: payload.totalSize })
        return created(config, { uploadId, totalChunks: 1 })
      }
      if (config.url?.endsWith('/chunk')) return ok(config, {})
      if (config.url?.endsWith('/complete')) {
        const id = config.url.split('/')[3]
        const session = sessions.get(id)!
        return ok(config, file(createdNames.indexOf(session.name) + 1, session.name, session.size))
      }
      throw new Error(`Unexpected request: ${config.url}`)
    }
    renderPage('/files/personal')
    await screen.findByText('В этой папке пока пусто')
    const picker = screen.getByLabelText('Выбрать файл для загрузки')
    expect(picker).toHaveAttribute('multiple')
    expect(picker).not.toHaveAttribute('accept')
    const names = ['artifact.bin', 'unknown.xyzabc', 'noextension', 'misleading.jpg', 'small.txt']
    const user = userEvent.setup()
    await user.upload(picker, [...names.map((name) => new File([new Uint8Array([0, 255, 1])], name, { type: 'application/octet-stream' })), new File([], 'empty.bin')])
    for (const name of names) await waitFor(() => expect(screen.getByRole('listitem', { name: `Загрузка: ${name}` })).toHaveTextContent('Готово'))
    expect(createdNames.sort()).toEqual([...names].sort())
    expect(screen.getByRole('alert')).toHaveTextContent('Пустые файлы пока не поддерживаются')
    expect(screen.getByRole('progressbar', { name: 'Прогресс: artifact.bin' })).toHaveAttribute('value', '100')
    await user.click(screen.getByRole('button', { name: 'Очистить завершённые' }))
    expect(screen.getByRole('listitem', { name: 'Загрузка: empty.bin' })).toBeVisible()
    const emptyRow = screen.getByRole('listitem', { name: 'Загрузка: empty.bin' })
    expect(emptyRow).not.toHaveAttribute('data-all-accepted')
    expect(emptyRow).not.toHaveTextContent('Сохранение ещё не подтверждено')
    expect(screen.queryByRole('listitem', { name: 'Загрузка: artifact.bin' })).not.toBeInTheDocument()
  })

  it('drops multiple files into the current folder queue and prevents browser navigation', async () => {
    const targets: number[] = []
    let sequence = 0
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders/9') return ok(config, folder(9, 'Drop target', null))
      if (config.url === '/files' || config.url === '/files/folders') return ok(config, [])
      if (config.url === '/uploads/limits') return ok(config, { effectiveMaxFileBytes: 1000, maxChunkBytes: 10485760, maxChunks: 100000 })
      if (config.url === '/uploads/session') { targets.push(JSON.parse(String(config.data)).parentId); return created(config, { uploadId: `drop-${++sequence}`, totalChunks: 1 }) }
      if (config.url?.endsWith('/chunk')) return ok(config, {})
      if (config.url?.endsWith('/complete')) return ok(config, file(sequence, 'stored.bin', 2, 9))
      throw new Error(`Unexpected request: ${config.url}`)
    }
    renderPage('/files/folders/9')
    const page = await screen.findByRole('region', { name: 'Drop target' })
    const files = [new File([new Uint8Array([0, 1])], 'drop-a.bin'), new File(['ab'], 'drop-b.unknown')]
    const dataTransfer = { types: ['Files'], files, items: [], dropEffect: 'none' }
    fireEvent.dragEnter(page, { dataTransfer })
    expect(screen.getByText(/Отпустите файлы/)).toBeInTheDocument()
    const dropped = fireEvent.drop(page, { dataTransfer })
    expect(dropped).toBe(false)
    await waitFor(() => expect(targets).toEqual([9, 9]))
    await waitFor(() => expect(screen.getByRole('listitem', { name: 'Загрузка: drop-a.bin' })).toHaveTextContent('Готово'))
    await waitFor(() => expect(screen.getByRole('listitem', { name: 'Загрузка: drop-b.unknown' })).toHaveTextContent('Готово'))
    expect(screen.queryByText(/Отпустите файлы/)).not.toBeInTheDocument()
    expect(screen.getByLabelText('Выбрать файл для загрузки')).toBeEnabled()
  })

  it('rejects malformed folder entries before creating sessions', async () => {
    let sessions = 0
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/uploads/session') sessions++
      return ok(config, [])
    }
    renderPage('/files/personal')
    const page = await screen.findByRole('region', { name: 'Мои файлы' })
    fireEvent.drop(page, { dataTransfer: { types: ['Files'], files: [], items: [{ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }), getAsFile: () => null }] } })
    expect(await screen.findByRole('alert')).toHaveTextContent('Путь должен быть относительным')
    expect(sessions).toBe(0)
  })

  it('selects with one click, opens on double click, supports range selection and context actions', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files' ? [file(11, 'first.txt', 1), file(12, 'second.txt', 1)] : [])
    renderPage('/files/personal')
    const user = userEvent.setup()
    const first = await screen.findByRole('button', { name: 'first.txt' })
    await user.click(first)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Выбрать first.txt' })).toBeChecked()
    await user.keyboard('{Shift>}')
    await user.click(screen.getByRole('button', { name: 'second.txt' }))
    await user.keyboard('{/Shift}')
    expect(screen.getByText('Выбрано: 2')).toBeInTheDocument()
    fireEvent.contextMenu(first.closest('tr')!)
    expect(screen.getByRole('menuitem', { name: 'Просмотр' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await user.dblClick(first)
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByLabelText('Поиск в текущей папке')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'first.txt' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'second.txt' })).toBeInTheDocument()
  })

  it('walks directory drops including empty subfolders and automatically uploads to the captured target', async () => {
    const targets: unknown[] = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders' && config.method === 'post') { targets.push(JSON.parse(String(config.data))); return created(config, { id: targets.length === 1 ? 300 : 310, folderId: targets.length === 1 ? 30 : 31 }) }
      if (config.url === '/files' || config.url === '/files/folders') return ok(config, [])
      if (config.url === '/uploads/limits') return ok(config, { effectiveMaxFileBytes: 1000, maxChunkBytes: 10485760, maxChunks: 100000 })
      if (config.url === '/uploads/session') { targets.push(JSON.parse(String(config.data))); return created(config, { uploadId: 'tree', totalChunks: 1 }) }
      if (config.url?.endsWith('/chunk')) return ok(config, {})
      if (config.url?.endsWith('/complete')) return ok(config, file(1, 'leaf.txt', 2, 30))
      throw new Error(`Unexpected request: ${config.url}`)
    }
    renderPage('/files/personal')
    await screen.findByText('В этой папке пока пусто')
    const directory = (name: string, children: unknown[]) => ({ name, isDirectory: true, createReader: () => { let read = false; return { readEntries: (resolve: (entries: unknown[]) => void) => { resolve(read ? [] : children); read = true } } } })
    const root = directory('tree', [directory('empty', []), { name: 'leaf.txt', isDirectory: false, file: (resolve: (file: File) => void) => resolve(new File(['ab'], 'leaf.txt')) }])
    fireEvent.drop(screen.getByRole('region', { name: 'Мои файлы' }), { dataTransfer: { types: ['Files'], files: [], items: [{ webkitGetAsEntry: () => root }] } })
    await waitFor(() => expect(screen.getByRole('listitem', { name: 'Загрузка: leaf.txt' })).toHaveTextContent('Готово'))
    expect(targets).toEqual([{ name: 'tree' }, { name: 'empty', parentId: 30 }, expect.objectContaining({ filename: 'leaf.txt', parentId: 30 })])
    await userEvent.click(screen.getByRole('button', { name: 'Пульт загрузок' }))
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Пульт загрузок' }))
    expect(screen.getByRole('progressbar')).toBeInTheDocument()
  })

  it('offers deep sibling destinations and excludes a moved folder subtree', async () => {
    const mutations: unknown[] = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders/7') return ok(config, folder(7, 'Source', null))
      if (config.url === '/files/folders' && config.method === 'get') {
        const parent = config.params?.parentId
        return ok(config, parent === undefined ? [folder(7, 'Source', null), folder(8, 'Sibling', null)] : parent === 7 ? [folder(9, 'Moving', 7)] : parent === 8 ? [folder(10, 'Deep', 8)] : parent === 9 ? [folder(11, 'Child', 9)] : [])
      }
      if (config.url === '/files') return ok(config, [file(20, 'inside.txt', 4)])
      if (config.url === '/files/20/move') { mutations.push(JSON.parse(String(config.data))); return ok(config, {}) }
      throw new Error(`Unexpected request: ${config.url}`)
    }
    renderPage('/files/folders/7')
    const user = userEvent.setup()
    await chooseAction(user, 'inside.txt', 'Переместить')
    const firstTree = await screen.findByRole('group', { name: 'Папка назначения' })
    expect(within(firstTree).queryByRole('button', { name: 'Deep' })).toBeNull()
    await user.click(await within(firstTree).findByRole('button', { name: 'Развернуть: Sibling' }))
    await user.click(within(firstTree).getByRole('button', { name: 'Deep' }))
    await user.click(screen.getByRole('button', { name: 'Переместить' }))
    await waitFor(() => expect(mutations).toContainEqual({ targetParentId: 10 }))
    await chooseAction(user, 'Moving', 'Переместить')
    const secondTree = await screen.findByRole('group', { name: 'Папка назначения' })
    await user.click(await within(secondTree).findByRole('button', { name: 'Развернуть: Source' }))
    await within(secondTree).findByText('В папке «Source» нет доступных подпапок.')
    expect(within(secondTree).queryByRole('button', { name: 'Moving' })).not.toBeInTheDocument()
    expect(within(secondTree).queryByRole('button', { name: 'Child' })).not.toBeInTheDocument()
  })

  it('keeps the selected destination usable while a different branch fails and retries locally', async () => {
    const reads: (number | undefined)[] = []
    let fail = true
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files') return ok(config, [file(1, 'source.txt', 5)])
      if (config.url === '/files/folders') {
        const parent = config.params?.parentId
        reads.push(parent)
        if (!parent) return ok(config, [folder(2, 'Снимки', null), folder(3, 'Архив', null)])
        if (parent === 3 && fail) throw serverError(config)
        return ok(config, [folder(4, 'Весна', 3)])
      }
      throw new Error('unexpected request')
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await chooseAction(user, 'source.txt', 'Копировать')
    const dialog = within(screen.getByRole('dialog'))
    await user.click(await dialog.findByRole('button', { name: 'Снимки' }))
    const before = reads.length
    await user.click(dialog.getByRole('button', { name: 'Развернуть: Архив' }))
    expect(await dialog.findByRole('alert')).toHaveTextContent('Архив')
    expect(dialog.getByText('Выбрано: Мои файлы / Снимки')).toBeVisible()
    expect(dialog.getByRole('button', { name: 'Копировать' })).toBeEnabled()
    fail = false
    await user.click(dialog.getByRole('button', { name: 'Повторить' }))
    expect(await dialog.findByRole('button', { name: 'Весна' })).toBeEnabled()
    expect(reads.slice(before)).toEqual([3, 3])
  })

  it.each([
    [403, 'Storage quota exceeded', 'Недостаточно места'],
    [404, 'Destination folder unavailable', 'Папка назначения недоступна'],
    [400, 'Chunk already uploaded with different content', 'Содержимое частей не совпало'],
    [429, 'Too many requests', 'Сервер ограничил частоту запросов. Подождите и продолжите.'],
  ])('maps upload failure %i to an actionable message', async (status, message, expectedMessage) => {
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders' || config.url === '/files') return ok(config, [])
      if (config.url === '/uploads/limits') return ok(config, { maxFileBytes: 1099511627776, maxActiveBytes: 2199023255552, maxChunkBytes: 52428800, maxChunks: 100000, remainingActiveBytes: 2199023255552, quotaRemainingBytes: 107374182400, effectiveMaxFileBytes: 107374182400 })
      if (config.url === '/uploads/session') {
        throw responseFailure(config, status, message)
      }
      throw new Error(`Unexpected request: ${config.url}`)
    }

    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByText('В этой папке пока пусто')
    await user.upload(
      screen.getByLabelText('Выбрать файл для загрузки'),
      new File([new Uint8Array([1])], 'small.png', { type: 'image/png' }),
    )

    expect(await screen.findByRole('alert')).toHaveTextContent(expectedMessage)
    expect(screen.getByRole('button', { name: 'Продолжить: small.png' })).toBeEnabled()
  })

  it('shows an ordinary HDD wait in the owner upload dock, with Pause available before the next attempt', async () => {
    apiClient.defaults.adapter = async (config) => {
      if (['/files/folders', '/files', '/uploads/sessions'].includes(config.url!)) return ok(config, [])
      if (config.url === '/uploads/limits') return ok(config, { effectiveMaxFileBytes: 100, maxChunkBytes: 10485760, maxChunks: 100000 })
      if (config.url === '/uploads/session') return created(config, { uploadId: 'held', totalChunks: 1 })
      if (config.url?.endsWith('/chunk')) return ok(config, {})
      if (config.url?.endsWith('/complete')) {
        throw responseFailure(config, 503, 'SSD finalization is busy', 'SSD_FINALIZATION_BUSY')
      }
      throw Error(`Unexpected request: ${config.url}`)
    }
    const view = renderPage('/files/personal'); await screen.findByText('В этой папке пока пусто')
    const user = userEvent.setup()
    await user.upload(screen.getByLabelText('Выбрать файл для загрузки'), new File(['x'], 'hdd.txt'))
    expect(await screen.findByText('Ожидает записи на HDD')).toBeVisible()
    expect(screen.queryByText('Требуется действие')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Пауза: hdd.txt' }))
    expect(await screen.findByRole('button', { name: 'Продолжить: hdd.txt' })).toBeEnabled()
    view.unmount()
  })
  it('rejects an oversized automatic upload before creating a session', async () => {
    let sessionCalls = 0
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders' || config.url === '/files') return ok(config, [])
      if (config.url === '/uploads/limits') return ok(config, { maxFileBytes: 100, maxActiveBytes: 100, maxChunkBytes: 10, maxChunks: 10, remainingActiveBytes: 100, quotaRemainingBytes: 1, effectiveMaxFileBytes: 1 })
      if (config.url === '/uploads/session') sessionCalls += 1
      throw new Error(`Unexpected request: ${config.url}`)
    }
    renderPage('/files/personal')
    await screen.findByText('В этой папке пока пусто')
    const user = userEvent.setup()
    await user.upload(screen.getByLabelText('Выбрать файл для загрузки'), new File(['ab'], 'too-large.txt', { type: 'text/plain' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('превышает доступную квоту')
    expect(screen.getByRole('button', { name: 'Продолжить: too-large.txt' })).toBeEnabled()
    expect(sessionCalls).toBe(0)
  })

  it('prepares native download for a file larger than the old browser cap', async () => {
    let downloadRequests = 0
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, [file(44, 'archive.zip', 53687091200)])
      if (config.url === '/native-downloads/44/prepare') { downloadRequests += 1; return ok(config, { downloadPath: '/native-downloads/44' }) }
      throw new Error(`Unexpected request: ${config.url}`)
    }
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    renderPage('/files/personal')
    const user = userEvent.setup()
    await chooseAction(user, 'archive.zip', 'Скачать')
    await waitFor(() => expect(downloadRequests).toBe(1))
    expect(click).toHaveBeenCalledOnce()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows the file download notice outside the actions cell in list and grid views with a long name and selection', async () => {
    const name = `${'длинное-название-'.repeat(12)}.txt`
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, [file(44, name, 2048), file(45, 'second.txt', 1024)])
      if (config.url === '/native-downloads/44/prepare') return ok(config, { downloadPath: '/native-downloads/44' })
      throw new Error(`Unexpected request: ${config.url}`)
    }
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByRole('button', { name })
    await user.click(screen.getByRole('checkbox', { name: `Выбрать ${name}` }))
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать second.txt' }))
    expect(screen.getByText('Выбрано: 2')).toBeInTheDocument()

    await chooseAction(user, name, 'Скачать')
    const notice = await screen.findByRole('status', { name: '' })
    expect(notice).toHaveTextContent('Скачивание передано браузеру')
    expect(notice.querySelector('[data-success-mark]')).toBeNull()
    expect(notice.closest('table')).toBeNull()
    expect(screen.getByRole('button', { name: 'Скачать ZIP' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Вид плиткой' }))
    expect(notice.closest('table')).toBeNull()
    expect(screen.getByText('Выбрано: 2')).toBeInTheDocument()
    expect(click).toHaveBeenCalledOnce()
  })

  it('clears an earlier download notice when the next attempt fails', async () => {
    let attempts = 0
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, [file(44, 'report.txt', 2048)])
      if (config.url === '/native-downloads/44/prepare') {
        attempts += 1
        if (attempts === 1) return ok(config, { downloadPath: '/native-downloads/44' })
        throw responseFailure(config, 403, 'Forbidden')
      }
      throw new Error(`Unexpected request: ${config.url}`)
    }
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByRole('button', { name: 'report.txt' })
    await chooseAction(user, 'report.txt', 'Скачать')
    expect(await screen.findByRole('status')).toHaveTextContent('Скачивание передано браузеру')
    await chooseAction(user, 'report.txt', 'Скачать')
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.queryByText('Скачивание передано браузеру. Состояние смотрите в его загрузках.')).not.toBeInTheDocument()
  })

  it('downloads a mixed selection as one ZIP and prevents duplicate preparation', async () => {
    const capability = '0123456789abcdef0123456789abcdef'
    let prepareCalls = 0
    let finishPrepare!: () => void
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [folder(7, 'Documents', null)])
      if (config.url === '/files') return ok(config, [file(44, 'report.txt', 2048)])
      if (config.url === '/files/download-archives/prepare') {
        prepareCalls += 1
        expect(JSON.parse(String(config.data))).toEqual({ items: [{ kind: 'folder', id: 7 }, { kind: 'file', id: 44 }] })
        return await new Promise<AxiosResponse>((resolve) => { finishPrepare = () => resolve(ok(config, { downloadPath: `/native-download-archives/${capability}` })) })
      }
      throw new Error(`Unexpected request: ${config.url}`)
    }
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByRole('button', { name: 'report.txt' })
    expect(screen.queryByRole('button', { name: 'Скачать ZIP' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать Documents' }))
    expect(screen.queryByRole('button', { name: 'Скачать ZIP' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать report.txt' }))
    await user.click(screen.getByRole('button', { name: 'Скачать ZIP' }))
    expect(screen.getByRole('button', { name: 'Подготавливаем ZIP…' })).toBeDisabled()
    expect(prepareCalls).toBe(1)
    finishPrepare()
    const notice = await screen.findByRole('status')
    expect(notice).toHaveTextContent('ZIP передан браузеру')
    expect(notice.querySelector('[data-success-mark]')).toBeNull()
    expect(click).toHaveBeenCalledOnce()
  })

  it('shows ZIP access errors without changing the selection', async () => {
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [folder(7, 'Documents', null)])
      if (config.url === '/files') return ok(config, [file(44, 'report.txt', 2048)])
      if (config.url === '/files/download-archives/prepare') throw responseFailure(config, 403, 'Forbidden')
      throw new Error(`Unexpected request: ${config.url}`)
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByRole('button', { name: 'report.txt' })
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать Documents' }))
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать report.txt' }))
    await user.click(screen.getByRole('button', { name: 'Скачать ZIP' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Нет доступа к одному из выбранных объектов')
    expect(screen.getByText('Выбрано: 2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Скачать ZIP' })).toBeEnabled()
  })

  it('separates personal and external transfer counts in the transfer center summary', async () => {
    tokenStorage.set({ accessToken: 'owner', refreshToken: 'refresh' })
    apiClient.defaults.adapter = async config => {
      if (config.url === '/uploads/sessions') return ok(config, [])
      throw new Error('Unexpected request: ' + config.url)
    }
    function ExternalOperation() {
      useExternalTransferStatus('Операция NAS', true, false)
      return null
    }
    const view = render(<UploadQueueProvider centerMode ownerId={1875}><ExternalOperation/><TransferCenter onClose={() => {}} /></UploadQueueProvider>)
    try {
      const dialog = screen.getByRole('dialog', { name: 'Центр передач' })
      expect(dialog).toHaveTextContent('Личные загрузки в работе: 0')
      expect(dialog).toHaveTextContent('Внешние операции в работе: 1')
      expect(within(dialog).getByRole('region', {name:'Внешние операции'})).toHaveTextContent('Операция NAS')
    } finally { view.unmount(); tokenStorage.clear() }
  })

  it('counts one durable NAS operation before opening the center, without a duplicate live row', async () => {
    const path = '/external-libraries/11111111-1111-4111-8111-111111111111/folders/' + 'a'.repeat(64) + '/nfs-append/capture'
    const receipt = { operationId: '22222222-2222-4222-8222-222222222222', name: 'large.bin', size: String(2 * 1024 ** 3), confirmedBytes: String(1024 ** 3), state: 'uploading', active: false, revision: '8' }
    tokenStorage.set({ accessToken: 'owner', refreshToken: 'refresh' })
    rememberNfsCaptureTarget('1876', path)
    let finish!: () => void
    let calls = 0
    apiClient.defaults.adapter = async config => {
      if (config.url === '/uploads/sessions') return ok(config, [])
      if (config.url === path) {
        calls++
        return await new Promise<AxiosResponse>(resolve => { finish = () => resolve(ok(config, [receipt])) })
      }
      throw Error('Unexpected request: ' + config.url)
    }
    function LiveCapture() {
      useExternalTransferStatus('NAS · 1 ГБ / 2 ГБ', true, false, path + ':' + receipt.operationId)
      return null
    }
    const view = render(<UploadQueueProvider centerMode ownerId={1876}><TransferLauncher onOpen={() => {}} /></UploadQueueProvider>)
    try {
      await waitFor(() => expect(finish).toBeTypeOf('function'))
      expect(calls).toBe(1)
      await act(async () => finish())
      const launcher = screen.getByRole('button', {name:'Передачи'})
      await waitFor(() => expect(launcher.querySelector('.transfer-badge')).toHaveTextContent('1'))
      view.rerender(<UploadQueueProvider centerMode ownerId={1876}><TransferLauncher onOpen={() => {}} /><LiveCapture/><TransferCenter ownerId={1876} onClose={() => {}} /></UploadQueueProvider>)
      const dialog=screen.getByRole('dialog',{name:'Центр передач'})
      expect(launcher.querySelector('.transfer-badge')).toHaveTextContent('1')
      expect(dialog).not.toHaveTextContent('Нет текущих передач')
      expect(dialog).toHaveTextContent('large.bin')
      expect(dialog).toHaveTextContent('1 ГБ / 2 ГБ')
      expect(within(dialog).queryByRole('region',{name:'Внешние операции'})).not.toBeInTheDocument()
    } finally { view.unmount(); tokenStorage.clear(); localStorage.clear() }
  })

  it('does not claim that transfers are empty while NAS is unknown or unavailable, and removes completed NAS receipts after refresh', async () => {
    const path = '/external-libraries/11111111-1111-4111-8111-111111111111/folders/' + 'a'.repeat(64) + '/nfs-append/capture'
    const receipt = { operationId: '22222222-2222-4222-8222-222222222222', name: 'durable.bin', size: '16777216', confirmedBytes: '8388608', state: 'uploading', active: false, revision: '8' }
    tokenStorage.set({ accessToken: 'owner', refreshToken: 'refresh' })
    rememberNfsCaptureTarget('1877', path)
    let finish!: () => void
    let scenario = 'waiting'
    apiClient.defaults.adapter = async config => {
      if (config.url === '/uploads/sessions') return ok(config, [])
      if (config.url !== path) throw Error('Unexpected request: ' + config.url)
      if (scenario === 'waiting') return await new Promise<AxiosResponse>(resolve => { finish = () => resolve(ok(config, [receipt])) })
      if (scenario === 'unavailable') throw responseFailure(config,503,'NAS unavailable')
      return ok(config, [])
    }
    const view = render(<UploadQueueProvider centerMode ownerId={1877}><TransferLauncher onOpen={() => {}} /><TransferCenter ownerId={1877} onClose={() => {}} /></UploadQueueProvider>)
    try {
      const dialog=screen.getByRole('dialog',{name:'Центр передач'})
      expect(dialog).toHaveTextContent('Проверяем загрузки NAS')
      expect(dialog).not.toHaveTextContent('Нет текущих передач')
      await waitFor(() => expect(finish).toBeTypeOf('function'))
      await act(async () => finish())
      expect(await within(dialog).findByText('durable.bin')).toBeInTheDocument()
      expect(screen.getByRole('button',{name:'Передачи'}).querySelector('.transfer-badge')).toHaveTextContent('1')
      scenario = 'unavailable'
      fireEvent.click(within(dialog).getByRole('button',{name:'Проверить загрузки NAS'}))
      expect(dialog).not.toHaveTextContent('durable.bin')
      expect(await within(dialog).findByText(/сведения недоступны/)).toBeInTheDocument()
      expect(dialog).not.toHaveTextContent('Нет текущих передач')
      expect(dialog).not.toHaveTextContent('durable.bin')
      expect(screen.getByRole('button',{name:'Передачи'}).querySelector('.transfer-badge')).toBeNull()
      scenario = 'finished'
      fireEvent.click(within(dialog).getByRole('button',{name:'Проверить загрузки NAS'}))
      expect(await within(dialog).findByText('Нет текущих передач')).toBeInTheDocument()
    } finally { view.unmount(); tokenStorage.clear(); localStorage.clear() }
  })

  it('shows confirmed transfer bytes separately from indefinite saving in the transfer center', async () => {
    let finishSaving!: () => void
    const requests: string[] = []
    apiClient.defaults.adapter = async config => {
      requests.push(config.url ?? '')
      if (config.url === '/files/folders' || config.url === '/files' || config.url === '/uploads/sessions') return ok(config, [])
      if (config.url === '/uploads/limits') return ok(config, { effectiveMaxFileBytes: 100, maxChunkBytes: 10485760, maxChunks: 100000 })
      if (config.url === '/uploads/session') return created(config, { uploadId: 'u-center', totalChunks: 1 })
      if (config.url === '/uploads/session/u-center/chunk') return ok(config, {})
      if (config.url === '/uploads/session/u-center/complete') return await new Promise<AxiosResponse>(resolve => { finishSaving = () => resolve(ok(config, file(1, 'saving.bin', 1))) })
      throw Error('Unexpected request: ' + config.url)
    }
    const view = render(<MemoryRouter initialEntries={['/files/personal']}><UploadQueueProvider centerMode ownerId={1874}><FileWorkspaceProvider>
      <Routes><Route path="/files/personal" element={<FileBrowserPage />} /></Routes><TransferCenter onClose={() => {}} />
    </FileWorkspaceProvider></UploadQueueProvider></MemoryRouter>)
    try {
      await userEvent.upload(await screen.findByLabelText('Выбрать файл для загрузки'), new File([new Uint8Array([1])], 'saving.bin'))
      await waitFor(() => expect(finishSaving).toBeTypeOf('function'))
      const row = screen.getByRole('listitem', { name: 'Загрузка: saving.bin' })
      expect(row).toHaveTextContent('Передача: подтверждено 1 Б из 1 Б')
      expect(row).toHaveTextContent('Сохранение ещё не подтверждено')
      expect(screen.getByRole('progressbar', { name: 'Сохранение: saving.bin' })).not.toHaveAttribute('value')
      expect(row).not.toHaveTextContent('Готово')
      finishSaving()
      await waitFor(() => expect(screen.queryByRole('listitem', { name: 'Загрузка: saving.bin' })).not.toBeInTheDocument())
      expect(screen.queryByRole('button', { name: /Завершены/ })).not.toBeInTheDocument()
      expect(screen.getByRole('dialog', { name: 'Центр передач' })).toHaveTextContent('Нет текущих передач')
      expect(requests.filter(path => path === '/uploads/session')).toHaveLength(1)
    } finally { view.unmount() }
  })

  it('keeps an upload in the same queue and target when navigation changes folders', async () => {
    vi.spyOn(UploadSpeedTracker.prototype, 'read').mockReturnValue({ bytesPerSecond: 1_562_500, etaSeconds: 30 })
    const sampleInterval=vi.spyOn(window,'setInterval')
    let completeCalls = 0
    let deleteCalls = 0
    let finishChunk!: () => void
    let showSent!: () => void
    let finishSaving!: () => void
    apiClient.defaults.adapter = async (config) => {
      const parentId = config.params?.parentId as number | undefined
      if (config.url === '/files/folders/7') return ok(config, folder(7, 'Documents', null))
      if (config.url === '/files/folders') return ok(config, parentId ? [] : [folder(7, 'Documents', null)])
      if (config.url === '/files') return ok(config, [])
      if (config.url === '/uploads/sessions') return ok(config, [])
      if (config.url === '/uploads/limits') return ok(config, { effectiveMaxFileBytes: 100, maxChunkBytes: 10485760, maxChunks: 100000 })
      if (config.url === '/uploads/session') {
        expect(JSON.parse(String(config.data)).parentId).toBeUndefined()
        return created(config, { uploadId: 'u-nav', totalChunks: 1 })
      }
      if (config.url === '/uploads/session/u-nav/chunk') return await new Promise<AxiosResponse>((resolve) => { showSent = () => config.onUploadProgress?.({loaded:101,total:101,bytes:101,lengthComputable:true}); finishChunk = () => resolve(ok(config, {})) })
      if (config.url === '/uploads/session/u-nav/complete') {
        completeCalls++
        return await new Promise<AxiosResponse>((resolve) => { finishSaving = () => resolve(ok(config, file(1, 'moving.bin', 1))) })
      }
      if (config.method === 'delete') { deleteCalls++; return ok(config, undefined) }
      throw new Error(`Unexpected request: ${config.url}`)
    }
    const dockHost = document.createElement('div')
    document.body.append(dockHost)
    const view = render(<MemoryRouter initialEntries={['/files/personal']}>
      <WorkspaceDockProvider host={dockHost}>
        <UploadQueueProvider ownerId={874}><FileWorkspaceProvider>
          <Routes>
            <Route path="/files/personal" element={<FileBrowserPage />} />
            <Route path="/files/folders/:folderId" element={<FileBrowserPage />} />
          </Routes>
        </FileWorkspaceProvider></UploadQueueProvider>
      </WorkspaceDockProvider>
    </MemoryRouter>)
    try {
      const user = userEvent.setup()
      await screen.findByRole('button', { name: 'Documents' })
      await user.upload(screen.getByLabelText('Выбрать файл для загрузки'), new File([new Uint8Array([1])], 'moving.bin'))
      await waitFor(() => expect(finishChunk).toBeTypeOf('function'))
      const summary = within(dockHost).getByRole('button', { name: 'Пульт загрузок' })
      expect(summary).toHaveTextContent('Загружается: 1')
      const dock = within(dockHost).getByRole('region', { name: 'Загрузки' })
      expect(dock).toHaveAttribute('data-transfer-phase', 'uploading')
      const body = dock.querySelector('.upload-dock-body')!
      expect(body).not.toHaveAttribute('inert')
      expect(summary).toHaveTextContent('12,5 Мбит/с')
      expect(summary).toHaveAttribute('aria-expanded', 'true')
      summary.focus()
      await user.keyboard('{Enter}')
      expect(summary).toHaveAttribute('aria-expanded', 'false')
      expect(body).toHaveAttribute('inert')
      expect(body).toHaveAttribute('aria-hidden', 'true')
      expect(summary).toHaveFocus()
      expect(screen.queryByRole('listitem', { name: 'Загрузка: moving.bin' })).not.toBeInTheDocument()
      await user.dblClick(screen.getByRole('button', { name: 'Documents' }))
      expect(summary).toHaveAttribute('aria-expanded', 'false')
      await user.click(summary)
      expect(body).not.toHaveAttribute('inert')
      expect(body).not.toHaveAttribute('aria-hidden', 'true')
      expect(await screen.findByRole('heading', { name: 'Documents' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Пауза: moving.bin' })).toBeInTheDocument()
      expect(screen.getByRole('listitem', { name: 'Загрузка: moving.bin' })).toHaveTextContent('12,5 Мбит/с · осталось ≈ 30 с')
      expect(summary).toHaveTextContent('До конца передачи ≈ 30 с')
      expect(sampleInterval).toHaveBeenCalledWith(expect.any(Function),1000)
      expect(deleteCalls).toBe(0)
      showSent()
      await waitFor(() => expect(summary).toHaveTextContent('Передано 1 Б из 1 Б'))
      expect(summary).toHaveTextContent('99%')
      expect(summary).toHaveTextContent('Подтверждено сервером: 0 Б')
      expect(screen.getByRole('listitem',{name:'Загрузка: moving.bin'})).toHaveTextContent('Подтверждено сервером: 0 Б')
      finishChunk()
      await waitFor(() => expect(finishSaving).toBeTypeOf('function'))
      const card = screen.getByRole('listitem', { name: 'Загрузка: moving.bin' })
      expect(card).toHaveTextContent('Сохраняется')
      expect(summary).toHaveTextContent('Сохраняется: 1')
      expect(dock).toHaveAttribute('data-transfer-phase', 'saving')
      expect(summary.querySelector('.upload-dock-mark svg')).not.toHaveClass('lucide-check')
      expect(summary).not.toHaveTextContent('Мбит/с')
      expect(summary).toHaveTextContent('Готово: 0 из 1')
      expect(card).toHaveAttribute('data-upload-state','completing')
      expect(card).toHaveTextContent('Сохранение ещё не подтверждено')
      expect(card).toHaveTextContent('1 Б из 1 Б')
      expect(screen.getByRole('progressbar', { name: 'Прогресс: moving.bin' })).toHaveAttribute('value', '99')
      finishSaving()
      await waitFor(() => expect(screen.getByRole('listitem', { name: 'Загрузка: moving.bin' })).toHaveTextContent('Готово'))
      expect(screen.getByRole('listitem', { name: 'Загрузка: moving.bin' })).not.toHaveTextContent('Мбит/с')
      expect(summary).toHaveTextContent('Готово: 1')
      expect(dock).toHaveAttribute('data-transfer-phase', 'completed')
      expect(summary.querySelector('.upload-dock-mark svg')).toHaveClass('lucide-check')
      expect(screen.getByRole('progressbar', { name: 'Прогресс: moving.bin' })).toHaveAttribute('value', '100')
      expect(summary).not.toHaveTextContent('До конца передачи')
      expect(completeCalls).toBe(1)
      expect(deleteCalls).toBe(0)
    } finally { view.unmount(); dockHost.remove() }
  })

  it.each([
    ['File size exceeds allowed maximum', 'превышает допустимый предел загрузки'],
    ['Upload session expired', 'Сессия загрузки истекла'],
  ])('maps upload failure "%s" without showing success', async (backendMessage, expectedMessage) => {
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders' || config.url === '/files') return ok(config, [])
      if (config.url === '/uploads/limits') return ok(config, { maxFileBytes: 1099511627776, maxActiveBytes: 2199023255552, maxChunkBytes: 52428800, maxChunks: 100000, remainingActiveBytes: 2199023255552, quotaRemainingBytes: 107374182400, effectiveMaxFileBytes: 107374182400 })
      if (config.url === '/uploads/session') {
        if (backendMessage.startsWith('File size')) throw responseFailure(config, 400, backendMessage)
        return created(config, { uploadId: 'u-error', totalChunks: 1 })
      }
      if (config.url === '/uploads/session/u-error/chunk') {
        if (backendMessage.startsWith('Upload session')) throw responseFailure(config, 400, backendMessage)
        return ok(config, {})
      }
      if (config.url === '/uploads/session/u-error/complete') {
        throw responseFailure(config, 400, backendMessage)
      }
      if (config.method === 'delete') return ok(config, undefined)
      throw new Error(`Unexpected request: ${config.url}`)
    }

    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByText('В этой папке пока пусто')
    await user.upload(
      screen.getByLabelText('Выбрать файл для загрузки'),
      new File([new Uint8Array([1])], 'bad.bin', { type: 'application/octet-stream' }),
    )

    expect(await screen.findByRole('alert')).toHaveTextContent(expectedMessage)
    expect(screen.getByRole('button', { name: 'Пульт загрузок' })).toHaveTextContent('Требуют внимания: 1')
    expect(screen.queryByText('Готово')).not.toBeInTheDocument()
  })

  it('creates a folder and refreshes the current listing', async () => {
    let created = false
    let payload: unknown
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders' && config.method === 'get') return ok(config, created ? [folder(8, 'New folder', null)] : [])
      if (config.url === '/files') return ok(config, [])
      if (config.url === '/files/folders' && config.method === 'post') { payload = JSON.parse(String(config.data)); created = true; return createdResponse(config, {}) }
      throw new Error(`Unexpected request: ${config.url}`)
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByText('В этой папке пока пусто')
    await user.click(screen.getByRole('button', { name: 'Добавить' }))
    await user.click(screen.getByRole('menuitem', { name: 'Новая папка' }))
    await user.type(await screen.findByLabelText('Название папки'), 'New folder')
    await user.click(screen.getByRole('button', { name: 'Создать папку' }))
    expect(await screen.findByRole('button', { name: 'New folder' })).toBeInTheDocument()
    expect(payload).toEqual({ name: 'New folder' })
  })

  it('renames, moves, copies and trashes files with refresh and confirmation', async () => {
    let present = true
    const mutations: Array<{ url?: string; method?: string; data?: unknown }> = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [folder(7, 'Destination', null)])
      if (config.url === '/files') return ok(config, present ? [file(11, 'report.txt', 2)] : [])
      mutations.push({ url: config.url, method: config.method, data: config.data ? JSON.parse(String(config.data)) : undefined })
      if (config.url === '/files/11' && config.method === 'delete') present = false
      return ok(config, {})
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await chooseAction(user, 'report.txt', 'Переименовать')
    await user.clear(screen.getByLabelText('Новое название'))
    await user.type(screen.getByLabelText('Новое название'), 'renamed.txt')
    await user.click(screen.getByRole('button', { name: 'Переименовать' }))
    await waitFor(() => expect(mutations).toHaveLength(1))
    await chooseAction(user, 'report.txt', 'Переместить')
    const destinationTree = await screen.findByRole('group', { name: 'Папка назначения' })
    await waitFor(() => expect(within(destinationTree).getByRole('button', { name: 'Destination' })).toBeEnabled())
    await user.click(within(destinationTree).getByRole('button', { name: 'Destination' }))
    await user.click(screen.getByRole('button', { name: 'Переместить' }))
    await waitFor(() => expect(mutations).toHaveLength(2))
    await chooseAction(user, 'report.txt', 'Копировать')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Копировать' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Копировать' }))
    await waitFor(() => expect(mutations).toHaveLength(3))
    await chooseAction(user, 'report.txt', 'В корзину')
    await user.click(screen.getByRole('button', { name: 'Переместить в корзину' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'report.txt' })).not.toBeInTheDocument())
    expect(mutations).toEqual(expect.arrayContaining([
      { url: '/files/11', method: 'patch', data: { name: 'renamed.txt' } },
      { url: '/files/11/move', method: 'post', data: { targetParentId: 7 } },
      { url: '/files/11/copy', method: 'post', data: {} },
      { url: '/files/11', method: 'delete', data: undefined },
    ]))
  })

  it('makes the previous folder non-actionable immediately after navigation', async () => {
    let mutationCalls = 0
    apiClient.defaults.adapter = async (config) => {
      const parentId = config.params?.parentId as number | undefined
      if (config.url === '/files/folders/7') return ok(config, folder(7, 'Destination', null))
      if (config.url === '/files/folders' && parentId === 7) return await new Promise<AxiosResponse>(() => undefined)
      if (config.url === '/files' && parentId === 7) return await new Promise<AxiosResponse>(() => undefined)
      if (config.url === '/files/folders') return ok(config, [folder(7, 'Destination', null)])
      if (config.url === '/files') return ok(config, [file(11, 'old.txt', 1)])
      mutationCalls += 1
      throw new Error(`Unexpected request: ${config.url}`)
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByRole('button', { name: 'Действия: old.txt' })
    await user.dblClick(screen.getByRole('button', { name: 'Destination' }))
    expect(screen.queryByRole('button', { name: 'Действия: old.txt' })).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Загрузка файлов')
    expect(mutationCalls).toBe(0)
  })

  it('keeps the duplicate mutation guard enforced while navigation replaces the view', async () => {
    let mutationCalls = 0
    let finishMutation!: (value: AxiosResponse) => void
    apiClient.defaults.adapter = async (config) => {
      const parentId = config.params?.parentId as number | undefined
      if (config.url === '/files/folders/7') return ok(config, folder(7, 'Destination', null))
      if (config.url === '/files/folders' && parentId === 7) return await new Promise<AxiosResponse>(() => undefined)
      if (config.url === '/files' && parentId === 7) return await new Promise<AxiosResponse>(() => undefined)
      if (config.url === '/files/folders') return ok(config, [folder(7, 'Destination', null)])
      if (config.url === '/files') return ok(config, [file(11, 'old.txt', 1)])
      if (config.url === '/files/11' && config.method === 'patch') {
        mutationCalls += 1
        return await new Promise<AxiosResponse>((resolve) => { finishMutation = resolve })
      }
      throw new Error(`Unexpected request: ${config.url}`)
    }
    renderNavigablePage()
    const user = userEvent.setup()
    await chooseAction(user, 'old.txt', 'Переименовать')
    await user.clear(screen.getByLabelText('Новое название'))
    await user.type(screen.getByLabelText('Новое название'), 'renamed.txt')
    await user.dblClick(screen.getByRole('button', { name: 'Переименовать' }))
    expect(mutationCalls).toBe(1)
    await user.click(screen.getByRole('button', { name: 'Go to current folder' }))
    expect(screen.queryByRole('button', { name: 'Действия: old.txt' })).not.toBeInTheDocument()
    expect(mutationCalls).toBe(1)
    finishMutation(ok({} as InternalAxiosRequestConfig, {}))
  })

  it('discards a superseded listing that resolves after the current folder', async () => {
    let finishOldFolders!: (value: AxiosResponse) => void
    let finishOldFiles!: (value: AxiosResponse) => void
    apiClient.defaults.adapter = async (config) => {
      const parentId = config.params?.parentId as number | undefined
      if (config.url === '/files/folders/7') return ok(config, folder(7, 'Current', null))
      if (config.url === '/files/folders' && parentId === 7) return ok(config, [])
      if (config.url === '/files' && parentId === 7) return ok(config, [file(22, 'current.txt', 1, 7)])
      if (config.url === '/files/folders') return await new Promise<AxiosResponse>((resolve) => { finishOldFolders = resolve })
      if (config.url === '/files') return await new Promise<AxiosResponse>((resolve) => { finishOldFiles = resolve })
      throw new Error(`Unexpected request: ${config.url}`)
    }
    renderNavigablePage()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Go to current folder' }))
    expect(await screen.findByText('current.txt')).toBeInTheDocument()
    finishOldFolders(ok({} as InternalAxiosRequestConfig, []))
    finishOldFiles(ok({} as InternalAxiosRequestConfig, [file(11, 'late-old.txt', 1)]))
    await waitFor(() => expect(screen.queryByText('late-old.txt')).not.toBeInTheDocument())
    expect(screen.getByText('current.txt')).toBeInTheDocument()
  })

  it('covers folder rename, move, and delete component paths', async () => {
    let folders = [folder(7, 'Project', null), folder(8, 'Archive', null)]
    const mutations: Array<{ url?: string; method?: string; data?: unknown }> = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders' && config.method === 'get') return ok(config, folders)
      if (config.url === '/files') return ok(config, [])
      mutations.push({ url: config.url, method: config.method, data: config.data ? JSON.parse(String(config.data)) : undefined })
      if (config.url === '/files/folders/7' && config.method === 'delete') folders = folders.filter((item) => item.id !== 7)
      return ok(config, {})
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await chooseAction(user, 'Project', 'Переименовать')
    await user.clear(screen.getByLabelText('Новое название'))
    await user.type(screen.getByLabelText('Новое название'), 'Renamed project')
    await user.click(screen.getByRole('button', { name: 'Переименовать' }))
    await waitFor(() => expect(mutations).toHaveLength(1))
    await chooseAction(user, 'Project', 'Переместить')
    const archiveTree = await screen.findByRole('group', { name: 'Папка назначения' })
    await waitFor(() => expect(within(archiveTree).getByRole('button', { name: 'Archive' })).toBeEnabled())
    await user.click(within(archiveTree).getByRole('button', { name: 'Archive' }))
    await user.click(screen.getByRole('button', { name: 'Переместить' }))
    await waitFor(() => expect(mutations).toHaveLength(2))
    await chooseAction(user, 'Project', 'В корзину')
    await user.click(screen.getByRole('button', { name: 'Переместить в корзину' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Project' })).not.toBeInTheDocument())
    expect(mutations).toEqual(expect.arrayContaining([
      { url: '/files/folders/7', method: 'patch', data: { name: 'Renamed project' } },
      { url: '/files/folders/7', method: 'patch', data: { parentId: 8 } },
      { url: '/files/folders/7', method: 'delete', data: undefined },
    ]))
  })

  it('keeps a successfully removed item absent when the refetch fails', async () => {
    let deleted = false
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') {
        if (deleted) throw serverError(config)
        return ok(config, [file(11, 'remove-me.txt', 1)])
      }
      if (config.url === '/files/11' && config.method === 'delete') { deleted = true; return ok(config, {}) }
      throw new Error(`Unexpected request: ${config.url}`)
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await chooseAction(user, 'remove-me.txt', 'В корзину')
    await user.click(screen.getByRole('button', { name: 'Переместить в корзину' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось выполнить операцию')
    expect(screen.queryByText('remove-me.txt')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeInTheDocument()
  })

  it('keeps the item stable and safely reports a 401 mutation', async () => {
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, [file(11, 'report.txt', 1)])
      throw responseFailure(config, 401, 'raw token failure')
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await chooseAction(user, 'report.txt', 'Переименовать')
    await user.clear(screen.getByLabelText('Новое название'))
    await user.type(screen.getByLabelText('Новое название'), 'renamed.txt')
    await user.click(screen.getByRole('button', { name: 'Переименовать' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Сессия истекла')
    expect(screen.getByRole('button', { name: 'report.txt' })).toBeInTheDocument()
    expect(screen.queryByText('raw token failure')).not.toBeInTheDocument()
  })
  it('returns focus to pointer openers when Safari does not focus clicked buttons', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files' ? [file(11, 'pointer.txt', 1)] : [])
    renderPage('/files/personal')
    const preview = await screen.findByRole('button', { name: 'pointer.txt' })
    fireEvent.doubleClick(preview)
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    expect(preview).toHaveFocus()
    const create = screen.getByRole('button', { name: 'Добавить' })
    fireEvent.click(create)
    fireEvent.click(screen.getByRole('menuitem', { name: 'Новая папка' }))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    await userEvent.keyboard('{Escape}')
    expect(create).toHaveFocus()
  })

  it('supports keyboard menus and restores focus after cancelling a dialog', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files' ? [file(11, 'keyboard.txt', 1)] : [])
    renderPage('/files/personal')
    const user = userEvent.setup()
    const trigger = await screen.findByRole('button', { name: 'Действия: keyboard.txt' })
    trigger.focus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Просмотр' })).toHaveFocus()
    await user.keyboard('{End}')
    expect(screen.getByRole('menuitem', { name: 'В корзину' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    await chooseAction(user, 'keyboard.txt', 'Переименовать')
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('shows complete metadata in tile mode and does not delete on cancel', async () => {
    let mutations = 0
    apiClient.defaults.adapter = async (config) => {
      if (config.method !== 'get') mutations += 1
      return ok(config, config.url === '/files' ? [file(11, 'retained.txt', 2048)] : [])
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByText('retained.txt')
    await user.click(screen.getByRole('button', { name: 'Вид плиткой' }))
    expect(screen.getByRole('button', { name: 'Вид плиткой' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('table')).toHaveClass('directory-grid')
    const row = screen.getByRole('button', { name: 'retained.txt' }).closest('tr')!
    expect(within(row).getByText('Размер:')).toBeInTheDocument()
    expect(row).toHaveTextContent('2 КБ')
    await chooseAction(user, 'retained.txt', 'В корзину')
    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    expect(mutations).toBe(0)
    expect(screen.getByRole('button', { name: 'retained.txt' })).toBeInTheDocument()
  })

  it('allows closing a pending create dialog without allowing a duplicate request', async () => {
    let completeCreate!: () => void
    let createCalls = 0
    let created = false
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders' && config.method === 'get') return ok(config, created ? [folder(8, 'Pending folder', null)] : [])
      if (config.url === '/files') return ok(config, [])
      if (config.url === '/files/folders' && config.method === 'post') {
        createCalls += 1
        return await new Promise<AxiosResponse>((resolve) => { completeCreate = () => { created = true; resolve(createdResponse(config, {})) } })
      }
      throw new Error(`Unexpected request: ${config.url}`)
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByText('В этой папке пока пусто')
    const trigger = screen.getByRole('button', { name: 'Добавить' })
    await user.click(trigger)
    await user.click(screen.getByRole('menuitem', { name: 'Новая папка' }))
    await user.type(screen.getByLabelText('Название папки'), 'Pending folder')
    await user.click(screen.getByRole('button', { name: 'Создать папку' }))
    expect(createCalls).toBe(1)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Создание папки продолжается')
    expect(trigger).toHaveFocus()
    await user.click(trigger)
    expect(screen.getByRole('menuitem', { name: 'Новая папка' })).toBeDisabled()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(createCalls).toBe(1)
    completeCreate()
    expect(await screen.findByRole('button', { name: 'Pending folder' })).toBeInTheDocument()
    expect(trigger).toBeEnabled()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('shows an API conflict after correcting a local rename validation error', async () => {
    let mutations = 0
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, [file(11, 'rename.txt', 1)])
      mutations += 1
      throw responseFailure(config, 409, 'Already exists')
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await chooseAction(user, 'rename.txt', 'Переименовать')
    const input = screen.getByLabelText('Новое название')
    await user.clear(input)
    await user.click(screen.getByRole('button', { name: 'Переименовать' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Введите название от 1 до 255 символов')
    expect(mutations).toBe(0)
    await user.type(input, 'existing.txt')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Переименовать' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Объект с таким названием уже существует')
    expect(mutations).toBe(1)
  })

  it('allows closing a pending rename and clears its late failure before a new action', async () => {
    let failRename!: () => void
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, [file(11, 'pending.txt', 1)])
      return await new Promise<AxiosResponse>((_resolve, reject) => { failRename = () => reject(responseFailure(config, 409)) })
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await chooseAction(user, 'pending.txt', 'Переименовать')
    await user.click(screen.getByRole('button', { name: 'Переименовать' }))
    await user.click(screen.getAllByRole('button', { name: 'Закрыть' })[0])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Операция продолжается')
    const trigger = screen.getByRole('button', { name: 'Действия: pending.txt' })
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-disabled', 'true')
    await user.click(trigger)
    await user.keyboard('{ArrowDown}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    failRename()
    expect(await screen.findByRole('alert')).toHaveTextContent('Объект с таким названием уже существует')
    await chooseAction(user, 'pending.txt', 'Переименовать')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('sorts rows by a clicked column and reverses on a second click', async () => {
    sessionStorage.clear()
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files/folders'
      ? []
      : [file(11, 'big.txt', '2048'), file(12, 'small.txt', '10'), file(13, 'mid.txt', '512')])
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByRole('button', { name: 'big.txt' })

    const rows = () => Array.from(document.querySelectorAll('.directory-row .file-name'))
      .map((button) => button.textContent)

    expect(rows()).toEqual(['big.txt', 'mid.txt', 'small.txt'])

    const sizeHeader = screen.getByRole('button', { name: 'Сортировать: Размер' })
    await user.click(sizeHeader)
    expect(rows()).toEqual(['small.txt', 'mid.txt', 'big.txt'])
    expect(sizeHeader.closest('th')).toHaveAttribute('aria-sort', 'ascending')

    await user.click(screen.getByRole('button', { name: 'Сортировать: Размер' }))
    expect(rows()).toEqual(['big.txt', 'mid.txt', 'small.txt'])
    expect(screen.getByRole('button', { name: 'Сортировать: Размер' }).closest('th')).toHaveAttribute('aria-sort', 'descending')

    await user.click(screen.getByRole('button', { name: 'Вид плиткой' }))
    const criterion = screen.getByRole('button', { name: 'Критерий сортировки: Размер' })
    expect(criterion).toHaveAttribute('aria-haspopup', 'menu')
    await user.click(screen.getByRole('button', { name: /По убыванию/ }))
    expect(rows()).toEqual(['small.txt', 'mid.txt', 'big.txt'])
    await user.click(criterion)
    expect(screen.getByRole('menuitemradio', { name: 'Размер' })).toHaveAttribute('aria-checked', 'true')
    await user.click(screen.getByRole('menuitemradio', { name: 'Название' }))
    expect(rows()).toEqual(['big.txt', 'mid.txt', 'small.txt'])
    expect(JSON.parse(sessionStorage.getItem('homecloud.directorySort') ?? '{}')).toEqual({ key: 'name', direction: 'asc' })
  })

  it('offers one accessible toggle for both view icons and never preselects on hover', async () => {
    apiClient.defaults.adapter = async config => ok(config, config.url === '/files' ? [file(11, 'view.txt', '10')] : [])
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByRole('button', { name: 'view.txt' })
    const toggle = screen.getByRole('button', { name: 'Вид плиткой' })
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(toggle.querySelectorAll('svg')).toHaveLength(2)
    expect(toggle.querySelector('button')).toBeNull()
    const [left, right] = Array.from(toggle.querySelectorAll('svg'))
    await user.hover(right)
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(left)
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('table')).toHaveClass('directory-grid')
    fireEvent.click(left)
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(right)
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    toggle.focus()
    await user.keyboard(' ')
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    await user.keyboard('{Enter}')
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(toggle).toHaveFocus()
  })

  it('chooses a sort criterion in the popover with keyboard, current check and predictable focus', async () => {
    sessionStorage.setItem('homecloud.directorySort', JSON.stringify({ key: 'name', direction: 'desc' }))
    apiClient.defaults.adapter = async config => ok(config, config.url === '/files' ? [file(11, 'alpha.txt', '100'), file(12, 'zeta.txt', '10')] : [])
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByRole('button', { name: 'alpha.txt' })
    const trigger = screen.getByRole('button', { name: 'Критерий сортировки: Название' })
    const rows = () => Array.from(document.querySelectorAll('.directory-row .file-name')).map(button => button.textContent)
    expect(rows()).toEqual(['zeta.txt', 'alpha.txt'])
    trigger.focus()
    await user.keyboard('{ArrowDown}')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const current = screen.getByRole('menuitemradio', { name: 'Название' })
    expect(current).toHaveFocus()
    expect(current).toHaveAttribute('aria-checked', 'true')
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(4)
    await user.keyboard('{Enter}') // reselecting must not reverse the direction
    expect(rows()).toEqual(['zeta.txt', 'alpha.txt'])
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    await user.keyboard('{Enter}')
    await user.keyboard('{End}')
    expect(screen.getByRole('menuitemradio', { name: 'Изменено' })).toHaveFocus()
    await user.keyboard('{ArrowUp}')
    expect(screen.getByRole('menuitemradio', { name: 'Размер' })).toHaveFocus()
    await user.keyboard(' ')
    expect(rows()).toEqual(['zeta.txt', 'alpha.txt'])
    expect(trigger).toHaveAccessibleName('Критерий сортировки: Размер')
    expect(trigger).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('menuitemradio', { name: 'Размер' })).toHaveFocus()
    await user.keyboard('{Home}')
    expect(screen.getByRole('menuitemradio', { name: 'Название' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    await user.click(trigger)
    const filter = screen.getByRole('searchbox', { name: 'Фильтр по имени в этой папке' })
    await user.click(filter)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(filter).toHaveFocus()
    await user.click(trigger)
    await user.keyboard('{Tab}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /По возрастанию/ })).toHaveFocus()
    sessionStorage.clear()
  })

  it('combines criterion and explicit order into one compact sort menu without disturbing filtering or the view toggle', async () => {
    const media = { matches: true, media: '(max-width: 700px)', addEventListener: vi.fn(), removeEventListener: vi.fn() }
    vi.stubGlobal('matchMedia', (query: string) => ({ ...media, matches: query === media.media }))
    try {
      sessionStorage.clear()
      apiClient.defaults.adapter = async config => ok(config, config.url === '/files' ? [file(11, 'alpha.txt', '100'), file(12, 'zeta.txt', '10')] : [])
      renderPage('/files/personal')
      const user = userEvent.setup()
      await screen.findByRole('button', { name: 'alpha.txt' })
      const rows = () => Array.from(document.querySelectorAll('.directory-row .file-name')).map(button => button.textContent)
      const trigger = screen.getByRole('button', { name: 'Сортировка: Название, по возрастанию' })
      expect(screen.queryByRole('button', { name: /Сменить направление/ })).not.toBeInTheDocument()
      expect(screen.getByRole('searchbox')).toHaveAttribute('placeholder', 'Фильтр')
      await user.click(trigger)
      expect(screen.getAllByRole('menuitemradio')).toHaveLength(6)
      expect(screen.getByRole('menuitemradio', { name: 'По возрастанию' })).toHaveAttribute('aria-checked', 'true')
      await user.keyboard('{End}{Enter}')
      expect(rows()).toEqual(['zeta.txt', 'alpha.txt'])
      expect(trigger).toHaveFocus()
      expect(trigger).toHaveAccessibleName('Сортировка: Название, по убыванию')
      await user.click(trigger)
      await user.click(screen.getByRole('menuitemradio', { name: 'По убыванию' }))
      expect(rows()).toEqual(['zeta.txt', 'alpha.txt'])
      await user.click(trigger)
      await user.click(screen.getByRole('menuitemradio', { name: 'Размер' }))
      expect(JSON.parse(sessionStorage.getItem('homecloud.directorySort') ?? '{}')).toEqual({ key: 'size', direction: 'asc' })
      await user.type(screen.getByRole('searchbox'), 'alpha')
      expect(rows()).toEqual(['alpha.txt'])
      await user.click(screen.getByRole('button', { name: 'Очистить фильтр' }))
      expect(rows()).toEqual(['zeta.txt', 'alpha.txt'])
      await user.click(screen.getByRole('button', { name: 'Вид плиткой' }))
      expect(screen.getByRole('table')).toHaveClass('directory-grid')
    } finally { cleanup(); vi.unstubAllGlobals(); sessionStorage.clear() }
  })

  it('filters rows by name and restores them on clear', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files/folders'
      ? [folder(7, 'Архив', null)]
      : [file(11, 'report.txt', '10'), file(12, 'photo.png', '20')])
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByRole('button', { name: 'report.txt' })

    const filter = screen.getByRole('searchbox', { name: 'Фильтр по имени в этой папке' })
    await user.type(filter, 'реп')
    expect(screen.queryByRole('button', { name: 'report.txt' })).not.toBeInTheDocument()
    await user.clear(filter)
    await user.type(filter, 'rep')
    expect(screen.getByRole('button', { name: 'report.txt' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'photo.png' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Архив' })).not.toBeInTheDocument()
    expect(screen.getByText(/По фильтру: 1/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Очистить фильтр' }))
    expect(screen.getByRole('button', { name: 'photo.png' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Архив' })).toBeInTheDocument()
  })

  it('keeps hidden selection while limiting ZIP, drag and default trash to visible rows', async () => {
    const mutations: unknown[] = []
    const files = [file(11, 'report-a.txt', 1), file(12, 'report-b.txt', 1), file(13, 'private.txt', 1)]
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, files)
      if (config.url === '/files/download-archives/prepare') {
        mutations.push(JSON.parse(String(config.data)))
        return ok(config, { downloadPath: '/native-download-archives/0123456789abcdef0123456789abcdef' })
      }
      if (config.method === 'delete') { mutations.push(config.url); return ok(config, {}) }
      throw new Error(`Unexpected request: ${config.url}`)
    }
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
    renderPage('/files/personal')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('checkbox', { name: 'Выбрать private.txt' }))
    await user.type(screen.getByRole('searchbox', { name: 'Фильтр по имени в этой папке' }), 'report')
    await user.click(screen.getByRole('button', { name: 'Выбрать всё' }))
    expect(screen.getByText('Видимых: 2 · Скрытых: 1')).toBeInTheDocument()
    const row = screen.getByRole('button', { name: 'report-a.txt' }).closest('tr')!
    const transfer = dataTransfer()
    fireEvent.dragStart(row, { dataTransfer: transfer })
    expect(JSON.parse(transfer.getData(ITEMS_MIME)).keys).toEqual(['file:11', 'file:12'])
    fireEvent.dragEnd(row, { dataTransfer: transfer })
    await user.click(screen.getByRole('button', { name: 'Скачать ZIP' }))
    await screen.findByText(/ZIP передан браузеру/)
    await user.click(screen.getByRole('button', { name: 'В корзину' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('report-a.txt')).toBeInTheDocument()
    expect(within(dialog).queryByText('private.txt')).not.toBeInTheDocument()
    const include = within(dialog).getByRole('checkbox', { name: /Включить скрытые/ })
    await user.click(include)
    expect(within(dialog).getByText('private.txt')).toBeInTheDocument()
    await user.click(include)
    await user.click(within(dialog).getByRole('button', { name: 'Переместить выбранное' }))
    await screen.findByText('Перемещено в корзину: 2')
    expect(mutations).toEqual([{ items: [{ kind: 'file', id: 11 }, { kind: 'file', id: 12 }] }, '/files/11', '/files/12'])
    await user.click(screen.getByRole('button', { name: 'Очистить фильтр' }))
    expect(screen.getByRole('checkbox', { name: 'Выбрать private.txt' })).toBeChecked()
  })

  it('offers undo for the succeeded trash items and retries only the remaining items', async () => {
    const files = [file(11, 'a.txt', 1), file(12, 'b.txt', 1), file(13, 'c.txt', 1)]
    const trashed = new Set<number>()
    const calls: string[] = []
    let denied = true
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, files.filter((item) => !trashed.has(item.id)))
      calls.push(config.url!)
      const id = Number(config.url?.split('/')[2])
      if (config.method === 'delete') {
        if (id === 12 && denied) throw responseFailure(config, 500, 'private error')
        trashed.add(id)
      } else if (config.url?.endsWith('/restore')) trashed.delete(id)
      return ok(config, {})
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'a.txt' }))
    await user.click(screen.getByRole('button', { name: 'Выбрать всё' }))
    await user.click(screen.getByRole('button', { name: 'В корзину' }))
    await user.click(screen.getByRole('button', { name: 'Переместить выбранное' }))
    expect(await screen.findByText(/Перемещено в корзину: 1.*Не удалось: 1.*Без попытки: 1/)).toBeInTheDocument()
    expect(calls).toEqual(['/files/11', '/files/12'])
    await user.click(screen.getByRole('button', { name: 'Отменить' }))
    await screen.findByRole('button', { name: 'a.txt' })
    expect(calls).toEqual(['/files/11', '/files/12', '/files/11/restore'])
    expect(screen.getByRole('checkbox', { name: 'Выбрать b.txt' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Выбрать c.txt' })).toBeChecked()
    denied = false
    await user.click(screen.getByRole('button', { name: 'В корзину' }))
    await user.click(screen.getByRole('button', { name: 'Переместить выбранное' }))
    await screen.findByText('Перемещено в корзину: 2')
    expect(calls.slice(3)).toEqual(['/files/12', '/files/13'])
  })

  it.each([false, true])('preserves Undo across directory navigation, partial failure: %s', async (partial) => {
    const files = [file(11, 'a.txt', 1), file(12, 'b.txt', 1), file(13, 'c.txt', 1)]
    const trashed = new Set<number>()
    const restored: number[] = []
    let denySecond = partial

    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders/7') return ok(config, folder(7, 'Documents', null))
      if (config.url === '/files/folders') {
        return ok(config, config.params?.parentId ? [] : [folder(7, 'Documents', null)])
      }
      if (config.url === '/files') {
        return ok(config, config.params?.parentId === 7
          ? [file(21, 'nested.txt', 1, 7)]
          : files.filter((item) => !trashed.has(item.id)))
      }

      const id = Number(config.url?.split('/')[2])
      if (config.method === 'delete') {
        trashed.add(id)
      } else if (config.url?.endsWith('/restore')) {
        restored.push(id)
        if (id === 12 && denySecond) throw responseFailure(config, 500, 'private error')
        trashed.delete(id)
      }
      return ok(config, {})
    }

    renderPage('/files/personal')
    const user = userEvent.setup()
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      await user.click(await screen.findByRole('checkbox', { name: `Выбрать ${name}` }))
    }

    await user.click(screen.getByRole('button', { name: 'В корзину' }))
    await user.click(screen.getByRole('button', { name: 'Переместить выбранное' }))
    await screen.findByText('Перемещено в корзину: 3')
    await user.dblClick(screen.getByRole('button', { name: 'Documents' }))
    await screen.findByRole('button', { name: 'nested.txt' })
    await user.click(screen.getByRole('button', { name: 'Отменить' }))

    if (partial) {
      await screen.findByText(/Восстановлено: 1.*Не удалось: 1.*Без попытки: 1/)
      expect(restored).toEqual([11, 12])
      denySecond = false
      await user.click(screen.getByRole('button', { name: 'Повторить восстановление' }))
      await screen.findByText('Восстановлено: 2')
      expect(restored).toEqual([11, 12, 12, 13])
    } else {
      await screen.findByText('Восстановлено: 3')
      expect(restored).toEqual([11, 12, 13])
    }

    expect(screen.getByRole('button', { name: 'nested.txt' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'a.txt' })).not.toBeInTheDocument()
    expect(trashed.size).toBe(0)

    await user.click(screen.getByRole('link', { name: 'Мои файлы' }))
    for (const name of ['a.txt', 'b.txt', 'c.txt']) {
      expect(await screen.findByRole('button', { name })).toBeInTheDocument()
    }
  })

  it.each([false, true])('never continues Undo after session replacement, during batch: %s', async (during) => {
    const files = [file(11, 'a.txt', 1), file(12, 'b.txt', 1)]
    const trashed = new Set<number>()
    const restored: number[] = []

    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, files.filter((item) => !trashed.has(item.id)))
      const id = Number(config.url?.split('/')[2])
      if (config.method === 'delete') trashed.add(id)
      if (config.url?.endsWith('/restore')) {
        restored.push(id)
        if (during && restored.length === 1) tokenStorage.clear()
        trashed.delete(id)
      }
      return ok(config, {})
    }

    renderPage('/files/personal')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'a.txt' }))
    await user.click(screen.getByRole('button', { name: 'Выбрать всё' }))
    await user.click(screen.getByRole('button', { name: 'В корзину' }))
    await user.click(screen.getByRole('button', { name: 'Переместить выбранное' }))
    await screen.findByText('Перемещено в корзину: 2')

    if (!during) tokenStorage.clear()
    await user.click(screen.getByRole('button', { name: 'Отменить' }))
    expect(restored).toEqual(during ? [11] : [])
    expect(screen.queryByRole('button', { name: 'Повторить восстановление' })).not.toBeInTheDocument()
  })

  it.each([
    ['restore', true],
    ['restore', false],
    ['bulk', true],
    ['bulk', false],
    ['single', true],
    ['single', false],
  ] as const)(
    'binds %s mutation retry to workspace lifetime, unmount: %s',
    async (operation, leaveWorkspace) => {
      tokenStorage.set({
        accessToken: 'old-access',
        refreshToken: 'old-refresh',
      })
      const generation = tokenStorage.getOwnerGeneration()
      const originalAdapter = sessionClient.defaults.adapter
      const files = [file(11, 'a.txt', 1), file(12, 'b.txt', 1)]
      const trashed = new Set<number>()
      const calls: string[] = []
      let mutationSignal: AbortSignal | undefined
      let finishRefresh: (() => void) | undefined
      let released = false
      let refreshCalls = 0

      sessionClient.defaults.adapter = (config) => {
        refreshCalls += 1
        return new Promise<AxiosResponse>((resolve) => {
          finishRefresh = () => resolve(ok(config, {
            accessToken: 'new-access',
            refreshToken: 'new-refresh',
          }))
        })
      }

      apiClient.defaults.adapter = async (config) => {
        if (config.url === '/files/folders') return ok(config, [])
        if (config.url === '/files') {
          return ok(config, files.filter((item) => !trashed.has(item.id)))
        }

        const id = Number(config.url?.split('/')[2])
        const restoring = config.url?.endsWith('/restore')
        const testedMutation = operation === 'restore'
          ? restoring
          : config.method === 'delete'

        if (testedMutation) {
          calls.push(config.url!)
          mutationSignal ??= config.signal as AbortSignal | undefined

          if (config.headers.Authorization === 'Bearer old-access') {
            throw responseFailure(config, 401, 'Expired')
          }

          expect(config.headers.Authorization).toBe('Bearer new-access')
          expect(config.signal).toBe(mutationSignal)
        }

        if (restoring) trashed.delete(id)
        else if (config.method === 'delete') trashed.add(id)
        return ok(config, {})
      }

      try {
        const view = renderPage('/files/personal')
        const user = userEvent.setup()

        if (operation === 'single') {
          await chooseAction(user, 'a.txt', 'В корзину')
          await user.click(screen.getByRole('button', {
            name: 'Переместить в корзину',
          }))
        } else {
          await user.click(await screen.findByRole('button', { name: 'a.txt' }))
          await user.click(screen.getByRole('button', { name: 'Выбрать всё' }))
          await user.click(screen.getByRole('button', { name: 'В корзину' }))
          await user.click(screen.getByRole('button', {
            name: 'Переместить выбранное',
          }))

          if (operation === 'restore') {
            await screen.findByText('Перемещено в корзину: 2')
            await user.click(screen.getByRole('button', { name: 'Отменить' }))
          }
        }

        await waitFor(() => expect(finishRefresh).toBeDefined())
        expect(refreshCalls).toBe(1)
        expect(calls).toHaveLength(1)
        expect(mutationSignal).toBeDefined()
        expect(mutationSignal?.aborted).toBe(false)

        if (leaveWorkspace) {
          view.unmount()
          expect(mutationSignal?.aborted).toBe(true)
        }

        await act(async () => {
          const pending = refreshSession()
          released = true
          finishRefresh?.()
          await pending
        })

        expect(tokenStorage.getOwnerGeneration()).toBe(generation)
        expect(tokenStorage.getAccessToken()).toBe('new-access')
        expect(refreshCalls).toBe(1)

        if (leaveWorkspace) {
          // No transport replay and no next item in the batch.
          expect(calls).toHaveLength(1)
          expect(screen.queryByText(/Восстановлено:/)).not.toBeInTheDocument()
        } else {
          const message = operation === 'restore'
            ? 'Восстановлено: 2'
            : operation === 'bulk'
              ? 'Перемещено в корзину: 2'
              : 'Файл перемещён в корзину'

          await screen.findByText(message)
          expect(calls).toHaveLength(operation === 'single' ? 2 : 3)
          expect(calls[0]).toBe(calls[1])
          expect(trashed.size).toBe(
            operation === 'restore' ? 0 : operation === 'bulk' ? 2 : 1,
          )
        }
      } finally {
        if (finishRefresh && !released) {
          const pending = refreshSession()
          finishRefresh()
          await pending.catch(() => undefined)
        }
        sessionClient.defaults.adapter = originalAdapter
        tokenStorage.clear()
      }
    },
  )

  it('requires explicit confirmation before trashing a selection fully hidden by a filter', async () => {
    const deleted: string[] = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.method === 'get') return ok(config, deleted.length ? [] : [file(11, 'private.txt', 1)])
      deleted.push(config.url!)
      return ok(config, {})
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'private.txt' }))
    await user.type(screen.getByRole('searchbox', { name: 'Фильтр по имени в этой папке' }), 'hidden')
    const dock = screen.getByRole('region', { name: 'Выделенные объекты' })
    expect(within(dock).getByText('Видимых: 0 · Скрытых: 1')).toBeInTheDocument()
    within(dock).getByRole('button', { name: 'В корзину' }).focus()
    await user.keyboard('{Delete}')
    const dialog = screen.getByRole('dialog')
    const confirm = within(dialog).getByRole('button', { name: 'Переместить выбранное' })
    expect(confirm).toBeDisabled()
    expect(deleted).toEqual([])
    await user.click(within(dialog).getByRole('checkbox', { name: /Включить скрытые/ }))
    expect(within(dialog).getByText('private.txt')).toBeInTheDocument()
    await user.click(confirm)
    await screen.findByText('Перемещено в корзину: 1')
    expect(deleted).toEqual(['/files/11'])
  })

  it('shows a dedicated state when the filter matches nothing', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files/folders' ? [] : [file(11, 'report.txt', '10')])
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByRole('button', { name: 'report.txt' })

    await user.type(screen.getByRole('searchbox', { name: 'Фильтр по имени в этой папке' }), 'zzz')
    expect(screen.getByText('По фильтру ничего не найдено')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'report.txt' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Сбросить фильтр' }))
    expect(screen.getByRole('button', { name: 'report.txt' })).toBeInTheDocument()
  })

  it('offers an undo toast after moving a file to trash and restores it', async () => {
    let trashed = false
    const mutations: Array<{ url?: string; method?: string }> = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, trashed ? [] : [file(11, 'report.txt', 2)])
      mutations.push({ url: config.url, method: config.method })
      if (config.url === '/files/11' && config.method === 'delete') trashed = true
      if (config.url === '/files/11/restore' && config.method === 'post') trashed = false
      return ok(config, {})
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await chooseAction(user, 'report.txt', 'В корзину')
    await user.click(screen.getByRole('button', { name: 'Переместить в корзину' }))
    await screen.findByText('Файл перемещён в корзину')
    await user.click(screen.getByRole('button', { name: 'Отменить' }))
    await waitFor(() => expect(mutations).toEqual(expect.arrayContaining([
      { url: '/files/11', method: 'delete' },
      { url: '/files/11/restore', method: 'post' },
    ])))
    expect(await screen.findByRole('button', { name: 'report.txt' })).toBeInTheDocument()
  })

  it('offers an undo toast after bulk trash and restores every item', async () => {
    const trashed = new Set<number>()
    const restored: string[] = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, [file(11, 'a.txt', 1), file(12, 'b.txt', 1)].filter((item) => !trashed.has(item.id)))
      const single = /^\/files\/(\d+)$/.exec(config.url ?? '')
      if (single && config.method === 'delete') { trashed.add(Number(single[1])); return ok(config, {}) }
      const restore = /^\/files\/(\d+)\/restore$/.exec(config.url ?? '')
      if (restore && config.method === 'post') { trashed.delete(Number(restore[1])); restored.push(config.url!); return ok(config, {}) }
      throw new Error(`Unexpected request: ${config.method} ${config.url}`)
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByRole('button', { name: 'a.txt' })
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать a.txt' }))
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать b.txt' }))
    await user.click(screen.getByRole('button', { name: 'В корзину' }))
    await user.click(screen.getByRole('button', { name: 'Переместить выбранное' }))
    await screen.findByText('Перемещено в корзину: 2')
    await user.click(screen.getByRole('button', { name: 'Отменить' }))
    await waitFor(() => expect(restored.sort()).toEqual(['/files/11/restore', '/files/12/restore']))
    expect(await screen.findByRole('button', { name: 'a.txt' })).toBeInTheDocument()
  })

  it('selects all with Ctrl+A and clears the selection with Escape', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files/folders'
      ? [folder(7, 'Архив', null)]
      : [file(11, 'a.txt', 1), file(12, 'b.txt', 1)])
    renderPage('/files/personal')
    const user = userEvent.setup()
    const row = await screen.findByRole('button', { name: 'a.txt' })
    await user.keyboard('{Control>}a{/Control}')
    expect(screen.queryByText(/Выбрано:/)).not.toBeInTheDocument()

    row.focus()
    await user.keyboard('{Control>}a{/Control}')
    expect(screen.getByText('Выбрано: 3')).toBeInTheDocument()

    await user.keyboard('{Escape}')
    expect(screen.queryByText(/Выбрано:/)).not.toBeInTheDocument()
  })

  it('opens the bulk trash confirmation with Delete', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files/folders' ? [] : [file(11, 'a.txt', 1)])
    renderPage('/files/personal')
    const user = userEvent.setup()
    const rowButton = await screen.findByRole('button', { name: 'a.txt' })
    const metadata = within(rowButton.closest('tr')!).getByText('Текстовый документ')
    await user.click(metadata)
    expect(rowButton).toHaveFocus()
    expect(screen.getByText('Выбрано: 1')).toBeInTheDocument()

    await user.keyboard('{Delete}')
    expect(screen.getByRole('dialog')).toHaveTextContent('Переместить выбранное в корзину?')
  })

  it.each(['empty', 'remaining', 'partial', 'cancel'] as const)(
    'restores accessible focus after bulk trash: %s',
    async (scenario) => {
      const files = [
        file(11, 'a.txt', 1),
        file(12, 'b.txt', 1),
        ...(scenario === 'remaining' ? [file(13, 'c.txt', 1)] : []),
      ]
      const trashed = new Set<number>()

      apiClient.defaults.adapter = async (config) => {
        if (config.url === '/files/folders') return ok(config, [])
        if (config.url === '/files') {
          return ok(config, files.filter((item) => !trashed.has(item.id)))
        }
        if (config.method === 'delete') {
          const id = Number(config.url?.split('/')[2])
          if (scenario === 'partial' && id === 12) {
            throw responseFailure(config, 500, 'private error')
          }
          trashed.add(id)
          return ok(config, {})
        }
        throw new Error(`Unexpected request: ${config.url}`)
      }

      renderPage('/files/personal')
      const user = userEvent.setup()

      await user.click(await screen.findByRole('checkbox', {
        name: 'Выбрать a.txt',
      }))
      await user.click(screen.getByRole('checkbox', {
        name: 'Выбрать b.txt',
      }))

      const opener = screen.getByRole('button', { name: 'a.txt' })
      opener.focus()

      if (scenario === 'empty') {
        await user.click(screen.getByRole('button', { name: 'В корзину' }))
      } else {
        await user.keyboard('{Delete}')
      }

      const dialog = screen.getByRole('dialog')
      expect(dialog).toContainElement(document.activeElement as HTMLElement)

      if (scenario === 'cancel') {
        await user.keyboard('{Escape}')
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        expect(opener).toHaveFocus()
        expect(trashed.size).toBe(0)
        return
      }

      await user.click(within(dialog).getByRole('button', {
        name: 'Переместить выбранное',
      }))

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
        expect(opener).not.toBeInTheDocument()
      })

      if (scenario === 'partial') {
        expect(screen.getByRole('button', { name: 'b.txt' })).toHaveFocus()
        expect(trashed.size).toBe(1)
      } else if (scenario === 'remaining') {
        expect(screen.getByRole('button', { name: 'c.txt' })).toHaveFocus()
        expect(trashed.size).toBe(2)
      } else {
        expect(screen.getByRole('searchbox', {
          name: 'Фильтр по имени в этой папке',
        })).toHaveFocus()
        expect(trashed.size).toBe(2)
      }
    },
  )

  it('opens the rename dialog with F2 for a single selection', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files/folders' ? [] : [file(11, 'a.txt', 1)])
    renderPage('/files/personal')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'a.txt' }))

    await user.keyboard('{F2}')
    expect(await screen.findByLabelText('Новое название')).toBeInTheDocument()
  })

  it('shows the shortcuts reference with ? and from the toolbar button', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files/folders' ? [] : [file(11, 'a.txt', 1)])
    renderPage('/files/personal')
    const user = userEvent.setup()
    const row = await screen.findByRole('button', { name: 'a.txt' })
    row.focus()

    await user.keyboard('?')
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('Горячие клавиши')
    expect(dialog).toHaveTextContent('Переименовать выбранный элемент')
    await user.click(within(dialog).getByRole('button', { name: 'Закрыть' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Горячие клавиши' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('Выбрать все видимые элементы')
  })

  it('moves focus across rows with arrows, Home and End', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files/folders'
      ? [folder(7, 'Архив', null)]
      : [file(11, 'a.txt', 1), file(12, 'b.txt', 1)])
    sessionStorage.clear()
    renderPage('/files/personal')
    const first = await screen.findByRole('button', { name: 'Архив' })
    first.focus()

    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(screen.getByRole('button', { name: 'a.txt' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('button', { name: 'a.txt' }), { key: 'End' })
    expect(screen.getByRole('button', { name: 'b.txt' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('button', { name: 'b.txt' }), { key: 'ArrowDown' })
    expect(screen.getByRole('button', { name: 'b.txt' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('button', { name: 'b.txt' }), { key: 'Home' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: 'ArrowUp' })
    expect(first).toHaveFocus()
  })

  it('ignores page shortcuts while typing in the folder filter', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files/folders' ? [] : [file(11, 'a.txt', 1)])
    renderPage('/files/personal')
    const user = userEvent.setup()
    await screen.findByRole('button', { name: 'a.txt' })

    const filterInput = screen.getByRole('searchbox', { name: 'Фильтр по имени в этой папке' })
    await user.click(filterInput)
    await user.keyboard('{Control>}a{/Control}')
    expect(screen.queryByText(/Выбрано:/)).not.toBeInTheDocument()
    await user.keyboard('{Delete}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await user.keyboard('?')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('moves a file onto a folder row with drag and drop', async () => {
    let moved = false
    const mutations: Array<{ url?: string; method?: string; data?: unknown }> = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [folder(7, 'Архив', null)])
      if (config.url === '/files') return ok(config, moved ? [] : [file(11, 'a.txt', 1)])
      mutations.push({ url: config.url, method: config.method, data: config.data ? JSON.parse(String(config.data)) : undefined })
      if (config.url === '/files/11/move') moved = true
      return ok(config, {})
    }
    renderPage('/files/personal')
    const fileRow = (await screen.findByRole('button', { name: 'a.txt' })).closest('tr')!
    const folderRow = screen.getByRole('button', { name: 'Архив' }).closest('tr')!

    const transfer = dataTransfer()
    fireEvent.dragStart(fileRow, { dataTransfer: transfer })
    expect(transfer.types).toContain(ITEMS_MIME)

    fireEvent.dragOver(folderRow, { dataTransfer: transfer })
    expect(folderRow).toHaveClass('is-drop-target')

    fireEvent.drop(folderRow, { dataTransfer: transfer })
    fireEvent.dragEnd(fileRow, { dataTransfer: transfer })

    await screen.findByText('Перемещено: 1')
    expect(mutations).toEqual([{ url: '/files/11/move', method: 'post', data: { targetParentId: 7 } }])
    await waitFor(() => expect(screen.queryByRole('button', { name: 'a.txt' })).not.toBeInTheDocument())
  })

  it('refuses to drop a folder onto itself', async () => {
    const mutations: Array<{ url?: string; method?: string }> = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [folder(7, 'Архив', null)])
      if (config.url === '/files') return ok(config, [])
      mutations.push({ url: config.url, method: config.method })
      return ok(config, {})
    }
    renderPage('/files/personal')
    const folderRow = (await screen.findByRole('button', { name: 'Архив' })).closest('tr')!

    const transfer = dataTransfer()
    fireEvent.dragStart(folderRow, { dataTransfer: transfer })
    fireEvent.dragOver(folderRow, { dataTransfer: transfer })
    expect(folderRow).not.toHaveClass('is-drop-target')
    fireEvent.drop(folderRow, { dataTransfer: transfer })
    fireEvent.dragEnd(folderRow, { dataTransfer: transfer })

    expect(mutations).toEqual([])
  })

  it('drags the whole selection when a selected row is dragged', async () => {
    const moves: string[] = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [folder(7, 'Архив', null)])
      if (config.url === '/files') return ok(config, [file(11, 'a.txt', 1), file(12, 'b.txt', 1)])
      if (config.url?.endsWith('/move')) { moves.push(config.url); return ok(config, {}) }
      throw new Error(`Unexpected request: ${config.url}`)
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('checkbox', { name: 'Выбрать a.txt' }))
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать b.txt' }))
    expect(screen.getByText('Выбрано: 2')).toBeInTheDocument()

    const transfer = dataTransfer()
    fireEvent.dragStart(screen.getByRole('button', { name: 'a.txt' }).closest('tr')!, { dataTransfer: transfer })
    expect(JSON.parse(transfer.getData(ITEMS_MIME)).keys.sort()).toEqual(['file:11', 'file:12'])
    fireEvent.drop(screen.getByRole('button', { name: 'Архив' }).closest('tr')!, { dataTransfer: transfer })

    await screen.findByText('Перемещено: 2')
    expect(moves.sort()).toEqual(['/files/11/move', '/files/12/move'])
  })

  it('retries a partially failed drag without moving an already moved item again', async () => {
    const moves: string[] = []
    let denied = true
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders') return ok(config, [folder(7, 'Архив', null)])
      if (config.url === '/files') return ok(config, [file(11, 'a.txt', 1), file(12, 'b.txt', 1), file(13, 'c.txt', 1)])
      moves.push(config.url!)
      if (config.url === '/files/12/move' && denied) throw responseFailure(config, 500, 'private error')
      return ok(config, {})
    }
    renderPage('/files/personal')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('checkbox', { name: 'Выбрать a.txt' }))
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать b.txt' }))
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать c.txt' }))
    const target = screen.getByRole('button', { name: 'Архив' }).closest('tr')!
    const firstTransfer = dataTransfer()
    fireEvent.dragStart(screen.getByRole('button', { name: 'a.txt' }).closest('tr')!, { dataTransfer: firstTransfer })
    fireEvent.drop(target, { dataTransfer: firstTransfer })
    expect(await screen.findByText(/Перемещено: 1.*Не удалось: 1.*Без попытки: 1/)).toBeInTheDocument()
    expect(moves).toEqual(['/files/11/move', '/files/12/move'])

    denied = false
    fireEvent.drop(target, { dataTransfer: firstTransfer })
    const retry = dataTransfer()
    fireEvent.dragStart(screen.getByRole('button', { name: 'b.txt' }).closest('tr')!, { dataTransfer: retry })
    expect(JSON.parse(retry.getData(ITEMS_MIME)).keys).toEqual(['file:12', 'file:13'])
    fireEvent.drop(target, { dataTransfer: retry })
    expect(await screen.findByText('Перемещено: 2')).toBeInTheDocument()
    expect(moves.slice(2)).toEqual(['/files/12/move', '/files/13/move'])
  })

  it('moves an item to the root through the breadcrumbs', async () => {
    const mutations: Array<{ url?: string; method?: string; data?: unknown }> = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/folders/7') return ok(config, folder(7, 'Вложенная', null))
      if (config.url === '/files/folders') return ok(config, [])
      if (config.url === '/files') return ok(config, [file(11, 'a.txt', 1)])
      mutations.push({ url: config.url, method: config.method, data: config.data ? JSON.parse(String(config.data)) : undefined })
      return ok(config, {})
    }
    renderPage('/files/folders/7')
    const fileRow = (await screen.findByRole('button', { name: 'a.txt' })).closest('tr')!
    const rootCrumb = screen.getByRole('link', { name: 'Мои файлы' }).closest('li')!

    const transfer = dataTransfer()
    fireEvent.dragStart(fileRow, { dataTransfer: transfer })
    fireEvent.dragOver(rootCrumb, { dataTransfer: transfer })
    expect(rootCrumb).toHaveClass('is-drop-target')
    fireEvent.drop(rootCrumb, { dataTransfer: transfer })
    fireEvent.dragEnd(fileRow, { dataTransfer: transfer })

    await screen.findByText('Перемещено: 1')
    expect(mutations).toEqual([{ url: '/files/11/move', method: 'post', data: {} }])
  })

  it('opens a context menu at the cursor and closes it with Escape returning focus', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files/folders' ? [] : [file(11, 'a.txt', 1)])
    renderPage('/files/personal')
    const user = userEvent.setup()
    const name = await screen.findByRole('button', { name: 'a.txt' })

    fireEvent.contextMenu(name.closest('tr')!, { clientX: 120, clientY: 240 })
    const menu = screen.getByRole('menu', { name: 'Действия с объектом' })
    expect(menu).toHaveClass('context-menu-popover')
    expect(menu.style.position).toBe('fixed')
    expect(menu.style.left).toBe('120px')
    expect(menu.style.top).toBe('240px')
    expect(within(menu).getByRole('menuitem', { name: 'Просмотр' })).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(name).toHaveFocus()
  })

  it('runs context menu actions and closes on outside pointer down', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, config.url === '/files/folders' ? [] : [file(11, 'a.txt', 1)])
    renderPage('/files/personal')
    const user = userEvent.setup()
    const row = (await screen.findByRole('button', { name: 'a.txt' })).closest('tr')!

    fireEvent.contextMenu(row, { clientX: 10, clientY: 10 })
    await user.click(screen.getByRole('menuitem', { name: 'Переименовать' }))
    expect(await screen.findByLabelText('Новое название')).toBeInTheDocument()
    await user.keyboard('{Escape}')

    fireEvent.contextMenu(row, { clientX: 10, clientY: 10 })
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

})

async function chooseAction(user: ReturnType<typeof userEvent.setup>, name: string, action: string) {
  await user.click(await screen.findByRole('button', { name: `Действия: ${name}` }))
  await user.click(screen.getByRole('menuitem', { name: action }))
}

function dataTransfer() {
  const data = new Map<string, string>()
  return {
    types: [] as string[],
    effectAllowed: '',
    dropEffect: '',
    setData(type: string, value: string) { data.set(type, value); this.types = Array.from(data.keys()) },
    getData(type: string) { return data.get(type) ?? '' },
  }
}

function renderPage(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <FileWorkspaceProvider>
        <Routes>
          <Route path="/files/personal" element={<FileBrowserPage />} />
          <Route path="/files/folders/:folderId" element={<FileBrowserPage />} />
        </Routes>
      </FileWorkspaceProvider>
    </MemoryRouter>,
  )
}

function renderNavigablePage() {
  function Navigation() {
    const navigate = useNavigate()
    return <button onClick={() => navigate('/files/folders/7')} type="button">Go to current folder</button>
  }
  return render(
    <MemoryRouter initialEntries={['/files/personal']}>
      <Navigation />
      <Routes>
        <Route path="/files/personal" element={<FileBrowserPage />} />
        <Route path="/files/folders/:folderId" element={<FileBrowserPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

function folder(id: number, name: string, parentId: number | null) {
  return { id, name, parentId, isDeleted: false, updatedAt: '2026-01-01T00:00:00Z' }
}

function file(id: number, name: string, size: string | number, parentId: number | null = null) {
  return {
    id,
    name,
    size,
    mimeType: 'text/plain',
    isDeleted: false,
    isStarred: false,
    parentId,
    updatedAt: '2026-01-01T00:00:00Z',
  }
}

function created(config: InternalAxiosRequestConfig, data: unknown): AxiosResponse {
  return { ...ok(config, data), status: 201, statusText: 'Created' }
}

const createdResponse = created

function ok(config: InternalAxiosRequestConfig, data: unknown): AxiosResponse {
  return {
    config,
    status: 200,
    statusText: 'OK',
    headers: new AxiosHeaders(),
    data: { success: true, data },
  }
}

function serverError(config: InternalAxiosRequestConfig) {
  return responseFailure(config, 500, 'Server error')
}

function responseFailure(
  config: InternalAxiosRequestConfig,
  status: number,
  message = 'Request failed',
  code?: string,
) {
  return new AxiosError('failed', undefined, config, undefined, {
    config,
    status,
    statusText: 'Error',
    headers: new AxiosHeaders(),
    data: { statusCode: status, message, ...(code ? { code } : {}) },
  })
}
