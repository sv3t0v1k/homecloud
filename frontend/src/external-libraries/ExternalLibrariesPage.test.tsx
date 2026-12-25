import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { apiRequest } from '../api/client'
import { ExternalLibrariesPage, LibraryShelf, AdminLibraries } from './ExternalLibrariesPage'

vi.mock('../api/client', () => ({ apiRequest: vi.fn() }))
vi.mock('../auth/SessionContext', () => ({ useSession: () => ({ user: { id: 8, role: 'USER' } }) }))
vi.mock('../files/download', () => ({ nativeDownloadUrl: (path: string) => path }))

beforeEach(() => vi.clearAllMocks())
afterEach(cleanup)

it('lists allowed library content without showing admin controls to a regular user', async () => {
  vi.mocked(apiRequest).mockImplementation(async (cfg) => {
    if (cfg.url === '/external-libraries') return [{ id: 'library', name: 'Семейный архив', available: true }] as never
    return { name: 'Семейный архив', canUpload: false, nextOffset: null,
      entries: [{ id: 'folder', name: 'Фото', kind: 'folder', bytes: null }] } as never
  })
  render(<MemoryRouter><ExternalLibrariesPage libraryId="library" /></MemoryRouter>)
  expect(await screen.findByRole('button', { name: 'Фото' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Подключить' })).toBeNull()
})

it('labels a prepared NFS resource as read-only and never exposes upload/publish actions', async () => {
  vi.mocked(apiRequest).mockImplementation(async cfg => cfg.url === '/external-libraries'
    ? [{ id:'library', name:'NAS', available:true, readOnly:true }] as never
    : { name:'NAS', readOnly:true, canUpload:true, canPublish:true, nextOffset:null,
      entries:[{ id:'folder', name:'Фото', kind:'folder', bytes:null, canUpload:true, canPublish:true }] } as never)
  render(<MemoryRouter><ExternalLibrariesPage libraryId="library" /></MemoryRouter>)
  expect(await screen.findByText('NFS · Только чтение')).toBeVisible()
  fireEvent.click(await screen.findByRole('button',{name:'Действия: Фото'}))
  expect(screen.queryByRole('menuitem',{name:'Загрузить'})).toBeNull()
  expect(screen.queryByRole('menuitem',{name:'Поделиться'})).toBeNull()
  expect(screen.getByRole('menuitem',{name:'Открыть'})).toBeVisible()
})

it('shows offline libraries but does not open them', async () => {
  vi.mocked(apiRequest).mockResolvedValue([{ id: 'library', name: 'Семейный архив', available: false }])
  render(<MemoryRouter><LibraryShelf /></MemoryRouter>)
  expect(await screen.findByText('Диск недоступен')).toBeVisible()
  expect(screen.queryByRole('link', { name: 'Семейный архив' })).toBeNull()
})

it('does not request entries for a library omitted by the user API', async () => {
  vi.mocked(apiRequest).mockResolvedValue([{ id: 'public', name: 'Публичный архив', available: true }])
  render(<MemoryRouter><ExternalLibrariesPage libraryId="other" /></MemoryRouter>)
  expect(await screen.findByRole('alert')).toHaveTextContent('нет доступа')
  expect(apiRequest).toHaveBeenCalledTimes(1)
})

it('recovers the library shelf independently of personal files', async () => {
  vi.mocked(apiRequest).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([])
  render(<MemoryRouter><LibraryShelf /></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: 'Повторить загрузку библиотек' }))
  expect(apiRequest).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('region', { name: 'Внешние библиотеки' })).toBeNull()
})

it('labels explicitly append-capable sources and libraries without changing read-only permissions', async () => {
  vi.mocked(apiRequest).mockResolvedValue({sources:[
    {key:'append',available:true,registered:false,readOnly:true,appendOnly:true},
    {key:'reader',available:true,registered:false,readOnly:true}
  ],libraries:[{id:'one',name:'Append',indexed:true,scanning:false,readOnly:true,appendOnly:true},
    {id:'two',name:'Reader',indexed:true,scanning:false,readOnly:true}]})
  render(<MemoryRouter><AdminLibraries onMutationBusyChange={()=>{}} /></MemoryRouter>)
  expect(await screen.findByRole('option',{name:'append · NFS, добавление новых файлов по правам'})).toBeVisible()
  expect(screen.getByRole('option',{name:'reader · NFS, только чтение'})).toBeVisible()
  expect(screen.getByText('Append · NFS, добавление новых файлов по правам')).toBeVisible()
  expect(screen.getByText('Reader · NFS, только чтение')).toBeVisible()
})
it('labels append-capable library shelf without implying the current user has write permission', async () => {
  vi.mocked(apiRequest).mockResolvedValue([
    {id:'one',name:'Append',available:true,readOnly:true,appendOnly:true},
    {id:'two',name:'Reader',available:true,readOnly:true}
  ])
  render(<MemoryRouter><LibraryShelf /></MemoryRouter>)
  expect(await screen.findByText('NFS · Добавление файлов по правам')).toBeVisible()
  expect(screen.getByText('NFS · Только чтение')).toBeVisible()
})
