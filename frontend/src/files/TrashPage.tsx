import { useCallback, useEffect, useRef, useState } from 'react'
import { useDialogFocus } from '../accessibility/useDialogFocus'
import { Icon } from '../ui/Icon'
import { formatBytes } from '../ui/formatBytes'
import { ApiError } from '../api/errors'
import { tokenStorage } from '../auth/tokenStorage'
import { FileFormatIcon } from './FileFormatIcon'
import type { TrashContents, TrashFile, TrashFolder, TrashRestoreResult } from '../types/files'
import { emptyTrash, getTrash, permanentlyDelete, restoreTrashItem } from './api'
import { fileBatchMessage, fileTargetKey, runFileBatch, type FileTarget } from './fileBatch'
import { safeOperationError } from './operationErrors'

type TrashTarget = (TrashFile & { kind: 'file' }) | (TrashFolder & { kind: 'folder' })
const selectionKey = (item: TrashTarget) => `${fileTargetKey(item)}:${item.trashGeneration ?? ''}`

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
  | { status: 'expired' }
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
  const ownerGeneration = useRef(tokenStorage.getOwnerGeneration())
  const mounted = useRef(true)
  const readController = useRef<AbortController | null>(null)
  const mutationController = useRef<AbortController | null>(null)
  const currentOwner = useCallback(() => mounted.current && tokenStorage.verifyBrowserOwner() &&
    ownerGeneration.current === tokenStorage.getOwnerGeneration(), [])
  const pendingRef = useRef<string | null>(null)
  const closeAfterDeletion = useRef(false)
  const [verifiedEmptyAfterDeletion, setVerifiedEmptyAfterDeletion] = useState(false)

  useEffect(() => {
    mounted.current = true
    function invalidate() {
      generation.current += 1
      readController.current?.abort()
      mutationController.current?.abort()
      closeAfterDeletion.current = false
      setVerifiedEmptyAfterDeletion(false)
      setState({ status: 'expired' })
      setSelected(new Set())
      setConfirmation(null)
      setRestored([])
      setBatchNotice(null)
      pendingRef.current = null
      setPending(null)
    }
    const unsubscribe = tokenStorage.onOwnerChange(invalidate)
    if (!currentOwner()) invalidate()
    return () => {
      mounted.current = false
      readController.current?.abort()
      mutationController.current?.abort()
      unsubscribe()
    }
  }, [currentOwner])

  useEffect(() => {
    if (!verifiedEmptyAfterDeletion || !onAutoClose) return
    const timer = window.setTimeout(() => { if (currentOwner()) onAutoClose() }, 2000)
    return () => window.clearTimeout(timer)
  }, [verifiedEmptyAfterDeletion, onAutoClose, currentOwner])

  useEffect(() => { onConfirmationChange?.(confirmation !== null); return () => onConfirmationChange?.(false) }, [confirmation, onConfirmationChange])
  useEffect(() => {
    if (!currentOwner()) return
    const current = ++generation.current
    const controller = new AbortController()
    readController.current = controller
    getTrash(controller.signal, ownerGeneration.current).then((contents) => {
      if (!currentOwner() || current !== generation.current || controller.signal.aborted) return
      const wasDeletion = closeAfterDeletion.current
      closeAfterDeletion.current = false
      // A repeated remove/restore creates a new trash identity even when
      // the object ID and display name are unchanged. Require a new selection.
      const currentKeys = new Set([
        ...contents.files.map(item => selectionKey({ ...item, kind: 'file' })),
        ...contents.folders.map(item => selectionKey({ ...item, kind: 'folder' })),
      ])
      setSelected(previous => new Set([...previous].filter(key => currentKeys.has(key))))
      setState({ status: 'ready', contents, warning: null })
      setVerifiedEmptyAfterDeletion(wasDeletion && !contents.files.length && !contents.folders.length)
    }).catch((error: unknown) => {
      if (!currentOwner() || current !== generation.current || controller.signal.aborted) return
      closeAfterDeletion.current = false
      setVerifiedEmptyAfterDeletion(false)
      const message = safeOperationError(error, 'Не удалось загрузить корзину.')
      setState((previous) => previous.status === 'ready' ? { ...previous, warning: message } : { status: 'error', message })
    })
    return () => { controller.abort(); if (readController.current === controller) readController.current = null }
  }, [reloadKey, currentOwner])

  function removeItems(items: TrashTarget[]) {
    const keys = new Set(items.map(selectionKey))
    const selections = new Set(items.map(selectionKey))
    setSelected((previous) => new Set([...previous].filter((key) => !selections.has(key))))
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
    if (!currentOwner()) return
    generation.current += 1
    setReloadKey((value) => value + 1)
  }

  async function mutate(key: string, operation: (signal: AbortSignal) => Promise<unknown>, remove?: TrashTarget) {
    if (pendingRef.current || !currentOwner()) return
    const controller = new AbortController()
    mutationController.current = controller
    closeAfterDeletion.current = false
    setVerifiedEmptyAfterDeletion(false)
    pendingRef.current = key
    setPending(key)
    setBatchNotice(null)
    setRestored([])
    try {
      const result = await operation(controller.signal)
      if (!currentOwner() || controller.signal.aborted) return
      if (remove && key.startsWith('restore:')) {
        const location = recordLocation(remove, result as TrashRestoreResult)
        if (location) setRestored([location])
      }
      if (remove) removeItems([remove])
      closeAfterDeletion.current = key === 'empty' || key.startsWith('delete:')
      refresh()
    } catch (error) {
      if (!currentOwner() || controller.signal.aborted) return
      if (staleTrash(error) && (key === 'empty' || key.startsWith('delete:'))) {
        setSelected(new Set())
        setBatchNotice({ failed: true, message: 'Корзина изменилась. Проверьте обновлённый список и подтвердите удаление заново.' })
        setState({ status: 'loading' })
        refresh()
      } else {
        setState((previous) => previous.status === 'ready' ? { ...previous, warning: safeOperationError(error, 'Не удалось выполнить операцию.') } : previous)
      }
    } finally {
      if (mutationController.current === controller) mutationController.current = null
      if (currentOwner()) { pendingRef.current = null; setPending(null) }
    }
  }

  async function mutateSelected(operation: 'restore' | 'delete', targets: TrashTarget[]) {
    if (pendingRef.current || !targets.length || !currentOwner()) return
    const controller = new AbortController()
    mutationController.current = controller
    closeAfterDeletion.current = false
    setVerifiedEmptyAfterDeletion(false)
    pendingRef.current = 'bulk'
    setPending('bulk')
    setBatchNotice(null)
    setRestored([])
    try {
      const locations: RestoreLocation[] = []
      const outcome = await runFileBatch(targets, async (item) => {
        if (!currentOwner() || controller.signal.aborted) throw new Error('Session changed')
        if (operation === 'delete') return permanentlyDelete(item.kind, item.id, item.trashGeneration, ownerGeneration.current, controller.signal)
        const result = await restoreTrashItem(item.kind, item.id, ownerGeneration.current, controller.signal)
        if (!currentOwner() || controller.signal.aborted) throw new Error('Session changed')
        const location = recordLocation(item, result)
        if (location) locations.push(location)
        return result
      })
      if (!currentOwner() || controller.signal.aborted) return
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
      if (mutationController.current === controller) mutationController.current = null
      if (currentOwner()) { pendingRef.current = null; setPending(null) }
    }
  }

  if (state.status === 'expired') return <div className="alert alert--danger" role="alert">Сессия пользователя изменилась. Откройте корзину заново.</div>
  if (state.status === 'loading') return <div className="loading-state" aria-live="polite" role="status"><p>Загружаем корзину…</p><div aria-hidden="true" className="skeleton-row" /><div aria-hidden="true" className="skeleton-row" /><div aria-hidden="true" className="skeleton-row" /></div>
  if (state.status === 'error') return <div className="alert alert--danger" role="alert"><p>{state.message}</p><button className="button button--ghost" onClick={() => setReloadKey((value) => value + 1)} type="button">Попробовать снова</button></div>

  const items: TrashTarget[] = [
    ...state.contents.folders.map((item) => ({ ...item, kind: 'folder' as const })),
    ...state.contents.files.map((item) => ({ ...item, kind: 'file' as const })),
  ]
  const targets = items.filter((item) => selected.has(selectionKey(item)))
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
          run: () => void mutate('empty', async signal => { await emptyTrash(state.contents.snapshotToken, ownerGeneration.current, signal); if (!currentOwner() || signal.aborted) return; setSelected(new Set()) }),
        }) }} type="button"><Icon name="trash" />{pending === 'empty' ? 'Очищаем…' : 'Очистить корзину'}</button> : null}
      </header> : null}
      {items.length > 0 ? (
        <div className="trash-selection">
          <label className="trash-select-all">
            <input aria-label="Выбрать всё в корзине" checked={targets.length === items.length} disabled={pending !== null} onChange={(event) => setSelected(event.target.checked ? new Set(items.map(selectionKey)) : new Set())} type="checkbox" />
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
      {restored.length ? <div className="alert alert--success trash-restore-location" role="status">{restored.map(item => <div key={fileTargetKey(item)}><span>Восстановлено: <strong>{item.path}</strong></span>{onOpenDestination ? <button className="button button--ghost" type="button" onClick={() => { if (currentOwner()) onOpenDestination(item.parentId, { kind: item.kind, id: item.id }) }}>{item.kind === 'folder' ? 'Перейти к папке' : 'Перейти к файлу'}</button> : null}</div>)}</div> : null}
      {state.warning ? <div className="alert alert--danger" role="alert">{state.warning} <button className="button button--ghost" onClick={() => setReloadKey((value) => value + 1)} type="button">Повторить</button></div> : null}
      {items.length === 0 ? <div className="empty-state"><Icon name="trash" height={36} width={36} /><h3>Корзина пуста</h3><p className="muted">Здесь появятся удалённые файлы и папки.</p></div> : (
        <ul className="trash-list" aria-label="Удалённые файлы и папки">{items.map((item) => {
          const key = `${item.kind}:${item.id}`
          const identity = selectionKey(item)
          return <li className="trash-card" data-selected={selected.has(identity) || undefined} key={key}>
            <input aria-label={`Выбрать ${item.name}`} aria-describedby={`trash-origin-${key}`} type="checkbox" disabled={pending !== null} checked={selected.has(identity)} onChange={() => setSelected((previous) => { const next = new Set(previous); if (next.has(identity)) next.delete(identity); else next.add(identity); return next })} />
            <FileFormatIcon name={item.name} mimeType={item.kind === 'file' ? item.mimeType : undefined} isFolder={item.kind === 'folder'} className="item-icon" />
            <div className="trash-details">
              <h3 className="item-name">{item.name}</h3>
              <p id={`trash-origin-${key}`} className="trash-original-path muted" title={parentLocation(item.originalParentPath)}>{parentLocation(item.originalParentPath)}</p>
              <p className="muted">{item.kind === 'folder' ? 'Папка' : 'Файл'} · <span className="mono">{formatBytes(item.size)}</span> · Удалено: <span className="mono">{item.deletedAt ? new Date(item.deletedAt).toLocaleString('ru-RU') : 'Дата неизвестна'}</span></p>
            </div>
            {targets.length === 0 ? <div className="trash-actions">
              <button aria-label={`Восстановить ${item.name}`} aria-describedby={`trash-origin-${key}`} title={`Восстановить ${item.name}`} className="button button--ghost trash-action trash-action--restore" disabled={pending !== null} onClick={() => void mutate(`restore:${key}`, signal => restoreTrashItem(item.kind, item.id, ownerGeneration.current, signal), item)} type="button"><Icon name="undo" /><span className="trash-action-label" aria-hidden="true">{pending === `restore:${key}` ? 'Восстанавливаем…' : 'Восстановить'}</span></button>
              <button aria-label={`Удалить ${item.name} навсегда`} aria-describedby={`trash-origin-${key}`} title={`Удалить ${item.name} навсегда`} className="button button--danger trash-action trash-action--delete" disabled={pending !== null || !item.trashGeneration} onClick={(event) => { event.currentTarget.focus(); setConfirmation({
                title: `Удалить «${item.name}» навсегда?`,
                confirmLabel: 'Удалить навсегда',
                targets: [item],
                run: () => void mutate(`delete:${key}`, signal => permanentlyDelete(item.kind, item.id, item.trashGeneration, ownerGeneration.current, signal), item),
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
