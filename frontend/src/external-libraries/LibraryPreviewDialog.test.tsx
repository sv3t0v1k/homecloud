import { cleanup, render, screen, fireEvent } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { LibraryPreviewDialog } from './LibraryPreviewDialog'
import { downloadLibraryFile, fetchLibraryPreview } from './libraryContent'

vi.mock('./libraryContent', () => ({ fetchLibraryPreview: vi.fn(), downloadLibraryFile: vi.fn() }))
vi.mock('../files/pdfRuntime', () => ({ createBufferedPdfDocument: vi.fn() }))

const node = { id: 'opaque-file', name: 'test.txt', bytes: '10' }
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals() })

it('shows literal inert text and never downloads until deliberately requested', async () => {
  vi.mocked(fetchLibraryPreview).mockResolvedValue({ kind: 'text', value: '<b>literal</b>' })
  vi.mocked(downloadLibraryFile).mockResolvedValue()
  render(<LibraryPreviewDialog libraryId="opaque-library" node={node} onClose={vi.fn()} />)
  const text = await screen.findByText('<b>literal</b>')
  expect(text.tagName).toBe('PRE')
  expect(downloadLibraryFile).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Скачать оригинал' }))
  expect(downloadLibraryFile).toHaveBeenCalledWith('opaque-library', node.id, expect.any(AbortSignal))
})

it('retains the pinned version through an open preview and rejects a replaced original', async () => {
  const version='b'.repeat(64)
  vi.mocked(fetchLibraryPreview).mockResolvedValue({ kind:'text',value:'pinned content' })
  vi.mocked(downloadLibraryFile).mockRejectedValue(new Error('Favorite changed'))
  render(<LibraryPreviewDialog libraryId="opaque-library" node={node} favoriteVersion={version} onClose={vi.fn()} />)
  await screen.findByText('pinned content')
  expect(fetchLibraryPreview).toHaveBeenCalledWith('opaque-library',node,expect.any(AbortSignal),version)
  fireEvent.click(screen.getByRole('button',{name:'Скачать оригинал'}))
  expect(await screen.findByRole('alert')).toHaveTextContent(/файл или права изменились/)
  expect(downloadLibraryFile).toHaveBeenCalledWith('opaque-library',node.id,expect.any(AbortSignal),version)
})

it('offers explicit download for unsupported files without navigating', async () => {
  vi.mocked(fetchLibraryPreview).mockResolvedValue({ kind: 'unsupported' })
  render(<LibraryPreviewDialog libraryId="opaque-library" node={node} onClose={vi.fn()} />)
  expect(await screen.findByText(/Нет предпросмотра/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Скачать оригинал' })).toBeEnabled()
  expect(downloadLibraryFile).not.toHaveBeenCalled()
})

it('reports normal permission denial without revealing backend details', async () => {
  vi.mocked(fetchLibraryPreview).mockRejectedValue(new Error('Internal path /srv/storage'))
  render(<LibraryPreviewDialog libraryId="opaque-library" node={node} onClose={vi.fn()} />)
  expect(await screen.findByRole('alert')).toHaveTextContent(/права доступа/)
  expect(screen.queryByText(/srv\/storage/)).not.toBeInTheDocument()
  expect(downloadLibraryFile).not.toHaveBeenCalled()
})

it('closes on Escape, cancels the preview, and restores focus', () => {
  vi.mocked(fetchLibraryPreview).mockImplementation(() => new Promise(() => undefined))
  const trigger = document.createElement('button')
  document.body.append(trigger)
  trigger.focus()
  const onClose = vi.fn()
  const { unmount } = render(<LibraryPreviewDialog libraryId="opaque-library" node={node} onClose={onClose} />)
  expect(screen.getByRole('button', { name: 'Закрыть просмотр' })).toHaveFocus()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(onClose).toHaveBeenCalledOnce()
  unmount()
  expect(vi.mocked(fetchLibraryPreview).mock.calls[0][2].aborted).toBe(true)
  expect(trigger).toHaveFocus()
  trigger.remove()
})

it('reports a normal image decode failure and revokes its object URL', async () => {
  const revoke = vi.fn()
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL() { return 'blob:http://localhost/image' }
    static revokeObjectURL = revoke
  })
  vi.mocked(fetchLibraryPreview).mockResolvedValue({ kind: 'image', value: new Blob([], { type: 'image/png' }) })
  render(<LibraryPreviewDialog libraryId="opaque-library" node={node} onClose={vi.fn()} />)
  fireEvent.error(await screen.findByRole('img', { name: node.name }))
  expect(await screen.findByRole('alert')).toHaveTextContent(/Не удалось открыть файл/)
  expect(revoke).toHaveBeenCalledWith('blob:http://localhost/image')
  expect(downloadLibraryFile).not.toHaveBeenCalled()
})
