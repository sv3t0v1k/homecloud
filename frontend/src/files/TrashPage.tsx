import { useEffect, useRef, useState } from 'react'
import { useDialogFocus } from '../accessibility/useDialogFocus'
import { Icon } from '../ui/Icon'
import { FileFormatIcon } from './FileFormatIcon'
import type { TrashContents } from '../types/files'
import { emptyTrash, getTrash, permanentlyDelete, restoreTrashItem } from './api'
import { fileBatchMessage, fileTargetKey, runFileBatch, type FileTarget } from './fileBatch'
import { safeOperationError } from './operationErrors'

type State =
  | { status: 'loading' }
  | { status: 'ready'; contents: TrashContents; warning: string | null }
  | { status: 'error'; message: string }

export function TrashPage({
  embedded = false,
  onConfirmationChange,
}: {
  embedded?: boolean
  onConfirmationChange?(open: boolean): void
} = {}) {
  const [state, setState] = useState<State>({ status: 'loading' })
  const [reloadKey, setReloadKey] = useState(0)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [pending, setPending] = useState<string | null>(null)
  const [confirmation, setConfirmation] = useState<{ title: string; confirmLabel: string; targets?: Array<FileTarget & { name: string }>; run(): void } | null>(null)
  const [batchNotice, setBatchNotice] = useState<{ message: string; failed: boolean } | null>(null)
  const generation = useRef(0)
  const pendingRef = useRef<string | null>(null)

  useEffect(() => { onConfirmationChange?.(confirmation !== null); return () => onConfirmationChange?.(false) }, [confirmation, onConfirmationChange])
  useEffect(() => {
    const current = ++generation.current
    const controller = new AbortController()
    getTrash(controller.signal).then((contents) => {
      if (current === generation.current && !controller.signal.aborted) setState({ status: 'ready', contents, warning: null })
    }).catch((error: unknown) => {
      if (current !== generation.current || controller.signal.aborted) return
      const message = safeOperationError(error, 'Не удалось загрузить корзину.')
      setState((previous) => previous.status === 'ready' ? { ...previous, warning: message } : { status: 'error', message })
    })
    return () => controller.abort()
  }, [reloadKey])

  function removeItems(items: FileTarget[]) {
    const keys = new Set(items.map(fileTargetKey))
    setSelected((previous) => new Set([...previous].filter((key) => !keys.has(key))))
    setState((previous) => previous.status !== 'ready' ? previous : {
      ...previous,
      warning: null,
      contents: {
        files: previous.contents.files.filter((item) => !keys.has(`file:${item.id}`)),
        folders: previous.contents.folders.filter((item) => !keys.has(`folder:${item.id}`)),
      },
    })
  }

  function refresh() {
    generation.current += 1
    setReloadKey((value) => value + 1)
  }

  async function mutate(key: string, operation: () => Promise<unknown>, remove?: FileTarget) {
    if (pendingRef.current) return
    pendingRef.current = key
    setPending(key)
    setBatchNotice(null)
    try {
      await operation()
      if (remove) removeItems([remove])
      refresh()
    } catch (error) {
      setState((previous) => previous.status === 'ready' ? { ...previous, warning: safeOperationError(error, 'Не удалось выполнить операцию.') } : previous)
    } finally {
      pendingRef.current = null
      setPending(null)
    }
  }

  async function mutateSelected(operation: 'restore' | 'delete', targets: FileTarget[]) {
    if (pendingRef.current || !targets.length) return
    pendingRef.current = 'bulk'
    setPending('bulk')
    setBatchNotice(null)
    try {
      const request = operation === 'restore' ? restoreTrashItem : permanentlyDelete
      const outcome = await runFileBatch(targets, ({ kind, id }) => request(kind, id))
      if (outcome.succeeded.length) removeItems(outcome.succeeded)
      refresh()
      const summary = fileBatchMessage(operation === 'restore' ? 'Восстановлено' : 'Удалено навсегда', outcome)
      setBatchNotice({
        failed: outcome.failed !== null,
        message: outcome.failed
          ? `${summary} ${safeOperationError(outcome.failed.cause, 'Не удалось выполнить операцию.')}`
          : summary,
      })
    } finally {
      pendingRef.current = null
      setPending(null)
    }
  }

  if (state.status === 'loading') return <div className="loading-state" aria-live="polite" role="status"><p>Загружаем корзину…</p><div aria-hidden="true" className="skeleton-row" /><div aria-hidden="true" className="skeleton-row" /><div aria-hidden="true" className="skeleton-row" /></div>
  if (state.status === 'error') return <div className="alert alert--danger" role="alert"><p>{state.message}</p><button className="button button--ghost" onClick={() => setReloadKey((value) => value + 1)} type="button">Попробовать снова</button></div>

  const items = [
    ...state.contents.folders.map((item) => ({ ...item, kind: 'folder' as const })),
    ...state.contents.files.map((item) => ({ ...item, kind: 'file' as const })),
  ]
  const targets = items.filter((item) => selected.has(fileTargetKey(item)))
  return (
    <section aria-labelledby={embedded ? "trash-dialog-heading" : "trash-heading"} className="trash-page">
      {(!embedded || items.length > 0) ? <header className="page-header">
        <div>
          {!embedded ? <>
            <p className="eyebrow">Удалённые объекты</p>
            <h2 className="page-heading" id="trash-heading">Корзина</h2>
          </> : null}
          <p className="page-description">Восстановите нужное или удалите навсегда. Безвозвратное удаление нельзя отменить.</p>
        </div>
        <button className="button button--danger" disabled={items.length === 0 || pending !== null} onClick={(event) => { event.currentTarget.focus(); setConfirmation({
          title: 'Очистить корзину?',
          confirmLabel: 'Удалить всё навсегда',
          run: () => void mutate('empty', async () => { await emptyTrash(); setSelected(new Set()) }),
        }) }} type="button"><Icon name="trash" />{pending === 'empty' ? 'Очищаем…' : 'Очистить корзину'}</button>
      </header> : null}
      {items.length > 0 ? (
        <div className="trash-selection">
          <label className="trash-select-all">
            <input aria-label="Выбрать всё в корзине" checked={targets.length === items.length} disabled={pending !== null} onChange={(event) => setSelected(event.target.checked ? new Set(items.map(fileTargetKey)) : new Set())} type="checkbox" />
            {' '}Выбрать всё
          </label>
          {targets.length ? <div className="trash-selection-actions" role="group" aria-label="Действия с выбранными объектами">
            <span>Выбрано: {targets.length}</span>
            <button className="button button--ghost" disabled={pending !== null} onClick={() => void mutateSelected('restore', targets)} type="button">Восстановить выбранное</button>
            <button className="button button--danger" disabled={pending !== null} onClick={(event) => {
              event.currentTarget.focus()
              setConfirmation({
                title: 'Удалить выбранное навсегда?',
                confirmLabel: 'Удалить выбранное навсегда',
                targets,
                run: () => void mutateSelected('delete', targets),
              })
            }} type="button">Удалить выбранное</button>
          </div> : null}
        </div>
      ) : null}
      {batchNotice ? <p className={batchNotice.failed ? 'alert alert--danger' : 'alert alert--success'} role={batchNotice.failed ? 'alert' : 'status'}>{batchNotice.message}</p> : null}
      {state.warning ? <div className="alert alert--danger" role="alert">{state.warning} <button className="button button--ghost" onClick={() => setReloadKey((value) => value + 1)} type="button">Повторить</button></div> : null}
      {items.length === 0 ? <div className="empty-state"><Icon name="trash" height={36} width={36} /><h3>Корзина пуста</h3><p className="muted">Здесь появятся удалённые файлы и папки.</p></div> : (
        <ul className="trash-list" aria-label="Удалённые файлы и папки">{items.map((item) => {
          const key = `${item.kind}:${item.id}`
          return <li className="trash-card" key={key}>
            <input aria-label={`Выбрать ${item.name}`} type="checkbox" disabled={pending !== null} checked={selected.has(key)} onChange={() => setSelected((previous) => { const next = new Set(previous); if (next.has(key)) next.delete(key); else next.add(key); return next })} />
            <FileFormatIcon name={item.name} mimeType={item.kind === 'file' ? item.mimeType : undefined} isFolder={item.kind === 'folder'} className="item-icon" />
            <div className="trash-details">
              <h3 className="item-name">{item.name}</h3>
              <p className="muted">{item.kind === 'folder' ? 'Папка' : 'Файл'} · Удалено: <span className="mono">{item.deletedAt ? new Date(item.deletedAt).toLocaleString('ru-RU') : 'Дата неизвестна'}</span></p>
            </div>
            <div className="trash-actions">
              <button aria-label={`Восстановить ${item.name}`} className="button button--ghost" disabled={pending !== null} onClick={() => void mutate(`restore:${key}`, () => restoreTrashItem(item.kind, item.id), { kind: item.kind, id: item.id })} type="button">{pending === `restore:${key}` ? 'Восстанавливаем…' : 'Восстановить'}</button>
              <button aria-label={`Удалить ${item.name} навсегда`} className="button button--danger" disabled={pending !== null} onClick={(event) => { event.currentTarget.focus(); setConfirmation({
                title: `Удалить «${item.name}» навсегда?`,
                confirmLabel: 'Удалить навсегда',
                run: () => void mutate(`delete:${key}`, () => permanentlyDelete(item.kind, item.id), { kind: item.kind, id: item.id }),
              }) }} type="button">{pending === `delete:${key}` ? 'Удаляем…' : 'Удалить навсегда'}</button>
            </div>
          </li>
        })}</ul>
      )}
      {confirmation ? <TrashConfirmation title={confirmation.title} confirmLabel={confirmation.confirmLabel} targets={confirmation.targets} onClose={() => setConfirmation(null)} onConfirm={() => { setConfirmation(null); confirmation.run() }} /> : null}
    </section>
  )
}

function TrashConfirmation({ title, confirmLabel, targets, onClose, onConfirm }: { title: string; confirmLabel: string; targets?: Array<FileTarget & { name: string }>; onClose(): void; onConfirm(): void }) {
  const cancelRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useDialogFocus(onClose, cancelRef)
  return <div className="dialog-overlay" role="dialog" aria-modal="true" aria-labelledby="trash-confirm-title" aria-describedby="trash-confirm-description" ref={dialogRef} tabIndex={-1}>
    <div className="dialog-surface">
      <header className="dialog-header"><h3 id="trash-confirm-title">{title}</h3></header>
      <div className="dialog-body">
        <p className="muted" id="trash-confirm-description">Это действие нельзя отменить. Восстановить удалённые объекты не получится.</p>
        {targets ? <ul>{targets.map((item) => <li key={fileTargetKey(item)}>{item.name}</li>)}</ul> : null}
      </div>
      <div className="dialog-actions"><button className="button button--ghost" ref={cancelRef} onClick={onClose} type="button">Отмена</button><button className="button button--danger" onClick={onConfirm} type="button">{confirmLabel}</button></div>
    </div>
  </div>
}
