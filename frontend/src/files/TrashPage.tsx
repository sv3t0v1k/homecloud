import { useEffect, useRef, useState } from 'react'
import { useDialogFocus } from '../accessibility/useDialogFocus'
import { Icon } from '../ui/Icon'
import { formatBytes } from '../ui/formatBytes'
import { ApiError } from '../api/errors'
import { FileFormatIcon } from './FileFormatIcon'
import type { TrashContents, TrashFile, TrashFolder, TrashRestoreResult } from '../types/files'
import { emptyTrash, getTrash, permanentlyDelete, restoreTrashItem } from './api'
import { fileBatchMessage, fileTargetKey, runFileBatch, type FileTarget } from './fileBatch'
import { safeOperationError } from './operationErrors'

type TrashTarget = (TrashFile & { kind: 'file' }) | (TrashFolder & { kind: 'folder' })
type RestoreLocation = { name: string; path: string; parentId: number | null; kind: 'file' | 'folder'; id: number }

function parentLocation(path: string[] | null | undefined) {
  return Array.isArray(path) ? ['Мои файлы', ...path].join(' / ') : 'Исходная папка неизвестна'
}

function recordLocation(item: FileTarget, result: TrashRestoreResult): RestoreLocation | null {
  if (!result || typeof result.name !== 'string' || !Array.isArray(result.parentPath) ||
      !(result.parentId === null || Number.isSafeInteger(result.parentId))) return null
  return { name: result.name, path: parentLocation(result.parentPath) + ' / ' + result.name, parentId: result.parentId, kind: item.kind, id: item.id }
}

function staleTrash(error: unknown) {
  return error instanceof ApiError && (error.status === 409 || error.status === 404)
}

type State =
  | { status: 'loading' }
  | { status: 'ready'; contents: TrashContents; warning: string | null }
  | { status: 'error'; message: string }

export function TrashPage({
  embedded = false,
  onConfirmationChange,
  onAutoClose,
  onOpenDestination,
}: {
  embedded?: boolean
  onConfirmationChange?(open: boolean): void
  onAutoClose?(): void
  onOpenDestination?(parentId: number | null, target: FileTarget): void
} = {}) {
  const [state, setState] = useState<State>({ status: 'loading' })
  const [reloadKey, setReloadKey] = useState(0)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [pending, setPending] = useState<string | null>(null)
  const [confirmation, setConfirmation] = useState<{ title: string; confirmLabel: string; targets?: TrashTarget[]; run(): void } | null>(null)
  const [batchNotice, setBatchNotice] = useState<{ message: string; failed: boolean } | null>(null)
  const [restored, setRestored] = useState<RestoreLocation[]>([])
  const generation = useRef(0)
  const pendingRef = useRef<string | null>(null)
  const closeAfterDeletion = useRef(false)
  const [verifiedEmptyAfterDeletion, setVerifiedEmptyAfterDeletion] = useState(false)

  useEffect(() => {
    if (!verifiedEmptyAfterDeletion || !onAutoClose) return
    const timer = window.setTimeout(onAutoClose, 2000)
    return () => window.clearTimeout(timer)
  }, [verifiedEmptyAfterDeletion, onAutoClose])

  useEffect(() => { onConfirmationChange?.(confirmation !== null); return () => onConfirmationChange?.(false) }, [confirmation, onConfirmationChange])
  useEffect(() => {
    const current = ++generation.current
    const controller = new AbortController()
    getTrash(controller.signal).then((contents) => {
      if (current !== generation.current || controller.signal.aborted) return
      const wasDeletion = closeAfterDeletion.current
      closeAfterDeletion.current = false
      setState({ status: 'ready', contents, warning: null })
      setVerifiedEmptyAfterDeletion(wasDeletion && !contents.files.length && !contents.folders.length)
    }).catch((error: unknown) => {
      if (current !== generation.current || controller.signal.aborted) return
      closeAfterDeletion.current = false
      setVerifiedEmptyAfterDeletion(false)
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
        ...previous.contents,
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
    closeAfterDeletion.current = false
    setVerifiedEmptyAfterDeletion(false)
    pendingRef.current = key
    setPending(key)
    setBatchNotice(null)
    setRestored([])
    try {
      const result = await operation()
      if (remove && key.startsWith('restore:')) {
        const location = recordLocation(remove, result as TrashRestoreResult)
        if (location) setRestored([location])
      }
      if (remove) removeItems([remove])
      closeAfterDeletion.current = key === 'empty' || key.startsWith('delete:')
      refresh()
    } catch (error) {
      if (staleTrash(error) && (key === 'empty' || key.startsWith('delete:'))) {
        setSelected(new Set())
        setBatchNotice({ failed: true, message: 'Корзина изменилась. Проверьте обновлённый список и подтвердите удаление заново.' })
        setState({ status: 'loading' })
        refresh()
      } else {
        setState((previous) => previous.status === 'ready' ? { ...previous, warning: safeOperationError(error, 'Не удалось выполнить операцию.') } : previous)
      }
    } finally {
      pendingRef.current = null
      setPending(null)
    }
  }

  async function mutateSelected(operation: 'restore' | 'delete', targets: TrashTarget[]) {
    if (pendingRef.current || !targets.length) return
    closeAfterDeletion.current = false
    setVerifiedEmptyAfterDeletion(false)
    pendingRef.current = 'bulk'
    setPending('bulk')
    setBatchNotice(null)
    setRestored([])
    try {
      const locations: RestoreLocation[] = []
      const outcome = await runFileBatch(targets, async (item) => {
        if (operation === 'delete') return permanentlyDelete(item.kind, item.id, item.trashGeneration)
        const result = await restoreTrashItem(item.kind, item.id)
        const location = recordLocation(item, result)
        if (location) locations.push(location)
        return result
      })
      setRestored(locations)
      if (outcome.succeeded.length) removeItems(outcome.succeeded)
      closeAfterDeletion.current = operation === 'delete' && outcome.failed === null
      const conflict = operation === 'delete' && outcome.failed && staleTrash(outcome.failed.cause)
      if (conflict) {
        setSelected(new Set())
        setState({ status: 'loading' })
      }
      refresh()
      const summary = fileBatchMessage(operation === 'restore' ? 'Восстановлено' : 'Удалено навсегда', outcome)
      setBatchNotice({
        failed: outcome.failed !== null,
        message: outcome.failed
          ? `${summary} ${conflict ? 'Корзина изменилась. Проверьте обновлённый список и подтвердите удаление заново.' : safeOperationError(outcome.failed.cause, 'Не удалось выполнить операцию.')}`
          : summary,
      })
    } finally {
      pendingRef.current = null
      setPending(null)
    }
  }

  if (state.status === 'loading') return <div className="loading-state" aria-live="polite" role="status"><p>Загружаем корзину…</p><div aria-hidden="true" className="skeleton-row" /><div aria-hidden="true" className="skeleton-row" /><div aria-hidden="true" className="skeleton-row" /></div>
  if (state.status === 'error') return <div className="alert alert--danger" role="alert"><p>{state.message}</p><button className="button button--ghost" onClick={() => setReloadKey((value) => value + 1)} type="button">Попробовать снова</button></div>

  const items: TrashTarget[] = [
    ...state.contents.folders.map((item) => ({ ...item, kind: 'folder' as const })),
    ...state.contents.files.map((item) => ({ ...item, kind: 'file' as const })),
  ]
  const targets = items.filter((item) => selected.has(fileTargetKey(item)))
  return (
    <section aria-labelledby={embedded ? "trash-dialog-heading" : "trash-heading"} className="trash-page">
      {(!embedded || (items.length > 0 && targets.length === 0)) ? <header className="page-header">
        <div>
          {!embedded ? <>
            <p className="eyebrow">Удалённые объекты</p>
            <h2 className="page-heading" id="trash-heading">Корзина</h2>
          </> : null}
          <p className="page-description">Восстановите нужное или удалите навсегда. Безвозвратное удаление нельзя отменить.</p>
        </div>
        {targets.length === 0 ? <button className="button button--danger" disabled={items.length === 0 || pending !== null || !state.contents.snapshotToken} onClick={(event) => { event.currentTarget.focus(); setConfirmation({
          title: 'Очистить корзину?',
          confirmLabel: 'Удалить всё навсегда',
          targets: items,
          run: () => void mutate('empty', async () => { await emptyTrash(state.contents.snapshotToken); setSelected(new Set()) }),
        }) }} type="button"><Icon name="trash" />{pending === 'empty' ? 'Очищаем…' : 'Очистить корзину'}</button> : null}
      </header> : null}
      {items.length > 0 ? (
        <div className="trash-selection">
          <label className="trash-select-all">
            <input aria-label="Выбрать всё в корзине" checked={targets.length === items.length} disabled={pending !== null} onChange={(event) => setSelected(event.target.checked ? new Set(items.map(fileTargetKey)) : new Set())} type="checkbox" />
            <span className="trash-select-all-label">Выбрать всё</span><span className="trash-select-all-compact" aria-hidden="true">Все</span>
          </label>
          {targets.length ? <div className="trash-selection-actions" role="group" aria-label="Действия с выбранными объектами">
            <span>Выбрано: {targets.length}</span>
            <button aria-label="Восстановить выбранное" title="Восстановить выбранное" className="button button--ghost trash-action trash-action--restore" disabled={pending !== null} onClick={() => void mutateSelected('restore', targets)} type="button"><Icon name="undo" /><span className="trash-action-label" aria-hidden="true">Восстановить выбранное</span></button>
            <button aria-label="Удалить выбранное" title="Удалить выбранное" className="button button--danger trash-action trash-action--delete" disabled={pending !== null || targets.some(item => !item.trashGeneration)} onClick={(event) => {
              event.currentTarget.focus()
              setConfirmation({
                title: 'Удалить выбранное навсегда?',
                confirmLabel: 'Удалить выбранное навсегда',
                targets,
                run: () => void mutateSelected('delete', targets),
              })
            }} type="button"><Icon name="trash" /><span className="trash-action-label" aria-hidden="true">Удалить выбранное</span></button>
          </div> : null}
        </div>
      ) : null}
      {batchNotice ? <p className={batchNotice.failed ? 'alert alert--danger' : 'alert alert--success'} role={batchNotice.failed ? 'alert' : 'status'}>{batchNotice.message}</p> : null}
      {restored.length ? <div className="alert alert--success trash-restore-location" role="status">{restored.map(item => <div key={fileTargetKey(item)}><span>Восстановлено: <strong>{item.path}</strong></span>{onOpenDestination ? <button className="button button--ghost" type="button" onClick={() => onOpenDestination(item.parentId, { kind: item.kind, id: item.id })}>{item.kind === 'folder' ? 'Перейти к папке' : 'Перейти к файлу'}</button> : null}</div>)}</div> : null}
      {state.warning ? <div className="alert alert--danger" role="alert">{state.warning} <button className="button button--ghost" onClick={() => setReloadKey((value) => value + 1)} type="button">Повторить</button></div> : null}
      {items.length === 0 ? <div className="empty-state"><Icon name="trash" height={36} width={36} /><h3>Корзина пуста</h3><p className="muted">Здесь появятся удалённые файлы и папки.</p></div> : (
        <ul className="trash-list" aria-label="Удалённые файлы и папки">{items.map((item) => {
          const key = `${item.kind}:${item.id}`
          return <li className="trash-card" data-selected={selected.has(key) || undefined} key={key}>
            <input aria-label={`Выбрать ${item.name}`} aria-describedby={`trash-origin-${key}`} type="checkbox" disabled={pending !== null} checked={selected.has(key)} onChange={() => setSelected((previous) => { const next = new Set(previous); if (next.has(key)) next.delete(key); else next.add(key); return next })} />
            <FileFormatIcon name={item.name} mimeType={item.kind === 'file' ? item.mimeType : undefined} isFolder={item.kind === 'folder'} className="item-icon" />
            <div className="trash-details">
              <h3 className="item-name">{item.name}</h3>
              <p id={`trash-origin-${key}`} className="trash-original-path muted" title={parentLocation(item.originalParentPath)}>{parentLocation(item.originalParentPath)}</p>
              <p className="muted">{item.kind === 'folder' ? 'Папка' : 'Файл'} · <span className="mono">{formatBytes(item.size)}</span> · Удалено: <span className="mono">{item.deletedAt ? new Date(item.deletedAt).toLocaleString('ru-RU') : 'Дата неизвестна'}</span></p>
            </div>
            {targets.length === 0 ? <div className="trash-actions">
              <button aria-label={`Восстановить ${item.name}`} aria-describedby={`trash-origin-${key}`} title={`Восстановить ${item.name}`} className="button button--ghost trash-action trash-action--restore" disabled={pending !== null} onClick={() => void mutate(`restore:${key}`, () => restoreTrashItem(item.kind, item.id), { kind: item.kind, id: item.id })} type="button"><Icon name="undo" /><span className="trash-action-label" aria-hidden="true">{pending === `restore:${key}` ? 'Восстанавливаем…' : 'Восстановить'}</span></button>
              <button aria-label={`Удалить ${item.name} навсегда`} aria-describedby={`trash-origin-${key}`} title={`Удалить ${item.name} навсегда`} className="button button--danger trash-action trash-action--delete" disabled={pending !== null || !item.trashGeneration} onClick={(event) => { event.currentTarget.focus(); setConfirmation({
                title: `Удалить «${item.name}» навсегда?`,
                confirmLabel: 'Удалить навсегда',
                targets: [item],
                run: () => void mutate(`delete:${key}`, () => permanentlyDelete(item.kind, item.id, item.trashGeneration), { kind: item.kind, id: item.id }),
              }) }} type="button"><Icon name="trash" /><span className="trash-action-label" aria-hidden="true">{pending === `delete:${key}` ? 'Удаляем…' : 'Удалить навсегда'}</span></button>
            </div> : null}
          </li>
        })}</ul>
      )}
      {confirmation ? <TrashConfirmation title={confirmation.title} confirmLabel={confirmation.confirmLabel} targets={confirmation.targets} onClose={() => setConfirmation(null)} onConfirm={() => { setConfirmation(null); confirmation.run() }} /> : null}
    </section>
  )
}

function TrashConfirmation({ title, confirmLabel, targets, onClose, onConfirm }: { title: string; confirmLabel: string; targets?: TrashTarget[]; onClose(): void; onConfirm(): void }) {
  const cancelRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useDialogFocus(onClose, cancelRef)
  return <div className="dialog-overlay" role="dialog" aria-modal="true" aria-labelledby="trash-confirm-title" aria-describedby="trash-confirm-description" ref={dialogRef} tabIndex={-1}>
    <div className="dialog-surface">
      <header className="dialog-header"><h3 id="trash-confirm-title">{title}</h3></header>
      <div className="dialog-body">
        <p className="muted" id="trash-confirm-description">Это действие нельзя отменить. Восстановить удалённые объекты не получится.</p>
        {targets ? <ul>{targets.map((item) => <li key={fileTargetKey(item)}><strong>{item.name}</strong><p className="muted trash-original-path">{parentLocation(item.originalParentPath)} · {formatBytes(item.size)}</p></li>)}</ul> : null}
      </div>
      <div className="dialog-actions"><button className="button button--ghost" ref={cancelRef} onClick={onClose} type="button">Отмена</button><button className="button button--danger" onClick={onConfirm} type="button">{confirmLabel}</button></div>
    </div>
  </div>
}
