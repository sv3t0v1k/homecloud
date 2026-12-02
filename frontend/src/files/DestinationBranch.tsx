import { useEffect, useState } from 'react'
import { apiRequest } from '../api/client'
import type { FolderItem } from '../types/files'
import { Icon } from '../ui/Icon'
import { safeOperationError } from './operationErrors'
import type { SearchCrumb } from './searchPath'

interface Props {
  path: SearchCrumb[]
  selected: number | null
  excluded?: number
  busy: boolean
  onSelect(path: SearchCrumb[]): void
}

export function DestinationBranch({ path, selected, excluded, busy, onSelect }: Props) {
  const parent = path[path.length - 1]
  const [folders, setFolders] = useState<FolderItem[] | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set())
  const parentId = parent?.id
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    setFolders(null)
    apiRequest<FolderItem[]>({
      method: 'GET', url: '/files/folders', params: parentId === undefined ? undefined : { parentId }, signal: controller.signal,
    }).then((items) => {
      if (!controller.signal.aborted) setFolders(items)
    }).catch((cause) => {
      if (!controller.signal.aborted) setError(safeOperationError(cause, 'Не удалось загрузить папки назначения.'))
    })
    return () => controller.abort()
  }, [parentId, attempt])

  if (error) return <div className="inline-alert" role="alert">{parent?.name ?? 'Мои файлы'} · {error} <button type="button" className="text-link" disabled={busy} onClick={() => setAttempt((value) => value + 1)}>Повторить</button></div>
  if (!folders) return <p className="muted" role="status">Загружаем папки назначения…</p>
  const visible = folders.filter((folder) => folder.id !== excluded && !path.some((ancestor) => ancestor.id === folder.id))
  if (!visible.length && parent) return <p className="muted">В папке «{parent.name}» нет доступных подпапок.</p>
  return <>{visible.map((folder) => {
    const childPath = [...path, { id: folder.id, name: folder.name }]
    const open = expanded.has(folder.id)
    return <div key={folder.id}>
      <div className="folder-tree-row" style={{ paddingLeft: Math.min(path.length, 5) * 12 }}>
        <button aria-expanded={open} aria-label={`${open ? 'Свернуть' : 'Развернуть'}: ${folder.name}`}
          className="folder-tree-toggle" disabled={busy} type="button" onClick={() => setExpanded((previous) => {
            const next = new Set(previous)
            if (next.has(folder.id)) next.delete(folder.id)
            else next.add(folder.id)
            return next
          })}><Icon name="chevron" /></button>
        <button aria-pressed={selected === folder.id} className={`folder-tree-option${selected === folder.id ? ' is-selected' : ''}`}
          disabled={busy} onClick={() => onSelect(childPath)} type="button">{folder.name}</button>
      </div>
      {open ? <DestinationBranch path={childPath} selected={selected} excluded={excluded} busy={busy} onSelect={onSelect} /> : null}
    </div>
  })}</>
}
