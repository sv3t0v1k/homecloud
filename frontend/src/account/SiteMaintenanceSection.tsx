import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '../api/errors'
import { tokenStorage } from '../auth/tokenStorage'
import { changeSiteMaintenance, getSiteMaintenance, type SiteMaintenanceState } from './siteMaintenanceApi'

const recoveryPath = '/maintenance-admin'

function ready(state: SiteMaintenanceState | null) {
  return Boolean(state?.available && !state.hostInhibited && !state.coordinationBusy && state.pending === 0)
}

function headline(state: SiteMaintenanceState) {
  if (!state.available) return 'Общий режим пока недоступен'
  if (state.closed) return 'Сайт закрыт вручную'
  if (state.hostInhibited || state.coordinationBusy) return 'Ручное закрытие выключено'
  return 'Сайт открыт'
}

export function SiteMaintenanceSection({ busy, onMutationBusyChange }: { busy: boolean; onMutationBusyChange(busy: boolean): void }) {
  const [state, setState] = useState<SiteMaintenanceState | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [showRecovery, setShowRecovery] = useState(false)
  const reader = useRef<AbortController | null>(null)
  const writer = useRef<AbortController | null>(null)
  const mounted = useRef(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const action = useRef<HTMLButtonElement>(null)
  const confirmation = useRef<HTMLDivElement>(null)

  const dismissConfirmation = useCallback(() => {
    if (confirmation.current?.contains(document.activeElement)) heading.current?.focus()
    setConfirming(false)
  }, [])

  const refresh = useCallback(async () => {
    if (writer.current || reader.current) return
    const request = new AbortController()
    const owner = tokenStorage.getOwnerGeneration()
    reader.current = request
    try {
      const next = await getSiteMaintenance(request.signal)
      if (request.signal.aborted || owner !== tokenStorage.getOwnerGeneration()) return
      setState(next); setShowRecovery(next.closed); setError('')
      if (!ready(next) || next.closed) dismissConfirmation()
    } catch {
      if (!request.signal.aborted && owner === tokenStorage.getOwnerGeneration()) {
        setState(null); dismissConfirmation(); setError('Не удалось проверить режим сайта. Обновите состояние.')
      }
    } finally { if (reader.current === request) reader.current = null }
  }, [dismissConfirmation])

  useEffect(() => {
    mounted.current = true
    void refresh()
    const timer = window.setInterval(() => { if (!document.hidden) void refresh() }, 10000)
    const stop = tokenStorage.onOwnerChange(() => {
      reader.current?.abort(); reader.current = null
      if (writer.current) { writer.current.abort(); writer.current = null; onMutationBusyChange(false) }
      setState(null); setSaving(false); setShowRecovery(false); dismissConfirmation()
      setError('Сеанс изменился. Обновите состояние сайта.')
    })
    return () => {
      mounted.current = false; stop(); window.clearInterval(timer)
      reader.current?.abort(); reader.current = null
      if (writer.current) { writer.current.abort(); writer.current = null; onMutationBusyChange(false) }
    }
  }, [dismissConfirmation, refresh, onMutationBusyChange])

  useEffect(() => {
    if (!confirming) return
    // Keep the consequence text visible when returning from the upload card.
    confirmation.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'auto' })
    cancel.current?.focus({ preventScroll: true })
  }, [confirming])
  const allowed = ready(state) && !saving && !busy

  function cancelClose() {
    if (writer.current) return
    setConfirming(false)
    window.requestAnimationFrame(() => { if (action.current && !action.current.disabled) action.current.focus(); else heading.current?.focus() })
  }

  async function setClosed(closed: boolean) {
    if (!allowed || writer.current || !state || state.closed === closed || (closed && !confirming)) return
    const wasClosed = state.closed
    const owner = tokenStorage.getOwnerGeneration()
    reader.current?.abort(); reader.current = null
    const request = new AbortController()
    writer.current = request
    setSaving(true); setError(''); onMutationBusyChange(true)
    try {
      const next = await changeSiteMaintenance(closed, request.signal)
      if (request.signal.aborted || owner !== tokenStorage.getOwnerGeneration()) return
      setState(next); setShowRecovery(next.closed); dismissConfirmation()
    } catch (cause) {
      if (!request.signal.aborted && owner === tokenStorage.getOwnerGeneration()) {
        const conflict = cause instanceof ApiError && cause.status === 409
        const unavailable = cause instanceof ApiError && cause.code === 'SITE_MAINTENANCE_UNAVAILABLE'
        setState(null); dismissConfirmation()
        setShowRecovery(wasClosed || (closed && !conflict && !unavailable))
        setError(conflict
          ? 'Изменение не выполнено: состояние изменилось или ещё идут операции. Обновите состояние; при необходимости приостановите новые загрузки и дождитесь завершения начатых.'
          : unavailable
            ? 'Управление обслуживанием сайта недоступно. Проверьте состояние ещё раз.'
            : 'Сервер не подтвердил изменение режима сайта. Проверьте состояние перед повторной попыткой.')
      }
    } finally {
      if (mounted.current && writer.current === request) {
        writer.current = null; setSaving(false); onMutationBusyChange(false)
        heading.current?.focus()
      }
    }
  }

  return <section className="account-section site-maintenance-section" aria-labelledby="site-maintenance-title">
    <h3 id="site-maintenance-title" ref={heading} tabIndex={-1}>Обслуживание сайта</h3>
    <p className="account-hint">Закрывает весь сайт и публичные ссылки. Посетители увидят страницу обслуживания. Пауза загрузок ниже работает отдельно.</p>
    {state ? <>
      <p role="status"><strong>{headline(state)}</strong></p>
      {!state.available ? <p className="account-hint">Этот сервер пока не поддерживает общее закрытие. Обслуживание загрузок ниже работает независимо.</p> : <>
        <p>Незавершённые загрузки и операции: {state.pending}</p>
        {state.pending > 0 ? <p className="account-hint">Сначала приостановите новые загрузки в разделе ниже и дождитесь завершения начатых операций. Не отменяйте их ради закрытия сайта.</p> : null}
      </>}
      {state.hostInhibited ? <p className="account-hint">Идёт обслуживание хоста: ручной режим не может снять эту блокировку.</p> : null}
      {state.coordinationBusy ? <p className="account-hint">Сервер согласует операции. Дождитесь завершения и обновите состояние.</p> : null}
      {confirming && !state.closed ? <div className="site-maintenance-confirm" ref={confirmation} role="group" aria-label="Подтверждение закрытия сайта">
        <strong>Закрыть доступ ко всему HomeCloud?</strong>
        <p className="account-hint">Обычные настройки станут недоступны. Чтобы открыть сайт снова, войдите на странице восстановления доступа по адресу /maintenance-admin. Данные не удаляются.</p>
        <div className="site-maintenance-actions">
          <button ref={cancel} className="button button--ghost" disabled={saving} onClick={cancelClose} type="button">Отмена</button>
          <button className="button button--danger" disabled={!allowed} onClick={() => void setClosed(true)} type="button">{saving ? 'Сохраняем…' : 'Подтвердить закрытие сайта'}</button>
        </div>
      </div> : null}
    </> : !error ? <p role="status">Проверяем режим сайта…</p> : null}
    {error ? <p className="alert alert--danger" role="alert">{error}</p> : null}
    <div className="site-maintenance-actions">
      {state && !confirming ? <button ref={action} className={`button ${state.closed ? 'button--primary' : 'button--danger'}`} disabled={!allowed} onClick={() => { if (!allowed) return; if (state.closed) void setClosed(false); else setConfirming(true) }} type="button">{saving ? 'Сохраняем…' : state.closed ? 'Открыть сайт' : 'Закрыть сайт'}</button> : null}
      <button className="button button--ghost" disabled={saving || busy} onClick={() => void refresh()} type="button">Обновить состояние сайта</button>
    </div>
    {showRecovery ? <div className="site-maintenance-recovery">
      <p className="account-hint">Если обычные настройки недоступны, войдите как администратор на отдельной странице. Она не позволяет снять блокировку хоста.</p>
      <a className="button button--ghost" href={recoveryPath}>Страница восстановления доступа</a>
    </div> : null}
  </section>
}
