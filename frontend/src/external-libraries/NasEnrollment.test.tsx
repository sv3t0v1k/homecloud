import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { apiRequest } from '../api/client'
import { ApiError } from '../api/errors'
import { tokenStorage } from '../auth/tokenStorage'
import { AdminLibraries } from './ExternalLibrariesPage'

vi.mock('../api/client', () => ({ apiRequest: vi.fn() }))
afterEach(() => { cleanup(); vi.resetAllMocks() })

const admin = '/external-libraries/admin', nas = admin + '/nas'
const ip = '192.168.20.25', id = '10000000-0000-4000-8000-000000000001'
const marker = 'a'.repeat(64), receipt = 'b'.repeat(64)
const idle = { enabled: true, state: 'idle', allowedServers: [ip], requestId: null, sourceKey: null, server: null,
  exportPath: null, mode: null, markerSha256: null, uploadDirectory: null, receiptSha256: null, reasonCode: null, updatedAt: null }
const source = {sourceKey: 'media-nas', server: ip, exportPath: '/video', mode: 'read-only', markerSha256: marker}
const verified = { ...idle, ...source, requestId: id, receiptSha256: receipt, state: 'verified', updatedAt: '2026-12-25T05:30:00Z' }
function scenario(initial: unknown, handle?: (url: string, data: unknown) => unknown | Promise<unknown>) {
  let current = initial, registered = false, reads = 0
  const posts: {url?: string; data: unknown}[] = []
  vi.mocked(apiRequest).mockImplementation(async cfg => {
    if (cfg.method === 'POST') {
      posts.push({url: cfg.url, data: cfg.data})
      if (cfg.url === admin) { registered = true; return {} as never }
      return await handle?.(cfg.url!, cfg.data) as never
    }
    if (cfg.url === nas) {
      reads++
      if (current instanceof Error) throw current
      return current as never
    }
    if (cfg.url === admin) return {sources: (current as {state:string})?.state === 'connected'
      ? [{key: 'media-nas', available: true, registered, readOnly: true}] : [], libraries: []} as never
    throw new Error('unexpected path')
  })
  render(<AdminLibraries onMutationBusyChange={() => {}}/>)
  fireEvent.click(screen.getByRole('button', {name:'Подключить'}))
  fireEvent.click(screen.getByRole('button', {name:'Подключить NAS'}))
  return {posts, readCount: () => reads, set: (v: unknown) => {current = v}}
}
const button = (name:string) => screen.getByRole('button', {name})
const change = (label:string, value:string) => fireEvent.change(screen.getByLabelText(label), {target:{value}})
async function fill() {
  await screen.findByLabelText('Адрес NAS')
  change('Адрес NAS', ip); change('Ключ источника', 'media-nas')
  change('Путь экспорта', '/video'); change('SHA-256 маркера', marker)
}
it('explains host opt-in and does not offer a mutation when disabled', async () => {
  const app = scenario({...idle, state:'disabled', enabled:false, allowedServers:[], reasonCode:'POLICY_DISABLED'})
  expect(await screen.findByText(/оператор.*разрешить.*адрес NAS/i)).toBeVisible()
  expect(screen.queryByRole('button', {name:'Проверить источник'})).toBeNull()
  expect(app.posts).toHaveLength(0)
})
it('submits one read-only probe, then activates only the exact independently reviewed receipt', async () => {
  const app = scenario(idle, (url) => url.endsWith('/probe') ? verified : {...verified, state:'activating'})
  await fill()
  const check = button('Проверить источник')
  fireEvent.click(check); fireEvent.click(check)
  expect(await screen.findByText(marker)).toBeVisible()
  expect(screen.getByText(receipt)).toBeVisible()
  expect(app.posts).toEqual([{url:nas + '/probe', data:source}])
  expect(screen.getByText(/коротк.*обслуживани/i)).toBeVisible()
  const confirm = button('Подтвердить подключение')
  fireEvent.click(confirm); fireEvent.click(confirm)
  expect(await screen.findByText('Подключаем источник')).toBeVisible()
  expect(app.posts[1]).toEqual({url:nas + '/activate', data:{requestId:id,receiptSha256:receipt}})
  expect(app.posts).toHaveLength(2)
})
it('requires explicit preparation for append, canonical fields and independent nonzero marker', async () => {
  const app = scenario(idle, () => ({...verified, mode:'append-only', uploadDirectory:'Входящие'}))
  await fill()
  change('Режим доступа','append-only'); change('Папка для добавления','Входящие')
  expect(button('Проверить источник')).toBeDisabled()
  fireEvent.click(screen.getByRole('checkbox', {name:/sync.*root_squash/}))
  fireEvent.click(screen.getByRole('checkbox', {name:/не опубликован.*другим/i}))
  change('SHA-256 маркера','0'.repeat(64)); expect(button('Проверить источник')).toBeDisabled()
  change('SHA-256 маркера', marker)
  change('Путь экспорта','/safe/../other'); expect(button('Проверить источник')).toBeDisabled()
  change('Путь экспорта','/video')
  change('Папка для добавления','.homecloud-nfs-staging'); expect(button('Проверить источник')).toBeDisabled()
  change('Папка для добавления','Входящие'); fireEvent.click(button('Проверить источник'))
  expect(await screen.findByText('Входящие')).toBeVisible()
  expect(app.posts).toEqual([{url:nas + '/probe',data:{...source,mode:'append-only',uploadDirectory:'Входящие',
    serverDurability:'operator-confirmed-sync',exportIsolation:'operator-confirmed-no-alias'}}])
})
it('can reopen a verified request and cancel only that receipt', async () => {
  const app = scenario(verified, () => ({...idle,reasonCode:'CANCELLED'}))
  fireEvent.click(await screen.findByRole('button',{name:'Отменить заявку'}))
  expect(app.posts).toEqual([{url:nas + '/cancel',data:{requestId:id,receiptSha256:receipt}}])
})
it('never blindly replays an unknown POST result across 503; only status is reconciled, then sources refresh', async () => {
  const unavailable = new ApiError('private diagnostics', 'server', 503)
  const app = scenario(verified, () => {app.set(unavailable); throw unavailable})
  fireEvent.click(await screen.findByRole('button',{name:'Подтвердить подключение'}))
  expect(await screen.findByText(/не повторя/)).toBeVisible()
  expect(screen.queryByText(/private diagnostics/)).toBeNull()
  app.set(verified) // same receipt can lag behind a published host job
  fireEvent.click(button('Обновить состояние NAS'))
  await waitFor(() => expect(app.readCount()).toBeGreaterThan(1))
  expect(screen.queryByRole('button', {name:'Подтвердить подключение'})).toBeNull()
  app.set({...verified,state:'connected'})
  fireEvent.click(button('Обновить состояние NAS'))
  expect(await screen.findByRole('option',{name:/media-nas/})).toBeEnabled()
  expect(screen.getByLabelText('Источник')).toHaveValue('media-nas')
  expect(app.posts).toHaveLength(1)
  change('Название','Домашнее видео'); fireEvent.click(button('Подключить библиотеку'))
  expect(app.posts[1]).toEqual({url:admin,data:{name:'Домашнее видео',sourceKey:'media-nas'}})
})
it.each([
  [{...idle, state:'failed', reasonCode:'SOURCE_CONFLICT'}, /ключ.*уже занят/i],
  [{...verified, state:'manual-recovery-required', reasonCode:'RECOVERY_REQUIRED'}, /восстановление.*хост/i],
])('describes a refusal without inventing success', async (state, copy) => {
  const app = scenario(state)
  expect(await screen.findByText(copy)).toBeVisible()
  expect(screen.queryByRole('button',{name:'Подтвердить подключение'})).toBeNull()
  expect(app.posts).toHaveLength(0)
})
it('fails closed on a verified response missing the append destination', async () => {
  scenario({...verified,mode:'append-only',uploadDirectory:null})
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.queryByRole('button',{name:'Подтвердить подключение'})).toBeNull()
})
it('preserves editable values when the host declines the probe and its allow-list is reloaded', async () => {
  const app = scenario(idle, () => { throw new ApiError('private path', 'authorization', 403, undefined, 'ADDRESS_NOT_ALLOWED') })
  await fill(); fireEvent.click(button('Проверить источник'))
  expect(await screen.findByText(/адрес больше не разрешён/)).toBeVisible()
  expect(screen.queryByText(/private path/)).toBeNull()
  fireEvent.click(button('Обновить состояние NAS'))
  expect(await screen.findByLabelText('Ключ источника')).toHaveValue('media-nas')
  expect(screen.getByLabelText('SHA-256 маркера')).toHaveValue(marker)
  expect(app.posts).toHaveLength(1)
})
it('polls a queued request to verified without mutating again', async () => {
  vi.useFakeTimers()
  try {
    const app = scenario({...verified, state:'queued', receiptSha256:null})
    await act(async()=>{})
    expect(screen.getByText('Заявка принята хостом')).toBeVisible()
    app.set(verified)
    await act(async()=>{await vi.advanceTimersByTimeAsync(3000)})
    expect(button('Подтвердить подключение')).toBeEnabled()
    expect(app.posts).toHaveLength(0)
  } finally { vi.useRealTimers() }
})
it('rejects public addresses in a malformed policy instead of enabling a probe', async () => {
  scenario({...idle,allowedServers:['203.0.113.1']})
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось подтвердить')
  expect(screen.queryByRole('button',{name:'Проверить источник'})).toBeNull()
})

it('ignores a late activation response after the admin session changes', async () => {
  let reply!: (result:unknown)=>void
  const pending = new Promise(resolve=>{reply=resolve})
  const app=scenario(verified,()=>pending)
  fireEvent.click(await screen.findByRole('button',{name:'Подтвердить подключение'}))
  act(()=>tokenStorage.clear())
  await act(async()=>{reply({...verified,state:'connected'});await pending})
  expect(screen.getByRole('alert')).toHaveTextContent('Сеанс изменился')
  expect(screen.queryByText('Источник подключён на хосте')).toBeNull()
  expect(app.posts).toHaveLength(1)
})
