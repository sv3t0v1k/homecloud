import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ApiError } from '../api/errors'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { apiRequest } from '../api/client'
import { ExternalLibrariesPage, LibrariesOverviewPage, AdminLibraries } from './ExternalLibrariesPage'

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
  render(<MemoryRouter><LibrariesOverviewPage /></MemoryRouter>)
  expect(await screen.findByText('Диск недоступен')).toBeVisible()
  expect(screen.queryByRole('link', { name: 'Семейный архив' })).toBeNull()
})

it('does not request entries for a library omitted by the user API', async () => {
  vi.mocked(apiRequest).mockResolvedValue([{ id: 'public', name: 'Публичный архив', available: true }])
  render(<MemoryRouter><ExternalLibrariesPage libraryId="other" /></MemoryRouter>)
  expect(await screen.findByRole('alert')).toHaveTextContent('нет доступа')
  expect(apiRequest).toHaveBeenCalledTimes(1)
})

it('recovers the library overview independently of personal files', async () => {
  vi.mocked(apiRequest).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([])
  render(<MemoryRouter><LibrariesOverviewPage /></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: 'Повторить загрузку библиотек' }))
  expect(apiRequest).toHaveBeenCalledTimes(2)
  expect(await screen.findByText('Нет доступных библиотек')).toBeVisible()
})

it('labels explicitly append-capable sources and libraries without changing read-only permissions', async () => {
  vi.mocked(apiRequest).mockResolvedValue({sources:[
    {key:'append',available:true,registered:false,readOnly:true,appendOnly:true},
    {key:'reader',available:true,registered:false,readOnly:true}
  ],libraries:[{id:'one',name:'Append',indexed:true,scanning:false,readOnly:true,appendOnly:true},
    {id:'two',name:'Reader',indexed:true,scanning:false,readOnly:true}]})
  render(<MemoryRouter><AdminLibraries onMutationBusyChange={()=>{}} /></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', {name:'Подключить'}))
  expect(await screen.findByRole('option',{name:'append · NFS, добавление новых файлов по правам'})).toBeVisible()
  expect(screen.getByRole('option',{name:'reader · NFS, только чтение'})).toBeVisible()
  const append = screen.getByRole('article', { name: 'Append' })
  const reader = screen.getByRole('article', { name: 'Reader' })
  expect(within(append).getByText('Append')).toBeVisible()
  expect(within(append).getByText('NFS, добавление новых файлов по правам')).toBeVisible()
  expect(within(reader).getByText('Reader')).toBeVisible()
  expect(within(reader).getByText('NFS, только чтение')).toBeVisible()
})
it('labels append-capable library overview without implying the current user has write permission', async () => {
  vi.mocked(apiRequest).mockResolvedValue([
    {id:'one',name:'Append',available:true,readOnly:true,appendOnly:true},
    {id:'two',name:'Reader',available:true,readOnly:true}
  ])
  render(<MemoryRouter><LibrariesOverviewPage /></MemoryRouter>)
  expect(await screen.findByText('Добавление по правам')).toBeVisible()
  expect(screen.getByText('NFS · По правам')).toBeVisible()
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
  fireEvent.click(await screen.findByRole('button', {name:'Подключить'}))
  const source = await screen.findByRole('combobox', { name: 'Источник' })
  const name = screen.getByRole('textbox', { name: 'Название' })
  expect(source).toHaveClass('input')
  expect(name).toHaveClass('input')
  expect(screen.getByRole('option', { name: 'used' })).toBeDisabled()
  expect(screen.getByRole('option', { name: 'missing' })).toBeDisabled()
  const submit = screen.getByRole('button', { name: /^Подключить библиотеку$/ })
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
  expect(within(card).getByRole('button', { name: 'Настройки: Архив' })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: 'Индексировать' }))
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
    if (url === '/external-libraries/admin/left/folders') return {nextOffset:null,entries:[]} as never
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
  const permissions = within(selected).getByRole('button', { name: 'Настройки: Архив' })
  fireEvent.click(permissions)
  expect(within(other).queryByRole('button', { name: /Корень библиотеки/ })).not.toBeInTheDocument()
  fireEvent.click(await screen.findByRole('button', { name: 'Корень библиотеки (заменена)' }))
  const apply = screen.getByRole('button', { name: 'Сохранить права' })
  expect(apply).toBeDisabled()
  fireEvent.click(apply)
  expect(apiRequest).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'PUT' }))
  fireEvent.click(screen.getByRole('checkbox', { name: 'Применить настройки к новой папке' }))
  await waitFor(() => expect(apply).toBeEnabled())
  fireEvent.click(apply)
  expect(await screen.findByText('Права сохранены.')).toBeVisible()
  expect(apiRequest).toHaveBeenCalledWith({
    method: 'PUT',
    url: '/external-libraries/admin/right/folders/root/policy',
    data: { expectedIdentity: 'fixture-identity', readMode: 'all', readUsers: null, uploadUsers: [93], publishUsers: null },
  })
})

it('confirms disable, uses exact revision, and reloads authoritative server state', async () => {
  let enabled = true
  const path = '/external-libraries/admin'
  vi.mocked(apiRequest).mockImplementation(async cfg => {
    if (cfg.url === path) return {sources: [], libraries: [{id:'one',name:'NAS',indexed:true,scanning:false,available:true,enabled,revision:enabled?'7':'8'}]} as never
    if (cfg.url === path+'/one/enabled') { enabled = false; return {id:'one',enabled,revision:'8'} as never }
    return {entries:[],nextOffset:null} as never
  })
  render(<AdminLibraries onMutationBusyChange={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Настройки: NAS'}))
  fireEvent.click(screen.getByRole('switch',{name:'Библиотека включена'}))
  expect(screen.getByRole('dialog',{name:'Отключить библиотеку?'})).toBeVisible()
  expect(screen.getByText(/Публичные ссылки на файлы этой библиотеки временно станут недоступны/)).toBeVisible()
  expect(apiRequest).not.toHaveBeenCalledWith(expect.objectContaining({method:'PUT'}))
  fireEvent.click(screen.getByRole('button',{name:'Отмена'}))
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByRole('switch',{name:'Библиотека включена'}))
  fireEvent.click(screen.getByRole('button',{name:'Отключить библиотеку'}))
  await screen.findByRole('button',{name:'Включить библиотеку'})
  expect(apiRequest).toHaveBeenCalledWith({method:'PUT',url:path+'/one/enabled',data:{enabled:false,expectedRevision:'7'}})
})
it('reports busy refusal and does not pretend the library was disabled', async () => {
  vi.mocked(apiRequest).mockImplementation(async cfg => {
    if(cfg.url?.endsWith('/enabled')) throw new ApiError('busy','busy',409,undefined,'LIBRARY_BUSY')
    if(cfg.url?.endsWith('/folders')) return {entries:[],nextOffset:null} as never
    return {sources:[],libraries:[{id:'one',name:'NAS',indexed:true,scanning:false,available:true,enabled:true,revision:'7'}]} as never
  })
  render(<AdminLibraries onMutationBusyChange={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Настройки: NAS'}))
  fireEvent.click(screen.getByRole('switch',{name:'Библиотека включена'}))
  fireEvent.click(screen.getByRole('button',{name:'Отключить библиотеку'}))
  expect(await screen.findByRole('alert')).toHaveTextContent(/завершите или отмените/)
  expect(screen.getByRole('switch',{name:'Библиотека включена'})).toBeChecked()
})

it('loads only immediate children, pages them, and discards a late search result', async () => {
  const branch = 'a'.repeat(64), child = 'b'.repeat(64), slow = 'c'.repeat(64)
  const folder = (id:string,path:string[],hasChildren=false)=>({id,path,hasChildren,identity:id,replaced:false,readMode:null,readUsers:null,uploadUsers:null,publishUsers:null})
  let resolveSlow!: (value:unknown)=>void
  const pending = new Promise(resolve=>{resolveSlow=resolve})
  vi.mocked(apiRequest).mockImplementation(async cfg => {
    if(cfg.url?.endsWith('/admin')) return {sources:[],libraries:[{id:'one',name:'NAS',indexed:true,scanning:false,available:true,enabled:true,revision:'7'}]} as never
    if(cfg.url?.endsWith('/users')) return {total:0,items:[]} as never
    if(cfg.params.q==='slow') return await pending as never
    if(cfg.params.q==='new') return {entries:[folder(child,['Материалы','Новая'])],nextOffset:null} as never
    if(cfg.params.parent===branch) return {entries:[folder(child,['Материалы','Новая'])],nextOffset:null} as never
    if(cfg.params.offset===100) return {entries:[folder(slow,['Ещё'])],nextOffset:null} as never
    return {entries:[folder('root',[],true),folder(branch,['Материалы'],true)],nextOffset:100} as never
  })
  render(<AdminLibraries onMutationBusyChange={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Раскрыть Материалы'}))
  expect(await screen.findByRole('button',{name:'Новая'})).toBeVisible()
  expect(apiRequest).toHaveBeenCalledWith(expect.objectContaining({params:{parent:branch,offset:0}}))
  fireEvent.click(screen.getByRole('button',{name:'Ещё папки'}))
  expect(await screen.findByRole('button',{name:'Ещё'})).toBeVisible()
  const search=screen.getByRole('textbox',{name:'Найти папку'})
  fireEvent.change(search,{target:{value:'slow'}})
  fireEvent.change(search,{target:{value:'new'}})
  expect(await screen.findByRole('button',{name:'Новая'})).toBeVisible()
  resolveSlow({entries:[folder(slow,['Устаревшая'])],nextOffset:null})
  await pending
  expect(screen.queryByRole('button',{name:'Устаревшая'})).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Новая'}))
  expect(await screen.findByRole('button',{name:'Сохранить права'})).toBeEnabled()
})

it('reselects fresh folder identity after save and never saves from a stale library', async () => {
  let identity='first'
  const root=()=>({id:'root',path:[],identity,replaced:false,readMode:'users',readUsers:[1],uploadUsers:null,publishUsers:null,hasChildren:false})
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url?.endsWith('/admin')) return {sources:[],libraries:[{id:'one',name:'Первый',indexed:true,scanning:false,available:true,enabled:true,revision:'1'},{id:'two',name:'Второй',indexed:true,scanning:false,available:true,enabled:true,revision:'1'}]} as never
    if(cfg.url?.endsWith('/users')) return {total:1,items:[{id:1,name:'Пользователь',email:'user@example.test',isActive:true}]} as never
    if(cfg.url?.endsWith('/policy')) {identity='second';return {} as never}
    if(cfg.url?.includes('/two/folders')) return {entries:[],nextOffset:null} as never
    return {entries:[root()],nextOffset:null} as never
  })
  render(<AdminLibraries onMutationBusyChange={()=>{}}/>)
  fireEvent.click(await screen.findByRole('button',{name:'Корень библиотеки'}))
  const user=await screen.findByRole('checkbox',{name:/Пользователь/})
  expect(user).toBeChecked()
  fireEvent.click(user);expect(user).not.toBeChecked()
  fireEvent.click(screen.getByRole('button',{name:'Отменить правки'}));expect(user).toBeChecked()
  const save=screen.getByRole('button',{name:'Сохранить права'})
  await waitFor(()=>expect(save).toBeEnabled())
  fireEvent.click(save)
  expect(await screen.findByText('Права сохранены.')).toBeVisible()
  expect(screen.queryByRole('button',{name:'Сохранить права'})).toBeNull()
  fireEvent.click(await screen.findByRole('button',{name:'Корень библиотеки'}))
  await waitFor(()=>expect(screen.getByRole('button',{name:'Сохранить права'})).toBeEnabled())
  fireEvent.click(screen.getByRole('button',{name:'Сохранить права'}))
  await waitFor(()=>expect(apiRequest).toHaveBeenCalledWith(expect.objectContaining({method:'PUT',data:expect.objectContaining({expectedIdentity:'second'})})))
  await waitFor(()=>expect(screen.getByRole('button',{name:'Настройки: Второй'})).toBeEnabled())
  fireEvent.click(screen.getByRole('button',{name:'Настройки: Второй'}))
  expect(await screen.findByText('Нет папок')).toBeVisible()
  expect(screen.queryByRole('button',{name:'Сохранить права'})).toBeNull()
})

it('renders library overview cards with a separate access description and retains opaque navigation and menu actions', async()=>{
 vi.mocked(apiRequest).mockResolvedValue([
  {id:'one',name:'Медиаархив',available:true,readOnly:true},
  {id:'two',name:'Проекты',available:true,readOnly:true,appendOnly:true},
  {id:'three',name:'Резерв',available:true},
  {id:'four',name:'Неактивный диск',available:false,readOnly:true}
 ])
 render(<MemoryRouter><Routes><Route path="/" element={<LibrariesOverviewPage/>}/><Route path="/files/libraries/:id" element={<p>Открыт каталог</p>}/></Routes></MemoryRouter>)
 const shelf=await screen.findByRole('region',{name:'Библиотеки'})
 const reader=within(shelf).getByRole('link',{name:'Медиаархив'})
 expect(reader).toHaveAttribute('href','/files/libraries/one')
 expect(reader).toHaveAccessibleDescription('NFS · По правам')
 expect(within(shelf).getByRole('link',{name:'Проекты'})).toHaveAccessibleDescription('Добавление по правам')
 expect(within(shelf).getByRole('link',{name:'Резерв'})).toHaveAccessibleDescription('Доступ по правам')
 expect(within(shelf).queryByRole('link',{name:'Неактивный диск'})).toBeNull()
 expect(within(shelf).queryByRole('button',{name:'Действия: Неактивный диск'})).toBeNull()
 expect(within(shelf).getByText('Диск недоступен')).toBeVisible()
 expect(reader.querySelector('svg')).toHaveClass('lucide-server')
 const actions=within(shelf).getByRole('button',{name:'Действия: Медиаархив'})
 fireEvent.click(actions)
 const menu=await screen.findByRole('menu')
 expect(within(menu).queryByRole('menuitem',{name:/Загрузить|Поделиться|Удалить/})).toBeNull()
 fireEvent.keyDown(menu,{key:'Escape'})
 expect(actions).toHaveFocus()
 reader.focus()
 fireEvent.keyDown(reader,{key:'F10',shiftKey:true})
 expect(await screen.findByRole('menuitem',{name:'Открыть'})).toBeVisible()
 fireEvent.keyDown(screen.getByRole('menu'),{key:'Escape'})
 expect(reader).toHaveFocus()
 fireEvent.click(reader)
 expect(await screen.findByText('Открыт каталог')).toBeVisible()
})
