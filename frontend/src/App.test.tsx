import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'

import App from './App'
import { apiClient, sessionClient } from './api/client'
import { SessionProvider } from './auth/SessionContext'
import { publishSessionExpired } from './auth/sessionEvents'
import { tokenStorage } from './auth/tokenStorage'

describe('authentication UX', () => {
  it('opens each workspace hub tile without merging sections or showing duplicate shelves', async () => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'refresh' })
    sessionClient.defaults.adapter = async config => response(config, { success: true, data: { accessToken: 'access', refreshToken: 'rotated' } })
    apiClient.defaults.adapter = async config => config.url === '/private-shares/incoming' ? response(config,{success:true,data:{items:[{id:'c0d0e0f0-1234-4abc-8def-123456789abc',fileId:7,folderId:null,name:'Sample.txt',isFolder:false,ownerName:'Владелец',revokedAt:null,canPreview:false,size:'10',mimeType:'text/plain',createdAt:'2026-12-28T00:00:00Z',updatedAt:'2026-12-28T00:00:00Z'}],nextCursor:null}}) : config.url === '/external-libraries' ? response(config,{success:true,data:[{id:'dev-library',name:'Архив',available:true}]}) : config.url === '/uploads/sessions' || isDirectoryRequest(config.url) ? emptyDirectoryResponse(config) : userResponse(config)
    renderApp('/files/home')
    const user = userEvent.setup()
    expect(await screen.findByRole('region', { name: 'Хранилище' })).toBeVisible()
    expect(screen.queryByText('Выберите раздел')).not.toBeInTheDocument()
    expect(document.querySelector('.workspace-atmosphere')).toHaveAttribute('data-active', 'true')
    expect(document.querySelector('.workspace-atmosphere')).toHaveAttribute('aria-hidden', 'true')
    expect(document.querySelector('.workspace')).toHaveClass('workspace--hub')
    for (const [label, section] of [['Мои файлы','mine'],['Доступно мне','received'],['Библиотеки','libraries']]) {
      await user.click(await screen.findByRole('link', {name:new RegExp(label)}))
      expect(document.querySelector(`[data-workspace-panel="${section}"]`)).toBeInTheDocument()
      expect(document.querySelector('.workspace-glass-grid')).not.toBeInTheDocument()
      expect(document.querySelector('.workspace-atmosphere')).toHaveAttribute('data-active', 'false')
      expect(document.querySelector('.workspace')).not.toHaveClass('workspace--hub')
      if(section==='mine')expect(document.querySelector('.external-library-shelf')).not.toBeInTheDocument()
      if(section==='libraries')expect(await screen.findByRole('link', {name:'Архив'})).toBeVisible()
      await user.click(screen.getByRole('link', {name:'Хранилище'}))
      expect(await screen.findByRole('region', {name:'Хранилище'})).toBeVisible()
      expect(document.querySelector('.workspace-atmosphere')).toHaveAttribute('data-active', 'true')
    }
  })

  it.each([
    ['/files/personal', 'Просмотреть sample.txt', 'Просмотр: sample.txt'],
    ['/files/received', 'Предпросмотр: sample.txt', 'Просмотр: sample.txt'],
    ['/files/libraries/library', 'Просмотреть sample.txt', 'sample.txt'],
  ])('opens a viewport-level preview outside the glass panel: %s', async (route, action, title) => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'refresh' })
    sessionClient.defaults.adapter = async config => response(config, { success: true, data: { accessToken: 'access', refreshToken: 'rotated' } })
    const stamp = '2026-12-28T00:00:00Z'
    const own = { id: 7, name: 'sample.txt', mimeType:'text/plain', size:'10', isDeleted:false, isStarred:false, parentId:null, updatedAt:stamp }
    const grant = { ...own, id:'c0d0e0f0-1234-4abc-8def-123456789abc', fileId:7, folderId:null, ownerName:'Владелец', isFolder:false, createdAt:stamp, revokedAt:null, canPreview:true }
    apiClient.defaults.adapter = async config => {
      const wrap = (data:unknown) => response(config,{success:true,data})
      if(config.url==='/files')return wrap([own])
      if(config.url==='/private-shares/incoming')return wrap({items:[grant],nextCursor:null})
      if(config.url==='/external-libraries')return wrap([{id:'library',name:'Архив',available:true}])
      if(config.url==='/external-libraries/library/entries')return wrap({entries:[{id:'a'.repeat(64),name:'sample.txt',kind:'file',bytes:'10'}],nextOffset:null,canUpload:false,canPublish:false})
      if(config.url==='/previews/7')return wrap({type:'text',content:'sample',mimeType:'text/plain'})
      if(config.url==='/favorites'||config.url==='/uploads/sessions'||isDirectoryRequest(config.url))return emptyDirectoryResponse(config)
      return userResponse(config)
    }
    renderApp(route)
    const user = userEvent.setup()
    const opener = await screen.findByRole('button',{name:action})
    await user.click(opener)
    const dialog = await screen.findByRole('dialog',{name:title})
    const overlay = dialog.closest('.dialog-overlay')
    expect(overlay?.parentElement).toBe(document.querySelector('.preview-layer'))
    expect(overlay?.closest('.workspace-glass-panel')).toBeNull()
    expect(overlay?.closest('.app-shell')).toBeInTheDocument()
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
    await user.keyboard('{Escape}')
    expect(dialog).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
    expect(document.querySelector('.workspace-glass-panel')).toBeInTheDocument()
  })

  it.each([['Избранное', 'Избранное', 'Сохраните нужное под рукой'], ['Недавние и история', 'Активность', 'Недавних просмотров пока нет']])('opens %s as a compact panel and preserves the workspace', async (launcher, title, empty) => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'refresh' })
    sessionClient.defaults.adapter = async config => response(config, { success: true, data: { accessToken: 'access', refreshToken: 'rotated' } })
    apiClient.defaults.adapter = async config => config.url?.startsWith('/activity/') ? response(config, { success: true, data: { items: [], hasMore: false } }) : config.url === '/favorites' || config.url === '/uploads/sessions' || isDirectoryRequest(config.url) ? emptyDirectoryResponse(config) : userResponse(config)
    renderApp('/files/personal')
    const user = userEvent.setup()
    const opener = await screen.findByRole('button', { name: launcher })
    const workspace = document.querySelector('.workspace > .files-page') ?? document.querySelector('.workspace')
    await user.click(opener)
    const dialog = screen.getByRole('dialog', { name: title })
    expect(opener).toHaveAttribute('aria-expanded', 'true')
    expect(await screen.findByText(empty)).toBeInTheDocument()
    expect(dialog).toHaveClass('collection-popover')
    expect(workspace?.isConnected).toBe(true)
    expect(document.querySelector<HTMLElement>('.app-frame')?.inert).toBe(true)
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
    await user.keyboard('{Escape}')
    expect(dialog).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
    expect(opener).toHaveAttribute('aria-expanded', 'false')
    expect(workspace?.isConnected).toBe(true)
    expect(document.querySelector<HTMLElement>('.app-frame')?.inert).toBe(false)
  })

  it('opens the transfer center from the workspace without remounting it or starting a transfer', async () => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'refresh' })
    sessionClient.defaults.adapter = async config => response(config, { success: true, data: { accessToken: 'access', refreshToken: 'rotated' } })
    apiClient.defaults.adapter = async config => config.url === '/uploads/sessions' || isDirectoryRequest(config.url) ? emptyDirectoryResponse(config) : userResponse(config)
    renderApp('/files/personal')
    const user = userEvent.setup()
    const opener = await screen.findByRole('button', { name: 'Передачи' })
    const workspace = document.querySelector('.workspace')
    await user.click(opener)
    const dialog = screen.getByRole('dialog', { name: 'Центр передач' })
    expect(opener).toHaveAttribute('aria-expanded', 'true')
    expect(dialog).toHaveTextContent('Нет текущих передач')
    expect(dialog).toHaveClass('collection-popover')
    expect(dialog).not.toHaveTextContent('Скачивания')
    expect(screen.queryByRole('button', { name: /Завершены/ })).not.toBeInTheDocument()
    expect(document.querySelector<HTMLElement>('.app-frame')?.inert).toBe(true)
    await user.keyboard('{Escape}')
    expect(dialog).not.toBeVisible()
    expect(screen.queryByRole('dialog', { name: 'Центр передач' })).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
    expect(opener).toHaveAttribute('aria-expanded', 'false')
    expect(workspace?.isConnected).toBe(true)
    expect(document.querySelector<HTMLElement>('.app-frame')?.inert).toBe(false)
  })

  it('keeps the single transfer launcher in the header on compact screens and after resize', async () => {
    const listeners = new Set<(event: { matches: boolean }) => void>()
    const media = { matches: true, addEventListener: (_: string, callback: (event: { matches: boolean }) => void) => listeners.add(callback), removeEventListener: (_: string, callback: (event: { matches: boolean }) => void) => listeners.delete(callback) }
    const original = window.matchMedia
    window.matchMedia = (query: string) => ({ ...media, matches: query === '(max-width: 900px)' && media.matches }) as unknown as MediaQueryList
    try {
      tokenStorage.set({ accessToken: 'stale', refreshToken: 'refresh' })
      sessionClient.defaults.adapter = async config => response(config, { success: true, data: { accessToken: 'access', refreshToken: 'rotated' } })
      apiClient.defaults.adapter = async config => config.url === '/uploads/sessions' || isDirectoryRequest(config.url) ? emptyDirectoryResponse(config) : userResponse(config)
      renderApp('/files/personal')
      const opener = await screen.findByRole('button', { name: 'Передачи' })
      expect(opener.closest('.topbar')).not.toBeNull()
      expect(opener.closest('.workspace-dock')).toBeNull()
      expect(screen.getAllByRole('button', { name: 'Передачи' })).toHaveLength(1)
      const user = userEvent.setup()
      await user.click(opener)
      expect(screen.getByRole('dialog', { name: 'Центр передач' })).toBeVisible()
      await act(async () => { media.matches = false; listeners.forEach(callback => callback({ matches: false })) })
      expect(screen.getByRole('button', { name: 'Передачи', hidden: true })).toBe(opener)
      await user.keyboard('{Escape}')
      expect(opener).toHaveFocus()
    } finally { window.matchMedia = original }
  })

  it('keeps the activity modal open while its object menu and preview are dismissed', async () => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'refresh' })
    sessionClient.defaults.adapter = async config => response(config, { success: true, data: { accessToken: 'access', refreshToken: 'rotated' } })
    const item = { id: '1', fileId: 7, name: 'Report.txt', size: '15', mimeType: 'text/plain', updatedAt: '2026-12-27T00:00:00Z', occurredAt: '2026-12-27T00:00:00Z' }
    apiClient.defaults.adapter = async config => config.url?.startsWith('/activity/') ? response(config, { success: true, data: { items: [item], hasMore: false } }) : config.url === '/favorites' || config.url === '/uploads/sessions' || isDirectoryRequest(config.url) ? emptyDirectoryResponse(config) : userResponse(config)
    renderApp('/files/personal')
    const user = userEvent.setup()
    const opener = await screen.findByRole('button', { name: 'Недавние и история' })
    await user.click(opener)
    const dialog = screen.getByRole('dialog', { name: 'Активность' })
    const menuButton = await screen.findByRole('button', { name: 'Действия: Report.txt' })
    await user.click(menuButton)
    expect(screen.getByRole('menuitem', { name: 'Просмотр' })).toHaveFocus()
    expect(screen.getByRole('menu').parentElement).toBe(dialog.querySelector('.collection-menu-layer'))
    expect(screen.getByRole('menu').closest('.collection-body')).toBeNull()
    await user.keyboard('{Escape}')
    expect(dialog).toBeInTheDocument()
    expect(menuButton).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Просмотреть Report.txt' }))
    const preview = await screen.findByRole('dialog', { name: 'Просмотр: Report.txt' })
    expect(preview).toContainElement(document.activeElement as HTMLElement)
    expect(preview.closest('.dialog-overlay')?.parentElement).toBe(document.querySelector('.preview-layer'))
    expect(dialog).not.toHaveAttribute('aria-modal')
    await user.keyboard('{Escape}')
    expect(dialog).toBeInTheDocument()
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
    await user.keyboard('{Escape}')
    expect(opener).toHaveFocus()
  })

  it('keeps favorite action and right-click menus inside the dialog but outside its scrollable body', async () => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'refresh' })
    sessionClient.defaults.adapter = async config => response(config, { success: true, data: { accessToken: 'access', refreshToken: 'rotated' } })
    const item = {key:'f-7',source:'owner',kind:'file',fileId:7,name:'Report.txt',size:'15',mimeType:'text/plain',updatedAt:'2026-12-27T00:00:00Z'}
    apiClient.defaults.adapter = async config => config.url === '/favorites' ? response(config,{success:true,data:[item]}) : config.url === '/uploads/sessions' || isDirectoryRequest(config.url) ? emptyDirectoryResponse(config) : userResponse(config)
    renderApp('/files/personal')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button',{name:'Избранное'}))
    const dialog=screen.getByRole('dialog',{name:'Избранное'})
    const trigger=await screen.findByRole('button',{name:'Действия: Report.txt'})
    await user.click(trigger)
    const layer=dialog.querySelector('.collection-menu-layer')
    expect(screen.getByRole('menu').parentElement).toBe(layer)
    expect(screen.getByRole('menuitem',{name:'Просмотр'})).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
    fireEvent.contextMenu(dialog.querySelector('.favorite-row')!,{clientX:500,clientY:100})
    expect(screen.getByRole('menu').parentElement).toBe(layer)
    expect(screen.getByRole('menu').closest('.collection-body')).toBeNull()
    await user.keyboard('{Escape}')
    expect(dialog).toBeInTheDocument()
  })

  it('hides the own trash launcher only within the received read-only workspace and restores it on return', async()=>{
    tokenStorage.set({accessToken:'stale',refreshToken:'refresh'})
    sessionClient.defaults.adapter=async config=>response(config,{success:true,data:{accessToken:'access',refreshToken:'rotated'}})
    const grantId='c0d0e0f0-1234-4abc-8def-123456789abc',stamp='2026-12-28T00:00:00Z'
    const row={id:grantId,ownerName:'Владелец',fileId:12,folderId:34,name:'Проект',isFolder:true,mimeType:null,size:'0',createdAt:stamp,updatedAt:stamp,revokedAt:null,canPreview:false}
    apiClient.defaults.adapter=async config=>config.url==='/private-shares/incoming'?response(config,{success:true,data:{items:[row],nextCursor:null}}):config.url===`/private-shares/${grantId}/children`?response(config,{success:true,data:{items:[],nextCursor:null,currentFolder:row,parentFolderId:null}}):isDirectoryRequest(config.url)?emptyDirectoryResponse(config):userResponse(config)
    renderApp('/files/home')
    const user=userEvent.setup()
    expect(await screen.findByRole('button',{name:'Открыть корзину'})).toBeVisible()
    await user.click(await screen.findByRole('link',{name:/Доступно мне/}))
    await screen.findByRole('button',{name:'Открыть папку: Проект'})
    expect(screen.queryByRole('button',{name:'Открыть корзину'})).not.toBeInTheDocument()
    expect(screen.getByRole('button',{name:'Передачи'})).toBeVisible()
    await user.click(screen.getByRole('button',{name:'Открыть папку: Проект'}))
    await screen.findByText('В папке нет доступных файлов.')
    expect(screen.queryByRole('button',{name:'Открыть корзину'})).not.toBeInTheDocument()
    await user.click(screen.getByRole('link',{name:'Хранилище'}))
    expect(await screen.findByRole('button',{name:'Открыть корзину'})).toBeVisible()
  })

  it('opens trash as a modal without a sidebar and restores focus on Escape', async () => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'refresh' })
    sessionClient.defaults.adapter = async (config) => response(config, { success: true, data: { accessToken: 'access', refreshToken: 'rotated' } })
    apiClient.defaults.adapter = async (config) => config.url === '/files/trash' ? response(config, { success: true, data: { files: [], folders: [] } }) : isDirectoryRequest(config.url) ? emptyDirectoryResponse(config) : userResponse(config)
    renderApp('/files/personal')
    const user = userEvent.setup()
    const opener = await screen.findByRole('button', { name: 'Открыть корзину' })
    expect(opener.querySelector('.trash-launcher-tooltip')).toHaveAttribute('aria-hidden', 'true')
    expect(opener.querySelector('svg')).toHaveAttribute('width', '25')
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
    act(() => opener.click())
    const dialog = screen.getByRole('dialog', { name: 'Корзина' })
    expect(await screen.findByText('Корзина пуста')).toBeInTheDocument()
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
    expect(document.querySelector<HTMLElement>('.app-frame')?.inert).toBe(true)
    await user.tab({ shift: true })
    expect(dialog).toContainElement(document.activeElement as HTMLElement)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
    expect(document.querySelector<HTMLElement>('.app-frame')?.inert).toBe(false)
  })

  it('waits for a verified empty trash, holds it for two seconds, then restores focus', async () => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'refresh' })
    sessionClient.defaults.adapter = async (config) => response(config, { success: true, data: { accessToken: 'access', refreshToken: 'rotated' } })
    let emptied = false
    let finishReload: (() => void) | undefined
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/empty-trash') {
        emptied = true
        return response(config, { success: true, data: {} })
      }
      if (config.url === '/files/trash') {
        if (emptied) await new Promise<void>(resolve => { finishReload = resolve })
        return response(config, { success: true, data: {
          files: emptied ? [] : [{ id: 4, name: 'old.txt', deletedAt: null, trashGeneration: 'generation', originalParentPath: [] }], folders: [], snapshotToken: 'snapshot',
        } })
      }
      return isDirectoryRequest(config.url) ? emptyDirectoryResponse(config) : userResponse(config)
    }
    renderApp('/files/personal')
    const user = userEvent.setup()
    const opener = await screen.findByRole('button', { name: 'Открыть корзину' })
    await user.click(opener)
    await user.click(await screen.findByRole('button', { name: 'Очистить корзину' }))
    vi.useFakeTimers()
    try {
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Удалить всё навсегда' })) })
      expect(finishReload).toBeTypeOf('function')
      await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
      expect(screen.getByRole('dialog', { name: 'Корзина' })).toBeInTheDocument()
      expect(screen.queryByText('Корзина пуста')).not.toBeInTheDocument()
      await act(async () => { finishReload!() })
      expect(screen.getByText('Корзина пуста')).toBeInTheDocument()
      await act(async () => { await vi.advanceTimersByTimeAsync(1999) })
      expect(screen.getByRole('dialog', { name: 'Корзина' })).toBeInTheDocument()
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      expect(screen.queryByRole('dialog', { name: 'Корзина' })).not.toBeInTheDocument()
      expect(opener).toHaveFocus()
    } finally { vi.useRealTimers() }
  })

  it.each(['failed', 'still-nonempty', 'refetch-failed'] as const)('does not close the trash on a %s deletion outcome', async (outcome) => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'refresh' })
    sessionClient.defaults.adapter = async (config) => response(config, { success: true, data: { accessToken: 'access', refreshToken: 'rotated' } })
    let emptied = false
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/empty-trash') {
        if (outcome === 'failed') throw responseError(config, 500, 'failed')
        emptied = true
        return response(config, { success: true, data: {} })
      }
      if (config.url === '/files/trash') {
        if (emptied && outcome === 'refetch-failed') throw responseError(config, 500, 'failed')
        return response(config, { success: true, data: { files: [{ id: emptied ? 5 : 4, name: emptied ? 'new.txt' : 'old.txt', deletedAt: null, trashGeneration: 'generation', originalParentPath: [] }], folders: [], snapshotToken: 'snapshot' } })
      }
      return isDirectoryRequest(config.url) ? emptyDirectoryResponse(config) : userResponse(config)
    }
    renderApp('/files/personal')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Открыть корзину' }))
    await user.click(await screen.findByRole('button', { name: 'Очистить корзину' }))
    vi.useFakeTimers()
    try {
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Удалить всё навсегда' })) })
      await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
      expect(screen.getByRole('dialog', { name: 'Корзина' })).toBeInTheDocument()
      expect(screen.getByText(outcome === 'still-nonempty' ? 'new.txt' : 'old.txt')).toBeInTheDocument()
    } finally { vi.useRealTimers() }
  })

  it('keeps trash open when a nested destructive confirmation is cancelled', async () => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'refresh' })
    sessionClient.defaults.adapter = async (config) => response(config, { success: true, data: { accessToken: 'access', refreshToken: 'rotated' } })
    apiClient.defaults.adapter = async (config) => config.url === '/files/trash' ? response(config, { success: true, data: { files: [{ id: 4, name: 'old.txt', deletedAt: null, trashGeneration: 'generation', originalParentPath: [] }], folders: [], snapshotToken: 'snapshot' } }) : isDirectoryRequest(config.url) ? emptyDirectoryResponse(config) : userResponse(config)
    renderApp('/files/personal')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Открыть корзину' }))
    const remove = await screen.findByRole('button', { name: 'Удалить old.txt навсегда' })
    await user.click(remove)
    expect(screen.getByRole('button', { name: 'Отмена' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog', { name: 'Корзина' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Удалить «old.txt» навсегда?' })).not.toBeInTheDocument()
    expect(remove).toHaveFocus()

    await user.click(remove)

    const nested = screen.getByRole('dialog', {
      name: 'Удалить «old.txt» навсегда?',
    })

    const surface = nested.querySelector('.dialog-surface')!

    // Starting inside and releasing outside is not
    // an intentional backdrop click.
    fireEvent.pointerDown(surface, { button: 0 })
    fireEvent.pointerUp(nested, { button: 0 })
    fireEvent.click(nested, { button: 0, detail: 1 })

    expect(nested).toBeInTheDocument()

    await user.click(nested)

    expect(nested).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', {
      name: 'Корзина',
    })).toBeInTheDocument()
    expect(remove).toHaveFocus()

    const trash = screen.getByRole('dialog', {
      name: 'Корзина',
    })

    await user.click(trash.closest('.dialog-overlay')!)

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens profile, quota and password fields from the visible account navigation', async () => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'refresh' })
    sessionClient.defaults.adapter = async (config) => response(config, { success: true, data: { accessToken: 'access', refreshToken: 'rotated' } })
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/storage-info') return response(config, { success: true, data: { storageUsed: '25', storageQuota: '1000', fileCount: 1, folderCount: 0 } })
      return isDirectoryRequest(config.url) ? emptyDirectoryResponse(config) : userResponse(config)
    }
    renderApp('/files/personal')
    const user = userEvent.setup()
    const account = await screen.findByRole('button', { name: 'Открыть аккаунт: Owner' })
    // Safari pointer clicks do not natively focus buttons.
    act(() => account.click())
    expect(screen.getByRole('dialog', { name: 'Настройки HomeCloud' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Хранилище' }))
    expect(await screen.findByText(/Использовано 25 Б/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Профиль' }))
    expect(screen.getByLabelText('Имя')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Безопасность' }))
    expect(screen.getByLabelText('Текущий пароль')).toHaveAttribute('autocomplete', 'current-password')
    expect(screen.getByLabelText('Новый пароль')).toHaveAttribute('autocomplete', 'new-password')
    expect(screen.getByLabelText('Повторите новый пароль')).toHaveAttribute('autocomplete', 'new-password')
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Настройки HomeCloud' })).not.toBeInTheDocument()
    expect(account).toHaveFocus()
    expect(screen.queryByRole('button', { name: 'Аккаунт' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Выйти' })).not.toBe(account)
    for (const key of ['{Enter}', ' ']) {
      await user.keyboard(key)
      expect(screen.getByRole('dialog', { name: 'Настройки HomeCloud' })).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Закрыть' }))
      expect(account).toHaveFocus()
    }

  })

  beforeEach(() => tokenStorage.clear())
  afterEach(cleanup)

  it('opens an allowed library from the dedicated hub section and hides the old launcher and admin tools', async () => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'refresh' })
    sessionClient.defaults.adapter = async (config) => response(config, { success: true, data: { accessToken: 'access', refreshToken: 'rotated' } })
    const requests: string[] = []
    apiClient.defaults.adapter = async (config) => {
      requests.push(config.url ?? '')
      if (config.url === '/external-libraries') return response(config, { success: true, data: [
        { id: 'archive', name: 'Семейный архив', available: true },
        { id: 'offline', name: 'Офлайн архив', available: false },
      ] })
      if (config.url === '/external-libraries/archive/entries') return response(config, { success: true, data: {
        name: 'Семейный архив', entries: [{ id: 'photos', name: 'Фото', kind: 'folder', bytes: null }], nextOffset: null,
        canUpload: false, canPublish: false,
      } })
      return isDirectoryRequest(config.url) ? emptyDirectoryResponse(config) : userResponse(config)
    }
    renderApp('/files/home')
    const user = userEvent.setup()
    expect(await screen.findByRole('region', { name: 'Хранилище' })).toBeVisible()
    await user.click(await screen.findByRole('link', { name: /Библиотеки/ }))
    expect(await screen.findByRole('heading', { name: 'Библиотеки' })).toBeVisible()
    expect(await screen.findByText('Диск недоступен')).toBeVisible()
    expect(screen.queryByRole('link', { name: 'Офлайн архив' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Внешние библиотеки' })).toBeNull()
    await user.click(screen.getByRole('link', { name: 'Семейный архив' }))
    expect(await screen.findByRole('button', { name: 'Фото' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Настроить библиотеки' })).toBeNull()
    await user.click(screen.getByRole('link', { name: 'Библиотеки' }))
    expect(await screen.findByRole('link', { name: 'Семейный архив' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Открыть аккаунт: Owner' }))
    expect(screen.queryByRole('button', { name: 'Внешние библиотеки' })).toBeNull()
    expect(requests).not.toContain('/external-libraries/admin')
  })

  it('offers configuration only in the administrator settings', async () => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'refresh' })
    sessionClient.defaults.adapter = async (config) => response(config, { success: true, data: { accessToken: 'access', refreshToken: 'rotated' } })
    let indexed = false
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/users/me') {
        const owner = userResponse(config)
        return response(config, { ...owner.data, data: { ...owner.data.data, role: 'ADMIN' } })
      }
      if (config.url === '/external-libraries') return response(config, { success: true, data: indexed ? [
        { id: 'archive', name: 'Мой архив', available: true },
      ] : [] })
      if (config.url === '/external-libraries/admin') return response(config, { success: true, data: {
        sources: [], libraries: [{ id: 'archive', name: 'Мой архив', indexed, scanning: false }],
      } })
      if (config.method === 'post' && config.url === '/external-libraries/admin/archive/scan') {
        indexed = true
        return response(config, { success: true, data: {} })
      }
      return emptyDirectoryResponse(config)
    }
    renderApp('/files/libraries')
    const user = userEvent.setup()
    expect(await screen.findByRole('heading', { name: /^Библиотеки$/ })).toBeVisible()
    expect(await screen.findByText('Нет доступных библиотек')).toBeVisible()
    expect(screen.queryByRole('region', { name: 'Внешние библиотеки' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Открыть аккаунт: Owner' }))
    await user.click(screen.getByRole('button', { name: 'Внешние библиотеки' }))
    await user.click(await screen.findByRole('button', { name: 'Индексировать' }))
    expect(await screen.findByRole('button', { name: 'Обновить индекс' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Закрыть' }))
    expect(await screen.findByRole('link', { name: 'Мой архив' })).toBeVisible()
  })

  it('signs in through the real contract and opens the protected area', async () => {
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/auth/login') {
        expect(JSON.parse(String(config.data))).toEqual({
          email: 'owner@example.com',
          password: 'correct-password',
        })
        return response(config, {
          success: true,
          data: { accessToken: 'access', refreshToken: 'refresh' },
        })
      }
      if (config.url === '/users/me') return userResponse(config)
      if (isDirectoryRequest(config.url) || config.url === '/uploads/sessions') return emptyDirectoryResponse(config)
      throw new Error(`Unexpected request: ${config.url}`)
    }

    renderApp('/login')
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText('Электронная почта'), 'owner@example.com')
    await user.type(screen.getByLabelText('Пароль'), 'correct-password')
    await user.click(screen.getByRole('button', { name: 'Войти' }))

    expect(await screen.findByRole('region', { name: 'Хранилище' })).toBeVisible()
    await user.click(screen.getByRole('link', {name:/Мои файлы/}))
    expect(await screen.findByRole('heading', { name: 'Мои файлы' })).toBeInTheDocument()
    expect(tokenStorage.getRefreshToken()).toBe('refresh')
  })

  it('shows invalid credentials without creating a session', async () => {
    apiClient.defaults.adapter = async (config) => {
      throw responseError(config, 401, 'Invalid credentials')
    }

    renderApp('/login')
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText('Электронная почта'), 'owner@example.com')
    await user.type(screen.getByLabelText('Пароль'), 'wrong-password')
    await user.click(screen.getByRole('button', { name: 'Войти' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Неверная электронная почта или пароль.')
    expect(tokenStorage.getRefreshToken()).toBeNull()
  })

  it('clears newly issued tokens when loading the user fails', async () => {
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/auth/login') {
        return response(config, {
          success: true,
          data: { accessToken: 'access', refreshToken: 'refresh' },
        })
      }
      if (config.url === '/users/me') throw new AxiosError('offline')
      throw new Error(`Unexpected request: ${config.url}`)
    }

    renderApp('/login')
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText('Электронная почта'), 'owner@example.com')
    await user.type(screen.getByLabelText('Пароль'), 'correct-password')
    await user.click(screen.getByRole('button', { name: 'Войти' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Сервер недоступен')
    expect(tokenStorage.getAccessToken()).toBeNull()
    expect(tokenStorage.getRefreshToken()).toBeNull()
  })

  it('revokes the rotated refresh session before clearing local state', async () => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'initial-refresh' })
    let refreshCount = 0
    sessionClient.defaults.adapter = async (config) => {
      refreshCount += 1
      return response(config, {
        success: true,
        data: {
          accessToken: `access-${refreshCount}`,
          refreshToken: `refresh-${refreshCount}`,
        },
      })
    }
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/users/me') return userResponse(config)
      if (isDirectoryRequest(config.url) || config.url === '/uploads/sessions') return emptyDirectoryResponse(config)
      if (config.url === '/auth/logout') {
        expect(config.headers.Authorization).toBe('Bearer access-2')
        expect(JSON.parse(String(config.data))).toEqual({ refreshToken: 'refresh-2' })
        return response(config, { success: true, data: { message: 'Logged out' } })
      }
      throw new Error(`Unexpected request: ${config.url}`)
    }

    renderApp('/files/personal')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Выйти' }))

    expect(await screen.findByRole('heading', { name: 'Войти' })).toBeInTheDocument()
    expect(refreshCount).toBe(2)
    expect(tokenStorage.getRefreshToken()).toBeNull()
  })

  it('keeps the session when server logout is temporarily unavailable', async () => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'initial-refresh' })
    let refreshCount = 0
    sessionClient.defaults.adapter = async (config) => {
      refreshCount += 1
      return response(config, {
        success: true,
        data: {
          accessToken: `access-${refreshCount}`,
          refreshToken: `refresh-${refreshCount}`,
        },
      })
    }
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/users/me') return userResponse(config)
      if (isDirectoryRequest(config.url) || config.url === '/uploads/sessions') return emptyDirectoryResponse(config)
      if (config.url === '/auth/logout') throw new AxiosError('offline')
      throw new Error(`Unexpected request: ${config.url}`)
    }

    renderApp('/files/personal')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Выйти' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Сервер недоступен')
    expect(screen.getByRole('heading', { name: 'Мои файлы' })).toBeInTheDocument()
    expect(tokenStorage.getRefreshToken()).toBe('refresh-2')
  })

  it('redirects an expired session with a meaningful notice', async () => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'initial-refresh' })
    sessionClient.defaults.adapter = async (config) => response(config, {
      success: true,
      data: { accessToken: 'access', refreshToken: 'refresh' },
    })
    apiClient.defaults.adapter = async (config) =>
      isDirectoryRequest(config.url) ? emptyDirectoryResponse(config) : userResponse(config)

    renderApp('/files/personal')
    expect(await screen.findByRole('heading', { name: 'Мои файлы' })).toBeInTheDocument()

    act(() => publishSessionExpired())

    expect(await screen.findByRole('status')).toHaveTextContent('Сессия истекла')
    expect(screen.getByRole('heading', { name: 'Войти' })).toBeInTheDocument()
  })

  it('routes a terminal 401 from a file mutation through session expiry handling', async () => {
    tokenStorage.set({ accessToken: 'stale', refreshToken: 'initial-refresh' })
    let refreshCalls = 0
    sessionClient.defaults.adapter = async (config) => {
      refreshCalls += 1
      if (refreshCalls === 1) {
        return response(config, {
          success: true,
          data: { accessToken: 'access', refreshToken: 'rotated-refresh' },
        })
      }
      throw responseError(config, 401, 'Refresh token expired')
    }
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/users/me') return userResponse(config)
      if (config.url === '/files/folders' && config.method === 'post') {
        throw responseError(config, 401, 'Access token expired')
      }
      if (isDirectoryRequest(config.url) || config.url === '/uploads/sessions') return emptyDirectoryResponse(config)
      throw new Error(`Unexpected request: ${config.url}`)
    }

    renderApp('/files/personal')
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Добавить' }))
    await user.click(screen.getByRole('menuitem', { name: 'Новая папка' }))
    await user.type(await screen.findByLabelText('Название папки'), 'New folder')
    await user.click(screen.getByRole('button', { name: 'Создать папку' }))

    expect(await screen.findByRole('status')).toHaveTextContent('Сессия истекла')
    expect(screen.getByRole('heading', { name: 'Войти' })).toBeInTheDocument()
    expect(tokenStorage.getAccessToken()).toBeNull()
    expect(tokenStorage.getRefreshToken()).toBeNull()
    expect(refreshCalls).toBe(2)
  })
})

describe('not found page', () => {
  it('renders a styled 404 with a link back to files', () => {
    renderApp('/definitely-not-a-route')
    expect(screen.getByRole('heading', { name: 'Страница не найдена' })).toBeInTheDocument()
    expect(screen.getByText(/Такого адреса в HomeCloud нет/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'К моим файлам' })).toHaveAttribute('href', '/files/personal')
    expect(document.querySelector('.not-found-page .empty-state svg')).toBeInTheDocument()
  })
})

function renderApp(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <SessionProvider>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  )
}

function userResponse(config: InternalAxiosRequestConfig) {
  return response(config, {
    success: true,
    data: {
      id: 1,
      email: 'owner@example.com',
      name: 'Owner',
      isActive: true,
      isEmailVerified: true,
      avatar: null,
      storageQuota: '1000',
      storageUsed: '0',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  })
}

function isDirectoryRequest(url?: string) {
  return url === '/files' || url === '/files/folders'
}

function emptyDirectoryResponse(config: InternalAxiosRequestConfig) {
  return response(config, { success: true, data: [] })
}

function response(config: InternalAxiosRequestConfig, data: unknown): AxiosResponse {
  return {
    config,
    status: 200,
    statusText: 'OK',
    headers: new AxiosHeaders(),
    data,
  }
}

function responseError(
  config: InternalAxiosRequestConfig,
  status: number,
  message: string,
) {
  return new AxiosError('request failed', undefined, config, undefined, {
    config,
    status,
    statusText: 'Error',
    headers: new AxiosHeaders(),
    data: { statusCode: status, message },
  })
}
