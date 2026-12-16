import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { apiRequest } from '../api/client'
import { ExternalLibrariesPage } from './ExternalLibrariesPage'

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
  render(<ExternalLibrariesPage />)
  fireEvent.click(await screen.findByRole('button', { name: 'Семейный архив' }))
  expect(await screen.findByRole('button', { name: 'Фото' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Подключить' })).toBeNull()
})

it('shows offline libraries but does not open them', async () => {
  vi.mocked(apiRequest).mockResolvedValue([{ id: 'library', name: 'Семейный архив', available: false }])
  render(<ExternalLibrariesPage />)
  expect(await screen.findByRole('button', { name: /Семейный архив/ })).toBeDisabled()
})
