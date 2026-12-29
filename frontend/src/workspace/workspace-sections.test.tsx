import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosHeaders, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import App from '../App'
import { SessionProvider } from '../auth/SessionContext'
import { tokenStorage } from '../auth/tokenStorage'
import { rememberNfsAppendTarget } from '../external-libraries/nfsAppendRecoveryTargets'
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
afterEach(()=>{cleanup();localStorage.clear();tokenStorage.clear();apiClient.defaults.adapter=previousApi;sessionClient.defaults.adapter=previousSession})
function start(route='/files/home'){return render(<MemoryRouter initialEntries={[{pathname:route,state:{workspaceHub:true}}]}><SessionProvider><App/></SessionProvider></MemoryRouter>)}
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
    start('/files/received')
    const u=userEvent.setup(),panel=(await screen.findByRole('heading',{name:'Доступно мне'})).closest<HTMLElement>('[data-workspace-panel]')!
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

describe('authorized hub tiles',()=>{
  const names=()=>[...document.querySelectorAll('[data-workspace-tile]')].map(e=>e.getAttribute('data-workspace-tile'))
  const waitChecked=async()=>{await waitFor(()=>expect(receivedCalls).toBeGreaterThan(0));await waitFor(()=>expect(libraryCalls).toBeGreaterThan(0));await waitFor(()=>expect(screen.queryByText('Проверяем доступ…')).toBeNull())}
  it('only shows personal storage after both authoritative lists are empty',async()=>{
    start();await screen.findByRole('link',{name:/Мои файлы/});await waitChecked()
    expect(names()).toEqual(['mine'])
  })
  it('keeps recovery reachable without an empty library tile',async()=>{
    rememberNfsAppendTarget('1','/external-libraries/c0d0e0f0-1234-4abc-8def-123456789abc/folders/'+'a'.repeat(64)+'/nfs-append')
    start();await screen.findByRole('link',{name:/Мои файлы/});await waitChecked()
    expect(names()).toEqual(['mine'])
    await userEvent.setup().click(screen.getByRole('link',{name:'Проверить операции библиотек'}))
    expect(await screen.findByRole('button',{name:'Проверить загрузки NFS'})).toBeVisible()
  })
  it('never exposes a recovery link for another account',async()=>{
    rememberNfsAppendTarget('2','/external-libraries/c0d0e0f0-1234-4abc-8def-123456789abc/folders/'+'a'.repeat(64)+'/nfs-append')
    start();await screen.findByRole('link',{name:/Мои файлы/});await waitChecked()
    expect(screen.queryByRole('link',{name:'Проверить операции библиотек'})).toBeNull()
  })
  it('keeps an authorized offline library visible',async()=>{
    libraries=[{id:'one',name:'Архив',available:false}]
    start();await screen.findByRole('link',{name:/Библиотеки/});await waitChecked()
    expect(names()).toEqual(['mine','libraries'])
  })
  it('shows received only if a grant is actually available',async()=>{
    received=[folder]
    start();await screen.findByRole('link',{name:/Доступно мне/});await waitChecked()
    expect(names()).toEqual(['mine','received'])
  })
  it('shows all three when both sections are available',async()=>{
    received=[folder];libraries=[{id:'one',name:'Архив',available:true}]
    start();await screen.findByRole('link',{name:/Библиотеки/});await waitChecked()
    expect(names()).toEqual(['mine','received','libraries'])
  })
  it('does not interpret failed list access as empty',async()=>{
    const orig=apiClient.defaults.adapter as (config:InternalAxiosRequestConfig)=>Promise<AxiosResponse>
    apiClient.defaults.adapter=async config=>{if(config.url==='/external-libraries'){libraryCalls++;throw new Error('offline')}return orig(config)}
    start();await screen.findByRole('link',{name:/Библиотеки/});await waitChecked()
    expect(names()).toEqual(['mine','libraries'])
  })
  it('follows an empty incoming page with an authorized continuation',async()=>{
    const orig=apiClient.defaults.adapter as (config:InternalAxiosRequestConfig)=>Promise<AxiosResponse>
    apiClient.defaults.adapter=async config=>{
      if(config.url==='/private-shares/incoming'){receivedCalls++;return response(config,config.params?.cursor?{items:[folder],nextCursor:null}:{items:[],nextCursor:grantId})}
      return orig(config)
    }
    start();await screen.findByRole('link',{name:/Доступно мне/});await waitChecked()
    expect(names()).toEqual(['mine','received']);expect(receivedCalls).toBe(2)
  })
  it('coalesces a focus refresh arriving while a previous check is in flight',async()=>{
    start();await screen.findByRole('link',{name:/Мои файлы/});await waitChecked()
    const orig=apiClient.defaults.adapter as (config:InternalAxiosRequestConfig)=>Promise<AxiosResponse>
    let release:(()=>void)|undefined
    apiClient.defaults.adapter=async config=>{
      if(config.url==='/private-shares/incoming'&&!release){
        await new Promise<void>(resolve=>{release=resolve})
        return response(config,{items:[],nextCursor:null})
      }
      return orig(config)
    }
    fireEvent.focus(window)
    await waitFor(()=>expect(release).toBeDefined())
    received=[folder];fireEvent.focus(window);await act(async()=>release!())
    expect(await screen.findByRole('link',{name:/Доступно мне/})).toBeVisible()
  })
  it('refreshes availability on focus and moves focus safely if access is revoked',async()=>{
    start();await screen.findByRole('link',{name:/Мои файлы/});await waitChecked()
    expect(names()).toEqual(['mine'])
    received=[folder];fireEvent.focus(window)
    const receivedTile=await screen.findByRole('link',{name:/Доступно мне/})
    act(()=>receivedTile.focus())
    received=[];fireEvent.focus(window)
    await waitFor(()=>expect(names()).toEqual(['mine']))
    expect(screen.getByRole('link',{name:/Мои файлы/})).toHaveFocus()
  })
})
