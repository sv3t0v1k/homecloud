import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosHeaders, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import App from '../App'
import { SessionProvider } from '../auth/SessionContext'
import { tokenStorage } from '../auth/tokenStorage'
import { apiClient, sessionClient } from '../api/client'

const now='2026-01-01T00:00:00.000Z'
const grantId='c0d0e0f0-1234-4abc-8def-123456789abc'
const folder={id:grantId,ownerName:'Владелец',fileId:12,folderId:34,name:'Проект',isFolder:true,mimeType:null,size:'0',createdAt:now,updatedAt:now,revokedAt:null,canPreview:false}
const owner={id:1,email:'owner@example.com',name:'Owner',role:'USER',isActive:true,isEmailVerified:true,avatar:null,storageQuota:'1000',storageUsed:'0',createdAt:now,updatedAt:now}
let received: unknown[]=[]
let libraries: unknown[]=[]
let libraryCalls=0
let receivedCalls=0

function response(config:InternalAxiosRequestConfig,data:unknown):AxiosResponse {
  return {config,status:200,statusText:'OK',headers:new AxiosHeaders(),data:{success:true,data}}
}
const previousApi=apiClient.defaults.adapter
const previousSession=sessionClient.defaults.adapter
beforeEach(()=>{
  received=[];libraries=[];libraryCalls=receivedCalls=0
  tokenStorage.set({accessToken:'stale',refreshToken:'refresh'})
  sessionClient.defaults.adapter=async config=>response(config,{accessToken:'access',refreshToken:'rotated'})
  apiClient.defaults.adapter=async config=>{
    if(config.url==='/external-libraries'){libraryCalls++;return response(config,libraries)}
    if(config.url==='/private-shares/incoming'){receivedCalls++;return response(config,{items:received,nextCursor:null})}
    if(config.url===`/private-shares/${grantId}/children`)return response(config,{items:[],nextCursor:null,currentFolder:folder,parentFolderId:null})
    if(config.url==='/files'||config.url==='/files/folders'||config.url==='/uploads/sessions')return response(config,[])
    return response(config,owner)
  }
})
afterEach(()=>{cleanup();tokenStorage.clear();apiClient.defaults.adapter=previousApi;sessionClient.defaults.adapter=previousSession})
function start(){return render(<MemoryRouter initialEntries={['/files/home']}><SessionProvider><App/></SessionProvider></MemoryRouter>)}
async function enter(label:string){
  const u=userEvent.setup()
  await u.click(await screen.findByRole('link',{name:new RegExp(label)}))
  return {u, panel:document.querySelector<HTMLElement>('[data-workspace-panel]')!}
}

describe('workspace section chrome',()=>{
  it('does not repeat the owned-root title as a breadcrumb',async()=>{
    start()
    const {panel}=await enter('Мои файлы')
    expect(await within(panel).findByRole('heading',{name:'Мои файлы'})).toBeVisible()
    expect(within(panel).queryByRole('navigation',{name:'Путь к папке'})).toBeNull()
    expect(within(panel).getByText('Личное хранилище')).toBeVisible()
    expect(await within(panel).findByRole('heading',{name:'В этой папке пока пусто'})).toBeVisible()
    expect(within(panel).getByRole('button',{name:'Добавить'})).toBeVisible()
  })
  it('uses the same filter and complete empty state in the received root without write controls',async()=>{
    start()
    const {panel,u}=await enter('Доступно мне')
    expect(await within(panel).findByRole('heading',{name:'Доступно мне'})).toBeVisible()
    expect(within(panel).queryByRole('navigation',{name:'Путь к доступным файлам'})).toBeNull()
    expect(within(panel).getByRole('searchbox',{name:'Фильтр по имени'})).toHaveClass('directory-filter-input')
    expect(await within(panel).findByRole('heading',{name:'Вам пока не предоставлен личный доступ.'})).toBeVisible()
    expect(within(panel).queryByRole('button',{name:'Добавить'})).toBeNull()
    expect(screen.queryByRole('button',{name:'Открыть корзину'})).toBeNull()
    const requests=receivedCalls
    await u.click(within(panel).getByRole('button',{name:'Обновить список'}))
    await waitFor(()=>expect(receivedCalls).toBeGreaterThan(requests))
  })
  it('keeps the correct ancestor breadcrumb in a received folder',async()=>{
    received=[folder]
    start()
    const {panel,u}=await enter('Доступно мне')
    await u.click(await within(panel).findByRole('button',{name:'Открыть папку: Проект'}))
    const path=await screen.findByRole('navigation',{name:'Путь к доступным файлам'})
    expect(within(path).getByRole('link',{name:'Доступно мне'})).toBeVisible()
    expect(within(path).queryByRole('link',{name:'Мои файлы'})).toBeNull()
    expect(await screen.findByRole('heading',{name:'Проект'})).toBeVisible()
    expect(screen.queryByRole('button',{name:'Добавить'})).toBeNull()
  })
  it('filters only the displayed authorized libraries and refreshes the same source list',async()=>{
    libraries=[{id:'one',name:'Внешняя библиотека с длинным именем',available:true},{id:'two',name:'Архив',available:false}]
    start()
    const {u,panel}=await enter('Библиотеки')
    expect(await within(panel).findByRole('heading',{name:'Библиотеки'})).toBeVisible()
    expect(await within(panel).findByRole('link',{name:'Внешняя библиотека с длинным именем'})).toBeVisible()
    expect(within(panel).queryByRole('link',{name:'Архив'})).toBeNull()
    const filter=within(panel).getByRole('searchbox',{name:'Фильтр по имени'})
    await u.type(filter,'Архив')
    expect(within(panel).queryByRole('link',{name:'Внешняя библиотека с длинным именем'})).toBeNull()
    expect(within(panel).getByText('Диск недоступен')).toBeVisible()
    await u.click(within(panel).getByRole('button',{name:'Очистить фильтр'}))
    expect(within(panel).getByRole('link',{name:'Внешняя библиотека с длинным именем'})).toBeVisible()
    const requests=libraryCalls
    await u.click(within(panel).getByRole('button',{name:'Обновить список'}))
    await waitFor(()=>expect(libraryCalls).toBeGreaterThan(requests))
    expect(within(panel).queryByRole('button',{name:'Добавить'})).toBeNull()
  })
})
