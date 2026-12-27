import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FileVersionPanel } from './FileVersionPanel'
import * as api from './fileVersionsApi'
import { ApiError } from '../api/errors'
import type { UploadQueue } from './uploadQueue'

vi.mock('./fileVersionsApi',()=>({getFileVersions:vi.fn(),restoreFileVersion:vi.fn(),deleteFileVersion:vi.fn(),setFileVersionLimit:vi.fn()}))
const history:api.FileVersions={fileId:7,name:'original.bin',parentId:2,generation:'a0000000-0000-4000-8000-000000000001',size:10,limit:3,busy:false,versions:[{id:'a0000000-0000-4000-8000-000000000002',size:8,createdAt:'2026-12-27T00:00:00Z',verified:true}]}
function mount(){
  const enqueueReplacement=vi.fn(),onChanged=vi.fn(),onClose=vi.fn()
  render(<FileVersionPanel fileId={7} currentUpdatedAt='2026-12-27T00:00:00Z' queue={{enqueueReplacement} as unknown as UploadQueue} destinationPath="Мои файлы / Test" onChanged={onChanged} onClose={onClose}/>)
  return {enqueueReplacement,onChanged,onClose}
}
beforeEach(()=>{vi.clearAllMocks();vi.mocked(api.getFileVersions).mockResolvedValue(history);vi.mocked(api.restoreFileVersion).mockResolvedValue({id:'request',generation:'new'});vi.mocked(api.deleteFileVersion).mockResolvedValue({cleanupPending:true});vi.mocked(api.setFileVersionLimit).mockResolvedValue({limit:4})})
afterEach(()=>cleanup())
describe('FileVersionPanel',()=>{
  it('restores a chosen version in one click and never implicitly deletes another',async()=>{
    const {onChanged}=mount();const restore=await screen.findByRole('button',{name:/Восстановить версию/});fireEvent.click(restore)
    await waitFor(()=>expect(api.restoreFileVersion).toHaveBeenCalledWith(history,history.versions[0].id,expect.any(String),expect.any(Number)))
    expect(api.deleteFileVersion).not.toHaveBeenCalled();await waitFor(()=>expect(onChanged).toHaveBeenCalled())
  })
  it('requires explicit historical deletion and reports delayed quota cleanup',async()=>{
    mount();fireEvent.click(await screen.findByRole('button',{name:/Удалить версию/}));expect(api.deleteFileVersion).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button',{name:'Удалить навсегда'}));await screen.findByText(/Место освободится после проверки и очистки/)
    expect(api.deleteFileVersion).toHaveBeenCalledTimes(1)
  })
  it('queues an explicit replacement with stable logical name only when confirmed',async()=>{
    const {enqueueReplacement,onClose}=mount();expect(await screen.findByRole('button',{name:'Загрузить новую версию'})).toBeEnabled();const input=screen.getByLabelText('Выбрать новый файл');const source=new File(['new'],'different.bin')
    fireEvent.change(input,{target:{files:[source]}});expect(enqueueReplacement).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button',{name:'Подтвердить новую версию'}));expect(enqueueReplacement).toHaveBeenCalledWith(source,{fileId:7,name:'original.bin',generation:history.generation,parentId:2},'Мои файлы / Test');expect(onClose).toHaveBeenCalled()
  })
  it('blocks new replacement when all three total slots are occupied',async()=>{
    vi.mocked(api.getFileVersions).mockResolvedValue({...history,versions:[...history.versions,{...history.versions[0],id:'a0000000-0000-4000-8000-000000000003'}]})
    mount();await screen.findByText(/3 из 3/);expect(screen.getByRole('button',{name:'Загрузить новую версию'})).toBeDisabled();expect(screen.getByLabelText('Выбрать новый файл')).toBeDisabled();expect(api.deleteFileVersion).not.toHaveBeenCalled()
  })
  it('does not silently retarget a selected replacement after generation changes',async()=>{
    vi.mocked(api.getFileVersions).mockResolvedValueOnce(history).mockResolvedValue({...history,generation:'b0000000-0000-4000-8000-000000000001'})
    const {enqueueReplacement}=mount();fireEvent.change(await screen.findByLabelText('Выбрать новый файл'),{target:{files:[new File(['new'],'different.bin')]}})
    fireEvent.click(screen.getByRole('button',{name:'Обновить'}))
    await waitFor(()=>expect(api.getFileVersions).toHaveBeenCalledTimes(2))
    await waitFor(()=>expect(screen.getByRole('button',{name:'Подтвердить новую версию'})).toBeEnabled())
    fireEvent.click(screen.getByRole('button',{name:'Подтвердить новую версию'}))
    expect(await screen.findByRole('alert')).toHaveTextContent('Файл изменился')
    expect(enqueueReplacement).not.toHaveBeenCalled()
  })
  it('replays identical restore receipt after a lost response and refreshed generation',async()=>{
    const changed={...history,generation:'b0000000-0000-4000-8000-000000000001',versions:[]}
    vi.mocked(api.getFileVersions).mockResolvedValueOnce(history).mockResolvedValue(changed)
    vi.mocked(api.restoreFileVersion).mockRejectedValueOnce(new ApiError('lost response','network')).mockResolvedValue({id:'request',generation:changed.generation})
    const {onChanged}=mount();fireEvent.click(await screen.findByRole('button',{name:/Восстановить версию/}));await screen.findByRole('alert')
    const first=vi.mocked(api.restoreFileVersion).mock.calls[0];fireEvent.click(screen.getByRole('button',{name:'Обновить'}));await screen.findByText('Предыдущих версий пока нет.')
    fireEvent.click(screen.getByRole('button',{name:'Восстановить'}));await waitFor(()=>expect(onChanged).toHaveBeenCalled())
    expect(vi.mocked(api.restoreFileVersion).mock.calls[1]).toEqual(first)
    expect(first[0].generation).toBe(history.generation)
  });

})
