import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../api/errors'
import { PublicSharePage } from './PublicSharePage'
import * as api from './publicShareApi'
vi.mock('./publicUploadTransport', () => ({ PublicUploadTransport: class { authorize = vi.fn().mockRejectedValue(new ApiError('readonly', 'authorization', 403)); dispose = vi.fn() } }))
vi.mock('./publicShareApi', () => ({ getPublicShare: vi.fn(), verifyPublicShare: vi.fn(), getSharedChildren: vi.fn(), downloadPublicShare: vi.fn() }))
function page() { return render(<MemoryRouter initialEntries={['/share/token']}><Routes><Route path="/share/:token" element={<PublicSharePage />} /></Routes></MemoryRouter>) }
beforeEach(() => { vi.mocked(api.getPublicShare).mockResolvedValue({ fileId: 1, isFolder: false, requiresPassword: false, expiresAt: null }); vi.mocked(api.downloadPublicShare).mockResolvedValue(undefined) })
afterEach(() => { cleanup(); vi.resetAllMocks() })
const tinyCover = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGNcsC+VgRTARJLqUQ2jGoaUBgCWQAHjbTLYFQAAAABJRU5ErkJggg=='
describe('PublicSharePage', () => {
  it('shows plain-text showcase only after unlocking and downloads the featured file with existing admission', async () => {
    const presentation = { systemCover: 'bay' as const, showcase: {
      intro: '<strong>Про наш проект</strong>', featuredFile: { id: 17, name: 'Проект.pdf' },
    } }
    vi.mocked(api.getPublicShare).mockResolvedValue({ fileId: 1, isFolder: true, requiresPassword: true, expiresAt: null, presentation })
    vi.mocked(api.verifyPublicShare).mockResolvedValue({ success: true, presentation })
    vi.mocked(api.getSharedChildren).mockResolvedValue({ parentId: 5, items: [], offset: 0, limit: 50, hasMore: false })
    page()
    await userEvent.type(await screen.findByLabelText('Пароль ссылки'), 'secret')
    expect(screen.queryByText(/Про наш проект/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Скачать главное/ })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Открыть доступ' }))
    expect(await screen.findByText('<strong>Про наш проект</strong>')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /Скачать главное: Проект.pdf/ }))
    expect(api.downloadPublicShare).toHaveBeenCalledWith('token', 'secret', 17, 'Проект.pdf', expect.any(AbortSignal))
    expect(screen.getByRole('button', { name: 'Скачать всю общую папку ZIP' })).toBeInTheDocument()
  })
  it('uses the bay for a legacy authorized link and a graphite cover for unavailable links', async () => {
    vi.mocked(api.getPublicShare).mockResolvedValueOnce({ fileId: 1, isFolder: false, requiresPassword: false, expiresAt: null })
      .mockRejectedValueOnce(new ApiError('internal', 'unknown', 404))
    const { container, unmount } = page()
    await screen.findByRole('button', { name: 'Скачать файл' })
    expect(container.querySelector('.public-share-cover')).toHaveAttribute('data-cover', 'bay')
    unmount()
    const unavailable = page()
    await screen.findByRole('alert')
    expect(unavailable.container.querySelector('.public-share-cover')).toHaveAttribute('data-cover', 'graphite')
    expect(unavailable.container.querySelector('img[src^="data:"]')).not.toBeInTheDocument()
  })
  it('does not render a protected cover, title or expiry until authorized, then uses only verified presentation data', async () => {
    const preAuth = { fileId: 1, isFolder: false, requiresPassword: true, expiresAt: '2026-12-31T12:00:00Z',
      resource: { name: 'private.pdf', size: 12698, mimeType: 'application/pdf' },
      presentation: { systemCover: 'night-city' as const, coverImage: tinyCover } }
    const verified = { success: true, resource: preAuth.resource, presentation: { systemCover: 'bay' as const, coverImage: tinyCover } }
    vi.mocked(api.getPublicShare).mockResolvedValue(preAuth)
    vi.mocked(api.verifyPublicShare).mockResolvedValueOnce({ success: false }).mockResolvedValueOnce(verified)
    const { container } = page()
    await screen.findByRole('heading', { name: 'Доступ защищён паролем' })
    expect(screen.queryByText('private.pdf')).not.toBeInTheDocument()
    expect(container.querySelector('time')).not.toBeInTheDocument()
    expect(container.querySelector('.public-share-cover')).toHaveAttribute('data-cover', 'bay-locked')
    expect(container.querySelector('img[src^="data:"]')).not.toBeInTheDocument()
    await userEvent.type(screen.getByLabelText('Пароль ссылки'), 'secret')
    await userEvent.click(screen.getByRole('button', { name: 'Открыть доступ' }))
    expect(await screen.findByText(/Неверный пароль/)).toBeInTheDocument()
    expect(container.querySelector('img[src^="data:"]')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Открыть доступ' }))
    expect(await screen.findByRole('heading', { name: 'private.pdf' })).toHaveFocus()
    expect(container.querySelector('.public-share-cover')).toHaveAttribute('data-cover', 'bay')
    expect(container.querySelector('img[src^="data:"]')).toHaveAttribute('src', tinyCover)
    expect(container.querySelector('img[src^="data:"]')).toHaveAttribute('alt', '')
    expect(container.querySelector('img[src^="data:"]')).toHaveAttribute('referrerpolicy', 'no-referrer')
    expect(container.querySelector('time')).toBeInTheDocument()
  })
  it('uses the preset when no normalized custom cover is supplied by verification', async () => {
    const preview = { fileId: 1, isFolder: false, requiresPassword: true, expiresAt: null,
      presentation: { systemCover: 'night-city' as const, coverImage: tinyCover } }
    vi.mocked(api.getPublicShare).mockResolvedValue(preview)
    vi.mocked(api.verifyPublicShare).mockResolvedValue({ success: true })
    const { container } = page()
    await userEvent.type(await screen.findByLabelText('Пароль ссылки'), 'secret')
    await userEvent.click(screen.getByRole('button', { name: 'Открыть доступ' }))
    await screen.findByRole('button', { name: 'Скачать файл' })
    expect(container.querySelector('.public-share-cover')).toHaveAttribute('data-cover', 'bay')
    expect(container.querySelector('img[src^="data:"]')).not.toBeInTheDocument()
  })
  it.each(['https://outside.invalid/secret.webp', 'data:image/svg+xml;base64,PHN2Zy8+', 'blob:https://example.invalid/x', 'data:image/webp;base64,UklGRjQAAABXRUJQ', 'data:image/png;base64,aGVsbG8=', 'data:image/png;base64,iVBORw0KGgoAAAAA' + 'A'.repeat(1400000)])(
    'does not put a noncanonical cover in an image element',
    async (coverImage) => {
      const fixture = { fileId: 1, isFolder: false, requiresPassword: false, expiresAt: null, presentation: { systemCover: 'night-city' as const, coverImage } }
      vi.mocked(api.getPublicShare).mockResolvedValue(fixture)
      const { container } = page()
      await screen.findByRole('button', { name: 'Скачать файл' })
      expect(container.querySelector('.public-share-cover')).toHaveAttribute('data-cover', 'night-city')
      expect(container.querySelectorAll('.public-share-cover img')).toHaveLength(1)
      expect(container.querySelector('.public-share-cover img')?.getAttribute('src')).toContain('night-city.webp')
    },
  )
  it('falls back to the selected preset after a failed custom image decode', async () => {
    const fixture = { fileId: 1, isFolder: false, requiresPassword: false, expiresAt: null, presentation: { systemCover: 'graphite' as const, coverImage: tinyCover } }
    vi.mocked(api.getPublicShare).mockResolvedValue(fixture)
    const { container } = page()
    await screen.findByRole('button', { name: 'Скачать файл' })
    const custom = container.querySelector('img[src^="data:"]')
    expect(custom).toBeInTheDocument()
    fireEvent.error(custom!)
    expect(container.querySelector('img[src^="data:"]')).not.toBeInTheDocument()
    expect(container.querySelector('.public-share-cover img')?.getAttribute('src')).toContain('graphite.webp')
  })
  it('switches between list and tile layout without fetching or changing folder contents', async () => {
    vi.mocked(api.getPublicShare).mockResolvedValue({ fileId: 10, isFolder: true, requiresPassword: false, expiresAt: null })
    vi.mocked(api.getSharedChildren).mockResolvedValue({ parentId: 10, items: [{ id: 2, kind: 'file', name: 'фото.jpg', size: 12 }], offset: 0, limit: 50, hasMore: false })
    page()
    const photo = await screen.findByRole('button', { name: 'Скачать фото.jpg' })
    expect(photo.closest('li')?.querySelector('[data-file-kind]')).toHaveAttribute('data-file-kind', 'image')
    const list = screen.getByRole('button', { name: 'Список' })
    const tile = screen.getByRole('button', { name: 'Плитка' })
    expect(list).toHaveAttribute('aria-pressed', 'true')
    await userEvent.click(tile)
    expect(tile).toHaveAttribute('aria-pressed', 'true')
    expect(tile).toHaveFocus()
    expect(list).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Скачать фото.jpg' })).toBeVisible()
    expect(api.getSharedChildren).toHaveBeenCalledTimes(1)
  })
  it('renders authoritative filename, canonical size, exact footer and no unsupported viewer', async () => {
    const name = 'очень-длинное-имя-'.repeat(12) + '.pdf'
    vi.mocked(api.getPublicShare).mockResolvedValue({ fileId: 1, isFolder: false, requiresPassword: false, expiresAt: null, resource: { name, size: '1825361101', mimeType: 'application/pdf' } })
    page()
    expect(await screen.findByRole('heading', { level: 1, name })).toHaveAttribute('title', name)
    expect(screen.getByText(/1,7 ГБ/)).toBeInTheDocument()
    expect(screen.getByText('Документ PDF')).toBeVisible()
    expect(screen.queryByText('application/pdf')).toBeNull()
    expect(screen.getByText('Безопасный доступ через HomeCloud')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Просмотр/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Скачать файл' })).toBeEnabled()
  })
  it('replaces protected state with metadata only after successful unlock', async () => {
    vi.mocked(api.getPublicShare).mockResolvedValue({ fileId: 1, isFolder: false, requiresPassword: true, expiresAt: null })
    vi.mocked(api.verifyPublicShare).mockResolvedValue({ success: true, resource: { name: 'секрет.pdf', size: 12698, mimeType: 'application/pdf' } })
    page()
    expect(await screen.findByRole('heading', { name: 'Доступ защищён паролем' })).toBeInTheDocument()
    expect(screen.queryByText('секрет.pdf')).not.toBeInTheDocument()
    await userEvent.type(screen.getByLabelText('Пароль ссылки'), 'fixture')
    await userEvent.click(screen.getByRole('button', { name: 'Открыть доступ' }))
    expect(await screen.findByRole('heading', { name: 'секрет.pdf' })).toHaveFocus()
    expect(screen.getByText(/12,4 КБ/)).toBeInTheDocument()
  })
  it.each(['expired', 'revoked', 'invalid'])('honestly uses the same unavailable state for %s (API 404)', async () => {
    vi.mocked(api.getPublicShare).mockRejectedValue(new ApiError('private reason', 'unknown', 404))
    page()
    expect(await screen.findByRole('alert')).toHaveTextContent('Ссылка недоступна')
    expect(screen.queryByRole('button', { name: 'Скачать файл' })).not.toBeInTheDocument()
    expect(screen.getByText('Безопасный доступ через HomeCloud')).toBeInTheDocument()
  })
  it('keeps resource and a retryable download action after a download failure', async () => {
    vi.mocked(api.downloadPublicShare).mockRejectedValueOnce(new ApiError('secret path', 'server', 500))
    page()
    await userEvent.click(await screen.findByRole('button', { name: 'Скачать файл' }))
    expect(await screen.findByRole('alert')).not.toHaveTextContent('secret path')
    expect(screen.getByRole('button', { name: 'Скачать файл' })).toBeEnabled()
  })
  it('downloads anonymously without requiring an account', async () => {
    page(); await userEvent.click(await screen.findByRole('button', { name: 'Скачать файл' }))
    expect(api.downloadPublicShare).toHaveBeenCalledWith('token', '', undefined, undefined, expect.any(AbortSignal))
    expect(screen.queryByText(/Передано браузеру|Скачивание завершено/)).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Файл по ссылке' })).toBeInTheDocument()
  })
  it('keeps HomeCloud open and shows a safe error after browser redirect for an exhausted link', async () => {
    render(<MemoryRouter initialEntries={['/share/token?downloadError=unavailable']}><Routes><Route path="/share/:token" element={<PublicSharePage />} /></Routes></MemoryRouter>)
    expect(await screen.findByRole('alert')).toHaveTextContent('лимит скачиваний исчерпан')
    expect(screen.getByText('Безопасный доступ через HomeCloud')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Скачать файл' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText(/Передано браузеру|Скачивание завершено/)).not.toBeInTheDocument()
  })
  it.each([
    ['forbidden', 'Пароль неверен'],
    ['invalid', 'Скачивание недоступно'],
    ['failed', 'Не удалось начать скачивание'],
    ['busy', 'Слишком много попыток'],
  ])('shows only a safe browser redirect message for %s', async (code, message) => {
    render(<MemoryRouter initialEntries={[`/share/token?downloadError=${code}`]}><Routes><Route path="/share/:token" element={<PublicSharePage />} /></Routes></MemoryRouter>)
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.getByRole('alert')).not.toHaveTextContent('statusCode')
  })
  it('verifies password, handles incorrect input and prevents duplicate requests', async () => {
    vi.mocked(api.getPublicShare).mockResolvedValue({ fileId: 1, isFolder: false, requiresPassword: true, expiresAt: null })
    vi.mocked(api.verifyPublicShare).mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({ success: true })
    page(); await userEvent.type(await screen.findByLabelText('Пароль ссылки'), 'secret')
    await userEvent.click(screen.getByRole('button', { name: 'Открыть доступ' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Неверный пароль')
    const form = screen.getByLabelText('Пароль ссылки').closest('form')!
    fireEvent.submit(form); fireEvent.submit(form)
    await screen.findByRole('button', { name: 'Скачать файл' })
    expect(api.verifyPublicShare).toHaveBeenCalledTimes(2)
    expect(screen.queryByLabelText('Пароль ссылки')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Скачать файл' }))
    expect(api.downloadPublicShare).toHaveBeenCalledWith('token', 'secret', undefined, undefined, expect.any(AbortSignal))
  })
  it('navigates folder children, pages, breadcrumbs and downloads child or ZIP', async () => {
    vi.mocked(api.getPublicShare).mockResolvedValue({ fileId: 10, isFolder: true, requiresPassword: false, expiresAt: null })
    vi.mocked(api.getSharedChildren).mockImplementation(async (_token, _password, parent, offset = 0) => ({ parentId: parent || 10, items: parent ? [{ id: 4, kind: 'file', name: 'child.txt', size: 4 }] : offset ? [] : [{ id: 20, kind: 'folder', name: 'Docs', size: null }], offset, limit: 50, hasMore: !parent && offset === 0 }))
    page(); await userEvent.click(await screen.findByRole('button', { name: 'Открыть Docs' }))
    expect(screen.getByRole('navigation', { name: 'Путь общей папки' })).toHaveFocus()
    expect(screen.getByText('Docs')).toHaveAttribute('aria-current', 'location')
    await userEvent.click(await screen.findByRole('button', { name: 'Скачать child.txt' }))
    expect(api.downloadPublicShare).toHaveBeenCalledWith('token', '', 4, 'child.txt', expect.any(AbortSignal))
    await userEvent.click(screen.getByRole('button', { name: 'Общая папка' }))
    await screen.findByRole('button', { name: 'Открыть Docs' })
    await userEvent.click(screen.getByRole('button', { name: 'Следующая страница' }))
    expect(await screen.findByText('Папка пуста.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Следующая страница' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Предыдущая страница' }))
    await screen.findByRole('button', { name: 'Открыть Docs' })
    await userEvent.click(screen.getByRole('button', { name: 'Скачать всю общую папку ZIP' }))
    expect(api.downloadPublicShare).toHaveBeenCalledWith('token', '', undefined, undefined, expect.any(AbortSignal))
  })
  it('keeps a failed child download on the child and leaves the directory and root ZIP action intact', async () => {
    vi.mocked(api.getPublicShare).mockResolvedValue({ fileId: 10, isFolder: true, requiresPassword: false, expiresAt: null })
    vi.mocked(api.getSharedChildren).mockResolvedValue({ parentId: 10, items: [{ id: 2, kind: 'file', name: 'фото.jpg', size: 12 }], offset: 0, limit: 50, hasMore: false })
    vi.mocked(api.downloadPublicShare).mockRejectedValue(new ApiError('internal', 'server', 503))
    page()
    const child = await screen.findByRole('button', { name: 'Скачать фото.jpg' })
    await userEvent.click(child)
    expect(child.closest('li')).toContainElement(await screen.findByRole('alert'))
    expect(screen.getByRole('button', { name: 'Скачать всю общую папку ZIP' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Повторить загрузку' })).toBeNull()
    expect(api.getSharedChildren).toHaveBeenCalledTimes(1)
  })
  it('reports revoked links without leaking backend details and offers retry', async () => {
    vi.mocked(api.getPublicShare).mockRejectedValueOnce(new ApiError('private detail', 'unknown', 404)).mockResolvedValueOnce({ fileId: 1, isFolder: false, requiresPassword: false, expiresAt: null })
    page(); expect(await screen.findByRole('alert')).toHaveTextContent('Ссылка недоступна')
    expect(screen.getByRole('alert')).not.toHaveTextContent('private detail')
    await userEvent.click(screen.getByRole('button', { name: 'Повторить' }))
    await screen.findByRole('button', { name: 'Скачать файл' })
  })
  it('remounts token-scoped folder state without sending the old password to a new token', async () => {
    vi.mocked(api.getPublicShare).mockResolvedValue({ fileId: 1, isFolder: true, requiresPassword: true, expiresAt: null })
    vi.mocked(api.verifyPublicShare).mockResolvedValue({ success: true })
    vi.mocked(api.getSharedChildren).mockResolvedValue({ parentId: 1, items: [], offset: 0, limit: 50, hasMore: false })
    render(<MemoryRouter initialEntries={['/share/token']}><RouteSwitch /><Routes><Route path="/share/:token" element={<PublicSharePage />} /></Routes></MemoryRouter>)
    await userEvent.type(await screen.findByLabelText('Пароль ссылки'), 'password-for-A')
    await userEvent.click(screen.getByRole('button', { name: 'Открыть доступ' }))
    await screen.findByText('Папка пуста.')
    expect(api.getSharedChildren).toHaveBeenCalledWith('token', 'password-for-A', undefined, 0, expect.any(AbortSignal))
    await userEvent.click(screen.getByRole('button', { name: 'Другая ссылка' }))
    await screen.findByLabelText('Пароль ссылки')
    expect(vi.mocked(api.getSharedChildren).mock.calls.some(([token, password]) => token === 'other-token' && password === 'password-for-A')).toBe(false)
    expect(vi.mocked(api.getSharedChildren).mock.calls.filter(([token]) => token === 'other-token')).toHaveLength(0)
  })
  it('aborts old password verification and never unlocks a different token', async () => {
    vi.mocked(api.getPublicShare).mockResolvedValue({ fileId: 1, isFolder: false, requiresPassword: true, expiresAt: null })
    let resolve!: (value: { success: boolean }) => void
    vi.mocked(api.verifyPublicShare).mockReturnValue(new Promise((done) => { resolve = done }))
    render(<MemoryRouter initialEntries={['/share/token']}><RouteSwitch /><Routes><Route path="/share/:token" element={<PublicSharePage />} /></Routes></MemoryRouter>)
    await userEvent.type(await screen.findByLabelText('Пароль ссылки'), 'old-secret')
    await userEvent.click(screen.getByRole('button', { name: 'Открыть доступ' }))
    const oldSignal = vi.mocked(api.verifyPublicShare).mock.calls[0][2]!
    await userEvent.click(screen.getByRole('button', { name: 'Другая ссылка' }))
    expect(oldSignal.aborted).toBe(true)
    await screen.findByRole('button', { name: 'Открыть доступ' })
    await act(async () => resolve({ success: true }))
    expect(screen.getByLabelText('Пароль ссылки')).toHaveValue('')
    expect(screen.queryByRole('button', { name: 'Скачать файл' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Открыть доступ' })).toBeEnabled()
  })
  it('aborts an old download and suppresses its completion notice on a different token', async () => {
    let resolve!: () => void
    vi.mocked(api.downloadPublicShare).mockReturnValue(new Promise((done) => { resolve = done }))
    render(<MemoryRouter initialEntries={['/share/token']}><RouteSwitch /><Routes><Route path="/share/:token" element={<PublicSharePage />} /></Routes></MemoryRouter>)
    await userEvent.click(await screen.findByRole('button', { name: 'Скачать файл' }))
    const oldSignal = vi.mocked(api.downloadPublicShare).mock.calls[0][4]!
    await userEvent.click(screen.getByRole('button', { name: 'Другая ссылка' }))
    expect(oldSignal.aborted).toBe(true)
    await screen.findByRole('button', { name: 'Скачать файл' })
    await act(async () => resolve())
    expect(screen.queryByText('Скачивание подготовлено.')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Скачать файл' })).toBeEnabled()
  })
  it('blocks duplicate pending downloads and reports failure', async () => {
    let reject!: (cause: unknown) => void
    vi.mocked(api.downloadPublicShare).mockReturnValue(new Promise((_resolve, rejectFn) => { reject = rejectFn }))
    page(); const button = await screen.findByRole('button', { name: 'Скачать файл' })
    fireEvent.click(button); fireEvent.click(button)
    expect(api.downloadPublicShare).toHaveBeenCalledTimes(1)
    reject(new ApiError('private', 'server', 500))
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось выполнить действие')
    expect(screen.getByRole('button', { name: 'Скачать файл' })).toBeEnabled()
  })
})

function RouteSwitch() { const navigate = useNavigate(); return <button type="button" onClick={() => navigate('/share/other-token')}>Другая ссылка</button> }
