import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { apiRequest } from '../api/client'
import { ExternalLibrariesPage } from './ExternalLibrariesPage'
import { downloadLibraryFile } from './libraryContent'

vi.mock('../api/client', () => ({ apiRequest: vi.fn() }))
vi.mock('../auth/SessionContext',()=>({useSession:()=>({user:{id:42,role:'USER'}})}))
vi.mock('./libraryContent', () => ({ downloadLibraryFile: vi.fn() }))
vi.mock('./LibraryPreviewDialog', () => ({
  LibraryPreviewDialog: ({ node }: { node: { name: string } }) => <div role="dialog">{node.name}</div>,
}))

const ROOT = 'a'.repeat(64)
const FOLDER = 'b'.repeat(64)
const FILE = 'c'.repeat(64)
const name = 'Семейный архив'
const base = '/external-libraries/library'
const pdf = { id: FILE, kind: 'file', name: 'Инструкция.pdf', bytes: '1024' }
const photos = { id: FOLDER, kind: 'folder', name: 'Фото', bytes: null, canPublish: true, canUpload: true }
const response = (entries: object[], extra: object = {}) => ({
  name, nextOffset: null, canPublish: false, canUpload: false, entries, ...extra,
})

function renderLibrary(suffix = '') {
  return render(<MemoryRouter initialEntries={['/files/libraries/library' + suffix]}>
    <ExternalLibrariesPage libraryId="library" />
  </MemoryRouter>)
}

function defaults(override?: (cfg: Parameters<typeof apiRequest>[0]) => unknown) {
  vi.mocked(apiRequest).mockImplementation(async cfg => {
    const result = await override?.(cfg)
    if (result !== undefined) return result as never
    if (cfg.url === '/external-libraries') return [{ id: 'library', name, available: true }] as never
    if (cfg.url === `${base}/entries`) return response([photos, pdf]) as never
    if (cfg.url === `${base}/folders/${FOLDER}/links`) return [] as never
    throw new Error('Unexpected request')
  })
}

beforeEach(() => vi.resetAllMocks())
afterEach(cleanup)

it('skips only the root indicated by the authenticated API and never shows a passive guest form', async () => {
  defaults(cfg => {
    if (cfg.url === `${base}/entries` && cfg.params?.parent === undefined) {
      return response([{ ...photos, id: ROOT, name }], { openRoot: ROOT })
    }
  })
  renderLibrary()
  await screen.findByRole('button', { name: 'Фото' })
  expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
  expect(vi.mocked(apiRequest).mock.calls.filter(([cfg]) => cfg.url === `${base}/entries`).map(([cfg]) => cfg.params?.parent))
    .toEqual([undefined, ROOT])
  expect(screen.queryByRole('button', { name: 'Создать ссылку' })).not.toBeInTheDocument()
  expect(vi.mocked(apiRequest).mock.calls.some(([cfg]) => cfg.url?.endsWith('/links'))).toBe(false)
})

it('keeps distinct granted folders even if their names match the library', async () => {
  defaults(cfg => cfg.url === `${base}/entries` ? response([{ ...photos, name }, { ...photos, id: ROOT }]) : undefined)
  renderLibrary()
  expect(await screen.findByRole('button', { name })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Фото' })).toBeVisible()
  expect(vi.mocked(apiRequest).mock.calls.filter(([cfg]) => cfg.url === `${base}/entries`)).toHaveLength(1)
})

it('keyboard opens the preview, but single pointer click only selects; download is a separate action', async () => {
  defaults()
  renderLibrary()
  const file = await screen.findByRole('button', { name: pdf.name })
  expect(file.closest('tr')?.querySelector('[data-file-kind]')).toHaveAttribute('data-file-kind', 'pdf')
  fireEvent.click(file, { detail: 1 })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(downloadLibraryFile).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: `Действия: ${pdf.name}` }))
  fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Скачать' }))
  expect(downloadLibraryFile).toHaveBeenCalledWith('library', FILE, expect.any(AbortSignal))
  fireEvent.click(file, { detail: 0 })
  expect(screen.getByRole('dialog')).toHaveTextContent(pdf.name)
  expect(downloadLibraryFile).toHaveBeenCalledTimes(1)
})

it('does not request unsupported library previews or oversized recognized files', async () => {
  const bin = { id: 'd'.repeat(64), kind: 'file', name: 'raw.bin', bytes: '1024' }
  const bigPdf = { ...pdf, id: 'e'.repeat(64), name: 'big.pdf', bytes: String(17 * 1024 ** 2) }
  defaults(cfg => cfg.url === `${base}/entries` ? response([bin, pdf, bigPdf]) : undefined)
  renderLibrary()
  const raw = await screen.findByRole('button', { name: bin.name })
  expect(screen.queryByRole('button', { name: `Просмотреть ${bin.name}` })).toBeNull()
  expect(screen.queryByRole('button', { name: `Просмотреть ${bigPdf.name}` })).toBeNull()
  expect(screen.getByRole('button', { name: `Просмотреть ${pdf.name}` })).toBeInTheDocument()
  fireEvent.doubleClick(raw)
  fireEvent.click(raw, { detail: 0 })
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: `Действия: ${bin.name}` }))
  const menu = screen.getByRole('menu')
  expect(within(menu).queryByRole('menuitem', { name: 'Просмотр' })).toBeNull()
  expect(within(menu).getByRole('menuitem', { name: 'Скачать' })).toBeInTheDocument()
  expect(downloadLibraryFile).not.toHaveBeenCalled()
})

it('keyboard and pointer open the folder menu, which restores focus when dismissed', async () => {
  defaults()
  renderLibrary()
  const photo = await screen.findByRole('button', { name: 'Фото' })
  photo.focus()
  fireEvent.keyDown(photo, { key: 'F10', shiftKey: true })
  expect(screen.getByRole('menu')).toBeVisible()
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  expect(photo).toHaveFocus()
  fireEvent.contextMenu(photo)
  const menu = screen.getByRole('menu')
  expect(within(menu).getByRole('menuitem', { name: 'Открыть' })).toBeVisible()
  expect(within(menu).getByRole('menuitem', { name: 'Загрузить файл' })).toBeVisible()
  expect(within(menu).queryByRole('menuitem', { name: 'В корзину' })).not.toBeInTheDocument()
})

it('checks current folder permission before retrieving links or displaying the guest form', async () => {
  defaults(cfg => cfg.url === `${base}/entries` && cfg.params?.parent === FOLDER
    ? response([], { name: 'Фото', canPublish: false }) : undefined)
  renderLibrary()
  fireEvent.click(await screen.findByRole('button', { name: 'Действия: Фото' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Поделиться' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(/доступ|прав/)
  expect(screen.queryByRole('button', { name: 'Создать ссылку' })).not.toBeInTheDocument()
  expect(vi.mocked(apiRequest).mock.calls.some(([cfg]) => cfg.url?.endsWith('/links'))).toBe(false)
})

it('displays the guest form only after explicit open, a current grant and a loaded link list', async () => {
  let rejectLinks = true
  defaults(cfg => {
    if (cfg.url === `${base}/entries` && cfg.params?.parent === FOLDER) return response([], { name: 'Фото', canPublish: true, canUpload: true })
    if (cfg.url !== `${base}/folders/${FOLDER}/links`) return undefined
    if (cfg.method === 'POST') return { path: `/library-share/${'d'.repeat(64)}` }
    if (rejectLinks) throw new Error('Unavailable')
    return []
  })
  renderLibrary()
  fireEvent.click(await screen.findByRole('button', { name: 'Действия: Фото' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Поделиться' }))
  const dialog = screen.getByRole('dialog')
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('Не удалось получить ссылки')
  expect(within(dialog).queryByRole('button', { name: 'Создать ссылку' })).not.toBeInTheDocument()
  rejectLinks = false
  fireEvent.click(within(dialog).getByRole('button', { name: /Повторить/ }))
  const create = await within(dialog).findByRole('button', { name: 'Создать ссылку' })
  const requests = () => vi.mocked(apiRequest).mock.calls.filter(([cfg]) => cfg.method === 'POST')
  expect(requests()).toHaveLength(0)
  fireEvent.click(create)
  await waitFor(() => expect(requests()).toHaveLength(1))
  expect(requests()[0][0].data).toEqual({ read: true, deposit: false, days: 7, password: null })
})

it('prevents ordinary dialog dismissal until the unique URL is received', async () => {
  let finish: (value: { path: string }) => void = () => { throw new Error('Pending request not registered') }
  defaults(cfg => {
    if (cfg.url === `${base}/entries` && cfg.params?.parent === FOLDER) return response([], { canPublish: true })
    if (cfg.method === 'POST' && cfg.url?.endsWith('/links')) return new Promise(resolve => { finish = resolve })
    return undefined
  })
  renderLibrary()
  fireEvent.click(await screen.findByRole('button', { name: 'Действия: Фото' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Поделиться' }))
  const dialog = screen.getByRole('dialog')
  fireEvent.click(await within(dialog).findByRole('button', { name: 'Создать ссылку' }))
  const close = within(dialog).getByRole('button', { name: 'Закрыть' })
  expect(close).toBeDisabled()
  fireEvent.keyDown(document, { key: 'Escape' })
  fireEvent.click(dialog.parentElement!)
  expect(dialog).toBeInTheDocument()
  finish({ path: `/library-share/${'d'.repeat(64)}` })
  expect(await within(dialog).findByLabelText('Новая ссылка (скопируйте сейчас)')).toBeVisible()
  expect(close).toBeEnabled()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(dialog).not.toBeInTheDocument()
})

it('moves keyboard focus to the heading when opening a folder and paging', async () => {
  defaults(cfg => {
    if (cfg.url !== `${base}/entries` || cfg.params?.parent !== FOLDER) return undefined
    return cfg.params.offset === 0 ? response([pdf], { nextOffset: 100 }) : response([pdf])
  })
  renderLibrary()
  const trigger = await screen.findByRole('button', { name: 'Фото' })
  trigger.focus()
  fireEvent.click(trigger, { detail: 0 })
  const next = await screen.findByRole('button', { name: 'Дальше' })
  const folderHeading = screen.getByRole('heading', { name: 'Фото' })
  expect(folderHeading).toHaveFocus()
  next.focus()
  fireEvent.click(next)
  await screen.findByRole('button', { name: pdf.name })
  expect(folderHeading).toHaveFocus()
})

it('keeps the explicit root target when opening its next page', async () => {
  defaults(cfg => {
    if (cfg.url !== `${base}/entries`) return undefined
    if (!cfg.params?.parent) return cfg.params.offset === 0
      ? response([{ ...photos, id: ROOT, name }], { openRoot: ROOT }) : response([])
    return cfg.params.offset === 0 ? response([photos], { nextOffset: 100 }) : response([pdf])
  })
  renderLibrary()
  fireEvent.click(await screen.findByRole('button', { name: 'Дальше' }))
  expect(await screen.findByRole('button', { name: pdf.name })).toBeVisible()
  expect(vi.mocked(apiRequest).mock.calls.filter(([cfg]) => cfg.url === `${base}/entries` && cfg.params?.offset === 100)
    .map(([cfg]) => cfg.params?.parent)).toEqual([ROOT])
})

it('offers a visible NFS append button on the authorized deep link and rechecks authorization before opening the picker', async () => {
  defaults(cfg => {
    if (cfg.url === '/external-libraries') return [{id:'library',name,available:true,readOnly:true,appendOnly:true}]
    if (cfg.url === `${base}/entries` && cfg.params?.parent === FOLDER) return response([], {folderName:'Incoming',readOnly:true,canAppend:true})
    if (cfg.url?.endsWith('/nfs-append')) return []
  })
  renderLibrary('?folder='+FOLDER)
  const button = await screen.findByRole('button',{name:/^Добавить$/})
  expect(screen.getByRole('heading',{name:'Incoming'})).toBeVisible()
  expect(within(screen.getByRole('navigation',{name:'Путь библиотеки'})).getByText('Incoming')).toHaveAttribute('aria-current','page')
  expect(screen.queryByRole('button',{name:'Действия папки: Incoming'})).toBeNull()
  fireEvent.click(button)
  fireEvent.click(screen.getByRole('menuitem',{name:'Загрузить файл'}))
  const dialog=await screen.findByRole('dialog',{name:'Добавить файл в папку'})
  expect(within(dialog).getByText('Incoming')).toBeVisible()
  await waitFor(()=>expect(vi.mocked(apiRequest).mock.calls.filter(([cfg])=>cfg.url===`${base}/entries`&&cfg.params?.parent===FOLDER)).toHaveLength(2))
})

it('offers direct local upload and leaves sharing in the folder menu, without a duplicate upload entry', async () => {
  defaults(cfg=>cfg.url===`${base}/entries`&&cfg.params?.parent===FOLDER
    ? response([], {folderName:'Фото',canUpload:true,canPublish:true}) : undefined)
  renderLibrary('?folder='+FOLDER)
  const button=await screen.findByRole('button',{name:/^Добавить$/})
  fireEvent.click(screen.getByRole('button',{name:'Действия папки: Фото'}))
  expect(screen.getByRole('menuitem',{name:'Поделиться'})).toBeVisible()
  expect(screen.queryByRole('menuitem',{name:'Загрузить файл'})).toBeNull()
  fireEvent.keyDown(screen.getByRole('menu'),{key:'Escape'})
  fireEvent.click(button)
  fireEvent.click(screen.getByRole('menuitem',{name:'Загрузить файл'}))
  expect(await screen.findByRole('dialog',{name:'Загрузить в папку'})).toBeVisible()
  expect(await screen.findByLabelText('Файл для загрузки')).toBeVisible()
})

it.each([
  {readOnly:true,canUpload:true,canAppend:false},
  {readOnly:true,canUpload:false},
  {canUpload:false,canAppend:true},
  {canUpload:false},
])('does not expose a primary write control on a forbidden or inconsistent folder %j', async extra=>{
  defaults(cfg=>cfg.url===`${base}/entries` ? response([], {folderName:'Фото',...extra}) : undefined)
  renderLibrary('?folder='+FOLDER)
  await screen.findByText('В этой папке пока нет файлов.')
  expect(screen.queryByRole('button',{name:'Загрузить'})).toBeNull()
  expect(screen.queryByRole('button',{name:/^Добавить$/})).toBeNull()
})

it('does not display a deep-link folder name or write action until an authorized API response arrives', async()=>{
  defaults(cfg=>{if(cfg.url===`${base}/entries`) throw new Error('Forbidden')})
  renderLibrary('?folder='+FOLDER)
  expect(await screen.findByRole('alert')).toHaveTextContent('Папка недоступна')
  expect(screen.getByRole('heading',{name:'Папка библиотеки'})).toBeVisible()
  expect(screen.queryByRole('button',{name:'Загрузить'})).toBeNull()
  expect(screen.queryByRole('button',{name:/^Добавить$/})).toBeNull()
})

it('rechecks a revoked append grant and never starts a write from the visible button', async()=>{
  let reads=0
  defaults(cfg=>{
    if(cfg.url==='/external-libraries') return [{id:'library',name,available:true,readOnly:true,appendOnly:true}]
    if(cfg.url===`${base}/entries`&&cfg.params?.parent===FOLDER) return response([], {folderName:'Incoming',readOnly:true,canAppend:++reads===1})
  })
  renderLibrary('?folder='+FOLDER)
  fireEvent.click(await screen.findByRole('button',{name:/^Добавить$/}))
  fireEvent.click(screen.getByRole('menuitem',{name:'Загрузить файл'}))
  expect(await screen.findByRole('alert')).toHaveTextContent('Действие недоступно')
  expect(vi.mocked(apiRequest).mock.calls.some(([cfg])=>cfg.method==='POST'||cfg.url?.endsWith('/nfs-append'))).toBe(false)
})

it('preserves freshly authorized parent breadcrumb when navigating deeper from a direct link', async()=>{
  const inner='f'.repeat(64)
  defaults(cfg=>{
    if(cfg.url===`${base}/entries`&&cfg.params?.parent===FOLDER) return response([{...photos,id:inner,name:'Отчёты'}],{folderName:'Incoming'})
    if(cfg.url===`${base}/entries`&&cfg.params?.parent===inner) return response([],{folderName:'Отчёты'})
  })
  renderLibrary('?folder='+FOLDER)
  fireEvent.click(await screen.findByRole('button',{name:'Отчёты'}),{detail:0})
  expect(await screen.findByRole('heading',{name:'Отчёты'})).toBeVisible()
  expect(within(screen.getByRole('navigation',{name:'Путь библиотеки'})).getByRole('button',{name:'Incoming'})).toBeVisible()
})
