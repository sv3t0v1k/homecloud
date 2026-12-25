import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { apiRequest } from '../api/client'
import { ApiError } from '../api/errors'
import { hashFileSha256 } from '../files/wholeSha256'
import { NfsAppendUploadForm } from './NfsAppendUpload'
import { NfsAppendRecoveryShelf } from './NfsAppendRecoveryShelf'
import { readNfsAppendTargets,rememberNfsAppendTarget } from './nfsAppendRecoveryTargets'
import { tokenStorage } from '../auth/tokenStorage'
vi.mock('../api/client',()=>({apiRequest:vi.fn()}))
vi.mock('../files/wholeSha256',()=>({hashFileSha256:vi.fn()}))
const path='/external-libraries/11111111-1111-4111-8111-111111111111/folders/'+'a'.repeat(64)+'/nfs-append'
const transport=path.replace(/nfs-append$/,'upload')
const key='homecloud.nfsAppend.operation:21:'+path
const id='22222222-2222-4222-8222-222222222222',second='33333333-3333-4333-8333-333333333333'
const name='document.txt',sha256='3'.repeat(64)
const file=new File(['abc'],name,{type:'text/plain'})
const meta=(state:string,revision:string,operationId=id)=>({operationId,revision,state})
const receipt=(state:string,revision:string,indexed?:boolean,operation=id)=>({...meta(state,revision,operation),name,size:'3',...(indexed===undefined?{}:{indexed})})
const pick=async()=>fireEvent.change(await screen.findByLabelText('Файл для загрузки'),{target:{files:[file]}})
const submit=()=>fireEvent.click(screen.getByRole('button',{name:/^(Загрузить|Продолжить ту же загрузку)$/}))
function mount(ownerId='21',onUploaded=vi.fn(),recoveryOnly=false){return render(<NfsAppendUploadForm ownerId={ownerId} path={path} onUploaded={onUploaded} recoveryOnly={recoveryOnly}/>)}
const paths=()=>vi.mocked(apiRequest).mock.calls.map(([x])=>[x.method??'GET',x.url])
const postCalls=()=>vi.mocked(apiRequest).mock.calls.map(([x])=>x).filter(x=>x.method==='POST')
type Call=Parameters<typeof apiRequest>[0]
const header=(c:Call,name:string)=>(c.headers as Record<string,unknown>|undefined)?.[name]
function action(c:Call,action:string,operationId=id,revision?:string){
  if(c.url!==transport||c.method!=='POST'||header(c,'X-HomeCloud-NFS-Append-Action')!==action)return false
  expect(header(c,'X-HomeCloud-NFS-Append-Operation')).toBe(operationId)
  expect(header(c,'X-HomeCloud-NFS-Append-Revision')).toBe(revision??c.data?.revision)
  expect(c.params).toBeUndefined()
  expect(header(c,'X-Upload-Request')).toBeUndefined()
  expect(header(c,'X-Upload-Name')).toBeUndefined()
  expect(header(c,'Content-Type')).toBe(action==='stage'?'application/octet-stream':'application/json')
  expect(c.timeout).toBeLessThan(245_000)
  return true
}

beforeEach(()=>{
  vi.clearAllMocks();sessionStorage.clear();localStorage.clear()
  vi.spyOn(crypto,'randomUUID').mockReturnValue(id)
  vi.mocked(hashFileSha256).mockResolvedValue(sha256)
})
afterEach(()=>{cleanup();vi.restoreAllMocks();sessionStorage.clear();localStorage.clear()})
it('looks up outstanding before new, uses exact hash and raw file, only reports done after reconcile',async()=>{
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url===path&&!cfg.method)return [] as never
    if(cfg.url===path){expect(sessionStorage.getItem(key)).toBe(id);return receipt('ready','0') as never}
    if(action(cfg,'stage',id,'0'))return receipt('prepared','2') as never
    if(action(cfg,'advance'))return (cfg.data.revision==='2'?receipt('reconcile','4'):receipt('done','6',true)) as never
    throw Error()
  })
  const changed=vi.fn();mount('21',changed);await pick();submit()
  await screen.findByText('Файл добавлен.')
  expect(changed).toHaveBeenCalledTimes(1)
  expect(paths()).toEqual([['GET',path],['POST',path],['POST',transport],['POST',transport],['POST',transport]])
  const calls=postCalls()
  expect(calls[0].data).toEqual({operationId:id,finalName:name,size:'3',sha256})
  expect(calls[1].data).toBe(file);expect(action(calls[1],'stage',id,'0')).toBe(true)
  expect(action(calls[2],'advance',id,'2')).toBe(true);expect(action(calls[3],'advance',id,'4')).toBe(true)
  expect(calls.every(c=>c.skipRefresh===true&&c.ownerGenerationUsed===tokenStorage.getOwnerGeneration())).toBe(true)
  expect(readNfsAppendTargets('21')).toEqual([path]);expect(readNfsAppendTargets('22')).toEqual([])
  expect(JSON.stringify([...Array(localStorage.length)].map((_,i)=>[localStorage.key(i),localStorage.getItem(localStorage.key(i)!)]))).not.toContain(name)
})
it('browser close loses tab storage, but server lookup recovers exact ID without another raw body',async()=>{
  let reserved=false
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url===path&&!cfg.method)return (reserved?[meta('waiting','1')]:[]) as never
    if(cfg.url===path){reserved=true;return receipt('ready','0') as never}
    if(action(cfg,'stage',id,'0'))throw Error('network')
    if(cfg.url===path+'/'+id)return receipt('waiting','1') as never
    if(action(cfg,'advance',id,'1'))return receipt('inspect','2') as never
    throw Error()
  })
  const view=mount();await pick();submit();await screen.findByRole('alert')
  expect(postCalls()).toHaveLength(2);view.unmount();sessionStorage.clear()
  mount();const selected=await screen.findByRole('button',{name:/№ 22222222/})
  expect(screen.queryByLabelText('Файл для загрузки')).toBeNull()
  fireEvent.click(selected);await screen.findByText(/Запись ещё не подтверждена/)
  expect(postCalls()).toHaveLength(2)
  fireEvent.click(screen.getByRole('button',{name:'Проверить запись'}))
  await screen.findByText(/Необходимо проверить состояние/)
  expect(postCalls()[2].data).toEqual({revision:'1'})
})
it('another tab sees the prior active ID and starts a distinct independent upload only after explicit choice',async()=>{
  vi.spyOn(crypto,'randomUUID').mockReturnValue(second)
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url===path&&!cfg.method)return [meta('waiting','1')] as never
    if(cfg.url===path&&cfg.method==='POST'){expect(cfg.data.operationId).toBe(second);return receipt('ready','0',undefined,second) as never}
    if(action(cfg,'stage',second,'0'))return receipt('prepared','2',undefined,second) as never
    if(action(cfg,'advance',second,'2'))return receipt('done','4',true,second) as never
    throw Error()
  })
  mount();await screen.findByRole('button',{name:/№ 22222222/})
  expect(screen.queryByLabelText('Файл для загрузки')).toBeNull();expect(postCalls()).toHaveLength(0)
  fireEvent.click(screen.getByRole('button',{name:'Начать отдельную загрузку'}))
  await pick();submit();await screen.findByText('Файл добавлен.')
  expect(postCalls().every(c=>c.url===path||header(c,'X-HomeCloud-NFS-Append-Operation')===second)).toBe(true)
  expect(screen.getByRole('button',{name:/№ 22222222/})).toBeVisible()
})
it('offline or withdrawn ACL recovery shelf still offers exact empty cancel from owner metadata, never raw write',async()=>{
  rememberNfsAppendTarget('21',path);sessionStorage.clear()
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url===path&&!cfg.method)return [meta('ready','0')] as never
    if(cfg.url===path+'/'+id)throw new ApiError('offline','network')
    if(action(cfg,'cancel',id,'0')){expect(cfg.data).toEqual({revision:'0'});return receipt('cancelled','1') as never}
    throw Error()
  })
  render(<NfsAppendRecoveryShelf ownerId="21"/>)
  fireEvent.click(screen.getByRole('button',{name:'Проверить загрузки NFS'}))
  fireEvent.click(await screen.findByRole('button',{name:/№ 22222222/}))
  await screen.findByRole('alert')
  expect(screen.queryByLabelText('Файл для загрузки')).toBeNull()
  expect(screen.queryByRole('button',{name:'Начать отдельную загрузку'})).toBeNull()
  fireEvent.click(screen.getByRole('button',{name:'Отменить пустую загрузку'}))
  await screen.findByText(/Пустая загрузка отменена/)
  expect(postCalls()).toHaveLength(1)
})
it('conflict cleanup always explicit, waiting collection repeats same discard, not advance or new UUID',async()=>{
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url===path&&!cfg.method)return [meta('discard-conflict','4')] as never
    if(cfg.url===path+'/'+id)return receipt('discard-conflict','4') as never
    if(action(cfg,'cancel')){
      expect(cfg.data.kind).toBe('discard-conflict')
      return (cfg.data.revision==='4'?receipt('discard-waiting','5'):cfg.data.revision==='5'?receipt('discard-conflict','6'):receipt('cancelled-conflict','8')) as never
    }
    throw Error()
  })
  mount();fireEvent.click(await screen.findByRole('button',{name:/№ 22222222/}))
  const discard=await screen.findByRole('button',{name:'Удалить только свою временную копию'})
  expect(postCalls()).toHaveLength(0)
  expect(screen.queryByRole('button',{name:'Проверить запись'})).toBeNull()
  fireEvent.click(discard);fireEvent.click(await screen.findByRole('button',{name:'Проверить удаление временной копии'}))
  fireEvent.click(await screen.findByRole('button',{name:'Удалить только свою временную копию'}))
  await screen.findByText(/Своя временная копия удалена/)
  expect(postCalls().map(x=>x.data)).toEqual([{revision:'4',kind:'discard-conflict'},{revision:'5',kind:'discard-conflict'},{revision:'6',kind:'discard-conflict'}])
})
it('confirmed done with pending index may advance only the same DONE operation',async()=>{
  sessionStorage.setItem(key,id)
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url===path)return [] as never
    if(cfg.url===path+'/'+id)return receipt('done','6',false) as never
    if(action(cfg,'advance',id,'6'))return receipt('done','6',true) as never
    throw Error()
  })
  mount();fireEvent.click(await screen.findByRole('button',{name:'Обновить список'}))
  await screen.findByText('Файл добавлен.')
  expect(postCalls()).toHaveLength(1);expect(action(postCalls()[0],'advance',id,'6')).toBe(true)
})
it('known indexed conflict sends no body and preserves exact ID until a fresh lookup',async()=>{
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url===path&&!cfg.method)return [] as never
    if(cfg.url===path)throw new ApiError('exists','unknown',409,undefined,'NFS_APPEND_NAME_EXISTS')
    throw Error()
  })
  mount();await pick();submit();await screen.findByText(/Это имя уже есть/)
  expect(postCalls()).toHaveLength(1);expect(sessionStorage.getItem(key)).toBe(id)
  expect(screen.queryByLabelText('Файл для загрузки')).toBeNull()
})
it('duplicate reserve with no journal can be checked after reopen, then explicitly reset to a distinct file and ID',async()=>{
  let reserved=0
  const another=new File(['xyz'],'other.txt',{type:'text/plain'})
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url===path&&!cfg.method)return [] as never
    if(cfg.url===path+'/'+id)throw new ApiError('missing','unknown',404,undefined,'NFS_APPEND_OPERATION_ABSENT')
    if(cfg.url===path&&cfg.method==='POST'){
      if(++reserved===1)throw new ApiError('exists','unknown',409,undefined,'NFS_APPEND_NAME_EXISTS')
      expect(cfg.data.operationId).toBe(second)
      expect(cfg.data.finalName).toBe(another.name)
      return {...receipt('ready','0',undefined,second),name:another.name} as never
    }
    if(action(cfg,'stage',second,'0'))return {...receipt('prepared','2',undefined,second),name:another.name} as never
    if(action(cfg,'advance',second,'2'))return {...receipt('done','4',true,second),name:another.name} as never
    throw Error()
  })
  const view=mount();await pick();submit();await screen.findByText(/Это имя уже есть/)
  expect(sessionStorage.getItem(key)).toBe(id)
  view.unmount();mount()
  const reset=await screen.findByRole('button',{name:'Загрузить другой файл'})
  expect(postCalls()).toHaveLength(1)
  expect(screen.queryByLabelText('Файл для загрузки')).toBeNull()
  fireEvent.click(reset);expect(sessionStorage.getItem(key)).toBeNull()
  vi.spyOn(crypto,'randomUUID').mockReturnValue(second)
  fireEvent.change(await screen.findByLabelText('Файл для загрузки'),{target:{files:[another]}})
  submit();await screen.findByText('Файл добавлен.')
  expect(postCalls()).toHaveLength(4)
  expect(postCalls()[2].data).toBe(another)
})
it.each([new ApiError('offline','network'),new ApiError('hidden','unknown',404),new ApiError('busy','server',503)])('absence in outstanding list alone cannot reset after ambiguous exact lookup failure %s',async failure=>{
  sessionStorage.setItem(key,id)
  vi.mocked(apiRequest).mockImplementation(async cfg=>{
    if(cfg.url===path&&!cfg.method)return [] as never
    if(cfg.url===path+'/'+id)throw failure
    throw Error()
  })
  mount();await screen.findByRole('alert')
  expect(screen.queryByLabelText('Файл для загрузки')).toBeNull()
  expect(screen.queryByRole('button',{name:'Загрузить другой файл'})).toBeNull()
  expect(sessionStorage.getItem(key)).toBe(id)
  expect(postCalls()).toHaveLength(0)
})
it('malformed/oversized owner lookup fails closed, no new upload or storage mutation',async()=>{
  vi.mocked(apiRequest).mockResolvedValueOnce(Array.from({length:101},()=>meta('ready','0')) as never)
  mount();await screen.findByRole('alert');expect(screen.queryByLabelText('Файл для загрузки')).toBeNull()
  expect(postCalls()).toHaveLength(0);expect(sessionStorage.getItem(key)).toBeNull()
})
it('fails closed without opaque recovery storage before mutation',async()=>{
  vi.mocked(apiRequest).mockResolvedValueOnce([] as never)
  vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw Error()})
  mount();await pick();submit();await screen.findByRole('alert')
  expect(postCalls()).toHaveLength(0);expect(vi.mocked(hashFileSha256)).not.toHaveBeenCalled()
})
