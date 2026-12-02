import { useState } from 'react'

import { fileBatchMessage, runFileBatch, type FileTarget } from './fileBatch'
import { safeOperationError } from './operationErrors'
import { moveFile, moveFolder } from './api'
import { useToast } from '../ui/toastContext'

/** Кастомный MIME отличает внутреннее перетаскивание от загрузки файлов из системы. */
export const ITEMS_MIME = 'application/x-homecloud-items'

// Во время dragover DataTransfer.getData недоступен, поэтому тащимые ключи
// храним в модульном состоянии — перетаскивание всегда в пределах одной страницы.
let activeDragKeys: string[] = []
const handledDrops = new WeakSet<DataTransfer>()

export function setActiveDrag(keys: string[]) {
  activeDragKeys = keys
}

export function getActiveDrag(): string[] {
  return activeDragKeys
}

export function clearActiveDrag() {
  activeDragKeys = []
}

export function encodeDragItems(dataTransfer: DataTransfer, keys: string[]) {
  handledDrops.delete(dataTransfer)
  dataTransfer.setData(ITEMS_MIME, JSON.stringify({ keys }))
  dataTransfer.effectAllowed = 'move'
}

export function hasDragItems(dataTransfer: DataTransfer): boolean {
  return Array.from(dataTransfer.types).includes(ITEMS_MIME)
}

export function decodeDragItems(dataTransfer: DataTransfer): string[] {
  try {
    const payload: unknown = JSON.parse(dataTransfer.getData(ITEMS_MIME))
    if (!payload || typeof payload !== 'object' || !Array.isArray((payload as { keys?: unknown }).keys)) return []
    return (payload as { keys: unknown[] }).keys.filter((key): key is string => typeof key === 'string')
  } catch {
    return []
  }
}

export interface DropTargetHandlers {
  onDragOver(event: React.DragEvent): void
  onDragLeave(event: React.DragEvent): void
  onDrop(event: React.DragEvent): void
}

/**
 * Общая логика drop-цели «папка»: подсветка, запрет сброса папки в саму себя,
 * последовательное перемещение и уведомления. Используется строками папок
 * и элементами хлебных крошек.
 */
export function useItemsDrop(
  onChanged: (moved: FileTarget[]) => void,
  pendingRef: { current: boolean },
) {
  const toast = useToast()
  const [dropKey, setDropKey] = useState<string | null>(null)
  async function moveKeys(keys: string[], targetFolderId: number | null) {
    const targets: FileTarget[] = []
    for (const key of new Set(keys)) {
      const [kind, rawId, extra] = key.split(':')
      if ((kind !== 'folder' && kind !== 'file') || extra !== undefined || !/^[1-9]\d*$/.test(rawId)) continue
      const id = Number(rawId)
      if (!Number.isSafeInteger(id)) continue
      targets.push({ kind, id })
    }
    if (pendingRef.current || !targets.length) return
    pendingRef.current = true
    try {
      const outcome = await runFileBatch(targets, ({ kind, id }) => kind === 'folder'
        ? moveFolder(id, targetFolderId)
        : moveFile(id, targetFolderId ?? undefined))
      onChanged(outcome.succeeded)
      const message = fileBatchMessage('Перемещено', outcome)
      toast.notify({
        kind: outcome.failed ? 'error' : 'success',
        key: 'dnd-move',
        message: outcome.failed
          ? `${message} ${safeOperationError(outcome.failed.cause, 'Не удалось переместить выбранные объекты.')}`
          : message,
      })
    } finally {
      pendingRef.current = false
    }
  }

  function targetHandlers(targetKey: string, targetFolderId: number | null): DropTargetHandlers {
    return {
      onDragOver(event) {
        if (!hasDragItems(event.dataTransfer)) return
        if (pendingRef.current || getActiveDrag().includes(targetKey)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        setDropKey(targetKey)
      },
      onDragLeave(event) {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        setDropKey((current) => (current === targetKey ? null : current))
      },
      onDrop(event) {
        if (!hasDragItems(event.dataTransfer)) return
        event.preventDefault()
        setDropKey(null)
        const keys = decodeDragItems(event.dataTransfer)
        if (pendingRef.current || keys.includes(targetKey) || handledDrops.has(event.dataTransfer)) return
        handledDrops.add(event.dataTransfer)
        void moveKeys(keys, targetFolderId)
      },
    }
  }

  return { dropKey, targetHandlers }
}
