import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'

import { ApiError } from '../api/errors'
import { formatBytes } from '../ui/formatBytes'
import { Icon } from '../ui/Icon'
import {
  changeAdminUserPassword,
  changeAdminUserStatus,
  createAdminUser,
  deleteAdminUser,
  getAdminPrivateShareSummary,
  revokeAdminPrivateShares,
  getAdminUsers,
  updateAdminUser,
  type AdminUser,
  type AdminUserPage,
} from './api'
import { quotaBytes, quotaMegabytes } from './quota'

const PAGE_SIZE = 25
const DEFAULT_QUOTA = '10240'
const QUOTA_ERROR = 'Введите квоту без ведущих нулей, например 512 или 1,5 ГБ. Квота должна быть меньше 8192 ТБ.'

type LoadStatus = 'loading' | 'ready' | 'error' | 'forbidden'
type Role = AdminUser['role']
type Editor =
  | { kind: 'create'; name: string; email: string; password: string; confirmation: string; role: Role; quota: string }
  | { kind: 'edit'; user: AdminUser; name: string; email: string; role: Role; quota: string }
  | { kind: 'password'; user: AdminUser; password: string; confirmation: string }
  | { kind: 'status'; user: AdminUser }
  | { kind: 'delete'; user: AdminUser; confirmation: string }
  | { kind: 'revoke-private'; user: AdminUser; confirmation: string }

type UsersSectionProps = {
  onMutationBusyChange?: (busy: boolean) => void
  currentUserId?: number
  onCurrentUserSessionRevoked?: () => void
  onCurrentUserUpdated?: (user: AdminUser) => void
}

export function UsersSection({ onMutationBusyChange, currentUserId, onCurrentUserSessionRevoked, onCurrentUserUpdated }: UsersSectionProps) {
  const [draftSearch, setDraftSearch] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [refresh, setRefresh] = useState(0)
  const [result, setResult] = useState<AdminUserPage | null>(null)
  const [status, setStatus] = useState<LoadStatus>('loading')
  const [editor, setEditor] = useState<Editor | null>(null)
  const [busy, setBusy] = useState(false)
  const [privateBlocked, setPrivateBlocked] = useState(false)
  const [privateCount, setPrivateCount] = useState<number | null>(null)
  const [privateCountError, setPrivateCountError] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)
  const mutationLock = useRef(false)
  const editorPanel = useRef<HTMLDivElement>(null)
  const createButton = useRef<HTMLButtonElement>(null)
  const returnFocusId = useRef<string | null>(null)
  const waitingForRefreshedOpener = useRef(false)
  const storageQuota = editor && 'quota' in editor ? quotaBytes(editor.quota) : null
  const editorKey = editor ? editorTriggerId(editor) : null

  useLayoutEffect(() => {
    if (!editorKey) return
    const field = editorPanel.current?.querySelector<HTMLElement>('input, button[type="button"]')
    field?.focus()
  }, [editorKey])

  useLayoutEffect(() => {
    if (editorKey || !returnFocusId.current) return
    const active = document.activeElement
    if (status === 'loading') {
      if (!waitingForRefreshedOpener.current) createButton.current?.focus()
      waitingForRefreshedOpener.current = true
      return
    }
    const opener = document.getElementById(returnFocusId.current)
    returnFocusId.current = null
    if (!waitingForRefreshedOpener.current || active === document.body || active === createButton.current) {
      (opener ?? createButton.current)?.focus()
    }
    waitingForRefreshedOpener.current = false
  }, [editorKey, status])

  useEffect(() => {
    const controller = new AbortController()
    setStatus('loading')

    void getAdminUsers(page, PAGE_SIZE, search, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) {
          setResult(value)
          setStatus('ready')
        }
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        setResult(null)
        setStatus(cause instanceof ApiError && (cause.status === 403 || cause.kind === 'authorization') ? 'forbidden' : 'error')
      })

    return () => controller.abort()
  }, [page, refresh, search])

  const revokeTargetId = editor?.kind === 'revoke-private' ? editor.user.id : null
  useEffect(() => {
    if (revokeTargetId === null) return
    const controller = new AbortController()
    void getAdminPrivateShareSummary(revokeTargetId, controller.signal).then(result => {
      if (!controller.signal.aborted) {
        if (!Number.isSafeInteger(result.activeOutgoing) || result.activeOutgoing < 0) setPrivateCountError(true)
        else setPrivateCount(result.activeOutgoing)
      }
    }).catch(() => {
      if (!controller.signal.aborted) setPrivateCountError(true)
    })
    return () => controller.abort()
  }, [revokeTargetId])

  function submitSearch(event: FormEvent) {
    event.preventDefault()
    setPage(1)
    setSearch(draftSearch.trim())
  }

  function openEditor(next: Editor) {
    if (mutationLock.current) return
    setError(null)
    setNotice(null)
    setWarning(null)
    setPrivateBlocked(false)
    setPrivateCount(null)
    setPrivateCountError(false)
    returnFocusId.current = editorTriggerId(next)
    setEditor(next)
  }

  function closeEditor() {
    if (!mutationLock.current) setEditor(null)
  }

  async function submitMutation(event: FormEvent) {
    event.preventDefault()
    if (!editor || mutationLock.current) return

    setError(null)
    setNotice(null)
    setWarning(null)

    if ((editor.kind === 'create' || editor.kind === 'password') && editor.password !== editor.confirmation) {
      setError('Пароли не совпадают.')
      return
    }
    if ((editor.kind === 'create' || editor.kind === 'password') && !validPassword(editor.password)) {
      setError('Пароль должен содержать от 12 символов и не более 72 байт в UTF-8.')
      return
    }
    if ((editor.kind === 'create' || editor.kind === 'edit') && !editor.name.trim()) {
      setError('Введите имя пользователя.')
      return
    }
    if ((editor.kind === 'delete' || editor.kind === 'revoke-private') &&
      editor.confirmation.trim().toLowerCase() !== editor.user.email.toLowerCase()) return
    if (editor.kind === 'revoke-private' && (privateCount === null || privateCountError)) return
    if (editor.kind === 'delete' && privateBlocked) return
    let currentEditor = editor
    if ('quota' in editor) {
      if (storageQuota === null) {
        setError(QUOTA_ERROR)
        return
      }
      currentEditor = { ...editor, quota: storageQuota }
    }

    mutationLock.current = true
    onMutationBusyChange?.(true)
    setBusy(true)

    try {
      if (currentEditor.kind === 'create') {
        const created = await createAdminUser({
          name: currentEditor.name.trim(),
          email: currentEditor.email.trim(),
          password: currentEditor.password,
          role: currentEditor.role,
          storageQuota: currentEditor.quota,
        })
        setEditor(null)
        setNotice(`Пользователь ${created.email} создан.`)
        setPage(1)
        setStatus('loading')
        setRefresh((value) => value + 1)
      } else if (currentEditor.kind === 'edit') {
        const target = currentEditor.user
        const updated = await updateAdminUser(target.id, {
          name: currentEditor.name.trim(),
          email: currentEditor.email.trim(),
          role: currentEditor.role,
          storageQuota: currentEditor.quota,
        })
        setEditor(null)
        setNotice(`Данные пользователя ${updated.email} обновлены.`)
        if (target.id === currentUserId) {
          if (updated.role !== target.role || updated.email !== target.email) onCurrentUserSessionRevoked?.()
          else onCurrentUserUpdated?.(updated)
        }
        setStatus('loading')
        setRefresh((value) => value + 1)
      } else if (currentEditor.kind === 'password') {
        await changeAdminUserPassword(currentEditor.user.id, currentEditor.password)
        setEditor(null)
        setNotice('Пароль изменён. Все сеансы пользователя отозваны.')
        if (currentEditor.user.id === currentUserId) onCurrentUserSessionRevoked?.()
      } else if (currentEditor.kind === 'status') {
        const target = currentEditor.user
        const updated = await changeAdminUserStatus(target.id, !target.isActive)
        setEditor(null)
        setNotice(updated.isActive
          ? 'Пользователь реактивирован. Ранее отозванные ссылки и сеансы не восстановлены.'
          : 'Пользователь заблокирован. Его сеансы, публичные ссылки и разрешения на скачивание отозваны.')
        if (target.id === currentUserId && updated.isActive !== target.isActive) onCurrentUserSessionRevoked?.()
        setStatus('loading')
        setRefresh((value) => value + 1)
      } else if (currentEditor.kind === 'revoke-private') {
        const revoked = await revokeAdminPrivateShares(currentEditor.user.id, currentEditor.confirmation.trim())
        setEditor(null)
        setPrivateBlocked(false)
        setNotice(`Личные доступы отозваны: ${revoked.revokedCount}. Аккаунт и файлы не удалены. Удаление выполняется отдельно.`)
      } else {
        const target = currentEditor.user
        const deleted = await deleteAdminUser(target.id)
        setEditor(null)
        if (deleted.cleanupPending) {
          setWarning(`Аккаунт ${target.email} удалён, но физическая очистка части данных не завершена. Требуется проверка хранилища администратором.`)
        } else {
          setNotice(`Пользователь ${target.email} и связанные данные удалены.`)
        }
        setStatus('loading')
        if (result?.items.length === 1 && page > 1) setPage((value) => value - 1)
        else setRefresh((value) => value + 1)
      }
    } catch (cause) {
      if (currentEditor.kind === 'delete' && cause instanceof ApiError && cause.code === 'PRIVATE_SHARES_ACTIVE') {
        setPrivateBlocked(true)
        setEditor({ ...currentEditor, confirmation: '' })
      }
      setError(adminMutationError(cause))
    } finally {
      mutationLock.current = false
      onMutationBusyChange?.(false)
      setBusy(false)
    }
  }

  const totalPages = result && result.pageSize > 0 ? Math.max(1, Math.ceil(result.total / result.pageSize)) : 1

  return <section aria-labelledby="admin-users-title" className="account-section admin-users-section">
    <div className="admin-users-heading">
      <h3 id="admin-users-title">Пользователи</h3>
      <button id="admin-create" ref={createButton} className="button button--primary" disabled={busy} onClick={() => openEditor({ kind: 'create', name: '', email: '', password: '', confirmation: '', role: 'USER', quota: DEFAULT_QUOTA })} type="button">Создать пользователя</button>
    </div>
    <form className="admin-users-search" onSubmit={submitSearch} role="search">
      <label className="field">Поиск пользователей
        <input autoComplete="off" className="input" maxLength={100} onChange={(event) => setDraftSearch(event.target.value)} placeholder="Имя или email" type="search" value={draftSearch} />
      </label>
      <button className="button button--ghost" disabled={status === 'loading' || busy} type="submit">Найти</button>
    </form>

    {notice ? <p className="admin-users-message" role="status">{notice}</p> : null}
    {warning ? <p className="alert alert--danger" role="alert">{warning}</p> : null}

    {editor ? <div ref={editorPanel} aria-labelledby="admin-user-editor-title" className="admin-user-editor">
      <div className="admin-user-editor-heading">
        <h4 id="admin-user-editor-title">{editorTitle(editor)}</h4>
      </div>
      <form onSubmit={(event) => void submitMutation(event)}>
        {editor.kind === 'create' || editor.kind === 'edit' ? <>
          <div className="admin-user-form-grid">
            <label className="field">Имя
              <input autoComplete="off" className="input" disabled={busy} maxLength={100} onChange={(event) => setEditor({ ...editor, name: event.target.value })} required value={editor.name} />
            </label>
            <label className="field">Email
              <input autoComplete="off" className="input" disabled={busy} maxLength={255} onChange={(event) => setEditor({ ...editor, email: event.target.value })} required type="email" value={editor.email} />
            </label>
            <label className="field">Роль
              <select className="input" disabled={busy} onChange={(event) => setEditor({ ...editor, role: event.target.value as Role })} value={editor.role}>
                <option value="USER">Пользователь</option>
                <option value="ADMIN">Администратор</option>
              </select>
            </label>
            <label className="field">Квота, МБ
              <input className="input" disabled={busy} onChange={(event) => setEditor({ ...editor, quota: event.target.value })} required value={editor.quota} />
              <span className="account-hint">Без единицы — МБ. Можно указать 512 МБ, 10 ГБ или 1,5 TB.</span>
              <span className="account-hint">{storageQuota !== null ? formatBytes(storageQuota) : QUOTA_ERROR}</span>
            </label>
          </div>
          {editor.kind === 'create' ? <div className="admin-user-form-grid">
            <label className="field">Пароль
              <input autoComplete="new-password" className="input" disabled={busy} minLength={12} onChange={(event) => setEditor({ ...editor, password: event.target.value })} required type="password" value={editor.password} />
            </label>
            <label className="field">Повторите пароль
              <input autoComplete="new-password" className="input" disabled={busy} minLength={12} onChange={(event) => setEditor({ ...editor, confirmation: event.target.value })} required type="password" value={editor.confirmation} />
            </label>
          </div> : <p className="account-hint">При изменении email или роли все сеансы пользователя будут отозваны. Квота не может быть меньше уже занятого и зарезервированного места.</p>}
        </> : null}

        {editor.kind === 'password' ? <>
          <p>Новый пароль для <strong>{editor.user.email}</strong>. После изменения все сеансы пользователя будут отозваны.</p>
          <div className="admin-user-form-grid">
            <label className="field">Новый пароль
              <input autoComplete="new-password" className="input" disabled={busy} minLength={12} onChange={(event) => setEditor({ ...editor, password: event.target.value })} required type="password" value={editor.password} />
            </label>
            <label className="field">Повторите новый пароль
              <input autoComplete="new-password" className="input" disabled={busy} minLength={12} onChange={(event) => setEditor({ ...editor, confirmation: event.target.value })} required type="password" value={editor.confirmation} />
            </label>
          </div>
        </> : null}

        {editor.kind === 'status' ? <p>{editor.user.isActive
          ? `Заблокировать ${editor.user.email}? Вход будет запрещён, все сеансы, активные публичные ссылки и разрешения на скачивание будут отозваны.`
          : `Реактивировать ${editor.user.email}? Пользователь снова сможет войти, но прежние сеансы и публичные ссылки не восстановятся.`}</p> : null}

        {editor.kind === 'delete' ? <>
          <p>Удаление <strong>{editor.user.email}</strong> необратимо. Будут удалены аккаунт, принадлежащие ему файлы и папки, сеансы и входящие разрешения. Выданные личные доступы требуется предварительно отозвать. Операции восстановления хранилища могут безопасно заблокировать удаление.</p>
          <label className="field">Введите email пользователя для подтверждения
            <input autoComplete="off" className="input" disabled={busy} onChange={(event) => setEditor({ ...editor, confirmation: event.target.value })} required type="email" value={editor.confirmation} />
          </label>
        </> : null}

        {editor.kind === 'revoke-private' ? <>
          <p>Все личные доступы, выданные <strong>{editor.user.email}</strong>, будут окончательно отозваны. Получатели потеряют доступ; файлы, аккаунт и публичные ссылки не изменятся. Повторное предоставление доступа потребует нового разрешения.</p>
          {privateCountError ? <p role="alert">Не удалось проверить число доступов. Закройте форму и повторите.</p> : privateCount === null
            ? <p role="status">Проверяем выданные доступы…</p> : <p>Неотозванных доступов: {privateCount}.</p>}
          <label className="field">Введите email пользователя для подтверждения отзыва
            <input autoComplete="off" className="input" disabled={busy} onChange={(event) => setEditor({ ...editor, confirmation: event.target.value })} required type="email" value={editor.confirmation} />
          </label>
        </> : null}
        {editor.kind === 'delete' && privateBlocked ? <button className="button button--danger" disabled={busy} type="button" onClick={() => {
          setError(null)
          setPrivateCount(null)
          setPrivateCountError(false)
          setEditor({ kind: 'revoke-private', user: editor.user, confirmation: '' })
        }}>Отозвать личные доступы</button> : null}

        {error ? <p className="alert alert--danger" role="alert">{error}</p> : null}
        <div className="dialog-actions">
          <button className="button button--ghost" disabled={busy} onClick={closeEditor} type="button">Отмена</button>
          <button className={`button ${(editor.kind === 'delete' || editor.kind === 'revoke-private') || (editor.kind === 'status' && editor.user.isActive) ? 'button--danger' : 'button--primary'}`} disabled={busy || ((editor.kind === 'delete' || editor.kind === 'revoke-private') && editor.confirmation.trim().toLowerCase() !== editor.user.email.toLowerCase()) || (editor.kind === 'delete' && privateBlocked) || (editor.kind === 'revoke-private' && (privateCount === null || privateCountError))} type="submit">
            {busy ? 'Выполняется…' : editorSubmitLabel(editor)}
          </button>
        </div>
      </form>
    </div> : null}

    {status === 'loading' ? <p role="status">Загружаем пользователей…</p> : null}
    {status === 'error' ? <div className="admin-users-message"><p role="alert">Не удалось загрузить пользователей. Проверьте подключение и повторите попытку.</p><button className="button button--ghost" onClick={() => setRefresh((value) => value + 1)} type="button">Повторить загрузку</button></div> : null}
    {status === 'forbidden' ? <p className="admin-users-message" role="alert">Доступ к списку пользователей запрещён. Требуются права администратора.</p> : null}

    {status === 'ready' && result ? <>
      {result.items.length === 0 ? <p className="admin-users-message" role="status">{search ? `По запросу «${search}» пользователи не найдены.` : 'Пользователи не найдены.'}</p> : <div className="admin-users-table-wrap">
        <table className="admin-users-table">
          <thead><tr><th scope="col">Имя</th><th scope="col">Роль</th><th scope="col">Статус</th><th className="admin-desktop-field" scope="col">Хранилище</th><th scope="col">Сведения</th><th scope="col">Действия</th></tr></thead>
          <tbody>{result.items.map((user) => <tr key={user.id}>
            <th scope="row" className="admin-user-name"><span>{user.name}</span><small className="admin-desktop-field">{user.email}</small></th>
            <td className="admin-user-role">{user.role === 'ADMIN' ? 'Администратор' : 'Пользователь'}</td>
            <td className="admin-user-status">{user.isActive ? 'Активен' : 'Заблокирован'}</td>
            <td className="admin-desktop-field">{formatBytes(user.storageUsed)} из {formatBytes(user.storageQuota)}</td>
            <td className="admin-user-details"><details>
              <summary aria-label={`Сведения о пользователе ${user.name}`}>Подробнее</summary>
              <dl>
                <dt className="admin-compact-field">Email</dt><dd className="admin-compact-field">{user.email}</dd>
                <dt className="admin-compact-field">Занято</dt><dd className="admin-compact-field">{formatBytes(user.storageUsed)}</dd>
                <dt className="admin-compact-field">Квота</dt><dd className="admin-compact-field">{formatBytes(user.storageQuota)}</dd>
                <dt>Файлы</dt><dd>{user.fileCount.toLocaleString('ru-RU')}</dd>
                <dt>Папки</dt><dd>{user.folderCount.toLocaleString('ru-RU')}</dd>
                <dt>Создан</dt><dd><time dateTime={user.createdAt}>{formatDate(user.createdAt)}</time></dd>
              </dl>
            </details></td>
            <td><div className="admin-user-actions">
              <button className="icon-button" disabled={busy} id={`admin-edit-${user.id}`} onClick={() => openEditor({ kind: 'edit', user, name: user.name, email: user.email, role: user.role, quota: quotaMegabytes(user.storageQuota) })} type="button" aria-label={`Редактировать ${user.name}`}><Icon name="edit" /><span>Редактировать</span></button>
              <button className="icon-button" disabled={busy} id={`admin-password-${user.id}`} onClick={() => openEditor({ kind: 'password', user, password: '', confirmation: '' })} type="button" aria-label={`Сменить пароль ${user.name}`}><Icon name="key" /><span>Сменить пароль</span></button>
              <button className="icon-button" disabled={busy} id={`admin-status-${user.id}`} onClick={() => openEditor({ kind: 'status', user })} type="button" aria-label={user.isActive ? `Заблокировать ${user.name}` : `Реактивировать ${user.name}`}><Icon name={user.isActive ? 'lock' : 'user'} /><span>{user.isActive ? 'Заблокировать' : 'Реактивировать'}</span></button>
              <button className="icon-button" disabled={busy || user.id === currentUserId} id={`admin-delete-${user.id}`} onClick={() => openEditor({ kind: 'delete', user, confirmation: '' })} title={user.id === currentUserId ? 'Нельзя удалить собственный аккаунт' : undefined} type="button" aria-label={`Удалить ${user.name}`}><Icon name="trash" /><span>Удалить</span></button>
            </div></td>
          </tr>)}</tbody>
        </table>
      </div>}
      {result.total > 0 ? <footer className="admin-users-pagination">
        <p>Страница {result.page} из {totalPages}. Всего пользователей: {result.total.toLocaleString('ru-RU')}.</p>
        <nav aria-label="Страницы пользователей">
          <button className="button button--ghost" disabled={busy || result.page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))} type="button">Предыдущая страница</button>
          <button className="button button--ghost" disabled={busy || result.page >= totalPages} onClick={() => setPage((value) => value + 1)} type="button">Следующая страница</button>
        </nav>
      </footer> : null}
    </> : null}
  </section>
}

function editorTriggerId(editor: Editor) {
  return editor.kind === 'create' ? 'admin-create' : `admin-${editor.kind}-${editor.user.id}`
}

function editorTitle(editor: Editor): string {
  if (editor.kind === 'create') return 'Новый пользователь'
  if (editor.kind === 'edit') return `Редактирование: ${editor.user.email}`
  if (editor.kind === 'password') return 'Смена пароля'
  if (editor.kind === 'status') return editor.user.isActive ? 'Блокировка пользователя' : 'Реактивация пользователя'
  if (editor.kind === 'revoke-private') return 'Отзыв личных доступов'
  return 'Удаление пользователя'
}

function editorSubmitLabel(editor: Editor): string {
  if (editor.kind === 'create') return 'Создать'
  if (editor.kind === 'edit') return 'Сохранить изменения'
  if (editor.kind === 'password') return 'Изменить пароль пользователя'
  if (editor.kind === 'status') return editor.user.isActive ? 'Заблокировать пользователя' : 'Реактивировать пользователя'
  if (editor.kind === 'revoke-private') return 'Отозвать все личные доступы'
  return 'Удалить навсегда'
}

function validPassword(value: string): boolean {
  return Array.from(value).length >= 12 && new TextEncoder().encode(value).length <= 72 && !value.includes('\0')
}

function adminMutationError(cause: unknown): string {
  if (!(cause instanceof ApiError)) return 'Не удалось выполнить операцию. Повторите попытку.'
  if (cause.kind === 'network') return 'Сервер недоступен. Проверьте подключение и повторите попытку.'
  if (cause.kind === 'authentication' || cause.status === 401) return 'Сессия истекла. Войдите снова.'
  if (cause.kind === 'authorization' || cause.status === 403) return 'Недостаточно прав для этой операции.'
  if (cause.code === 'EMAIL_ALREADY_EXISTS') return 'Пользователь с таким email уже существует.'
  if (cause.code === 'QUOTA_BELOW_COMMITMENTS') return 'Квота меньше занятого или зарезервированного места. Увеличьте значение.'
  if (cause.code === 'LAST_ACTIVE_ADMIN') return 'Нельзя заблокировать, понизить или удалить последнего активного администратора.'
  if (cause.code === 'CANNOT_DELETE_SELF') return 'Нельзя удалить собственный аккаунт администратора.'
  if (cause.code === 'PRIVATE_SHARES_ACTIVE') return 'Удаление приостановлено: сначала явно отзовите выданные личные доступы.'
  if (cause.code === 'ADMIN_CONFIRMATION_MISMATCH') return 'Email аккаунта изменился. Обновите список пользователей и повторите подтверждение.'
  if (cause.code === 'USER_RECOVERY_REQUIRED') return 'Удаление приостановлено: сначала завершите восстановление данных пользователя.'
  if (cause.code === 'USER_STORAGE_OPERATIONS_ACTIVE') return 'Удаление приостановлено: дождитесь завершения активных операций хранилища.'
  if (cause.code === 'USER_NOT_FOUND' || cause.status === 404) return 'Пользователь уже удалён или недоступен. Обновите список.'
  if (cause.code === 'INVALID_QUOTA') return QUOTA_ERROR
  if (cause.status === 400 || cause.status === 422) return 'Проверьте введённые данные пользователя.'
  if (cause.status === 409) return 'Операция конфликтует с текущим состоянием пользователя. Обновите список и повторите.'
  return 'Не удалось выполнить операцию. Повторите попытку.'
}

function formatDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? 'Дата неизвестна' : date.toLocaleDateString('ru-RU')
}
