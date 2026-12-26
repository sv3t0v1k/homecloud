import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
  const append = screen.getByRole('article', { name: 'Append' })
  const reader = screen.getByRole('article', { name: 'Reader' })
  expect(within(append).getByRole('heading', { name: 'Append' })).toBeVisible()
  expect(within(append).getByText('NFS, добавление новых файлов по правам')).toBeVisible()
  expect(within(reader).getByRole('heading', { name: 'Reader' })).toBeVisible()
  expect(within(reader).getByText('NFS, только чтение')).toBeVisible()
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

it('matches the source and name controls and keeps library enrollment and index requests unchanged', async () => {
  const panel = {
    sources: [
      { key: 'prepared', available: true, registered: false },
      { key: 'used', available: true, registered: true },
      { key: 'missing', available: false, registered: false },
    ],
    libraries: [{ id: 'existing', name: 'Архив', indexed: false, scanning: false }],
  }
  vi.mocked(apiRequest).mockImplementation(async ({ url }) => url === '/external-libraries/admin' ? panel as never : {} as never)
  const onUpdate = vi.fn()
  render(<MemoryRouter><AdminLibraries onMutationBusyChange={() => {}} onUpdate={onUpdate} /></MemoryRouter>)
  const source = await screen.findByRole('combobox', { name: 'Источник' })
  const name = screen.getByRole('textbox', { name: 'Название' })
  expect(source).toHaveClass('input')
  expect(name).toHaveClass('input')
  expect(screen.getByRole('option', { name: 'used' })).toBeDisabled()
  expect(screen.getByRole('option', { name: 'missing' })).toBeDisabled()
  const submit = screen.getByRole('button', { name: /^Подключить$/ })
  expect(submit).toBeDisabled()
  fireEvent.change(source, { target: { value: 'prepared' } })
  expect(submit).toBeDisabled()
  fireEvent.change(name, { target: { value: 'Новый архив' } })
  fireEvent.click(submit)
  expect(await screen.findByText('Библиотека подключена. Запустите индексацию.')).toBeVisible()
  expect(apiRequest).toHaveBeenCalledWith({ method: 'POST', url: '/external-libraries/admin', data: { name: 'Новый архив', sourceKey: 'prepared' } })
  expect(source).toHaveValue('')
  expect(name).toHaveValue('')
  const card = screen.getByRole('article', { name: 'Архив' })
  expect(within(card).getByRole('button', { name: 'Права по папкам' })).toBeDisabled()
  fireEvent.click(within(card).getByRole('button', { name: 'Индексировать' }))
  expect(await screen.findByText('Индекс обновлён.')).toBeVisible()
  expect(apiRequest).toHaveBeenCalledWith({ method: 'POST', url: '/external-libraries/admin/existing/scan' })
  expect(onUpdate).toHaveBeenCalledTimes(2)
})

it('keeps folder selection and confirmation in the selected library without changing the saved ACL', async () => {
  vi.mocked(apiRequest).mockImplementation(async ({ url }) => {
    if (url === '/external-libraries/admin') return { sources: [], libraries: [
      { id: 'left', name: 'Альбомы', indexed: true, scanning: false, readOnly: true },
      { id: 'right', name: 'Архив', indexed: true, scanning: false, readOnly: true, appendOnly: true },
    ] } as never
    if (url === '/external-libraries/admin/right/folders') return { nextOffset: null, entries: [{
      id: 'root', path: [], identity: 'fixture-identity', replaced: true,
      readMode: 'all', readUsers: null, uploadUsers: [93], publishUsers: [93], appendTarget: true,
    }] } as never
    if (url === '/admin/users') return { total: 1, items: [{ id: 93, name: 'Тестовый пользователь', email: 'admin@example.test', isActive: true }] } as never
    return {} as never
  })
  render(<MemoryRouter><AdminLibraries onMutationBusyChange={() => {}} /></MemoryRouter>)
  const selected = await screen.findByRole('article', { name: 'Архив' })
  const other = screen.getByRole('article', { name: 'Альбомы' })
  const permissions = within(selected).getByRole('button', { name: 'Права по папкам' })
  expect(permissions).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(permissions)
  expect(permissions).toHaveAttribute('aria-expanded', 'true')
  expect(within(other).queryByRole('combobox', { name: 'Папка для настройки' })).not.toBeInTheDocument()
  const selector = within(selected).getByRole('combobox', { name: 'Папка для настройки' })
  expect(selector).toHaveClass('input')
  expect(await within(selector).findByRole('option', { name: 'Корень библиотеки (заменена)' })).toBeVisible()
  fireEvent.change(selector, { target: { value: 'root' } })
  const apply = within(selected).getByRole('button', { name: 'Сохранить права' })
  expect(apply).toBeDisabled()
  fireEvent.click(apply)
  expect(apiRequest).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'PUT' }))
  fireEvent.click(within(selected).getByRole('checkbox', { name: 'Применить настройки к новой папке' }))
  await waitFor(() => expect(apply).toBeEnabled())
  fireEvent.click(apply)
  expect(await screen.findByText('Права сохранены.')).toBeVisible()
  expect(apiRequest).toHaveBeenCalledWith({
    method: 'PUT',
    url: '/external-libraries/admin/right/folders/root/policy',
    data: { expectedIdentity: 'fixture-identity', readMode: 'all', readUsers: null, uploadUsers: [93], publishUsers: null },
  })
})
