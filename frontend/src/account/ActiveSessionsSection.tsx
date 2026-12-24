import { useEffect, useRef, useState } from 'react'
import { apiRequest, refreshSession } from '../api/client'
import { ApiError } from '../api/errors'

type Session = { id: string; deviceLabel: string | null; lastActivityAt: string; current: boolean }
type SessionsPage = { current: Session; items: Session[]; page: number; pageSize: number; total: number; legacyCount: number }
type Selection = { kind: 'one'; session: Session } | { kind: 'others' }
const endpoint = '/auth/sessions'
const label = (session: Session) => session.deviceLabel || 'Неизвестное устройство'
const formatDate = (time: string) => new Date(time).toLocaleString('ru-RU', { dateStyle: 'medium', timeStyle: 'short' })

function checkPage(data: SessionsPage): SessionsPage {
  const row = (item: Session | undefined, current: boolean) => Boolean(item && typeof item.id === 'string' && item.current === current &&
    (item.deviceLabel === null || (typeof item.deviceLabel === 'string' && item.deviceLabel.length <= 64)) && Number.isFinite(Date.parse(item.lastActivityAt)))
  if (!data || !row(data.current, true) || !Array.isArray(data.items) || !data.items.every(item => row(item, false)) ||
    data.items.some(item => item.id === data.current.id) || new Set(data.items.map(item => item.id)).size !== data.items.length ||
    !Number.isSafeInteger(data.page) || data.page < 1 || data.pageSize !== 25 || data.items.length > data.pageSize ||
    !Number.isSafeInteger(data.total) || data.total < 0 || !Number.isSafeInteger(data.legacyCount) || data.legacyCount < 0) throw new Error('Invalid sessions page')
  return data
}
async function getSessions(page: number, signal: AbortSignal) {
  const load = async () => checkPage(await apiRequest<SessionsPage>({ method: 'GET', url: endpoint, params:{page}, signal }))
  try { return await load() }
  catch (cause) {
    if (!(cause instanceof ApiError && cause.code === 'SESSION_UPGRADE_REQUIRED') || signal.aborted) throw cause
    // Only the old JWT format calls for an explicit upgrade. Use the existing refresh singleflight.
    await refreshSession()
    if (signal.aborted) throw new Error('Cancelled')
    return load()
  }
}

export function ActiveSessionsSection({ busy, onMutationBusyChange }: { busy: boolean; onMutationBusyChange(busy: boolean): void }) {
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<SessionsPage | null>(null)
  const [loading, setLoading] = useState(true)
  const [selection, setSelection] = useState<Selection | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const reader = useRef<AbortController | null>(null)
  const writing = useRef(false)
  const cancel = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const refresh = useRef<HTMLButtonElement>(null)
  const opener = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    reader.current = controller
    setLoading(true); setError(''); setSelection(null); setResult(null)
    void getSessions(page, controller.signal).then(data => {
      if (controller.signal.aborted) return
      const last = Math.max(1, Math.ceil(data.total/data.pageSize))
      if (page > last) { setPage(last); return }
      setResult(data)
    }).catch(() => {
      if (!controller.signal.aborted) setError('Не удалось получить список сеансов. Попробуйте ещё раз.')
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => { controller.abort() }
  }, [page, revision])

  useEffect(() => { if (selection) cancel.current?.focus() }, [selection])
  const blocked = busy || saving || loading
  function select(next: Selection, button: HTMLButtonElement) {
    if (blocked || writing.current) return
    opener.current = button; setSelection(next); setNotice(''); setError('')
  }
  function dismiss() {
    if (writing.current) return
    setSelection(null); requestAnimationFrame(() => { if (opener.current?.isConnected && !opener.current.disabled) opener.current.focus(); else heading.current?.focus() })
  }
  async function revoke() {
    if (!selection || !result || blocked || writing.current) return
    if (selection.kind === 'one' && selection.session.id === result.current.id) return
    writing.current = true; reader.current?.abort(); setSaving(true); onMutationBusyChange(true); setError(''); setNotice('')
    try {
      const target = selection.kind === 'one' ? encodeURIComponent(selection.session.id) : 'others'
      const response = await apiRequest<{revoked: boolean}>({ method:'DELETE', url:`${endpoint}/${target}` })
      if (response.revoked !== true) throw new Error('Missing receipt')
      setNotice(selection.kind === 'one' ? 'Сеанс завершён.' : 'Все остальные сеансы завершены.')
      setSelection(null); setPage(1); setRevision(value => value+1)
    } catch (cause) {
      setSelection(null); setResult(null)
      setError(cause instanceof ApiError && cause.status === 401 ? 'Ваш сеанс истёк. Проверьте авторизацию и список сеансов.' : 'Сервер не подтвердил завершение. Обновите список перед повторной попыткой.')
    } finally {
      writing.current = false; setSaving(false); onMutationBusyChange(false)
      // A revoked row may disappear or the list may still be loading.
      requestAnimationFrame(() => heading.current?.focus())
    }
  }
  return <section className="account-section active-sessions" aria-labelledby="active-sessions-title">
    <h3 id="active-sessions-title" ref={heading} tabIndex={-1}>Активные сеансы</h3>
    <p className="account-hint">Дата показывает вход или последнее обновление токена, а не присутствие в сети. Устройство определяется приблизительно по браузеру.</p>
    <p className="account-hint">Уже начатая передача или ранее выданная краткоживущая ссылка может завершиться.</p>
    {loading ? <p role="status">Проверяем сеансы…</p> : null}
    {result ? <>
      <ul className="active-sessions-list" aria-label="Устройства">
        {[result.current, ...result.items].map(item => <li key={item.id}>
          <div className="active-sessions-info">
            <strong>{label(item)}</strong>
            {item.current ? <span className="active-sessions-current">Текущий сеанс</span> : null}
            <time className="account-hint" dateTime={item.lastActivityAt}>{formatDate(item.lastActivityAt)}</time>
          </div>
          {!item.current ? <button className="button button--ghost" disabled={blocked || selection !== null} onClick={event => select({kind:'one',session:item},event.currentTarget)} type="button">Завершить сеанс</button> : null}
        </li>)}
      </ul>
      {!result.total && !result.legacyCount ? <p className="account-hint">Других активных сеансов нет.</p> : null}
      {result.legacyCount > 0 ? <p className="account-hint">Старый формат: {result.legacyCount}. Эти сеансы неизвестных устройств можно завершить вместе со всеми остальными.</p> : null}
      {result.total > result.pageSize ? <div className="active-sessions-actions">
        <button className="button button--ghost" disabled={blocked || page===1 || selection!==null} onClick={() => setPage(value => value-1)} type="button">Назад</button>
        <span>Страница {page} из {Math.ceil(result.total/result.pageSize)}</span>
        <button className="button button--ghost" disabled={blocked || page*result.pageSize>=result.total || selection!==null} onClick={() => setPage(value => value+1)} type="button">Далее</button>
      </div> : null}
      {selection ? <div className="active-sessions-confirm" role="group" aria-label="Подтверждение завершения сеансов">
        <strong>{selection.kind==='one' ? `Завершить сеанс на устройстве ${label(selection.session)}?` : 'Завершить все сеансы, кроме текущего?'}</strong>
        <p className="account-hint">{selection.kind === 'one' ? 'На этом устройстве потребуется снова войти. Текущий сеанс сохранится.' : 'На остальных устройствах потребуется снова войти. Текущий сеанс сохранится.'}</p>
        <div className="active-sessions-actions">
          <button ref={cancel} className="button button--ghost" disabled={saving} onClick={dismiss} type="button">Отмена</button>
          <button className="button button--danger" disabled={blocked} onClick={() => void revoke()} type="button">{saving ? 'Завершаем…' : selection.kind==='one' ? 'Подтвердить завершение' : 'Подтвердить завершение всех остальных'}</button>
        </div>
      </div> : null}
      <button className="button button--danger" disabled={blocked || selection!==null} onClick={event => select({kind:'others'},event.currentTarget)} type="button">Завершить остальные сеансы</button>
    </> : null}
    {error ? <p className="alert alert--danger" role="alert">{error}</p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    <button className="button button--ghost" disabled={blocked || selection!==null} ref={refresh} onClick={() => {setNotice('');setRevision(value => value+1)}} type="button">Обновить список</button>
  </section>
}
