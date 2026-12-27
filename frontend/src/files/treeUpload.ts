import { createFolder } from './api'
import { newOwnerAdmissionKey, OWNER_TREE_REPLAY_MS, validOwnerAdmissionKey, type UploadQueue, type NewOwnerUploadResolver } from './uploadQueue'
import { ApiError } from '../api/errors'
import { withChunkRetry, type RetryBudget } from './upload'
import { manifest, type TreeEntry } from '../sharing/publicTree'

interface TreeBatch {
  keys: string[]
  done: boolean[]
}

interface RecoveryChoice { replace?: string; volatile?: string; scopeIsCurrent?: () => boolean; resolveNewFile?: NewOwnerUploadResolver }
const VOLATILE_MESSAGE = 'Браузер не может сохранить состояние папки. Если продолжить, после закрытия или обновления вкладки автоматического восстановления не будет.'
const activeBatches = new WeakMap<UploadQueue, Set<string>>()

async function identity(nodes: TreeEntry[], parentId?: number) {
  const descriptor = [parentId ?? null, nodes.map(node => [node.path, node.kind, node.file?.size, node.file?.lastModified])]
  const bytes = new TextEncoder().encode(JSON.stringify(descriptor))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, value => value.toString(16).padStart(2, '0')).join('')
}

function loadBatch(saved: string | undefined, nodes: TreeEntry[]): TreeBatch {
  if (!saved) return { keys: nodes.map(newOwnerAdmissionKey), done: nodes.map(() => false) }
  const value = JSON.parse(saved) as (Partial<TreeBatch> & { expired?: boolean }) | null
  if (value?.expired) throw new Error('Срок безопасного продолжения папки истёк. Проверьте уже загруженные файлы.')
  if (!value || !Array.isArray(value.keys) || value.keys.length !== nodes.length || !value.keys.every(validOwnerAdmissionKey) ||
      !Array.isArray(value.done) || value.done.length !== nodes.length || !value.done.every(entry => typeof entry === 'boolean')) {
    throw new Error('Не удалось безопасно восстановить загрузку папки. Проверьте уже добавленные объекты.')
  }
  if (value.keys.some(key => Number(key.slice(0, 13)) + OWNER_TREE_REPLAY_MS <= Date.now()))
    throw new Error('Срок безопасного продолжения папки истёк. Проверьте, какие файлы успели загрузиться.')
  return { keys: value.keys, done: value.done }
}

/** Re-selecting the same unfinished folder reuses existing operations, not just paths. */
export async function enqueueTree(entries: TreeEntry[], queue: UploadQueue, parentId?: number, alive = () => true, onFolder = () => {}, destinationPath?: string, choice: RecoveryChoice = {}) {
  const nodes = manifest(entries).sort((a, b) => a.path.split('/').length - b.path.split('/').length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  if (!nodes.length) throw new Error('Браузер не передал содержимое папки. Пустую папку можно создать через «Добавить».')
  const current = () => alive() && (choice.scopeIsCurrent?.() ?? true)
  const recovering = choice.replace !== undefined || choice.volatile !== undefined
  const verifyCurrent = () => {
    if (recovering && !current()) throw new Error('Папка назначения уже не открыта. Вернитесь в неё и выберите исходную папку.')
  }
  verifyCurrent()
  if (!alive()) return
  const hasFolders = nodes.some(node => node.kind === 'folder')
  const resolver = hasFolders ? undefined : choice.resolveNewFile
  const ledger = hasFolders ? await queue.ownerTreeLedger?.() : null
  if (!alive()) return
  const digest = ledger ? await identity(nodes, parentId) : ''
  if (!alive()) return

  async function process() {
    const active = activeBatches.get(queue) ?? new Set<string>()
    activeBatches.set(queue, active)
    if (digest && active.has(digest)) return
    if (digest) active.add(digest)

    const parents = new Map<string, number | undefined>([['', parentId]])
    let changed = false
    let selectionError: unknown
    try {
      verifyCurrent()
      if (!alive()) return
      const saved = ledger?.get(digest)
      if (choice.replace !== undefined && saved !== choice.replace)
        throw new Error('Состояние папки изменилось. Снова выберите её, прежде чем начинать новую загрузку.')
      const offer = (message: string, label: string, next: RecoveryChoice) => {
        if (!current()) return
        queue.offerTreeRecovery?.({
          message, label,
          destination: destinationPath ?? (parentId === undefined ? 'Мои файлы' : `Папка №${parentId}`),
          isCurrent: current,
          run: () => enqueueTree(entries, queue, parentId, alive, onFolder, destinationPath, { ...next, scopeIsCurrent: current }),
        })
      }
      const restart = (message: string, raw?: string) => {
        if (raw !== undefined) offer(
          `${message} Уже записанное не удалится. Если начать заново в том же месте, могут появиться копии.`,
          'Начать новую загрузку папки',
          { replace: raw },
        )
      }
      let batch: TreeBatch | null = null
      if (ledger) {
        try { batch = loadBatch(choice.replace === undefined ? saved : undefined, nodes) }
        catch (error) {
          const message = error instanceof SyntaxError
            ? 'Запись о прошлой загрузке папки повреждена.'
            : error instanceof Error ? error.message : 'Не удалось прочитать состояние папки.'
          restart(message, saved)
          throw new Error(message)
        }
      }
      const keep = () => {
        if (!batch || !ledger) return
        if (batch.done.every(Boolean)) ledger.remove(digest)
        else if (ledger.set(digest, JSON.stringify(batch)) === false)
          queue.warnTreeDurability?.(VOLATILE_MESSAGE)
      }
      if (batch && ledger) {
        const raw = JSON.stringify(batch)
        const durable = ledger.set(digest, raw) !== false // Persist all IDs before the first write.
        if (!durable && raw !== choice.volatile) {
          offer(VOLATILE_MESSAGE, 'Продолжить в этой вкладке', { volatile: raw })
          throw new Error(VOLATILE_MESSAGE)
        }
        queue.offerTreeRecovery?.(null)
        queue.warnTreeDurability?.(durable ? null : VOLATILE_MESSAGE)
      }
      const retryBudget: RetryBudget = { remainingWaitMs: 300_000 }
      const paths = new Map<number | undefined, string | undefined>([[parentId, destinationPath]])
      for (let index = 0; index < nodes.length; index += 1) {
        if (!alive()) return
        const node = nodes[index]
        const path = node.path.split('/')
        const name = path.pop()!
        const target = parents.get(path.join('/'))
        if (node.kind === 'folder') {
          // Revalidate the server-owned parent and receive the replayed ID even
          // when local storage previously marked this mkdir as done.
          const activeBatch = batch
          const folder = activeBatch
            ? await withChunkRetry(async () => {
              if (!alive()) throw new DOMException('Upload paused', 'AbortError')
              return createFolder(name, target, activeBatch.keys[index])
            }, undefined, 500, retryBudget).catch(error => {
              if (error instanceof ApiError && [404, 409, 410].includes(error.status ?? 0)) {
                const message = 'Папка из прежней загрузки была удалена, перемещена или больше недоступна.'
                restart(message, ledger?.get(digest))
                throw new Error(message)
              }
              throw error
            })
            : await createFolder(name, target)
          changed = true
          if (!Number.isSafeInteger(folder.folderId) || folder.folderId <= 0) throw new Error('Сервер не подтвердил папку назначения. Проверьте созданные объекты перед повтором.')
          parents.set(node.path, folder.folderId)
          const parentPath = paths.get(target)
          if (parentPath) paths.set(folder.folderId, `${parentPath} / ${folder.name || name}`)
          if (batch) { batch.done[index] = true; keep() }
        } else if (node.file && !batch?.done[index]) {
          const file = node.file.name === name ? node.file : new File([node.file], name, { type: node.file.type, lastModified: node.file.lastModified })
          if (batch) {
            const activeBatch = batch
            const id = await queue.continueTreeFile(file, target, paths.get(target), activeBatch.keys[index])
            if (id) queue.trackTreeFile(id, () => {
              // A different tab may have completed more files or opened a new
              // batch since this callback was registered. Do not lose or revive it.
              const raw = ledger?.get(digest)
              if (!raw) return
              try {
                const current = loadBatch(raw, nodes)
                if (current.keys.some((key, position) => key !== activeBatch.keys[position])) return
                current.done.forEach((value, position) => { activeBatch.done[position] ||= value })
                activeBatch.done[index] = true
                keep()
              } catch { /* Expired or corrupt ledger is not rewritten. */ }
            })
          } else {
            try {
              if (resolver) await queue.addOwnerFile(file, target, paths.get(target), resolver)
              else await queue.addOwnerFile(file, target, paths.get(target))
            }
            catch (error) { selectionError ??= error } // Независимые файлы пачки всё равно попадут в очередь.
          }
        }
      }
      if (selectionError) throw selectionError
    } finally {
      if (digest) active.delete(digest)
      if (changed && alive()) onFolder()
    }
  }

  // Serializes same-folder first admission across tabs where supported.
  if (digest && navigator.locks) await navigator.locks.request(`homecloud-owner-tree-${digest}`, process)
  else await process()
}
