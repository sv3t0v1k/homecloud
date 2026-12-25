import { useCallback, useEffect, useRef, useState } from 'react'
import { apiRequest } from '../api/client'
import { ApiError } from '../api/errors'

type Admission = { manualPaused: boolean; hostInhibited: boolean; coordinationBusy: boolean; pending: number }
const endpoint = '/admin/upload-maintenance'

function check(value: Admission): Admission {
  if (!value || [value.manualPaused, value.hostInhibited, value.coordinationBusy].some(flag => typeof flag !== 'boolean') || !Number.isSafeInteger(value.pending) || value.pending < 0) throw new Error('Invalid upload maintenance state')
  return value
}

function headline(state: Admission) {
  if (state.hostInhibited) return 'Идёт обслуживание хоста'
  if (state.coordinationBusy) return 'Приём временно заблокирован'
  if (!state.manualPaused) return 'Приём открыт'
  return state.pending ? 'Ожидаем завершения загрузок' : 'Новые загрузки на паузе'
}

export function UploadMaintenanceSection({ busy = false, onMutationBusyChange }: { busy?: boolean; onMutationBusyChange(busy: boolean): void }) {
  const [state, setState] = useState<Admission | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const reader = useRef<AbortController | null>(null)
  const writer = useRef<AbortController | null>(null)
  const mounted = useRef(false)

  const refresh = useCallback(async () => {
    if (writer.current || reader.current) return
    const request = new AbortController()
    reader.current = request
    try {
      const next = check(await apiRequest<Admission>({ method: 'GET', url: endpoint, signal: request.signal }))
      if (!request.signal.aborted) { setState(next); setError('') }
    } catch {
      if (!request.signal.aborted) { setState(null); setError('Не удалось проверить режим. Попробуйте ещё раз.') }
    } finally { if (reader.current === request) reader.current = null }
  }, [])

  useEffect(() => {
    mounted.current = true
    void refresh()
    // Poll only while this admin panel is open. A late GET cannot supersede a confirmed PUT.
    const timer = window.setInterval(() => { if (!document.hidden) void refresh() }, 10000)
    return () => {
      mounted.current = false
      window.clearInterval(timer)
      reader.current?.abort(); reader.current = null
      if (writer.current) { writer.current.abort(); writer.current = null; onMutationBusyChange(false) }
    }
  }, [refresh, onMutationBusyChange])

  async function setPaused(paused: boolean) {
    if (busy || writer.current || !state) return
    reader.current?.abort(); reader.current = null
    const request = new AbortController()
    writer.current = request
    setSaving(true); setError(''); onMutationBusyChange(true)
    try {
      const next = check(await apiRequest<Admission>({ method: 'PUT', url: endpoint, data: { paused }, signal: request.signal }))
      if (next.manualPaused !== paused) throw new Error('Upload pause not confirmed')
      if (!request.signal.aborted) setState(next)
    } catch (cause) {
      if (!request.signal.aborted) {
        setState(null)
        setError(cause instanceof ApiError && cause.status === 409
          ? 'Состояние меняется. Проверьте его и повторите действие.'
          : 'Сервер не подтвердил изменение. Проверьте состояние ещё раз.')
      }
    } finally {
      if (mounted.current && writer.current === request) { writer.current = null; setSaving(false); onMutationBusyChange(false) }
    }
  }
  return <section className="account-section" aria-labelledby="maintenance-title">
    <h3 id="maintenance-title">Обслуживание загрузок</h3>
    <p className="account-hint">Пауза закрывает приём новых файлов, в том числе по публичным ссылкам. Начатые загрузки можно продолжить или завершить. Скачивание остаётся доступным.</p>
    {state ? <>
      <p role="status"><strong>{headline(state)}</strong></p>
      <p>Незавершённые загрузки: {state.pending}</p>
      {state.hostInhibited || state.coordinationBusy ? <p className="account-hint">{state.hostInhibited ? 'Приём закрыт самим хостом. Администратор не может снять эту блокировку здесь.' : 'Сервер согласует приём загрузок. Попробуйте через несколько секунд.'} Ручная пауза: {state.manualPaused ? 'включена' : 'выключена'}.</p> : null}
      <button className="button button--primary" disabled={busy || saving || state.coordinationBusy || (state.hostInhibited && !state.manualPaused)} onClick={() => void setPaused(!state.manualPaused)} type="button">
        {saving ? 'Сохраняем…' : state.manualPaused ? 'Снять ручную паузу' : 'Приостановить новые загрузки'}
      </button>
      <p className="account-hint">Пауза не останавливает другие операции с диском и не заменяет подготовку к его отключению.</p>
    </> : !error ? <p role="status">Проверяем приём загрузок…</p> : null}
    {error ? <p className="alert alert--danger" role="alert">{error}</p> : null}
    <button className="button button--ghost" disabled={busy || saving} onClick={() => void refresh()} type="button">Обновить состояние</button>
  </section>
}
