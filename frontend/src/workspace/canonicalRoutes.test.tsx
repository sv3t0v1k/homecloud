import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosHeaders, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, useLocation, useNavigate, type To } from 'react-router-dom'
import App from '../App'
import { apiClient, sessionClient } from '../api/client'
import { SessionProvider } from '../auth/SessionContext'
import { publishSessionExpired } from '../auth/sessionEvents'
import { tokenStorage } from '../auth/tokenStorage'

const originalApi = apiClient.defaults.adapter
const originalSession = sessionClient.defaults.adapter
const stamp = '2026-12-30T00:00:00Z'
const own = { id: 11, name: 'Root report.txt', mimeType:'text/plain', size:'10', isDeleted:false, isStarred:false, parentId:null, updatedAt:stamp, createdAt:stamp }
const folder = { id: 7, name: 'Nested documents', parentId:null, shareFileId:1007, isDeleted:false, updatedAt:stamp, createdAt:stamp }
const favorite = { key:'f-11', source:'owner', kind:'file', fileId:11, parentId:null, name:own.name, size:'10', mimeType:'text/plain', updatedAt:stamp }
let requests: string[] = []
let allowedLibrary = false
let trashed = false

function ok(config: InternalAxiosRequestConfig, data: unknown): AxiosResponse {
  return { config, status: 200, statusText:'OK', headers: new AxiosHeaders(), data: { success:true, data } }
}
function Probe() {
  const location = useLocation(), navigate = useNavigate()
  return <><output data-testid="route">{location.pathname}{location.search}{location.hash}</output>
    <button onClick={()=>navigate(-1)}>Назад в истории</button>
    <button onClick={()=>navigate(1)}>Вперёд в истории</button></>
}
function renderRoutes(entry: string | (To & { state?: unknown })) {
  return render(<MemoryRouter initialEntries={[entry]}><SessionProvider><Probe/><App/></SessionProvider></MemoryRouter>)
}

function asAuthenticated() { tokenStorage.set({ accessToken:'stale', refreshToken:'refresh' }) }
async function login() {
  const user = userEvent.setup()
  await user.type(await screen.findByLabelText('Электронная почта'), 'owner@example.test')
  await user.type(screen.getByLabelText('Пароль'), 'test-password')
  await user.click(screen.getByRole('button',{name:'Войти'}))
}
async function assertHub() {
  expect(await screen.findByRole('region',{name:'Хранилище'})).toBeVisible()
  expect(document.querySelector('[data-workspace-tile="mine"]')).toBeInTheDocument()
  expect(document.querySelector('.workspace-glass-panel, .files-page, .external-library-shelf')).not.toBeInTheDocument()
  expect(requests).not.toContain('/files')
  expect(requests).not.toContain('/files/folders')
}
async function assertPersonal() {
  expect(await screen.findByRole('heading', {name:'Мои файлы'})).toBeVisible()
  expect(document.querySelector('[data-workspace-panel="mine"] .files-page')).toBeInTheDocument()
  expect(document.querySelector('.workspace-glass-grid, .private-received-shelf, .external-library-shelf')).not.toBeInTheDocument()
}
beforeEach(() => {
  localStorage.clear(); tokenStorage.clear(); requests=[]; allowedLibrary=false; trashed=false
  sessionClient.defaults.adapter=async config=>ok(config,{accessToken:'new',refreshToken:'refresh-new'})
  apiClient.defaults.adapter=async config=>{
    requests.push(config.url??'')
    if(config.url==='/auth/login')return ok(config,{accessToken:'new',refreshToken:'refresh-new'})
    if(config.url==='/users/me')return ok(config,{id:1,name:'Owner',email:'owner@example.test',isActive:true,isEmailVerified:true,avatar:null,storageQuota:'10000',storageUsed:'0',createdAt:stamp,updatedAt:stamp})
    if(config.url==='/private-shares/incoming')return ok(config,{items:[],nextCursor:null})
    if(config.url==='/external-libraries')return ok(config,allowedLibrary?[{id:'library',name:'Archive',available:true}]:[])
    if(config.url==='/files/folders/7')return ok(config,folder)
    if(config.url==='/files/folders')return ok(config,config.params?.parentId?[]:[folder])
    if(config.url==='/files')return ok(config,config.params?.parentId||trashed?[]:[own])
    if(config.url==='/files/search')return ok(config,{files:[own],folders:[],offset:0,limit:20,hasMore:false})
    if(config.url==='/favorites')return ok(config,[favorite])
    if(config.url==='/favorites/f-11')return ok(config,favorite)
    if(config.url==='/activity/recent')return ok(config,{items:[{...own,fileId:11,id:'1',occurredAt:stamp}],hasMore:false})
    if(config.url==='/files/trash')return ok(config,{files:trashed?[{...own,isDeleted:true,deletedAt:stamp,trashGeneration:'generation',originalParentPath:[]}]:[],folders:[],snapshotToken:'snapshot'})
    if(config.url==='/files/11/restore'){trashed=false;return ok(config,{message:'restored',name:own.name,parentId:null,parentPath:[]})}
    if(config.url==='/uploads/sessions')return ok(config,[])
    if(config.url==='/updates/access')return ok(config,{admin:false})
    return ok(config,[])
  }
  vi.spyOn(window,'scrollTo').mockImplementation(()=>undefined)
  if(!HTMLElement.prototype.scrollIntoView) Object.defineProperty(HTMLElement.prototype,'scrollIntoView',{configurable:true,value:()=>undefined})
})
afterEach(()=>{
  cleanup(); tokenStorage.clear(); localStorage.clear(); apiClient.defaults.adapter=originalApi; sessionClient.defaults.adapter=originalSession; vi.restoreAllMocks()
})

describe('canonical authenticated workspace',()=>{
  it.each(['/files','/files/','/files/home'])('renders only the adaptive hub on cold authenticated entry %s',async path=>{
    asAuthenticated(); allowedLibrary=true
    renderRoutes(path)
    await assertHub()
    expect(await screen.findByRole('link',{name:/Библиотеки/})).toBeInTheDocument()
    expect(screen.getByTestId('route')).toHaveTextContent(/^\/files\/home$/)
  })

  it('keeps the hub alias query/hash through anonymous login, without loading the legacy directories',async()=>{
    renderRoutes('/files?holiday=off#workspace')
    await login(); await assertHub()
    expect(screen.getByTestId('route')).toHaveTextContent(/^\/files\/home\?holiday=off#workspace$/)
  })
  it('preserves the query and hash of an authenticated old bookmark',async()=>{
    asAuthenticated()
    renderRoutes('/files?holiday=off#workspace')
    await assertHub()
    expect(screen.getByTestId('route')).toHaveTextContent(/^\/files\/home\?holiday=off#workspace$/)
  })
  it('returns to the hub on expired session and reauthentication',async()=>{
    asAuthenticated()
    renderRoutes('/files')
    await assertHub()
    act(()=>publishSessionExpired())
    await screen.findByRole('heading',{name:'Войти'})
    await login(); await assertHub()
  })
  it('opens direct folders inside the unified panel and keeps it when going up or through history',async()=>{
    asAuthenticated()
    renderRoutes('/files/folders/7')
    expect(await screen.findByRole('heading',{name:folder.name})).toBeVisible()
    expect(document.querySelector('[data-workspace-panel="mine"] .files-page')).toBeInTheDocument()
    const user=userEvent.setup()
    await user.click(screen.getByRole('link',{name:'Мои файлы'}))
    await assertPersonal()
    expect(screen.getByTestId('route')).toHaveTextContent(/^\/files\/personal$/)
    await user.click(screen.getByRole('button',{name:'Назад в истории'}))
    expect(await screen.findByRole('heading',{name:folder.name})).toBeVisible()
    expect(document.querySelector('[data-workspace-panel="mine"]')).toBeInTheDocument()
    await user.click(screen.getByRole('button',{name:'Вперёд в истории'}))
    await assertPersonal()
  })
  it('opens the personal root directly after refresh, with matching panel chrome',async()=>{
    asAuthenticated(); renderRoutes('/files/personal')
    await assertPersonal()
    expect(await screen.findByText(own.name)).toBeVisible()
  })
  it('preserves an explicitly located object in a legacy history entry',async()=>{
    asAuthenticated()
    renderRoutes({pathname:'/files',state:{target:{kind:'file',id:11}}})
    await assertPersonal()
    await waitFor(()=>expect(document.querySelector('[data-object-key="file:11"]')).toHaveClass('is-located'))
    expect(screen.getByTestId('route')).toHaveTextContent(/^\/files\/personal$/)
  })
  it('restores a root file from trash to the personal panel and locates it', async()=>{
    asAuthenticated(); trashed=true; renderRoutes('/files/home')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button',{name:'Открыть корзину'}))
    await user.click(await screen.findByRole('button',{name:`Восстановить ${own.name}`}))
    await user.click(await screen.findByRole('button',{name:'Перейти к файлу'}))
    await assertPersonal()
    await waitFor(()=>expect(document.querySelector('[data-object-key="file:11"]')).toHaveClass('is-located'))
    expect(screen.getByTestId('route')).toHaveTextContent(/^\/files\/personal$/)
    expect(screen.queryByRole('dialog',{name:'Корзина'})).not.toBeInTheDocument()
  })
  it('does not interpret malformed legacy targets as personal navigation',async()=>{
    asAuthenticated()
    renderRoutes({pathname:'/files',state:{target:{kind:'file',id:-1}}})
    await assertHub()
    expect(screen.getByTestId('route')).toHaveTextContent(/^\/files\/home$/)
  })
  it.each(['/files/favorites','/files/activity','/files/search?q=report'])('locates a root file from %s in personal panel with selection preserved',async path=>{
    asAuthenticated(); renderRoutes(path)
    const user=userEvent.setup()
    await user.click(await screen.findByRole('button',{name:`Действия: ${own.name}`}))
    await user.click(screen.getByRole('menuitem',{name:'Показать в папке'}))
    await assertPersonal()
    await waitFor(()=>expect(document.querySelector('[data-object-key="file:11"]')).toHaveClass('is-located'))
    expect(screen.getByTestId('route')).toHaveTextContent(/^\/files\/personal$/)
    if(path.includes('/search')) {
      await user.click(screen.getByRole('link',{name:'Вернуться к результатам поиска'}))
      expect(await screen.findByRole('heading',{name:'Результаты для «report»'})).toBeVisible()
    }
  })
})
