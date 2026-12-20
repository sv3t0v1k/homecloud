import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { apiRequest } from '../api/client'
import { ExternalLibrariesPage, LibraryShelf } from './ExternalLibrariesPage'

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
