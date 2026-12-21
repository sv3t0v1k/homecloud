import { createFolder } from './api'
import { newOwnerAdmissionKey, validOwnerAdmissionKey, type UploadQueue } from './uploadQueue'
import { withChunkRetry, type RetryBudget } from './upload'
import { manifest, type TreeEntry } from '../sharing/publicTree'

interface TreeBatch {
  keys: string[]
  done: boolean[]
}

const MAX_REPLAY_MS = 23 * 60 * 60_000
const activeBatches = new WeakMap<UploadQueue, Set<string>>()

async function identity(nodes: TreeEntry[], parentId?: number) {
  const descriptor = [parentId ?? null, nodes.map(node => [node.path, node.kind, node.file?.size, node.file?.lastModified])]
  const bytes = new TextEncoder().encode(JSON.stringify(descriptor))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, value => value.toString(16).padStart(2, '0')).join('')
}

function loadBatch(saved: string | undefined, nodes: TreeEntry[]): TreeBatch {
  if (!saved) return { keys: nodes.map(newOwnerAdmissionKey), done: nodes.map(() => false) }
  const value = JSON.parse(saved) as Partial<TreeBatch>
  if (!Array.isArray(value.keys) || value.keys.length !== nodes.length || !value.keys.every(validOwnerAdmissionKey) ||
      !Array.isArray(value.done) || value.done.length !== nodes.length || !value.done.every(entry => typeof entry === 'boolean')) {
    throw new Error('Не удалось безопасно восстановить загрузку папки. Проверьте уже добавленные объекты.')
  }
  if (value.keys.some(key => Number(key.slice(0, 13)) + MAX_REPLAY_MS <= Date.now()))
    throw new Error('Срок безопасного продолжения папки истёк. Проверьте, какие файлы успели загрузиться.')
  return { keys: value.keys, done: value.done }
}

/** Re-selecting the same unfinished folder reuses existing operations, not just paths. */
export async function enqueueTree(entries: TreeEntry[], queue: UploadQueue, parentId?: number, alive = () => true, onFolder = () => {}, destinationPath?: string) {
  const nodes = manifest(entries).sort((a, b) => a.path.split('/').length - b.path.split('/').length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  if (!nodes.length) throw new Error('Браузер не передал содержимое папки. Пустую папку можно создать через «Добавить».')
  if (!alive()) return
  const ledger = nodes.some(node => node.kind === 'folder') ? await queue.ownerTreeLedger?.() : null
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
    try {
      if (!alive()) return
      const batch = ledger ? loadBatch(ledger.get(digest), nodes) : null
      const keep = () => {
        if (!batch || !ledger) return
        if (batch.done.every(Boolean)) ledger.remove(digest)
        else ledger.set(digest, JSON.stringify(batch))
      }
      keep() // Persist all IDs before the first write.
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
          const folder = batch
            ? await withChunkRetry(async () => {
              if (!alive()) throw new DOMException('Upload paused', 'AbortError')
              return createFolder(name, target, batch.keys[index])
            }, undefined, 500, retryBudget)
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
            const id = await queue.continueTreeFile(file, target, paths.get(target), batch.keys[index])
            if (id) queue.trackTreeFile(id, () => {
              // A different tab may have completed more files or opened a new
              // batch since this callback was registered. Do not lose or revive it.
              const raw = ledger?.get(digest)
              if (!raw) return
              try {
                const current = loadBatch(raw, nodes)
                if (current.keys.some((key, position) => key !== batch.keys[position])) return
                current.done.forEach((value, position) => { batch.done[position] ||= value })
                batch.done[index] = true
                keep()
              } catch { /* Expired or corrupt ledger is not rewritten. */ }
            })
          } else {
            queue.enqueue([file], target, true, paths.get(target))
          }
        }
      }
    } finally {
      if (digest) active.delete(digest)
      if (changed && alive()) onFolder()
    }
  }

  // Serializes same-folder first admission across tabs where supported.
  if (digest && navigator.locks) await navigator.locks.request(`homecloud-owner-tree-${digest}`, process)
  else await process()
}
