import { useLayoutEffect, useMemo, useState } from 'react'
import { tokenStorage } from '../auth/tokenStorage'
import { getFolderContents } from './api'
import { getFileVersions } from './fileVersionsApi'
import type { NewOwnerUploadDecision, NewOwnerUploadResolver, ReplacementUploadTarget, UploadQueue } from './uploadQueue'

interface Collision {
  file: File
  existingSize?: string | number
  reason?: string
  target?: ReplacementUploadTarget
  resolve(decision: NewOwnerUploadDecision): void
}
interface Scope {
  queue: UploadQueue
  parentId?: number
  active: boolean
  owner: number
  abort?: AbortController
  pending?: Collision
}

/** Resolve only new, flat owner uploads after the queue has checked resume candidates. */
export function useUploadNameCollision(queue: UploadQueue, parentId?: number) {
  const scope = useMemo<Scope>(() => ({ queue, parentId, active: false, owner: -1 }), [queue, parentId])
  const [prompt, setPrompt] = useState<Collision | null>(null)
  function current() {
    return scope.active && scope.owner === tokenStorage.getOwnerGeneration()
  }
  useLayoutEffect(() => {
    scope.active = true
    scope.owner = tokenStorage.getOwnerGeneration()
    scope.abort = new AbortController()
    const invalidate = () => {
      scope.active = false
      scope.abort?.abort()
      scope.pending?.resolve({ kind: 'cancel' })
      scope.pending = undefined
    }
    const unsubscribe = tokenStorage.onOwnerChange(() => {
      const old = scope.pending
      invalidate()
      if (old) setPrompt(previous => previous === old ? null : previous)
    })
    return () => { unsubscribe(); invalidate() }
  }, [scope])

  function makeResolver(): NewOwnerUploadResolver {
    // At most one fresh directory read for independent files selected together.
    let listing: ReturnType<typeof getFolderContents> | undefined
    return async (file, targetParent) => {
      if (!current() || targetParent !== scope.parentId) return { kind: 'cancel' }
      let contents
      try {
        contents = await (listing ??= getFolderContents(targetParent, scope.abort?.signal))
      } catch (error) {
        if (!current()) return { kind: 'cancel' }
        throw error
      }
      // A new name never overwrites; the server still allocates a unique name
      // if another tab creates the same file after this read.
      const matches = contents.files.filter(item => !item.isDeleted && item.name === file.name && item.parentId === (targetParent ?? null))
      if (!current()) return { kind: 'cancel' }
      if (!matches.length) return { kind: 'keep' }
      let target: ReplacementUploadTarget | undefined
      let reason: string | undefined
      if (matches.length !== 1) reason = 'Нельзя однозначно определить файл для замены.'
      else if (file.size === 0) reason = 'Пустой файл нельзя загрузить новой версией.'
      else {
        try {
          const history = await getFileVersions(matches[0].id, scope.abort?.signal)
          if (history.fileId !== matches[0].id || history.name !== file.name || history.parentId !== (targetParent ?? null))
            reason = 'Файл уже изменился или перемещён.'
          else if (history.busy) reason = 'Файл занят другой операцией.'
          else if (history.versions.length + 1 >= history.limit) reason = 'Лимит версий исчерпан. Освободите место в истории.'
          else target = { fileId: history.fileId, generation: history.generation, name: history.name, parentId: targetParent }
        } catch { reason = 'Не удалось безопасно проверить историю. Можно сохранить отдельную копию.' }
      }
      if (!current()) return { kind: 'cancel' }
      if (scope.pending) throw new Error('Сначала завершите предыдущий выбор версии.')
      return new Promise<NewOwnerUploadDecision>(resolve => {
        const collision: Collision = { file, existingSize: matches.length === 1 ? matches[0].size : undefined, reason, target, resolve }
        scope.pending = collision
        setPrompt(collision)
      })
    }
  }

  function respond(kind: 'replace' | 'keep' | 'cancel') {
    const collision = scope.pending
    if (!collision) return
    scope.pending = undefined
    setPrompt(null)
    if (!current() || kind === 'cancel') collision.resolve({ kind: 'cancel' })
    else if (kind === 'replace' && collision.target) collision.resolve({ kind, target: collision.target })
    else if (kind === 'keep') collision.resolve({ kind })
    else collision.resolve({ kind: 'cancel' })
  }

  return { prompt: current() && scope.pending === prompt ? prompt : null, makeResolver, respond }
}
