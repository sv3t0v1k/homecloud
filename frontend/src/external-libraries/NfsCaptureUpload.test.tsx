import { cleanup,fireEvent,render,screen,waitFor } from '@testing-library/react'
import { afterEach,beforeEach,expect,it,vi } from 'vitest'
import { apiRequest } from '../api/client'
import { hashFileSha256 } from '../files/wholeSha256'
import { tokenStorage } from '../auth/tokenStorage'
import { NfsCaptureUploadForm } from './NfsCaptureUpload'
import { LibraryFolderDialog } from './LibraryFolderDialog'
vi.mock('../auth/SessionContext',()=>({useSession:()=>({user:{id:21}})}))
vi.mock('../api/client',()=>({apiRequest:vi.fn()}))
vi.mock('../files/wholeSha256',()=>({hashFileSha256:vi.fn()}))
const id='22222222-2222-4222-8222-222222222222'
const base='/external-libraries/11111111-1111-4111-8111-111111111111/folders/'+'a'.repeat(64)
const path=base+'/nfs-append/capture',name='large.bin',size=1024**3+3,offset=size-3
const original={operationId:id,name,size:String(size),confirmedBytes:String(offset),revision:'8',state:'uploading',active:false}
const complete={...original,confirmedBytes:String(size),revision:'10',state:'verifying'}
const done={...complete,revision:'14',state:'done',indexed:true}
const file={name,size,slice:vi.fn(()=>new Blob(['abc']))} as unknown as File
beforeEach(()=>{vi.clearAllMocks();localStorage.clear();tokenStorage.set({accessToken:'test',refreshToken:'test'});vi.mocked(hashFileSha256).mockResolvedValue('c'.repeat(64))})
afterEach(()=>{cleanup();tokenStorage.clear();localStorage.clear()})
it('recovers own outstanding large file, requires same name and bytes, shows confirmed NAS progress and notifies only for done',async()=>{
 vi.mocked(apiRequest).mockImplementation(async cfg=>{
  if(cfg.url===path&&!cfg.method)return [original] as never
  if(cfg.url===path&&cfg.method==='POST')return original as never
  if(cfg.url===base+'/upload')return (cfg.headers?.['X-HomeCloud-NFS-Append-Action']==='capture-chunk'?complete:done) as never
  throw Error()
 })
 const refresh=vi.fn();render(<NfsCaptureUploadForm ownerId="21" path={path} onUploaded={refresh}/>);
 fireEvent.click(await screen.findByRole('button',{name:/large.bin/}));
 expect(screen.getByText('Подтверждено на NAS')).toBeTruthy()
 const input=screen.getByLabelText('Файл для загрузки')
 fireEvent.change(input,{target:{files:[{...file,name:'wrong.bin'}]}});expect(screen.getByRole('alert')).toHaveTextContent('Выберите тот же исходный файл')
 fireEvent.change(input,{target:{files:[file]}});fireEvent.click(screen.getByRole('button',{name:'Продолжить загрузку'}));
 await screen.findByText('Файл добавлен.');expect(refresh).toHaveBeenCalledTimes(1)
 expect(vi.mocked(apiRequest).mock.calls.filter(([c])=>c.method==='POST').map(([c])=>c.headers?.['X-HomeCloud-NFS-Append-Action']??'reserve')).toEqual(['reserve','capture-chunk','capture-advance'])
})
it('does not send bytes to an active capture, and lets the user inspect it explicitly',async()=>{
 const active={...original,active:true}
 vi.mocked(apiRequest).mockImplementation(async cfg=>cfg.url===path?[active] as never:active as never)
 render(<NfsCaptureUploadForm ownerId="21" path={path} onUploaded={vi.fn()}/>);
 fireEvent.click(await screen.findByRole('button',{name:/large.bin/}));expect(screen.queryByLabelText('Файл для загрузки')).toBeNull()
 expect(screen.getByText(/Операция ещё не подтверждена/)).toBeTruthy();expect(apiRequest).toHaveBeenCalledTimes(1)
 fireEvent.click(screen.getByRole('button',{name:'Проверить операцию'}));await waitFor(()=>expect(apiRequest).toHaveBeenCalledTimes(3));expect(vi.mocked(apiRequest).mock.calls[2][0].headers?.['X-HomeCloud-NFS-Append-Action']).toBe('capture-advance')
})

it('the real folder dialog selects resumable NAS only when a new authorized response explicitly enables it',async()=>{
 vi.mocked(apiRequest).mockImplementation(async cfg=>cfg.url?.endsWith('/entries')?{readOnly:true,canAppend:true,canResumeAppend:true} as never:[] as never)
 render(<LibraryFolderDialog libraryId="11111111-1111-4111-8111-111111111111" folder={{id:'a'.repeat(64),name:'Incoming'}} kind="append" onClose={vi.fn()} onUploaded={vi.fn()}/>);
 await screen.findByText(/Добавление нового файла на NAS с возобновлением/); await waitFor(()=>expect(apiRequest).toHaveBeenCalledTimes(2)); expect(vi.mocked(apiRequest).mock.calls[1][0].url).toBe(path); expect(screen.queryByText(/До 1 ГиБ/)).toBeNull()
})
it('a stale independent resumable flag without append authorization never permits a write',async()=>{
 vi.mocked(apiRequest).mockResolvedValue({readOnly:true,canAppend:false,canResumeAppend:true} as never)
 render(<LibraryFolderDialog libraryId="11111111-1111-4111-8111-111111111111" folder={{id:'a'.repeat(64),name:'Incoming'}} kind="append" onClose={vi.fn()} onUploaded={vi.fn()}/>);
 await screen.findByText(/Действие недоступно/); expect(apiRequest).toHaveBeenCalledTimes(1)
})
