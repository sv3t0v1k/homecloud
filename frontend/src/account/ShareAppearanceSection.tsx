import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ApiError } from '../api/errors'
import { getShareAppearance, updateShareAppearance, type ShareCoverPreset } from '../sharing/api'
import { publicShareCoverAssets } from '../sharing/publicShareCoverAssets'

const options: readonly { value: ShareCoverPreset; label: string }[] = [
  { value: 'bay', label: 'Тихая бухта' },
  { value: 'night-city', label: 'Ночной город' },
  { value: 'graphite', label: 'Графит' },
]

export function ShareAppearanceSection({ onMutationBusyChange }: { onMutationBusyChange(busy: boolean): void }) {
  const [persisted, setPersisted] = useState<ShareCoverPreset | null>(null)
  const [selected, setSelected] = useState<ShareCoverPreset | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const mutation = useRef<AbortController | null>(null)

  useEffect(() => {
    const request = new AbortController()
    setLoading(true)
    setError(null)
    void getShareAppearance(request.signal).then(result => {
      if (request.signal.aborted) return
      if (!options.some(option => option.value === result?.defaultCover)) throw new Error('Unknown cover')
      setSelected(result.defaultCover)
      setPersisted(result.defaultCover)
    }).catch(cause => {
      if (!request.signal.aborted) setError(appearanceError(cause, 'Не удалось загрузить обложку по умолчанию.'))
    }).finally(() => {
      if (!request.signal.aborted) setLoading(false)
    })
    return () => request.abort()
  }, [attempt])

  useEffect(() => () => {
    if (mutation.current) {
      mutation.current.abort()
      mutation.current = null
      onMutationBusyChange(false)
    }
  }, [onMutationBusyChange])

  async function save(event: FormEvent) {
    event.preventDefault()
    if (loading || !persisted || !selected || selected === persisted || mutation.current) return
    const request = new AbortController()
    mutation.current = request
    setSaving(true)
    setError(null)
    setNotice(null)
    onMutationBusyChange(true)
    try {
      const result = await updateShareAppearance(selected, request.signal)
      if (request.signal.aborted) return
      if (result?.defaultCover !== selected) throw new Error('Default cover not confirmed')
      setPersisted(result.defaultCover)
      setNotice('Обложка по умолчанию сохранена.')
    } catch (cause) {
      if (!request.signal.aborted) setError(appearanceError(cause, 'Не удалось сохранить обложку по умолчанию.'))
    } finally {
      if (!request.signal.aborted) {
        mutation.current = null
        setSaving(false)
        onMutationBusyChange(false)
      }
    }
  }

  return <section className="account-section" aria-labelledby="share-appearance-title">
    <h3 id="share-appearance-title">Публичные ссылки</h3>
    <p className="account-hint">Обложка по умолчанию применяется к новым и уже созданным ссылкам без собственного изображения.</p>
    {loading ? <p role="status">Загружаем настройки обложек…</p> : null}
    {persisted !== null ? <form onSubmit={event => void save(event)}>
      <fieldset disabled={saving} style={{ border: 0, padding: 0, margin: '0 0 var(--space-4)', minWidth: 0 }}>
        <legend style={{ marginBottom: 'var(--space-3)' }}>Обложка по умолчанию</legend>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 130px), 1fr))', gap: 'var(--space-3)' }}>
          {options.map(option => <label key={option.value} style={{
            display: 'grid', overflow: 'hidden', borderRadius: 'var(--radius-md)',
            border: `1px solid var(${selected === option.value ? '--accent' : '--border-control'})`,
            background: 'var(--surface-secondary)', cursor: saving ? 'default' : 'pointer',
          }}>
            <img src={publicShareCoverAssets[option.value]} alt="" decoding="async" style={{ width: '100%', aspectRatio: '16 / 9', objectFit: 'cover', display: 'block' }} />
            <span style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-2)', minHeight: 44, padding: '0 var(--space-2)' }}>
              <input type="radio" name="share-default-cover" value={option.value} checked={selected === option.value}
                style={{ accentColor: 'var(--accent)' }} onChange={() => { setSelected(option.value); setNotice(null); setError(null) }} />
              {option.label}
            </span>
          </label>)}
        </div>
      </fieldset>
      <button className="button button--primary" type="submit" disabled={saving || selected === persisted}>{saving ? 'Сохраняем…' : 'Сохранить обложку'}</button>
    </form> : null}
    {error ? <p className="alert alert--danger" role="alert">{error}</p> : null}
    {!loading && persisted === null ? <button className="button button--ghost" type="button" onClick={() => setAttempt(value => value + 1)}>Повторить загрузку настроек</button> : null}
    {notice ? <p role="status">{notice}</p> : null}
  </section>
}

function appearanceError(cause: unknown, fallback: string) {
  if (cause instanceof ApiError) {
    if (cause.kind === 'authentication') return 'Сеанс завершён. Войдите снова.'
    if (cause.status === 403) return 'Менять обложку по умолчанию может только администратор.'
    if (cause.kind === 'network') return 'Сервер недоступен. Проверьте соединение и попробуйте ещё раз.'
  }
  return fallback
}
