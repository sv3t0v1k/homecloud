import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError, AxiosHeaders, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiClient, sessionClient } from '../api/client'
import { TrashPage } from './TrashPage'
import { tokenStorage } from '../auth/tokenStorage'

describe('TrashPage', () => {
  afterEach(() => { cleanup(); tokenStorage.clear(); vi.restoreAllMocks() })
  beforeEach(() => { apiClient.defaults.adapter = undefined })

  it('lists, restores, and permanently deletes with confirmation and refetch', async () => {
    let files = [file(4, 'old.txt')]
    let folders = [folder(7, 'Old folder')]
    const calls: string[] = []
    apiClient.defaults.adapter = async (config) => {
      calls.push(`${config.method}:${config.url}`)
      if (config.url === '/files/trash') return ok(config, { files, folders, snapshotToken: 'snapshot' })
      if (config.url === '/files/4/restore') { files = []; return ok(config, { message: 'restored' }) }
      if (config.url === '/files/folders/7/permanent') { folders = []; return ok(config, { message: 'deleted' }) }
      throw new Error(`Unexpected ${config.url}`)
    }
    render(<TrashPage />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Восстановить old.txt' }))
    await waitFor(() => expect(screen.queryByText('old.txt')).not.toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Удалить Old folder навсегда' }))
    expect(screen.getByRole('dialog', { name: 'Удалить «Old folder» навсегда?' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Удалить навсегда' }))
    await waitFor(() => expect(screen.getByText('Корзина пуста')).toBeInTheDocument())
    expect(calls).toContain('post:/files/4/restore')
    expect(calls).toContain('delete:/files/folders/7/permanent')
  })

  it('distinguishes identical names by original parent and size in cards and confirmation; sends the captured generation', async () => {
    const first = { ...file(4, 'Смета.pdf'), size: 1024, originalParentPath: ['Объект А'], trashGeneration: 'gen-a' }
    const second = { ...file(5, 'Смета.pdf'), size: 2048, originalParentPath: ['Объект Б'], trashGeneration: 'gen-b' }
    let params: unknown
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/trash') return ok(config, { files: [first, second], folders: [], snapshotToken: 'snapshot' })
      params = config.params
      return ok(config, {})
    }
    render(<TrashPage />)
    const user = userEvent.setup()
    const rows = await screen.findAllByRole('listitem')
    expect(rows[0]).toHaveTextContent('Объект А')
    expect(rows[0]).toHaveTextContent('1 КБ')
    expect(rows[1]).toHaveTextContent('Объект Б')
    expect(rows[1]).toHaveTextContent('2 КБ')
    await user.click(screen.getAllByRole('button', { name: 'Удалить Смета.pdf навсегда' })[0])
    expect(screen.getByRole('dialog')).toHaveTextContent('Объект А')
    expect(screen.getByRole('dialog')).toHaveTextContent('1 КБ')
    await user.click(screen.getByRole('button', { name: 'Удалить навсегда' }))
    expect(params).toEqual({ trashGeneration: 'gen-a' })
  })

  it('refreshes after stale deletion without retrying and requires fresh selection', async () => {
    let calls = 0
    let generation = 'gen-1'
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/trash') return ok(config, { files: [{ ...file(4, 'old.txt'), trashGeneration: generation }], folders: [], snapshotToken: generation })
      calls += 1
      generation = 'gen-2'
      throw failure(config, 409, 'Trash has changed')
    }
    render(<TrashPage />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('checkbox', { name: 'Выбрать old.txt' }))
    await user.click(screen.getByRole('button', { name: 'Удалить выбранное' }))
    await user.click(screen.getByRole('button', { name: 'Удалить выбранное навсегда' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Корзина изменилась')
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Выбрать old.txt' })).not.toBeChecked())
    expect(calls).toBe(1)
  })

  it('stops a selected restore batch at the original session boundary, hiding all prior names and destinations', async () => {
    tokenStorage.set({accessToken:'owner-a',refreshToken:'refresh-a'})
    let finish!: () => void
    const requests:string[]=[]
    const open=vi.fn()
    apiClient.defaults.adapter=async config=>{
      requests.push(`${config.method}:${config.url}:${config.headers.Authorization}`)
      if(config.url==='/files/trash')return ok(config,{files:[file(4,'old-a.txt'),file(5,'old-b.txt')],folders:[],snapshotToken:'snapshot'})
      if(config.url==='/files/4/restore')return new Promise(resolve=>{finish=()=>resolve(ok(config,{message:'restored',name:'old-a.txt',parentId:7,parentPath:['private']}))})
      return ok(config,{message:'restored',name:'old-b.txt',parentId:null,parentPath:[]})
    }
    render(<TrashPage onOpenDestination={open}/>)
    const user=userEvent.setup()
    await user.click(await screen.findByRole('checkbox',{name:'Выбрать всё в корзине'}))
    await user.click(screen.getByRole('button',{name:'Восстановить выбранное'}))
    await waitFor(()=>expect(finish).toBeTypeOf('function'))
    act(()=>{ tokenStorage.set({accessToken:'owner-b',refreshToken:'refresh-b'}); finish() })
    await waitFor(()=>expect(screen.queryByText('old-b.txt')).not.toBeInTheDocument())
    expect(requests).toEqual(['get:/files/trash:Bearer owner-a','post:/files/4/restore:Bearer owner-a'])
    expect(screen.queryByText(/private/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button',{name:'Перейти к файлу'})).not.toBeInTheDocument()
    expect(open).not.toHaveBeenCalled()
  })

  it('invalidates an old destructive confirmation and its names on a new login', async () => {
    tokenStorage.set({accessToken:'owner-a',refreshToken:'refresh-a'})
    const calls:string[]=[]
    apiClient.defaults.adapter=async config=>{calls.push(config.method??'');return ok(config,{files:[file(4,'old-a.txt')],folders:[],snapshotToken:'snapshot'})}
    render(<TrashPage/>)
    const user=userEvent.setup()
    await user.click(await screen.findByRole('button',{name:'Удалить old-a.txt навсегда'}))
    const confirm=screen.getByRole('button',{name:'Удалить навсегда'})
    act(()=>tokenStorage.set({accessToken:'owner-b',refreshToken:'refresh-b'}))
    fireEvent.click(confirm)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByText('old-a.txt')).not.toBeInTheDocument()
    expect(calls).toEqual(['get'])
  })

  it('does not silently select a newer trash generation after a partial bulk failure refetch', async () => {
    let files=[file(4,'one.txt'),file(5,'two.txt')]
    let reads=0
    apiClient.defaults.adapter=async config=>{
      if(config.url==='/files/trash'){reads++;return ok(config,{files,folders:[],snapshotToken:'snapshot'})}
      if(config.url==='/files/4/permanent'){files=files.slice(1);return ok(config,{})}
      files=[{...files[0],trashGeneration:'new-generation'}]
      throw failure(config,500,'temporary error')
    }
    render(<TrashPage/>)
    const user=userEvent.setup()
    await user.click(await screen.findByRole('checkbox',{name:'Выбрать всё в корзине'}))
    await user.click(screen.getByRole('button',{name:'Удалить выбранное'}))
    await user.click(screen.getByRole('button',{name:'Удалить выбранное навсегда'}))
    await waitFor(()=>expect(reads).toBe(2))
    expect(await screen.findByRole('checkbox',{name:'Выбрать two.txt'})).not.toBeChecked()
    expect(screen.queryByRole('button',{name:'Удалить выбранное'})).not.toBeInTheDocument()
  })

  it('ignores a late trash GET when the session changes before its response', async () => {
    tokenStorage.set({accessToken:'owner-a',refreshToken:'refresh-a'})
    let finish!:()=>void
    apiClient.defaults.adapter=async config=>new Promise(resolve=>{finish=()=>resolve(ok(config,{files:[file(4,'private.txt')],folders:[],snapshotToken:'snapshot'}))})
    render(<TrashPage/>)
    await waitFor(()=>expect(finish).toBeTypeOf('function'))
    act(()=>{tokenStorage.set({accessToken:'owner-b',refreshToken:'refresh-b'});finish()})
    expect(await screen.findByRole('alert')).toHaveTextContent('Сессия пользователя изменилась')
    expect(screen.queryByText('private.txt')).not.toBeInTheDocument()
  })

  it('allows same-owner token refresh and continues the originally authorized batch', async () => {
    tokenStorage.set({accessToken:'old-access',refreshToken:'old-refresh'})
    const generation=tokenStorage.getOwnerGeneration()
    let files=[file(4,'one.txt'),file(5,'two.txt')], refreshed=0
    const calls:string[]=[]
    sessionClient.defaults.adapter=async config=>{refreshed++;return ok(config,{accessToken:'renewed-access',refreshToken:'renewed-refresh'})}
    apiClient.defaults.adapter=async config=>{
      if(config.url==='/files/trash')return ok(config,{files,folders:[],snapshotToken:'snapshot'})
      calls.push(`${config.url}:${config.headers.Authorization}`)
      expect(config.ownerGenerationUsed).toEqual(generation)
      if(config.headers.Authorization==='Bearer old-access')throw failure(config,401,'expired')
      const id=Number(config.url?.split('/')[2]);files=files.filter(item=>item.id!==id)
      return ok(config,{message:'restored',name:'restored.txt',parentId:null,parentPath:[]})
    }
    render(<TrashPage/>)
    const user=userEvent.setup()
    await user.click(await screen.findByRole('checkbox',{name:'Выбрать всё в корзине'}))
    await user.click(screen.getByRole('button',{name:'Восстановить выбранное'}))
    expect(await screen.findByText('Корзина пуста')).toBeInTheDocument()
    expect(refreshed).toBe(1)
    expect(calls).toEqual(['/files/4/restore:Bearer old-access','/files/4/restore:Bearer renewed-access','/files/5/restore:Bearer renewed-access'])
  })

  it('shows the actual restored path and opens its destination', async () => {
    let files = [file(4, 'old.txt')]
    const open = vi.fn()
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/trash') return ok(config, { files, folders: [], snapshotToken: 'snapshot' })
      files = []
      return ok(config, { message: 'restored', name: 'old (2).txt', parentId: 7, parentPath: ['Документы'] })
    }
    render(<TrashPage onOpenDestination={open} />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Восстановить old.txt' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Документы / old (2).txt')
    await user.click(screen.getByRole('button', { name: 'Перейти к файлу' }))
    expect(open).toHaveBeenCalledWith(7, { kind: 'file', id: 4 })
  })

  it('does not send an empty request without the displayed snapshot and never silently retries it', async () => {
    let calls = 0
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/trash') return ok(config, { files: [file(4, 'old.txt')], folders: [] })
      calls += 1
      return ok(config, {})
    }
    render(<TrashPage />)
    const button = await screen.findByRole('button', { name: 'Очистить корзину' })
    expect(button).toBeDisabled()
    expect(calls).toBe(0)
  })

  it('removes only the completed deletion generation while the next snapshot is still loading', async () => {
    let reads = 0
    let finish!: (response: AxiosResponse) => void
    apiClient.defaults.adapter = async config => {
      if (config.url === '/files/trash') {
        if (++reads === 1) return ok(config, { files: [file(4, 'old.txt'), file(5, 'keep.txt')], folders: [], snapshotToken: 'snapshot' })
        return await new Promise(resolve => { finish = resolve })
      }
      return ok(config, { message: 'restored', name: 'old.txt', parentId: null, parentPath: [] })
    }
    render(<TrashPage />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Восстановить old.txt' }))
    await waitFor(() => expect(finish).toBeTypeOf('function'))
    expect(screen.queryByRole('button', { name: 'Восстановить old.txt' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Восстановить keep.txt' })).toBeVisible()
    await act(async () => finish(ok({} as InternalAxiosRequestConfig, { files: [{ ...file(4, 'old.txt'), trashGeneration: 'new-gen' }, file(5, 'keep.txt')], folders: [], snapshotToken: 'new-snapshot' })))
    expect(await screen.findByRole('button', { name: 'Восстановить old.txt' })).toBeVisible()
    expect(screen.getByRole('checkbox', { name: 'Выбрать old.txt' })).not.toBeChecked()
  })

  it('uses compact accessible icon actions for individual trash items', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, { files: [file(4, 'one.txt')], folders: [], snapshotToken: 'snapshot' })
    render(<TrashPage />)
    const restore = await screen.findByRole('button', { name: 'Восстановить one.txt' })
    const remove = screen.getByRole('button', { name: 'Удалить one.txt навсегда' })
    for (const action of [restore, remove]) {
      expect(action.querySelector('svg')).toBeInTheDocument()
      expect(action.querySelector('.trash-action-label')).toHaveAttribute('aria-hidden', 'true')
      expect(action).toHaveAttribute('title')
    }
  })

  it('keeps trash selection in the list flow, with actions only after selection', async () => {
    apiClient.defaults.adapter = async (config) => ok(config, { files: [file(4, 'one.txt')], folders: [], snapshotToken: 'snapshot' })
    render(<TrashPage />)
    const user = userEvent.setup()
    const selectAll = await screen.findByRole('checkbox', { name: 'Выбрать всё в корзине' })
    const list = screen.getByRole('list', { name: 'Удалённые файлы и папки' })
    const selection = selectAll.closest('.trash-selection')!
    expect(selection).not.toHaveClass('selection-toolbar')
    expect(selection.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole('group', { name: 'Действия с выбранными объектами' })).not.toBeInTheDocument()
    await user.click(selectAll)
    expect(screen.getByRole('group', { name: 'Действия с выбранными объектами' })).toBeInTheDocument()
    await user.click(selectAll)
    expect(screen.queryByRole('group', { name: 'Действия с выбранными объектами' })).not.toBeInTheDocument()
  })

  it('replaces individual and empty actions with one selected-action group, restoring them on deselection', async () => {
    const calls: string[] = []
    apiClient.defaults.adapter = async (config) => {
      calls.push(`${config.method}:${config.url}`)
      return ok(config, { files: [file(4, 'one.txt'), file(5, 'two.txt')], folders: [], snapshotToken: 'snapshot' })
    }
    render(<TrashPage />)
    const user = userEvent.setup()
    const one = await screen.findByRole('checkbox', { name: 'Выбрать one.txt' })
    expect(screen.getByRole('button', { name: 'Очистить корзину' })).toBeVisible()
    await user.click(one)
    expect(screen.queryByRole('button', { name: 'Очистить корзину' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Восстановить one.txt' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Удалить two.txt навсегда' })).not.toBeInTheDocument()
    const restoreSelected = screen.getByRole('button', { name: 'Восстановить выбранное' })
    const deleteSelected = screen.getByRole('button', { name: 'Удалить выбранное' })
    expect(restoreSelected.querySelector('svg')).toBeInTheDocument()
    expect(deleteSelected.querySelector('svg')).toBeInTheDocument()
    await user.click(deleteSelected)
    const dialog = screen.getByRole('dialog', { name: 'Удалить выбранное навсегда?' })
    expect(dialog).toHaveTextContent('one.txt')
    expect(dialog).not.toHaveTextContent('two.txt')
    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    expect(deleteSelected).toHaveFocus()
    expect(calls).toEqual(['get:/files/trash'])
    await user.click(one)
    expect(screen.getByRole('button', { name: 'Очистить корзину' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Восстановить one.txt' })).toBeVisible()
    expect(screen.queryByRole('group', { name: 'Действия с выбранными объектами' })).not.toBeInTheDocument()
  })

  it('restores selected objects in bulk and confirms permanent selected deletion', async () => {
    let files = [file(4, 'one.txt'), file(5, 'two.txt')]
    const calls: string[] = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/trash') return ok(config, { files, folders: [], snapshotToken: 'snapshot' })
      calls.push(config.url!)
      files = files.filter((item) => !config.url?.includes(`/files/${item.id}/`))
      return ok(config, {})
    }
    render(<TrashPage />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('checkbox', { name: 'Выбрать one.txt' }))
    await user.click(screen.getByRole('button', { name: 'Восстановить выбранное' }))
    await waitFor(() => expect(screen.queryByText('one.txt')).not.toBeInTheDocument())
    await user.click(screen.getByRole('checkbox', { name: 'Выбрать всё в корзине' }))
    await user.click(screen.getByRole('button', { name: /^Удалить выбранное$/ }))
    expect(calls).toEqual(['/files/4/restore'])
    await user.click(screen.getByRole('button', { name: 'Удалить выбранное навсегда' }))
    expect(await screen.findByText('Корзина пуста')).toBeInTheDocument()
    expect(calls).toEqual(['/files/4/restore', '/files/5/permanent'])
  })

  it.each(['restore', 'permanent'] as const)('retries only the remaining trash items after partial %s', async (operation) => {
    let files = [file(4, 'one.txt'), file(5, 'two.txt'), file(6, 'three.txt')]
    const calls: string[] = []
    let denied = true
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/trash') return ok(config, { files, folders: [], snapshotToken: 'snapshot' })
      calls.push(config.url!)
      const id = Number(config.url?.split('/')[2])
      if (id === 5 && denied) throw failure(config, 500, 'private error')
      files = files.filter((item) => item.id !== id)
      return ok(config, {})
    }
    render(<TrashPage />)
    const user = userEvent.setup()
    const run = async () => {
      await user.click(screen.getByRole('button', { name: operation === 'restore' ? 'Восстановить выбранное' : 'Удалить выбранное' }))
      if (operation === 'permanent') await user.click(screen.getByRole('button', { name: 'Удалить выбранное навсегда' }))
    }
    await user.click(await screen.findByRole('checkbox', { name: 'Выбрать всё в корзине' }))
    await run()
    expect(await screen.findByRole('alert')).toHaveTextContent(/: 1.*Не удалось: 1.*Без попытки: 1/)
    expect(screen.queryByText('one.txt')).not.toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Выбрать two.txt' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Выбрать three.txt' })).toBeChecked()
    expect(calls).toEqual([`/files/4/${operation}`, `/files/5/${operation}`])
    denied = false
    await run()
    await screen.findByText('Корзина пуста')
    expect(calls.slice(2)).toEqual([`/files/5/${operation}`, `/files/6/${operation}`])
  })

  it('keeps items after a failed mutation and shows only a safe error', async () => {
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/trash') return ok(config, { files: [file(4, 'old.txt')], folders: [], snapshotToken: 'snapshot' })
      throw failure(config, 500, '/private/storage/user-secret')
    }
    render(<TrashPage />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Восстановить old.txt' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось выполнить операцию. Повторите попытку.')
    expect(screen.getByText('old.txt')).toBeInTheDocument()
    expect(screen.queryByText(/private\/storage/)).not.toBeInTheDocument()
  })

  it('suppresses duplicate mutations while one is pending', async () => {
    let restoreCalls = 0
    let finish!: (value: AxiosResponse) => void
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/trash') return ok(config, { files: [file(4, 'old.txt')], folders: [], snapshotToken: 'snapshot' })
      restoreCalls += 1
      return await new Promise<AxiosResponse>((resolve) => { finish = resolve })
    }
    render(<TrashPage />)
    const user = userEvent.setup()
    const button = await screen.findByRole('button', { name: 'Восстановить old.txt' })
    await user.dblClick(button)
    expect(restoreCalls).toBe(1)
    finish(ok({} as InternalAxiosRequestConfig, {}))
  })

  it('requires confirmation before emptying trash and then refetches', async () => {
    let files = [file(4, 'old.txt')]
    let emptyCalls = 0
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/trash') return ok(config, { files, folders: [], snapshotToken: 'snapshot' })
      if (config.url === '/files/empty-trash') { emptyCalls += 1; files = []; return ok(config, {}) }
      throw new Error(`Unexpected ${config.url}`)
    }
    render(<TrashPage />)
    const user = userEvent.setup()
    const button = await screen.findByRole('button', { name: 'Очистить корзину' })
    act(() => button.click())
    expect(screen.getByRole('dialog', { name: 'Очистить корзину?' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Отмена' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    expect(emptyCalls).toBe(0)
    expect(button).toHaveFocus()
    await user.click(button)
    await user.click(screen.getByRole('button', { name: 'Удалить всё навсегда' }))
    expect(await screen.findByText('Корзина пуста')).toBeInTheDocument()
    expect(emptyCalls).toBe(1)
  })

  it('traps confirmation focus, cancels with Escape, and restores the trigger without deleting', async () => {
    const calls: string[] = []
    apiClient.defaults.adapter = async (config) => {
      calls.push(`${config.method}:${config.url}`)
      return ok(config, { files: [file(4, 'old.txt')], folders: [], snapshotToken: 'snapshot' })
    }
    render(<TrashPage />)
    const user = userEvent.setup()
    const trigger = await screen.findByRole('button', { name: 'Удалить old.txt навсегда' })
    act(() => trigger.click())
    const cancel = screen.getByRole('button', { name: 'Отмена' })
    expect(cancel).toHaveFocus()
    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'Удалить навсегда' })).toHaveFocus()
    await user.tab()
    expect(cancel).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    expect(calls).toEqual(['get:/files/trash'])
  })

  it('restores a folder through the folder lifecycle endpoint', async () => {
    let folders = [folder(7, 'Old folder')]
    let restoreCalls = 0
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/files/trash') return ok(config, { files: [], folders, snapshotToken: 'snapshot' })
      if (config.url === '/files/folders/7/restore') { restoreCalls += 1; folders = []; return ok(config, {}) }
      throw new Error(`Unexpected ${config.url}`)
    }
    render(<TrashPage />)
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Восстановить Old folder' }))
    expect(await screen.findByText('Корзина пуста')).toBeInTheDocument()
    expect(restoreCalls).toBe(1)
  })
})

function file(id: number, name: string) { return { id, name, trashGeneration: 'gen-' + id, originalParentPath: [], size: 1, mimeType: 'text/plain', isDeleted: true, isStarred: false, parentId: null, deletedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } }
function folder(id: number, name: string) { return { id, name, trashGeneration: 'gen-' + id, originalParentPath: [], size: null, isDeleted: true, parentId: null, deletedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } }
function ok(config: InternalAxiosRequestConfig, data: unknown): AxiosResponse { return { config, status: 200, statusText: 'OK', headers: new AxiosHeaders(), data: { success: true, data } } }
function failure(config: InternalAxiosRequestConfig, status: number, message: string) { return new AxiosError('failed', undefined, config, undefined, { config, status, statusText: 'Error', headers: new AxiosHeaders(), data: { statusCode: status, message } }) }
