import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AxiosHeaders, type InternalAxiosRequestConfig } from 'axios'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { apiClient } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { ShareDialog } from '../sharing/ShareDialog'
import { ReceivedFilesPage } from './ReceivedFilesPage'

const grantId = 'c0d0e0f0-1234-4abc-8def-123456789abc'
const base = {id:grantId,ownerName:'Владелец',fileId:12,folderId:34,name:'Проект',isFolder:true,mimeType:null,size:'0',createdAt:'2026-12-28T00:00:00Z',updatedAt:'2026-12-28T00:00:00Z',revokedAt:null,canPreview:false}
const outgoing = {...base,recipientName:'Получатель',recipientEmail:'person@example.test'}
const child = {...base,fileId:13,folderId:null,name:'Отчёт.pdf',isFolder:false,mimeType:'application/pdf',size:'1234',canPreview:true}
const binary = {...child,fileId:14,name:'Объект.bin',mimeType:'application/octet-stream',canPreview:false}
function reply(config:InternalAxiosRequestConfig,data:unknown){return {data:{data},status:200,statusText:'OK',headers:new AxiosHeaders(),config}}
const page=(items:unknown[])=>({items,nextCursor:null})
afterEach(()=>{cleanup();apiClient.defaults.adapter=undefined;vi.restoreAllMocks();tokenStorage.clear()})
describe('Private sharing',()=>{
  it('preserves public setup, requires explicit exact email and reconciles revoke',async()=>{
    const calls:unknown[]=[];let active=false
    apiClient.defaults.adapter=async config=>{
      if(config.url==='/private-shares/outgoing')return reply(config,page(active?[outgoing]:[]))
      if(config.url==='/private-shares'&&config.method==='post'){calls.push(JSON.parse(config.data));active=true;return reply(config,outgoing)}
      if(config.url===`/private-shares/${grantId}`&&config.method==='delete'){active=false;calls.push('revoke');return reply(config,{})}
      return reply(config,[])
    }
    render(<ShareDialog target={{fileId:12,name:'Проект',isFolder:true,folderId:34}} onClose={vi.fn()}/>)
    expect(screen.getByRole('button',{name:'Создать ссылку'})).toBeVisible()
    await userEvent.click(screen.getByRole('tab',{name:'Личный доступ'}))
    const input=screen.getByRole('textbox',{name:'Email получателя'})
    const submit=screen.getByRole('button',{name:'Предоставить доступ'})
    expect(submit).toBeDisabled()
    await userEvent.type(input,'person');expect(submit).toBeDisabled();expect(calls).toEqual([])
    await userEvent.type(input,'@example.test');expect(calls).toEqual([])
    await userEvent.click(submit)
    await screen.findByText('person@example.test')
    expect(calls).toEqual([{fileId:12,recipientEmail:'person@example.test'}])
    await userEvent.click(screen.getByRole('button',{name:'Отозвать доступ: Получатель'}))
    await screen.findByText('Доступ отозван.')
    expect(calls).toEqual([{fileId:12,recipientEmail:'person@example.test'},'revoke'])
    await userEvent.click(screen.getByRole('tab',{name:'Публичная ссылка'}))
    expect(screen.getByRole('button',{name:'Создать ссылку'})).toBeVisible()
  })
  it('scopes child browsing and offers only safe read actions, clears expired owner',async()=>{
    const requests:string[]=[]
    apiClient.defaults.adapter=async config=>{
      requests.push(`${config.method}:${config.url}`)
      if(config.url==='/private-shares/incoming')return reply(config,page([base]))
      if(config.url===`/private-shares/${grantId}/children`){expect(config.params.folderId).toBe(34);return reply(config,page(config.params.query==='Отчёт'?[child]:[child,binary]))}
      throw Error('Unexpected request')
    }
    render(<MemoryRouter initialEntries={['/files/received']}><Routes><Route path="/files/received" element={<ReceivedFilesPage/>}/><Route path="/files/received/:grantId/:folderId" element={<ReceivedFilesPage/>}/></Routes></MemoryRouter>)
    await screen.findByText('Проект')
    await userEvent.click(screen.getByRole('button',{name:'Открыть папку: Проект'}))
    await screen.findByText('Отчёт.pdf')
    expect(screen.getAllByText('Владелец').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button',{name:'Предпросмотр: Объект.bin'})).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button',{name:'Действия: Объект.bin'}))
    const menu=screen.getByRole('menu');expect(within(menu).getAllByRole('menuitem').map(x=>x.textContent)).toEqual(['Скачать'])
    await userEvent.keyboard('{Escape}')
    await userEvent.type(screen.getByRole('searchbox',{name:'Фильтр по имени'}),'Отчёт')
    await waitFor(()=>expect(screen.queryByText('Объект.bin')).not.toBeInTheDocument())
    expect(requests.every(x=>x.startsWith('get:/private-shares/'))).toBe(true)
    tokenStorage.clear()
    await waitFor(()=>expect(screen.queryByText('Отчёт.pdf')).not.toBeInTheDocument())
  })
})

describe('Private read transport',()=>{
  it('prepares exact grant-bound preview only, rechecks revoked grant and removes image after renewal failure',async()=>{
    const {openViewerSession}=await import('../files/viewerSession')
    const sessionId='00000000-0000-4000-8000-000000000001'
    const scope=`/private-shares/${grantId}/files/13`
    const alias=`/uploads/session/hc-private-v1-${grantId}.13.${sessionId}`
    let invalidated=false;const requests:InternalAxiosRequestConfig[]=[]
    tokenStorage.set({accessToken:'recipient',refreshToken:'refresh'})
    vi.useFakeTimers()
    try{
      apiClient.defaults.adapter=async config=>{requests.push(config);if(config.url===scope+'/prepare')return reply(config,{sessionId,name:'photo.png',size:42,mimeType:'image/png',previewKind:'native',contentPath:`${alias}/complete`,expiresInSeconds:900});if(config.url===`${alias}/renew`)throw Error('Revoked');return reply(config,{})}
      const session=await openViewerSession(13,undefined,()=>{invalidated=true},grantId)
      expect(session.contentUrl).toContain(`${alias}/complete`)
      expect(JSON.parse(requests[0].data)).toEqual({purpose:'preview'})
      await vi.advanceTimersByTimeAsync(30_001)
      expect(invalidated).toBe(true)
      expect(requests[1].url).toBe(`${alias}/renew`)
      expect(requests[2].headers.Authorization).toBe('Bearer recipient')
      expect(requests[0].url).toBe(scope+'/prepare');expect(requests[1].url).toBe(alias+'/renew');expect(requests[2].url).toContain(alias+'/session')
    }finally{vi.useRealTimers()}
  })
  it('native download rejects an unexpected path and stale owner, then delegates only valid same-origin attachment',async()=>{
    const {downloadPrivate}=await import('./api')
    const path=`/uploads/session/hc-private-v1-${grantId}.13.00000000-0000-4000-8000-000000000001/complete`
    const click=vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>undefined)
    let resultPath='/native-downloads/13';let interrupted=false
    apiClient.defaults.adapter=async config=>{if(interrupted)tokenStorage.clear();return reply(config,{sessionId:'00000000-0000-4000-8000-000000000001',contentPath:resultPath})}
    await expect(downloadPrivate(child,new AbortController().signal)).rejects.toThrow('Invalid download path');expect(click).not.toHaveBeenCalled()
    for(const bad of [path.replace(".13.",".14."),path.replace(grantId,"00000000-0000-4000-8000-000000000002"),path+"/",path+"?x=1",`/private-shares/${grantId}/files/13/00000000-0000-4000-8000-000000000001/content`]){resultPath=bad;await expect(downloadPrivate(child,new AbortController().signal)).rejects.toThrow("Invalid download path");expect(click).not.toHaveBeenCalled()}
    resultPath=path;interrupted=true
    await expect(downloadPrivate(child,new AbortController().signal)).rejects.toMatchObject({name:'AbortError'});expect(click).not.toHaveBeenCalled()
    interrupted=false;await downloadPrivate(child,new AbortController().signal);expect(click).toHaveBeenCalledTimes(1)
    expect((click.mock.instances[0] as unknown as HTMLAnchorElement).pathname).toBe('/api/v1'+path)
  })
  it('deep-link refresh loads an empty authorized folder with owner and scope; rejects stale owner response',async()=>{
    let resolve!:()=>void;const gate=new Promise<void>(done=>{resolve=done})
    apiClient.defaults.adapter=async config=>{await gate;return reply(config,{...page([]),currentFolder:base,parentFolderId:null})}
    render(<MemoryRouter initialEntries={[`/files/received/${grantId}/34`]}><Routes><Route path="/files/received/:grantId/:folderId" element={<ReceivedFilesPage/>}/></Routes></MemoryRouter>)
    tokenStorage.clear();resolve()
    await waitFor(()=>expect(screen.queryByText('Проект')).not.toBeInTheDocument())
    cleanup()
    apiClient.defaults.adapter=async config=>reply(config,{...page([]),currentFolder:base,parentFolderId:null})
    render(<MemoryRouter initialEntries={[`/files/received/${grantId}/34`]}><Routes><Route path="/files/received/:grantId/:folderId" element={<ReceivedFilesPage/>}/></Routes></MemoryRouter>)
    await screen.findByRole('heading',{name:'Проект'})
    expect(screen.getByText('В папке нет доступных файлов.')).toBeVisible()
  })
})

describe('Private literal text viewer',()=>{
  it('renders literal private text through scoped session, never requests owner endpoints',async()=>{
    const {PreviewModal}=await import('../files/PreviewModal')
    const sid='00000000-0000-4000-8000-000000000001',scope=`/private-shares/${grantId}/files/13`
    const payload='<b>literal private text</b>'
    const requests:string[]=[]
    apiClient.defaults.adapter=async config=>{requests.push(config.url!);return reply(config,{sessionId:sid,name:'text.txt',size:payload.length,mimeType:'text/plain',contentPath:`/uploads/session/hc-private-v1-${grantId}.13.${sid}/complete`,expiresInSeconds:900,previewKind:'text',truncated:false})}
    vi.stubGlobal('fetch',vi.fn(async()=>new Response(payload,{headers:{'Content-Type':'text/plain; charset=utf-8'}})))
    try{
      render(<PreviewModal file={{id:13,name:'text.txt',size:payload.length,mimeType:'text/plain'}} privateGrantId={grantId} privateDownload={vi.fn()} onClose={vi.fn()}/>)
      await screen.findByText(payload)
      expect(document.querySelector('.preview-text b')).toBeNull()
      expect(requests).toEqual([scope+'/prepare'])
      expect(fetch).toHaveBeenCalledWith(expect.stringContaining(`/uploads/session/hc-private-v1-${grantId}.13.${sid}/complete`),expect.objectContaining({credentials:'same-origin'}))
    }finally{vi.unstubAllGlobals()}
  })
})

it('matches server preview hint allowlist and rejects active content or oversized Office',async()=>{
  const {isPrivatePreview}=await import('./api')
  expect(isPrivatePreview({...child,mimeType:'text/html',name:'page.html'})).toBe(false)
  expect(isPrivatePreview({...child,mimeType:'image/svg+xml',name:'image.svg'})).toBe(false)
  expect(isPrivatePreview({...child,mimeType:'application/json',name:'data.json'})).toBe(true)
  expect(isPrivatePreview({...child,mimeType:'application/octet-stream',name:'doc.docx',size:'5242880'})).toBe(true)
  expect(isPrivatePreview({...child,name:'doc.docx',size:'5242881'})).toBe(false)
  expect(isPrivatePreview({...child,canPreview:false})).toBe(false)
})
it('accepts Office derivative PDF session with extended prepare deadline and rejects wrong renderer metadata',async()=>{
  const {openViewerSession}=await import('../files/viewerSession')
  const sid='00000000-0000-4000-8000-000000000001'
  let mimeType='application/pdf';const calls:InternalAxiosRequestConfig[]=[]
  apiClient.defaults.adapter=async config=>{calls.push(config);return reply(config,{sessionId:sid,name:'doc.docx',size:1024,mimeType,contentPath:`/uploads/session/hc-private-v1-${grantId}.13.${sid}/complete`,expiresInSeconds:900,previewKind:'office',truncated:false})}
  const viewer=await openViewerSession(13,undefined,undefined,grantId)
  expect(viewer.previewKind).toBe('office');expect(viewer.mimeType).toBe('application/pdf');expect(calls[0].timeout).toBe(58_000)
  await viewer.close();mimeType='text/html'
  await expect(openViewerSession(13,undefined,undefined,grantId)).rejects.toThrow('Invalid viewer metadata')
})

describe('Private sharing bounded page truth',()=>{
  it.each([false,true])('does not claim the received list is empty before the bounded scan is exhausted (folder=%s)',async(folder)=>{
    const cursor=folder?'13':grantId
    apiClient.defaults.adapter=async config=>reply(config,{items:config.params.cursor?[folder?child:base]:[],nextCursor:config.params.cursor?null:cursor,...(folder?{currentFolder:base,parentFolderId:null}:{})})
    const route=folder?`/files/received/${grantId}/34`:'/files/received'
    render(<MemoryRouter initialEntries={[route]}><Routes><Route path="/files/received" element={<ReceivedFilesPage/>}/><Route path="/files/received/:grantId/:folderId" element={<ReceivedFilesPage/>}/></Routes></MemoryRouter>)
    const more=await screen.findByRole('button',{name:'Показать ещё'})
    expect(screen.queryByText(folder?'В папке нет доступных файлов.':'Вам пока не предоставлен личный доступ.')).not.toBeInTheDocument()
    expect(screen.getByText('На этой странице нет доступных объектов.')).toBeVisible()
    await userEvent.click(more)
    if(folder)await screen.findByText('Отчёт.pdf');else await screen.findByRole('button',{name:'Открыть папку: Проект'})
    expect(screen.queryByRole('button',{name:'Показать ещё'})).not.toBeInTheDocument()
  })
  it('does not claim no personal grants when a revoked page has a next cursor',async()=>{
    apiClient.defaults.adapter=async config=>config.url==='/private-shares/outgoing'?reply(config,{items:config.params.cursor?[outgoing]:[{...outgoing,revokedAt:base.createdAt}],nextCursor:config.params.cursor?null:grantId}):reply(config,[])
    render(<ShareDialog target={{fileId:12,name:'Проект',isFolder:true,folderId:34}} onClose={vi.fn()}/>)
    await userEvent.click(screen.getByRole('tab',{name:'Личный доступ'}))
    const more=await screen.findByRole('button',{name:'Показать ещё'})
    expect(screen.queryByText('Личный доступ пока никому не предоставлен.')).not.toBeInTheDocument()
    expect(screen.getByText('На этой странице нет активных доступов.')).toBeVisible()
    await userEvent.click(more);await screen.findByText('person@example.test')
    expect(screen.queryByRole('button',{name:'Показать ещё'})).not.toBeInTheDocument()
  })
})
