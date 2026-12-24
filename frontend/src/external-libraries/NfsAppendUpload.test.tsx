import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { apiRequest } from '../api/client'
import { hashFileSha256 } from '../files/wholeSha256'
import { NfsAppendUploadForm } from './NfsAppendUpload'
import { tokenStorage } from '../auth/tokenStorage'
vi.mock('../api/client',()=>({apiRequest:vi.fn()}))
vi.mock('../files/wholeSha256',()=>({hashFileSha256:vi.fn()}))
const path='/external-libraries/11111111-1111-4111-8111-111111111111/folders/'+'a'.repeat(64)+'/nfs-append'
const key='homecloud.nfsAppend.operation:21:'+path
const id='22222222-2222-4222-8222-222222222222'
const name='document.txt',sha256='3'.repeat(64)
const file=new File(['abc'],name,{type:'text/plain'})
const receipt=(state:string,revision:string,indexed?:boolean)=>({operationId:id,name,size:'3',state,revision,...(indexed===undefined?{}:{indexed})})
const pick=()=>fireEvent.change(screen.getByLabelText('Файл для загрузки'),{target:{files:[file]}})
const submit=()=>fireEvent.click(screen.getByRole('button',{name:/^(Загрузить|Продолжить ту же загрузку)$/}))
function mount(ownerId='21',onUploaded=vi.fn()){return render(<NfsAppendUploadForm ownerId={ownerId} path={path} onUploaded={onUploaded}/>)}
beforeEach(()=>{
  vi.clearAllMocks();sessionStorage.clear()
  vi.spyOn(crypto,'randomUUID').mockReturnValue(id)
  vi.mocked(hashFileSha256).mockResolvedValue(sha256)
})
afterEach(()=>{cleanup();vi.restoreAllMocks();sessionStorage.clear()})
it('uses the same opaque operation, full hash, raw exact file, and only reports done after reconcile',async()=>{
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url===path){expect(sessionStorage.getItem(key)).toBe(id);return receipt('ready','0') as never}
    if(cfg.url===path+'/'+id+'/body')return receipt('prepared','2') as never
    if(cfg.url===path+'/'+id+'/advance')return (cfg.data.revision==='2'?receipt('reconcile','4'):receipt('done','6',true)) as never
    throw Error()
  })
  const changed=vi.fn();mount('21',changed);pick();submit()
  await screen.findByText('Файл добавлен.')
  expect(changed).toHaveBeenCalledTimes(1)
  const calls=vi.mocked(apiRequest).mock.calls.map(([x])=>x)
  expect(calls.map(x=>x.url)).toEqual([path,path+'/'+id+'/body',path+'/'+id+'/advance',path+'/'+id+'/advance'])
  expect(calls[0].data).toEqual({operationId:id,finalName:name,size:'3',sha256})
  expect(calls[1].data).toBe(file);expect(calls[1].headers).toEqual({'Content-Type':'application/octet-stream'})
  expect(calls.every(c=>c.skipRefresh===true)).toBe(true)
  expect(calls.every(c=>c.ownerGenerationUsed===tokenStorage.getOwnerGeneration())).toBe(true)
  expect(sessionStorage.getItem(key)).toBe(id);expect(sessionStorage.getItem(key)).not.toContain(name)
})
it('does not reissue body or LINK after lost reply; reload checks the same operation',async()=>{
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url===path)return receipt('ready','0') as never
    if(cfg.url===path+'/'+id+'/body')throw Error('network')
    if(cfg.url===path+'/'+id)return receipt('waiting','1') as never
    if(cfg.url===path+'/'+id+'/advance')return receipt('inspect','2') as never
    throw Error()
  })
  const view=mount();pick();submit();await screen.findByRole('alert')
  expect(vi.mocked(apiRequest)).toHaveBeenCalledTimes(2)
  expect(sessionStorage.getItem(key)).toBe(id)
  view.unmount();mount()
  await screen.findByText(/Запись ещё не подтверждена/)
  expect(vi.mocked(apiRequest).mock.calls.map(([c])=>c.url)).toEqual([path,path+'/'+id+'/body',path+'/'+id])
  expect(screen.queryByRole('button',{name:'Загрузить'})).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Проверить запись'}))
  await screen.findByText(/Необходимо проверить состояние/)
  expect(vi.mocked(apiRequest).mock.calls[vi.mocked(apiRequest).mock.calls.length-1]?.[0].data).toEqual({revision:'1'})
})
it('does not show successful publication after a failed index refresh as another upload; done is still durable',async()=>{
  sessionStorage.setItem(key,id);vi.mocked(apiRequest).mockResolvedValueOnce(receipt('done','6',false) as never)
  mount();await screen.findByText(/Файл добавлен. Список может обновиться позже/)
  expect(vi.mocked(apiRequest)).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button',{name:'Загрузить другой файл'}))
  await waitFor(()=>expect(sessionStorage.getItem(key)).toBeNull())
})
it('never sends a second raw body when re-reserve proves the existing file is already prepared',async()=>{
  sessionStorage.setItem(key,id)
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url===path+'/'+id)throw Error('unavailable')
    if(cfg.url===path)return receipt('prepared','2') as never
    throw Error('unexpected write')
  })
  mount();await screen.findByRole('alert');pick();submit()
  await screen.findByText(/Файл проверен. Нужно завершить/)
  expect(vi.mocked(apiRequest).mock.calls.map(([c])=>c.url)).toEqual([path+'/'+id,path])
  expect(vi.mocked(apiRequest).mock.calls[vi.mocked(apiRequest).mock.calls.length-1]?.[0].data.operationId).toBe(id)
})
it('guards persisted pointers by authenticated owner and target, and separates conflict from successful upload',async()=>{
  sessionStorage.setItem(key,id)
  vi.mocked(apiRequest).mockResolvedValueOnce(receipt('conflict','5') as never)
  const view=mount('35');expect(vi.mocked(apiRequest)).not.toHaveBeenCalled()
  view.unmount();const accept=vi.fn();mount('21',accept)
  await screen.findByText(/Существующий файл не изменён/)
  expect(accept).not.toHaveBeenCalled()
  expect(screen.queryByRole('button',{name:'Загрузить другой файл'})).toBeNull()
})
it('fails closed without durable pointer storage; no possible mutation is issued',async()=>{
  vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw Error()})
  mount();pick();submit();await screen.findByRole('alert')
  expect(vi.mocked(apiRequest)).not.toHaveBeenCalled()
})

it('only a positively verified empty reservation may explicitly cancel; cancelled tombstone is terminal and may start deliberate new operation',async()=>{
  sessionStorage.setItem(key,id)
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url===path+'/'+id)return receipt('ready','0') as never
    if(cfg.url===path+'/'+id+'/cancel')return receipt('cancelled','1') as never
    throw Error('unexpected write')
  })
  mount()
  fireEvent.click(await screen.findByRole('button',{name:'Отменить пустую загрузку'}))
  await screen.findByText(/Пустая загрузка отменена/)
  expect(vi.mocked(apiRequest).mock.calls.map(([c])=>c.url)).toEqual([path+'/'+id,path+'/'+id+'/cancel'])
  expect(sessionStorage.getItem(key)).toBe(id)
  fireEvent.click(screen.getByRole('button',{name:'Загрузить другой файл'}))
  expect(sessionStorage.getItem(key)).toBeNull()
})
it('refresh after saved-but-not-indexed can only advance the same DONE operation; never sends body',async()=>{
  sessionStorage.setItem(key,id)
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url===path+'/'+id)return receipt('done','6',false) as never
    if(cfg.url===path+'/'+id+'/advance')return receipt('done','6',true) as never
    throw Error('unexpected write')
  })
  mount();fireEvent.click(await screen.findByRole('button',{name:'Обновить список'}))
  await screen.findByText('Файл добавлен.')
  expect(vi.mocked(apiRequest).mock.calls.map(([c])=>c.url)).toEqual([path+'/'+id,path+'/'+id+'/advance'])
})
