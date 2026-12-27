import { useEffect } from 'react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AxiosError, AxiosHeaders, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios'
import { AccountDialog } from './AccountDialog'
import { changeAdminUserStatus, changePassword, getAdminUsers, getStorageInfo, updateProfile } from './api'
import { apiClient } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
const session = vi.hoisted(() => ({ user: { id: 7, name: 'Алексей', email: 'alex@example.invalid', role: 'USER' as 'ADMIN' | 'USER', avatar: null as string | null }, endSession: vi.fn(), updateUser: vi.fn() }))
const updatesAccess = vi.hoisted(() => ({ admin: false }))
vi.mock('../auth/SessionContext', () => ({ useSession: () => session }))
vi.mock('./api', () => ({ changeAdminUserPassword: vi.fn(), changeAdminUserStatus: vi.fn(), changePassword: vi.fn(), createAdminUser: vi.fn(), deleteAdminUser: vi.fn(), getAdminUsers: vi.fn(), getStorageInfo: vi.fn(), updateAdminUser: vi.fn(), updateProfile: vi.fn() }))
vi.mock('./UpdatesSection', () => {
  function UpdatesSection({ visible = false, onAccessChange }: { visible?: boolean; onAccessChange?: (admin: boolean) => void }) {
    useEffect(() => { onAccessChange?.(updatesAccess.admin) }, [onAccessChange])
    return visible && updatesAccess.admin ? <section aria-label="Обновления"><h3>Обновления</h3></section> : null
  }
  return { UpdatesSection }
})
async function selectSettingsSection(name: string) {
  await userEvent.click(screen.getByRole('button', { name }))
}

describe('AccountDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    session.user.role = 'USER'
    updatesAccess.admin = false
    vi.mocked(getAdminUsers).mockResolvedValue({ items: [], page: 1, pageSize: 25, total: 0 })
    apiClient.defaults.adapter = async config => ({ data: { success: true, data: { current: { id:'fixture', current:true, deviceLabel:null, lastActivityAt:'2026-12-24T05:10:00Z' }, items:[], page:1, pageSize:25, total:0, legacyCount:0 } }, status:200, statusText:'OK', headers:{}, config })
    vi.mocked(getStorageInfo).mockResolvedValue({ storageQuota: '1000', storageUsed: '25', fileCount: 2, folderCount: 1 })
  })
  afterEach(() => {
    cleanup()
    apiClient.defaults.adapter = undefined
  })
  it('shows server storage only for an admin', async () => {
    const plain = render(<AccountDialog onClose={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Хранилище сервера' })).not.toBeInTheDocument()
    plain.unmount()
    session.user.role = 'ADMIN'
    render(<AccountDialog onClose={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Хранилище сервера' })).toBeInTheDocument()
  })
  it('admits only admins and lets them drain and reopen uploads from Settings', async () => {
    const user = userEvent.setup()
    const plain = render(<AccountDialog onClose={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Обслуживание' })).not.toBeInTheDocument()
    plain.unmount()
    session.user.role = 'ADMIN'
    let paused = false
    const changes: boolean[] = []
    apiClient.defaults.adapter = async (config) => {
      if (config.url === '/admin/site-maintenance') return { data: { success: true, data: { available: false, closed: false, hostInhibited: false, coordinationBusy: false, pending: 2 } }, status: 200, statusText: 'OK', headers: {}, config }
      expect(config.url).toBe('/admin/upload-maintenance')
      if (config.method === 'put') { paused = JSON.parse(config.data as string).paused; changes.push(paused) }
      return { data: { success: true, data: { manualPaused: paused, hostInhibited: false, coordinationBusy: false, pending: 2 } }, status: 200, statusText: 'OK', headers: {}, config }
    }
    render(<AccountDialog onClose={vi.fn()} />)
    await user.click(screen.getByRole('button', { name: 'Обслуживание' }))
    expect(await screen.findByRole('heading', { name: 'Обслуживание сайта' })).toBeInTheDocument()
    expect(await screen.findByText('Приём открыт')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Приостановить новые загрузки' }))
    expect(await screen.findByText('Ожидаем завершения загрузок')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Снять ручную паузу' }))
    expect(await screen.findByText('Приём открыт')).toBeInTheDocument()
    expect(changes).toEqual([true, false])
  })
  it('keeps global closure and upload-only pause mutually exclusive while either server write is pending', async () => {
    session.user.role = 'ADMIN'
    const user = userEvent.setup()
    const close = vi.fn()
    const writes: [string | undefined, unknown][] = []
    let finish!: () => void
    const site = { available: true, closed: false, hostInhibited: false, coordinationBusy: false, pending: 0 }
    const upload = { manualPaused: false, hostInhibited: false, coordinationBusy: false, pending: 0 }
    apiClient.defaults.adapter = async config => {
      const isSite = config.url === '/admin/site-maintenance'
      const wrap = (data: unknown): AxiosResponse => ({ data: { success: true, data }, status: 200, statusText: 'OK', headers: {}, config })
      if (config.method === 'put') {
        writes.push([config.url, JSON.parse(config.data as string)])
        return await new Promise(resolve => { finish = () => resolve(wrap(isSite ? { ...site, closed: true } : { ...upload, manualPaused: true })) })
      }
      return wrap(isSite ? site : upload)
    }
    render(<AccountDialog onClose={close} />)
    await user.click(screen.getByRole('button', { name: 'Обслуживание' }))
    await user.click(await screen.findByRole('button', { name: 'Приостановить новые загрузки' }))
    expect(screen.getByRole('button', { name: 'Закрыть сайт' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Профиль' })).toBeDisabled()
    finish()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Закрыть сайт' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Закрыть сайт' }))
    await user.click(screen.getByRole('button', { name: 'Подтвердить закрытие сайта' }))
    expect(screen.getByRole('button', { name: 'Снять ручную паузу' })).toBeDisabled()
    await user.keyboard('{Escape}')
    expect(close).not.toHaveBeenCalled()
    expect(writes).toEqual([['/admin/upload-maintenance', { paused: true }], ['/admin/site-maintenance', { closed: true }]])
    finish()
    expect(await screen.findByText('Сайт закрыт вручную')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /восстановления доступа/i })).toHaveAttribute('href', '/maintenance-admin')
  })
  it('shows users to an admin independently of updates access', async () => {
    session.user.role = 'ADMIN'
    render(<AccountDialog onClose={vi.fn()} />)

    await userEvent.click(await screen.findByRole('button', { name: 'Пользователи' }))

    expect(await screen.findByRole('heading', { name: 'Пользователи' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Обновления' })).not.toBeInTheDocument()
    expect(getAdminUsers).toHaveBeenCalledOnce()
  })
  it('allows ordinary users to manage their own public links, confirming revocation', async () => {
    let revoked=false
    const calls: string[]=[]
    apiClient.defaults.adapter=async config=>{
      if(config.method==='delete'){calls.push(String(config.url));revoked=true}
      const item={id:1,kind:'personal',name:'Проект.pdf',status:revoked?'revoked':'active',isFolder:false,allowUpload:false,protected:false,expiresAt:null,createdAt:'2026-12-27T00:00:00Z',downloadCount:'3',maxDownloads:'5',revocable:!revoked,...(!revoked?{token:'private-test-token'}:{})}
      return {data:{success:true,data:config.method==='get'?{items:[item],nextCursor:null}:{}},status:200,statusText:'OK',headers:{},config}
    }
    render(<AccountDialog onClose={vi.fn()} />)
    await selectSettingsSection('Мои ссылки')
    expect(await screen.findByText('Проект.pdf')).toBeVisible()
    expect(screen.getByText('3 из 5')).toBeVisible()
    await userEvent.click(screen.getByRole('button',{name:'Закрыть доступ'}))
    expect(calls).toEqual([])
    await userEvent.click(screen.getByRole('button',{name:'Подтвердить закрытие'}))
    await waitFor(()=>expect(calls).toEqual(['/sharing/1']))
    await waitFor(()=>expect(screen.getByText('Отозвана',{selector:'span'})).toBeVisible())
    expect(screen.queryByRole('button',{name:'Копировать ссылку'})).not.toBeInTheDocument()
  })
  it('does not describe download exhaustion as revoked access or denied uploads', async () => {
    const base={kind:'personal',isFolder:true,allowUpload:true,protected:false,expiresAt:null,createdAt:'2026-12-27T00:00:00Z',downloadCount:'5',maxDownloads:'5',revocable:true}
    apiClient.defaults.adapter=async config=>({data:{success:true,data:{items:[
      {...base,id:1,name:'Папка',status:'limit'},
      {...base,id:2,name:'Файл',status:'limit',isFolder:false,allowUpload:false},
      {...base,id:3,name:'Истекшая',status:'expired',expiresAt:'2020-01-01T00:00:00Z'},
      {...base,id:4,name:'Недоступная',status:'unavailable'},
      {...base,id:5,name:'Отозванная',status:'revoked',revocable:false},
    ],nextCursor:null}},status:200,statusText:'OK',headers:{},config})
    render(<AccountDialog onClose={vi.fn()} />)
    await selectSettingsSection('Мои ссылки')
    const row=(name:string)=>screen.getByText(name).closest('li')!
    expect(await screen.findByText('Папка')).toBeVisible()
    expect(row('Папка')).toHaveTextContent('Лимит скачиваний исчерпан; ссылка не отозвана')
    expect(row('Папка')).toHaveTextContent('Загрузка может быть разрешена')
    expect(row('Файл')).toHaveTextContent('Лимит скачиваний исчерпан; ссылка не отозвана')
    expect(row('Файл')).not.toHaveTextContent('Загрузка может быть разрешена')
    expect(row('Истекшая')).toHaveTextContent('Доступ закрыт')
    expect(row('Недоступная')).not.toHaveTextContent('Доступ закрыт')
    expect(row('Отозванная')).toHaveTextContent('Доступ закрыт')
    expect(screen.getAllByRole('button',{name:'Закрыть доступ'})).toHaveLength(4)
    expect(screen.queryByRole('button',{name:'Копировать ссылку'})).not.toBeInTheDocument()
    expect(screen.queryByRole('button',{name:'QR-код'})).not.toBeInTheDocument()
  })
  it('does not present URL, QR or download count for external links and clears on owner switch', async () => {
    apiClient.defaults.adapter=async config=>({data:{success:true,data:{items:config.url==='/external-libraries/managed-links'?[{id:'00000000-0000-0000-0000-000000000001',kind:'external',name:'Архив',status:'active',isFolder:true,allowUpload:false,canRead:true,protected:false,expiresAt:'2099-12-27T00:00:00Z',createdAt:'2026-12-27T00:00:00Z',downloadCount:null,maxDownloads:null,revocable:true}]:[],nextCursor:null}},status:200,statusText:'OK',headers:{},config})
    render(<AccountDialog onClose={vi.fn()} />)
    await selectSettingsSection('Мои ссылки')
    await userEvent.click(screen.getByRole('button',{name:'Внешние библиотеки'}))
    expect(await screen.findByText('Архив')).toBeVisible()
    expect(screen.getByText('Просмотр / скачивание')).toBeVisible()
    expect(screen.queryByText('Разрешена загрузка')).not.toBeInTheDocument()
    expect(screen.queryByRole('button',{name:'Копировать ссылку'})).not.toBeInTheDocument()
    expect(screen.queryByRole('button',{name:'QR-код'})).not.toBeInTheDocument()
    expect(screen.queryByText('Допущено скачиваний')).not.toBeInTheDocument()
    act(()=>tokenStorage.clear())
    expect(await screen.findByText('Сеанс изменился. Откройте настройки заново.')).toBeVisible()
    expect(screen.queryByText('Архив')).not.toBeInTheDocument()
  })
  it('shows public link appearance only to administrators', () => {
    const { rerender } = render(<AccountDialog onClose={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Публичные ссылки' })).not.toBeInTheDocument()
    session.user.role = 'ADMIN'
    rerender(<AccountDialog onClose={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Публичные ссылки' })).toBeVisible()
  })
  it('loads the default cover and saves the chosen preset once without exposing the old value as saved', async () => {
    session.user.role = 'ADMIN'
    const calls: [string | undefined, string | undefined, unknown][] = []
    let finish!: () => void
    apiClient.defaults.adapter = async (config) => {
      calls.push([config.method, config.url, config.data ? JSON.parse(String(config.data)) : null])
      if (config.method === 'get') return appearanceResponse(config, 'bay')
      return await new Promise<AxiosResponse>(resolve => { finish = () => resolve(appearanceResponse(config, 'night-city')) })
    }
    const close = vi.fn()
    const user = userEvent.setup()
    render(<AccountDialog onClose={close} />)
    expect(calls).toEqual([])
    await user.click(screen.getByRole('button', { name: 'Публичные ссылки' }))
    expect(await screen.findByRole('radio', { name: 'Тихая бухта' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'Графит' })).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Сохранить обложку' })).toBeDisabled()
    await user.click(screen.getByRole('radio', { name: 'Ночной город' }))
    await user.click(screen.getByRole('button', { name: 'Сохранить обложку' }))
    expect(screen.getByRole('button', { name: 'Профиль' })).toBeDisabled()
    await user.keyboard('{Escape}')
    expect(close).not.toHaveBeenCalled()
    expect(calls).toEqual([['get', '/sharing/appearance', null], ['patch', '/sharing/appearance', { defaultCover: 'night-city' }]])
    expect(screen.queryByText('Обложка по умолчанию сохранена.')).not.toBeInTheDocument()
    finish()
    expect(await screen.findByText('Обложка по умолчанию сохранена.')).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Ночной город' })).toBeChecked()
    expect(screen.getByRole('button', { name: 'Сохранить обложку' })).toBeDisabled()
  })
  it('keeps the selection available for retry after a failed cover save', async () => {
    session.user.role = 'ADMIN'
    let saves = 0
    apiClient.defaults.adapter = async (config) => {
      if (config.method === 'get') return appearanceResponse(config, 'bay')
      saves++
      if (saves === 1) throw new AxiosError('raw internal details', undefined, config, undefined, { config, status: 500, statusText: '', headers: new AxiosHeaders(), data: {} })
      return appearanceResponse(config, 'graphite')
    }
    render(<AccountDialog onClose={vi.fn()} />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Публичные ссылки' }))
    const graphite = await screen.findByRole('radio', { name: 'Графит' })
    await user.click(graphite)
    await user.click(screen.getByRole('button', { name: 'Сохранить обложку' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось сохранить обложку по умолчанию.')
    expect(screen.queryByText(/raw internal details/)).not.toBeInTheDocument()
    expect(graphite).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Сохранить обложку' }))
    expect(await screen.findByText('Обложка по умолчанию сохранена.')).toBeInTheDocument()
  })
  it('keeps the users tab open until a pending administrative change finishes', async () => {
    session.user.role = 'ADMIN'
    const account = { ...session.user, id: 8, role: 'USER' as const, name: 'Мария', email: 'maria@example.invalid', isActive: true, storageUsed: '0', storageQuota: '1000', fileCount: 0, folderCount: 0, createdAt: '2026-01-02T00:00:00Z' }
    vi.mocked(getAdminUsers).mockResolvedValue({ items: [account], page: 1, pageSize: 25, total: 1 })
    let finish!: () => void
    vi.mocked(changeAdminUserStatus).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ...account, isActive: false })
    }))
    const onClose = vi.fn()
    const user = userEvent.setup()
    render(<AccountDialog onClose={onClose} />)
    await user.click(screen.getByRole('button', { name: 'Пользователи' }))
    await user.click(await screen.findByRole('button', { name: 'Заблокировать Мария' }))
    await user.click(screen.getByRole('button', { name: 'Заблокировать пользователя' }))
    expect(screen.getByRole('button', { name: 'Профиль' })).toBeDisabled()
    await user.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()
    finish()
    expect(await screen.findByText(/Пользователь заблокирован/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Профиль' })).toBeEnabled()
  })
  it('hides users and preserves updates navigation for updates-only access', async () => {
    updatesAccess.admin = true
    render(<AccountDialog onClose={vi.fn()} />)

    await userEvent.click(await screen.findByRole('button', { name: 'Обновления' }))

    expect(screen.getByRole('heading', { name: 'Обновления' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Пользователи' })).not.toBeInTheDocument()
    expect(getAdminUsers).not.toHaveBeenCalled()
  })
  it('shows persisted name and email with initials avatar and no unsupported photo editor', async () => {
    const { container } = render(<AccountDialog onClose={vi.fn()} />)
    expect(screen.getByText('Алексей')).toBeInTheDocument()
    expect(screen.getByText('alex@example.invalid')).toBeInTheDocument()
    expect(container.querySelector('.account-identity .initials-avatar')).toHaveTextContent('А')
    expect(screen.queryByLabelText(/Аватар/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /фото|аватар/i })).not.toBeInTheDocument()
    await selectSettingsSection('Безопасность')
    expect(screen.getByRole('heading', { name: 'Безопасность' })).toBeInTheDocument()
    await selectSettingsSection('Хранилище')
    await screen.findByText(/Использовано/)
  })
  it('preserves the persisted avatar string exactly when editing name', async () => {
    session.user.avatar = ' stored-avatar '
    try {
      render(<AccountDialog onClose={vi.fn()} />)
      await userEvent.click(screen.getByRole('button', { name: 'Сохранить профиль' }))
      await waitFor(() => expect(updateProfile).toHaveBeenCalledWith('Алексей'))
    } finally { session.user.avatar = null }
  })
  it('formats quota and clamps over-limit progress without changing usage text', async () => {
    vi.mocked(getStorageInfo).mockResolvedValue({ storageUsed: '1825361101', storageQuota: '1073741824', fileCount: 2, folderCount: 1 })
    render(<AccountDialog onClose={vi.fn()} />)
    await selectSettingsSection('Хранилище')
    expect(await screen.findByText(/Использовано 1,7 ГБ из 1 ГБ/)).not.toHaveTextContent('байт')
    expect(screen.getByRole('progressbar', { name: 'Использование хранилища' })).toHaveAttribute('value', '100')
  })

  it('shows bytes reserved by active uploads and copies alongside usage', async () => {
    vi.mocked(getStorageInfo).mockResolvedValue({ storageUsed: '400', storageQuota: '1000', storageReserved: '150', storageAvailable: '450', fileCount: 2, folderCount: 1 })
    render(<AccountDialog onClose={vi.fn()} />)
    await selectSettingsSection('Хранилище')
    expect(await screen.findByText(/Использовано 400 Б из 1 000 Б/)).toBeInTheDocument()
    expect(screen.getByText(/Ещё 150 Б зарезервировано активными загрузками и копированиями/)).toBeInTheDocument()
  })

  it('omits the reserved line when nothing is reserved', async () => {
    render(<AccountDialog onClose={vi.fn()} />)
    await selectSettingsSection('Хранилище')
    await screen.findByText(/Использовано 25 Б/)
    expect(screen.queryByText(/зарезервировано/)).not.toBeInTheDocument()
  })

  it('shows persisted quota and saves profile then updates session without unmounting', async () => {
    const user = userEvent.setup()
    render(<AccountDialog onClose={vi.fn()} />)
    await selectSettingsSection('Хранилище')
    expect(await screen.findByText(/Использовано 25 Б/)).toHaveTextContent('Файлов: 2. Папок: 1.')
    await selectSettingsSection('Профиль')
    await user.clear(screen.getByLabelText('Имя'))
    await user.type(screen.getByLabelText('Имя'), ' Новое имя ')
    await user.click(screen.getByRole('button', { name: 'Сохранить профиль' }))
    await waitFor(() => expect(updateProfile).toHaveBeenCalledWith('Новое имя'))
    expect(session.updateUser).toHaveBeenCalledOnce()
    expect(screen.getByRole('status')).toHaveTextContent('Профиль сохранён.')
  })
  it('keeps native focus transfers editable and cycles keyboard focus inside the dialog', async () => {
    const user = userEvent.setup()
    render(<AccountDialog onClose={vi.fn()} />)

    const close = screen.getByRole('button', { name: 'Закрыть' })
    const name = screen.getByLabelText('Имя')

    await user.click(name)
    expect(name).toHaveFocus()
    await user.clear(name)
    await user.type(name, 'probe')
    expect(name).toHaveValue('probe')

    close.focus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Профиль' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Хранилище' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Безопасность' })).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Мои ссылки' })).toHaveFocus()
    await user.tab()
    expect(name).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Сохранить профиль' })).toHaveFocus()
    await user.tab()
    expect(close).toHaveFocus()

    await selectSettingsSection('Безопасность')

    const fields = ['Текущий пароль', 'Новый пароль', 'Повторите новый пароль']
      .map((label) => screen.getByLabelText(label))

    for (const field of fields) {
      expect(field).toBeEnabled()
      expect(field).not.toHaveAttribute('readonly')
      await user.click(field)
      expect(field).toHaveFocus()
      await user.clear(field)
      await user.type(field, 'probe')
      expect(field).toHaveValue('probe')
    }

    await user.tab()
    expect(screen.getByRole('button', { name: 'Изменить пароль' })).toHaveFocus()
    await user.tab()
    expect(close).toHaveFocus()
    await user.tab({ shift: true })
    expect(screen.getByRole('button', { name: 'Изменить пароль' })).toHaveFocus()
  })
  it('allows Safari focusout microtasks before the native input receives focus', async () => {
    render(<AccountDialog onClose={vi.fn()} />)
    await selectSettingsSection('Безопасность')
    const close = screen.getByRole('button', { name: 'Закрыть' })
    const input = screen.getByLabelText('Текущий пароль')
    close.focus()
    close.blur()
    await Promise.resolve()
    // At Safari's microtask checkpoint the destination is not focused yet.
    expect(close).not.toHaveFocus()
    input.focus()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(input).toHaveFocus()
    input.blur()
    await waitFor(() => expect(close).toHaveFocus())
  })
  it('rejects mismatched new passwords without mutation', async () => {
    const user = userEvent.setup()
    render(<AccountDialog onClose={vi.fn()} />)
    await fillPassword(user, 'old', 'newpassword', 'otherpass')
    await user.click(screen.getByRole('button', { name: 'Изменить пароль' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Новые пароли не совпадают.')
    expect(changePassword).not.toHaveBeenCalled()
    expect(session.endSession).not.toHaveBeenCalled()
  })
  it('clears current session only after successful password change', async () => {
    const user = userEvent.setup()
    const close = vi.fn()
    render(<AccountDialog onClose={close} />)
    await fillPassword(user, 'old', 'newpassword', 'newpassword')
    await user.click(screen.getByRole('button', { name: 'Изменить пароль' }))
    await waitFor(() => expect(changePassword).toHaveBeenCalledWith('old', 'newpassword'))
    expect(session.endSession).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })
  it('keeps session and exposes safe retry after password failure', async () => {
    vi.mocked(changePassword).mockRejectedValueOnce(new Error('/private/secret'))
    const user = userEvent.setup()
    render(<AccountDialog onClose={vi.fn()} />)
    await fillPassword(user, 'old', 'newpassword', 'newpassword')
    await user.click(screen.getByRole('button', { name: 'Изменить пароль' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось изменить пароль.')
    expect(screen.queryByText(/private\/secret/)).not.toBeInTheDocument()
    expect(session.endSession).not.toHaveBeenCalled()
  })
  it('blocks Escape while a mutation is pending and restores close afterwards', async () => {
    let resolve!: (value: Awaited<ReturnType<typeof updateProfile>>) => void
    vi.mocked(updateProfile).mockReturnValueOnce(new Promise((done) => { resolve = done }))
    const close = vi.fn()
    const user = userEvent.setup()
    render(<AccountDialog onClose={close} />)
    await user.click(screen.getByRole('button', { name: 'Сохранить профиль' }))
    await user.keyboard('{Escape}')
    expect(close).not.toHaveBeenCalled()

    await user.click(screen.getByRole('dialog', {
      name: 'Настройки HomeCloud',
    }))

    expect(close).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Закрыть' })).toBeDisabled()
    resolve({ id: 1, name: 'Алексей' } as Awaited<ReturnType<typeof updateProfile>>)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Закрыть' })).toBeEnabled())
    await user.keyboard('{Escape}')
    expect(close).toHaveBeenCalledOnce()
  })
  it('clears password drafts when leaving security and preserves profile edits', async () => {
    const user = userEvent.setup()
    render(<AccountDialog onClose={vi.fn()} />)

    await user.clear(screen.getByLabelText('Имя'))
    await user.type(screen.getByLabelText('Имя'), 'Draft')

    await selectSettingsSection('Безопасность')
    await user.type(screen.getByLabelText('Текущий пароль'), 'old-password')
    await user.type(screen.getByLabelText('Новый пароль'), 'new-password')

    await selectSettingsSection('Профиль')

    expect(screen.getByLabelText('Имя')).toHaveValue('Draft')
    expect(screen.queryByLabelText('Текущий пароль')).not.toBeInTheDocument()

    await selectSettingsSection('Безопасность')

    expect(screen.getByLabelText('Текущий пароль')).toHaveValue('')
    expect(screen.getByLabelText('Новый пароль')).toHaveValue('')
    expect(changePassword).not.toHaveBeenCalled()
  })

  it('retries failed quota request', async () => {
    vi.mocked(getStorageInfo).mockRejectedValueOnce(new Error('network'))
    const user = userEvent.setup()
    render(<AccountDialog onClose={vi.fn()} />)
    await selectSettingsSection('Хранилище')
    await user.click(await screen.findByRole('button', { name: 'Повторить загрузку квоты' }))
    expect(await screen.findByText(/Использовано 25 Б/)).toBeInTheDocument()
    expect(getStorageInfo).toHaveBeenCalledTimes(2)
  })
})
async function fillPassword(user: ReturnType<typeof userEvent.setup>, old: string, next: string, confirm: string) {
  await selectSettingsSection('Безопасность')
  await user.type(screen.getByLabelText('Текущий пароль'), old)
  await user.type(screen.getByLabelText('Новый пароль'), next)
  await user.type(screen.getByLabelText('Повторите новый пароль'), confirm)
}
function appearanceResponse(config: InternalAxiosRequestConfig, defaultCover: string): AxiosResponse {
  return { data: { success: true, data: { defaultCover } }, status: 200, statusText: 'OK', headers: new AxiosHeaders(), config }
}
