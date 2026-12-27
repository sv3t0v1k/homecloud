import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { apiRequest } from '../api/client'
import { ApiError } from '../api/errors'
import { AdminLibraries, ExternalLibrariesPage } from './ExternalLibrariesPage'

vi.mock('../api/client',()=>({apiRequest:vi.fn()}))
vi.mock('../files/wholeSha256',()=>({hashFileSha256:vi.fn().mockResolvedValue('a'.repeat(64))}))
vi.mock('../auth/SessionContext',()=>({useSession:()=>({user:{id:42,role:'USER'}})}))
vi.mock('./LibraryPreviewDialog',()=>({LibraryPreviewDialog:()=>null}))

const lib='10000000-0000-4000-8000-000000000001', generation='10000000-0000-4000-8000-000000000002', root='a'.repeat(64), file='b'.repeat(64), folder='c'.repeat(64), denied='d'.repeat(64), trash='10000000-0000-4000-8000-000000000003'
const base='/external-libraries/'+lib
const dir=(extra:object={})=>({managementAvailable:true,managementEnabled:true,generation,revision:'4',canManage:true,canUpload:false,canPublish:false,readOnly:true,folderName:'Incoming',nextOffset:null,entries:[
  {id:file,name:'Документ.pdf',kind:'file',bytes:'1024',canManage:true},
  {id:folder,name:'Проекты',kind:'folder',bytes:null,canManage:true},
  {id:denied,name:'Только чтение',kind:'folder',bytes:null,canManage:false}
],...extra})
const library={id:lib,name:'NAS',available:true,readOnly:true}
function mount(){return render(<MemoryRouter initialEntries={['/files/libraries/'+lib+'?folder='+root]}><ExternalLibrariesPage libraryId={lib}/></MemoryRouter>)}
const mutation=()=>vi.mocked(apiRequest).mock.calls.filter(([cfg])=>cfg.method==='POST'&&cfg.url===base+'/manage')
function mock(handler:(cfg:Parameters<typeof apiRequest>[0])=>unknown=()=>undefined) {
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    const v=await handler(cfg);if(v!==undefined)return v as never
    if(cfg.url==='/external-libraries')return [library] as never
    if(cfg.url===base+'/entries')return dir() as never
    if(cfg.url===base+'/trash')return {entries:[{trashId:trash,name:'Архив.pdf',path:['Incoming','Архив.pdf'],destinationFolderId:root,kind:'file',trashedAt:'2026-12-27T00:00:00Z'}],generation,revision:'4',nextOffset:null} as never
    if(cfg.url===base+'/manage')return {operationId:cfg.data.operationId,state:'reconciled'} as never
    throw new Error('Unexpected request')
  })
}
async function menu(name:string,action:string){fireEvent.click(await screen.findByRole('button',{name:'Действия: '+name}));fireEvent.click(screen.getByRole('menuitem',{name:action}))}
beforeEach(()=>{vi.clearAllMocks();sessionStorage.clear();localStorage.clear()})
afterEach(cleanup)

it.each([{managementAvailable:false},{managementEnabled:false},{canManage:false,entries:[]},{generation:null}])('does not expose management without fresh complete permission %j',async extra=>{
  mock(cfg=>cfg.url===base+'/entries'?dir(extra):undefined);mount()
  await screen.findByRole('heading',{name:'Incoming'})
  expect(screen.queryByRole('button',{name:'Новая папка'})).toBeNull()
  expect(mutation()).toHaveLength(0)
})
it('creates a folder with only opaque destination and fresh generation',async()=>{
  mock();mount();fireEvent.click(await screen.findByRole('button',{name:'Новая папка'}))
  const dialog=await screen.findByRole('dialog',{name:'Новая папка'})
  fireEvent.change(within(dialog).getByRole('textbox',{name:'Название'}),{target:{value:'Новая папка'}})
  fireEvent.click(within(dialog).getByRole('button',{name:'Создать'}))
  await waitFor(()=>expect(mutation()).toHaveLength(1))
  expect(mutation()[0][0].data).toEqual({operationId:expect.any(String),operation:'mkdir',expectedGeneration:generation,destinationFolderId:root,name:'Новая папка'})
  expect(await screen.findByText('Операция завершена.')).toBeVisible()
})
it('renames in place, does not overwrite on rejection, and permits only explicit new attempt',async()=>{
  mock(cfg=>cfg.url===base+'/manage'?{operationId:cfg.data.operationId,state:'rejected'}:undefined)
  mount();await menu('Документ.pdf','Переименовать')
  const dialog=screen.getByRole('dialog',{name:'Переименовать'})
  fireEvent.change(within(dialog).getByRole('textbox',{name:'Название'}),{target:{value:'Другой.pdf'}})
  fireEvent.click(within(dialog).getByRole('button',{name:'Переименовать'}))
  expect(await screen.findByText(/Операция отклонена/)).toBeVisible()
  expect(mutation()[0][0].data).toEqual({operationId:expect.any(String),operation:'move',expectedGeneration:generation,sourceId:file,destinationFolderId:root,name:'Другой.pdf'})
  expect(mutation()).toHaveLength(1)
  expect(screen.queryByRole('button',{name:/Заменить|Перезаписать/})).toBeNull()
})
it('explicit replacement needs a file, confirmation and verified capability; sends only opaque identity and bytes',async()=>{
  const replacement=()=>vi.mocked(apiRequest).mock.calls.filter(([cfg])=>cfg.url===base+'/manage/captures')
  let op=''
  mock(cfg=>{
    if(cfg.url===base+'/entries')return dir({replacementAvailable:true})
    if(cfg.url===base+'/manage/captures'){op=cfg.data.operationId;return {operationId:op,state:'receiving',offset:0}}
    if(cfg.url===base+'/manage/captures/'+op+'/chunk')return {operationId:op,state:'receiving',offset:3}
    if(cfg.url===base+'/manage/captures/'+op+'/verify')return {operationId:op,state:'captured',offset:3}
    if(cfg.url===base+'/manage/captures/'+op+'/finish')return {operationId:op,state:'reconciled'}
  })
  mount();await menu('Документ.pdf','Заменить файл');const dialog=screen.getByRole('dialog',{name:'Заменить файл'})
  expect(within(dialog).getByText(/корзину/)).toBeVisible()
  expect(within(dialog).getByRole('button',{name:'Закрыть'})).toHaveClass('liquid-close-button--compact')
  expect(within(dialog).getByRole('button',{name:'Закрыть'})).not.toHaveTextContent('Закрыть')
  const chosen=new File(['new'],'other.pdf',{type:'application/pdf'})
  fireEvent.change(within(dialog).getByLabelText('Новый файл'),{target:{files:[chosen]}})
  expect(within(dialog).getByRole('button',{name:'Заменить файл'})).toBeDisabled()
  fireEvent.click(within(dialog).getByRole('checkbox',{name:/Подтверждаю/}))
  fireEvent.click(within(dialog).getByRole('button',{name:'Заменить файл'}))
  await waitFor(()=>expect(replacement()).toHaveLength(1))
  expect(replacement()[0][0]).toMatchObject({method:'POST',skipRefresh:true,data:{operationId:expect.any(String),operation:'replace',sourceId:file,expectedGeneration:generation,contentSha256:'a'.repeat(64),contentBytes:3}})
  expect(await screen.findByText('Операция завершена.')).toBeVisible()
  expect(vi.mocked(apiRequest).mock.calls.find(([cfg])=>cfg.url?.endsWith('/chunk'))?.[0]).toMatchObject({headers:{'Content-Type':'application/octet-stream','X-Replacement-Offset':'0','X-Replacement-Sha256':'a'.repeat(64)}})
  expect(mutation()).toHaveLength(0)
})
it('after interrupted transfer resumes only the same verified file at the durable cursor',async()=>{
  const text=new Uint8Array(8*1024**2+3)
  const chosen=new File([text],'large.bin')
  let op='',interrupted=true,begin=0
  const offsets:string[]=[]
  mock(cfg=>{
    if(cfg.url===base+'/entries')return dir({replacementAvailable:true})
    if(cfg.url===base+'/manage/captures'){op=cfg.data.operationId;begin++;return {operationId:op,state:'receiving',offset:0}}
    if(cfg.url===base+'/manage/captures/'+op)return {operationId:op,state:'receiving',offset:8*1024**2}
    if(cfg.url===base+'/manage/captures/'+op+'/chunk'){
      const offset=String(cfg.headers?.['X-Replacement-Offset']);offsets.push(offset)
      if(offset==='0')return {operationId:op,state:'receiving',offset:8*1024**2}
      if(interrupted)throw Error('network')
      return {operationId:op,state:'receiving',offset:chosen.size}
    }
    if(cfg.url===base+'/manage/captures/'+op+'/verify')return {operationId:op,state:'captured',offset:chosen.size}
    if(cfg.url===base+'/manage/captures/'+op+'/finish')return {operationId:op,state:'reconciled'}
  })
  const select=async()=>{await menu('Документ.pdf','Заменить файл');const dialog=screen.getByRole('dialog',{name:'Заменить файл'});fireEvent.change(within(dialog).getByLabelText('Новый файл'),{target:{files:[chosen]}});fireEvent.click(within(dialog).getByRole('checkbox',{name:/Подтверждаю/}));fireEvent.click(within(dialog).getByRole('button',{name:'Заменить файл'}))}
  const first=mount();await select();await screen.findByText(/Передача не завершена/)
  first.unmount();interrupted=false;mount();await select()
  expect(await screen.findByText('Операция завершена.')).toBeVisible()
  expect(begin).toBe(1);expect(offsets.filter(x=>x==='0')).toHaveLength(1)
})
it('does not expose replacement on older authorities or folders',async()=>{
  mock();mount();fireEvent.click(await screen.findByRole('button',{name:'Действия: Документ.pdf'}));expect(screen.queryByRole('menuitem',{name:'Заменить файл'})).toBeNull()
})
it('only enables move to a freshly authorized destination from same library',async()=>{
  mock(cfg=>cfg.url===base+'/entries'&&cfg.params?.parent===folder?dir({folderName:'Проекты',entries:[]}):cfg.url===base+'/entries'&&cfg.params?.parent===denied?dir({folderName:'Только чтение',entries:[],canManage:false}):undefined)
  mount();await menu('Документ.pdf','Переместить')
  const dialog=screen.getByRole('dialog',{name:'Переместить'})
  fireEvent.click(await within(dialog).findByRole('button',{name:'Только чтение'}))
  await within(dialog).findByText('Перемещение в эту папку недоступно.')
  expect(within(dialog).getByRole('button',{name:'Переместить'})).toBeDisabled()
  fireEvent.click(within(dialog).getByRole('button',{name:'Назад'}))
  fireEvent.click(await within(dialog).findByRole('button',{name:'Проекты'}))
  await waitFor(()=>expect(within(dialog).getByRole('button',{name:'Переместить'})).toBeEnabled())
  fireEvent.click(within(dialog).getByRole('button',{name:'Переместить'}))
  await waitFor(()=>expect(mutation()).toHaveLength(1))
  expect(mutation()[0][0].data).toEqual({operation:'move',operationId:expect.any(String),expectedGeneration:generation,sourceId:file,destinationFolderId:folder,name:'Документ.pdf'})
})
it('requires explicit reversible trash confirmation and restores only to original parent',async()=>{
  mock();mount();await menu('Документ.pdf','В корзину')
  const dialog=screen.getByRole('dialog',{name:'Переместить в корзину?'})
  expect(within(dialog).getByText(/Публичные ссылки/)).toBeVisible()
  expect(mutation()).toHaveLength(0)
  fireEvent.click(within(dialog).getByRole('button',{name:'В корзину'}))
  await screen.findByText('Операция завершена.')
  fireEvent.click(await screen.findByRole('button',{name:'Корзина библиотеки'}))
  const shelf=await screen.findByRole('dialog',{name:'Корзина библиотеки'})
  expect(await within(shelf).findByText('Incoming / Архив.pdf')).toBeVisible()
  expect(within(shelf).queryByRole('button',{name:/Удалить/})).toBeNull()
  fireEvent.click(within(shelf).getByRole('button',{name:'Восстановить'}))
  const restore=await screen.findByRole('dialog',{name:'Восстановить'})
  fireEvent.change(within(restore).getByRole('textbox',{name:'Название'}),{target:{value:'Архив 2.pdf'}})
  fireEvent.click(within(restore).getByRole('button',{name:'Восстановить'}))
  await waitFor(()=>expect(mutation()).toHaveLength(2))
  expect(mutation()[1][0].data).toEqual({operation:'restore',operationId:expect.any(String),expectedGeneration:generation,trashId:trash,destinationFolderId:root,name:'Архив 2.pdf'})
})
it('does not replay a lost ACK; checks exact op ID on reload',async()=>{
  let operationId=''
  mock(cfg=>{
    if(cfg.url===base+'/manage'){operationId=cfg.data.operationId;throw new Error('Disconnected')}
    if(cfg.url===base+'/manage/'+operationId&&operationId)return {operationId,state:'reconciled'}
  })
  const mounted=mount();fireEvent.click(await screen.findByRole('button',{name:'Новая папка'}))
  fireEvent.change(screen.getByRole('textbox',{name:'Название'}),{target:{value:'Тест'}})
  fireEvent.click(screen.getByRole('button',{name:'Создать'}))
  expect(await screen.findByText(/Результат операции не подтверждён/)).toBeVisible()
  mounted.unmount();mount()
  fireEvent.click(await screen.findByRole('button',{name:'Проверить операцию'}))
  expect(await screen.findByText('Операция завершена.')).toBeVisible()
  expect(mutation()).toHaveLength(1)
  expect(vi.mocked(apiRequest).mock.calls.some(([cfg])=>cfg.url===base+'/manage/'+operationId&&cfg.method!=='POST')).toBe(true)
})
it('requires separate opt-in and exact revision/generation for admin management ACL',async()=>{
 let enabled=false
 const admin='/external-libraries/admin'
 vi.mocked(apiRequest).mockImplementation(async cfg=>{
  if(cfg.url===admin)return {sources:[],libraries:[{...library,indexed:true,enabled:true,scanning:false,managementEnabled:enabled,managementAvailable:true,managementPending:false,generation,revision:enabled?'5':'4'}]} as never
  if(cfg.url===admin+'/'+lib+'/management'){enabled=true;return {} as never}
  if(cfg.url===admin+'/'+lib+'/folders')return {entries:[{id:root,path:[],identity:'root-identity',readMode:'all',readUsers:null,uploadUsers:null,publishUsers:null,manageUsers:null,replaced:false}],nextOffset:null} as never
  if(cfg.url==='/admin/users')return {total:1,items:[{id:42,name:'Пользователь',email:'demo@example.test',isActive:true}]} as never
  return {} as never
 })
 render(<AdminLibraries onMutationBusyChange={()=>{}}/>)
 fireEvent.click(await screen.findByRole('button',{name:'Включить управление'}))
 expect(screen.getByRole('dialog',{name:'Включить управление библиотекой?'})).toBeVisible()
 fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:'Включить управление'}))
 await screen.findByRole('button',{name:'Отключить управление'})
 expect(apiRequest).toHaveBeenCalledWith({method:'PUT',url:admin+'/'+lib+'/management',data:{enabled:true,expectedGeneration:generation,expectedRevision:'4'}})
 fireEvent.click(await screen.findByRole('button',{name:'Корень библиотеки'}))
 const mode=await screen.findByRole('combobox',{name:'Управление файлами'})
 fireEvent.change(mode,{target:{value:'explicit'}})
 fireEvent.click(await screen.findByRole('checkbox',{name:/Пользователь/}))
 fireEvent.click(screen.getByRole('button',{name:'Сохранить права управления'}))
 await waitFor(()=>expect(apiRequest).toHaveBeenCalledWith({method:'PUT',url:admin+'/'+lib+'/folders/'+root+'/management',data:{expectedIdentity:'root-identity',expectedRevision:'5',expectedGeneration:generation,manageUsers:[42]}}))
})

it('recovers a pending operation when library is no longer listed, and GET404 never clears the pointer',async()=>{
 const operationId='10000000-0000-4000-8000-000000000004'
 sessionStorage.setItem('homecloud.library-management:42:'+lib,operationId)
 mock(cfg=>{
  if(cfg.url==='/external-libraries')return []
  if(cfg.url===base+'/manage/'+operationId)throw new Error('Unconfirmed')
 })
 mount()
 expect(await screen.findByText('Библиотека недоступна или у вас нет доступа.')).toBeVisible()
 fireEvent.click(screen.getByRole('button',{name:'Проверить операцию'}))
 await screen.findByText(/Не повторяйте действие/)
 expect(mutation()).toHaveLength(0)
 expect(sessionStorage.getItem('homecloud.library-management:42:'+lib)).toBe(operationId)
})
it('suppresses legacy writer actions on the management source even if old append flags arrive',async()=>{
 mock(cfg=>cfg.url===base+'/entries'?dir({canAppend:true,canUpload:true}):undefined);mount()
 await screen.findByRole('button',{name:'Новая папка'})
 expect(screen.queryByRole('button',{name:'Добавить файл'})).toBeNull()
 expect(screen.queryByRole('button',{name:'Загрузить'})).toBeNull()
})
it('rejects a stale destination revision without a submission',async()=>{
 mock(cfg=>cfg.url===base+'/entries'&&cfg.params?.parent===folder?dir({revision:'5',entries:[]}):undefined)
 mount();await menu('Документ.pdf','Переместить')
 const dialog=screen.getByRole('dialog',{name:'Переместить'})
 fireEvent.click(await within(dialog).findByRole('button',{name:'Проекты'}))
 expect(await within(dialog).findByRole('alert')).toHaveTextContent('Не удалось подтвердить папку назначения')
 expect(within(dialog).getByRole('button',{name:'Переместить'})).toBeDisabled()
 expect(mutation()).toHaveLength(0)
})
it('never enables an automatic HTTP authentication replay for management POST',async()=>{
 mock();mount();fireEvent.click(await screen.findByRole('button',{name:'Новая папка'}))
 fireEvent.change(screen.getByRole('textbox',{name:'Название'}),{target:{value:'Тест'}})
 fireEvent.click(screen.getByRole('button',{name:'Создать'}))
 await waitFor(()=>expect(mutation()).toHaveLength(1))
 expect(mutation()[0][0].skipRefresh).toBe(true)
})

it.each([403,404])('preserves ambiguous POST %s and permits only exact-ID inspection',async status=>{
 let operationId=''
 mock(cfg=>{
  if(cfg.url===base+'/manage'){operationId=cfg.data.operationId;throw new ApiError('Access changed','authorization',status)}
  if(operationId&&cfg.url===base+'/manage/'+operationId)return {operationId,state:'reconciled'}
 })
 mount();fireEvent.click(await screen.findByRole('button',{name:'Новая папка'}))
 fireEvent.change(screen.getByRole('textbox',{name:'Название'}),{target:{value:'Тест'}})
 fireEvent.click(screen.getByRole('button',{name:'Создать'}))
 expect(await screen.findByText(/Результат операции не подтверждён/)).toBeVisible()
 expect(sessionStorage.getItem('homecloud.library-management:42:'+lib)).toBe(operationId)
 fireEvent.click(await screen.findByRole('button',{name:'Проверить операцию'}))
 expect(await screen.findByText('Операция завершена.')).toBeVisible()
 expect(mutation()).toHaveLength(1)
})
it('continues past an empty filtered trash page and loads older entries',async()=>{
 mock(cfg=>cfg.url===base+'/trash'?cfg.params?.offset===100?{entries:[{trashId:trash,name:'Архив.pdf',path:['Incoming','Архив.pdf'],destinationFolderId:root,kind:'file',trashedAt:'2026-12-27T00:00:00Z'}],generation,revision:'4',nextOffset:null}:{entries:[],generation,revision:'4',nextOffset:100}:undefined)
 mount();fireEvent.click(await screen.findByRole('button',{name:'Корзина библиотеки'}))
 const shelf=await screen.findByRole('dialog',{name:'Корзина библиотеки'})
 expect(within(shelf).queryByText('Корзина пуста.')).toBeNull()
 fireEvent.click(await within(shelf).findByRole('button',{name:'Показать ещё'}))
 expect(await within(shelf).findByText('Архив.pdf')).toBeVisible()
 expect(within(shelf).queryByRole('button',{name:'Показать ещё'})).toBeNull()
 expect(within(shelf).getByRole('button',{name:'Восстановить'})).toBeEnabled()
})
it('fails closed on a stale trash continuation without permitting old restores',async()=>{
 mock(cfg=>cfg.url===base+'/trash'?cfg.params?.offset===100?{entries:[],generation,revision:'5',nextOffset:null}:{entries:[{trashId:trash,name:'Архив.pdf',path:['Incoming','Архив.pdf'],destinationFolderId:root,kind:'file',trashedAt:'2026-12-27T00:00:00Z'}],generation,revision:'4',nextOffset:100}:undefined)
 mount();fireEvent.click(await screen.findByRole('button',{name:'Корзина библиотеки'}))
 const shelf=await screen.findByRole('dialog',{name:'Корзина библиотеки'})
 expect(await within(shelf).findByText('Архив.pdf')).toBeVisible()
 fireEvent.click(await within(shelf).findByRole('button',{name:'Показать ещё'}))
 expect(await within(shelf).findByRole('alert')).toHaveTextContent('состояние изменилось')
 expect(within(shelf).queryByRole('button',{name:'Восстановить'})).toBeNull()
 expect(mutation()).toHaveLength(0)
})

it('admin recovery only submits an opaque pending operation ID and confirms availability after refresh',async()=>{
 const operationId='10000000-0000-4000-8000-000000000004'
 let pending=true
 const admin='/external-libraries/admin'
 vi.mocked(apiRequest).mockImplementation(async cfg=>{
  if(cfg.url===admin)return {sources:[],libraries:[{...library,indexed:false,enabled:true,scanning:false,managementEnabled:true,managementAvailable:true,managementPending:pending,managementOperationId:pending?operationId:null,generation,revision:pending?'4':'5'}]} as never
  if(cfg.url===admin+'/'+lib+'/management/recover'){pending=false;return {operationId,state:'reconciled'} as never}
  throw Error('Unexpected request')
 })
 render(<AdminLibraries onMutationBusyChange={()=>{}}/>)
 fireEvent.click(await screen.findByRole('button',{name:'Проверить операцию'}))
 expect(await screen.findByText('Доступность библиотеки восстановлена.')).toBeVisible()
 expect(apiRequest).toHaveBeenCalledWith({method:'POST',url:admin+'/'+lib+'/management/recover',data:{operationId},skipRefresh:true})
 expect(screen.queryByRole('button',{name:'Проверить операцию'})).toBeNull()
})
