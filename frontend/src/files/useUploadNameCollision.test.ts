import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getFolderContents } from './api'
import { getFileVersions, type FileVersions } from './fileVersionsApi'
import { useUploadNameCollision } from './useUploadNameCollision'
import type { UploadQueue } from './uploadQueue'
import type { FileItem } from '../types/files'
import { tokenStorage } from '../auth/tokenStorage'

vi.mock('./api', () => ({getFolderContents:vi.fn()}))
vi.mock('./fileVersionsApi', () => ({getFileVersions:vi.fn()}))
const queue = {} as UploadQueue
const existing: FileItem = {id:7,name:'report.txt',size:10,mimeType:'text/plain',isDeleted:false,isStarred:false,parentId:2,updatedAt:'2026-12-27T00:00:00Z'}
const history: FileVersions = {fileId:7,name:'report.txt',size:10,parentId:2,generation:'a0000000-0000-4000-8000-000000000001',limit:3,busy:false,versions:[]}
const source = () => new File(['new'],'report.txt')

beforeEach(()=>{
  vi.clearAllMocks()
  vi.mocked(getFolderContents).mockResolvedValue({files:[existing],folders:[]})
  vi.mocked(getFileVersions).mockResolvedValue(history)
})

describe('owner upload name collision',()=>{
  it('uses the exact fresh owner target only after a choice',async()=>{
    const {result}=renderHook(()=>useUploadNameCollision(queue,2))
    const resolve=result.current.makeResolver()
    let decision: ReturnType<typeof resolve>
    act(()=>{decision=resolve(source(),2)})
    await waitFor(()=>expect(result.current.prompt?.target?.fileId).toBe(7))
    act(()=>result.current.respond('replace'))
    await expect(decision!).resolves.toEqual({kind:'replace',target:{fileId:7,name:'report.txt',generation:history.generation,parentId:2}})
  })
  it.each(['full','busy','moved','ambiguous','unverified'] as const)('does not offer replacement for %s target',async(outcome)=>{
    if(outcome==='full')vi.mocked(getFileVersions).mockResolvedValue({...history,limit:1})
    if(outcome==='busy')vi.mocked(getFileVersions).mockResolvedValue({...history,busy:true})
    if(outcome==='moved')vi.mocked(getFileVersions).mockResolvedValue({...history,parentId:3})
    if(outcome==='ambiguous')vi.mocked(getFolderContents).mockResolvedValue({files:[existing,{...existing,id:8}],folders:[]})
    if(outcome==='unverified')vi.mocked(getFileVersions).mockRejectedValue(new Error('Unavailable'))
    const {result}=renderHook(()=>useUploadNameCollision(queue,2))
    const resolve=result.current.makeResolver()
    let decision: ReturnType<typeof resolve>
    act(()=>{decision=resolve(source(),2)})
    await waitFor(()=>expect(result.current.prompt?.reason).toBeTruthy())
    expect(result.current.prompt?.target).toBeUndefined()
    act(()=>result.current.respond('replace'))
    await expect(decision!).resolves.toEqual({kind:'cancel'})
  })
  it('reads one fresh directory per batch and does not ask about distinct names',async()=>{
    const {result}=renderHook(()=>useUploadNameCollision(queue,2))
    const resolve=result.current.makeResolver()
    await expect(resolve(new File(['x'],'other.txt'),2)).resolves.toEqual({kind:'keep'})
    await expect(resolve(new File(['y'],'other2.txt'),2)).resolves.toEqual({kind:'keep'})
    expect(getFolderContents).toHaveBeenCalledTimes(1)
    expect(getFileVersions).not.toHaveBeenCalled()
  })
  it('cancels the unanswered choice on navigation to a different folder',async()=>{
    const {result,rerender}=renderHook(({id})=>useUploadNameCollision(queue,id),{initialProps:{id:2}})
    const resolve=result.current.makeResolver()
    let decision: ReturnType<typeof resolve>
    act(()=>{decision=resolve(source(),2)})
    await waitFor(()=>expect(result.current.prompt).not.toBeNull())
    rerender({id:3})
    await expect(decision!).resolves.toEqual({kind:'cancel'})
    expect(result.current.prompt).toBeNull()
  })
  it('cancels the unanswered choice on owner change',async()=>{
    const {result}=renderHook(()=>useUploadNameCollision(queue,2))
    const resolve=result.current.makeResolver()
    let decision: ReturnType<typeof resolve>
    act(()=>{decision=resolve(source(),2)})
    await waitFor(()=>expect(result.current.prompt).not.toBeNull())
    act(()=>tokenStorage.clear())
    await expect(decision!).resolves.toEqual({kind:'cancel'})
    act(()=>result.current.respond('replace'))
  })
})
