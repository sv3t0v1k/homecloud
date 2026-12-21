import { useEffect, useRef, useState, type FormEvent } from 'react'
import { apiRequest } from '../api/client'

type ExistingLink = { id: string; read: boolean; deposit: boolean; expiresAt: string }
type LinkList = { status: 'loading' | 'error' } | { status: 'ready'; items: ExistingLink[] }
export function LibraryLinks({ endpoint, canUpload, onBusyChange }: { endpoint: string; canUpload: boolean; onBusyChange?(busy: boolean): void }) {
  const [read, setRead] = useState(true)
  const [deposit, setDeposit] = useState(false)
  const [days, setDays] = useState(7)
  const [password, setPassword] = useState('')
  const [link, setLink] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [list, setList] = useState<LinkList>({ status: 'loading' })
  const [revision, setRevision] = useState(0)
  const pending = useRef(false)
  useEffect(() => {
    const controller = new AbortController()
    void apiRequest<ExistingLink[]>({ url: endpoint, signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setList(Array.isArray(value) ? { status: 'ready', items: value } : { status: 'error' })
    }, () => { if (!controller.signal.aborted) setList({ status: 'error' }) })
    return () => controller.abort()
  }, [endpoint, revision])

  function refreshLinks() {
    setList({ status: 'loading' })
    setRevision(value => value + 1)
  }
  async function create(event: FormEvent) {
    event.preventDefault()
    const allowDeposit = canUpload && deposit
    if (pending.current || list.status !== 'ready' || (!read && !allowDeposit) || !Number.isInteger(days) || days < 1 || days > 30) return
    pending.current = true
    onBusyChange?.(true)
    setBusy(true); setError(''); setLink('')
    try {
      const result = await apiRequest<{ path: string }>({
        method: 'POST', url: endpoint, data: { read, deposit: allowDeposit, days, password: password || null },
      })
      if (!/^\/library-share\/[a-f0-9]{64}$/.test(result.path)) throw new Error('Invalid public link')
      setLink(new URL(result.path, window.location.origin).href)
      setPassword('')
      refreshLinks()
    } catch { setError('Не удалось создать ссылку. Проверьте права на папку.') }
    finally { pending.current = false; onBusyChange?.(false); setBusy(false) }
  }
  async function revoke(id: string) {
    if (pending.current) return
    pending.current = true
    onBusyChange?.(true)
    setBusy(true); setError('')
    try {
      await apiRequest({ method: 'DELETE', url: `/external-libraries/links/${encodeURIComponent(id)}` })
      setLink('')
      refreshLinks()
    } catch { setError('Не удалось отозвать ссылку.') }
    finally { pending.current = false; onBusyChange?.(false); setBusy(false) }
  }

  return <section className="library-links" aria-label="Гостевые ссылки">
    {link ? <label className="field">Новая ссылка (скопируйте сейчас)<input className="input" readOnly value={link} onFocus={event => event.currentTarget.select()} /></label> : null}
    {error ? <p className="inline-alert" role="alert">{error}</p> : null}
    {list.status === 'loading' ? <p role="status">Загружаем ссылки…</p> : null}
    {list.status === 'error' ? <div className="inline-alert" role="alert">
      <p>Не удалось получить ссылки.</p><button className="text-link" type="button" onClick={refreshLinks}>Повторить</button>
    </div> : null}
    {list.status === 'ready' ? <>
      <form className="external-libraries__policy library-links__form" onSubmit={event => void create(event)}>
        <p>Гостям не понадобится аккаунт. Выберите, что разрешить по ссылке.</p>
        <label><span><input type="checkbox" checked={read} disabled={busy} onChange={event => setRead(event.currentTarget.checked)} /> Просмотр и скачивание</span></label>
        {canUpload ? <label><span><input type="checkbox" checked={deposit} disabled={busy} onChange={event => setDeposit(event.currentTarget.checked)} /> Приём файлов без аккаунта</span></label> : null}
        <label className="field">Срок, дней<input className="input" type="number" min={1} max={30} value={days} disabled={busy} onChange={event => setDays(Number(event.currentTarget.value))} required /></label>
        <label className="field">Пароль, необязательно<input className="input" type="password" autoComplete="new-password" value={password} disabled={busy} onChange={event => setPassword(event.currentTarget.value)} maxLength={64} /></label>
        <button className="button button--primary" disabled={busy || (!read && (!deposit || !canUpload))} type="submit">Создать ссылку</button>
      </form>
      {list.items.length ? <div className="library-links__existing">
        <h3>Мои ссылки</h3>
        {list.items.map(item => <div className="external-libraries__admin-row" key={item.id}>
          <span>{[item.read ? 'Просмотр' : '', item.deposit ? 'Приём файлов' : ''].filter(Boolean).join(' и ')} · до {new Date(item.expiresAt).toLocaleDateString('ru-RU')}</span>
          <button className="button button--ghost" disabled={busy} type="button" onClick={() => void revoke(item.id)}>Отозвать</button>
        </div>)}
      </div> : null}
    </> : null}
  </section>
}
