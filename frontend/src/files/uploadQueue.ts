import { notifyStorageChanged } from '../account/storageChanges'
import type { AxiosProgressEvent, AxiosRequestConfig } from 'axios'
import { tokenStorage } from '../auth/tokenStorage'
import { apiRequest } from '../api/client'
import { ApiError, isUploadCapacityError, isUploadBusyError, isUploadMaintenanceError, isSsdFinalizationBusy } from '../api/errors'
import type { FileItem } from '../types/files'
import { selectChunkSize, chunkTimeoutMs, chunkConcurrency, runChunkPipeline, runAdaptiveSsdChunkPipeline, withChunkRetry, withAdmissionRetry, completeUploadSession, abortableDelay, retryAfterDelay, type RetryBudget, type UploadLimits } from './upload'

import { hashFileSha256 } from './wholeSha256'

export type UploadQueueState = 'selected' | 'queued' | 'preparing' | 'hashing' | 'uploading' | 'pausing' | 'paused' |
  'retrying' | 'waiting-hdd' | 'completing' | 'completed' | 'error' | 'cancelling' | 'cancelled' | 'needs-file' | 'unavailable'

export const uploadStateLabels: Record<UploadQueueState, string> = {
  selected: 'Ожидает запуска', queued: 'В очереди', preparing: 'Подготовка загрузки…', hashing: 'Проверяем файл…', uploading: 'Загрузка…',
  pausing: 'Ждём завершения отправленных частей…', paused: 'Приостановлено', retrying: 'Ожидание повторной попытки…',
  'waiting-hdd': 'Ожидает записи на HDD', completing: 'Завершаем сохранение…', completed: 'Файл загружен', error: 'Требуется действие', cancelling: 'Отменяем загрузку…',
  unavailable: 'Сессия недоступна', cancelled: 'Загрузка отменена.', 'needs-file': 'Для докачки выберите исходный файл',
}

export interface TreeRecoveryOffer {
  label: string
  message: string
  destination: string
  isCurrent(): boolean
  run(): Promise<void>
}

export interface UploadQueueItem {
  id: string
  name: string
  size: number
  parentId?: number
  destinationPath?: string
  state: UploadQueueState
  committedBytes: number
  /** Sent-but-not-yet-acknowledged bytes are deliberately volatile. */
  liveBytes?: number
  /** New payload progress for speed sampling; never incremented by discovery/reconcile. */
  measuredBytes?: number
  maintenanceWaiting?: boolean
  hashedBytes?: number
  hashPercent?: number
  percent: number
  canFinishWithoutSource?: boolean
  needsFile: boolean
  cancellationPending?: boolean
  error?: string
  canRetry?: boolean
  retryReason?: 'network' | 'server'
  uploadId?: string
  completedFile?: FileItem
  replacement?: boolean
}

export interface ReplacementUploadTarget { fileId:number; name:string; generation:string|null; parentId?:number }
export type NewOwnerUploadDecision = { kind: 'keep' | 'cancel' } | { kind: 'replace'; target: ReplacementUploadTarget }
export type NewOwnerUploadResolver = (file: File, parentId?: number) => Promise<NewOwnerUploadDecision>

type ReplacementMarker={fileId:number;generation:string|null}
interface ReplacementAdmissionPayload { filename:string;totalSize:number;chunkSize:number;parentId?:number;expectedSha256:string;requestKey:string;replacementFileId:number;replacementGeneration:string|null }
interface VersionAdmissionReceipt { found:boolean;uploadId?:string;status?:string }

interface Session {
  uploadId: string
  filename: string
  totalSize: number
  chunkSize: number
  totalChunks: number
  uploadedSize: number
  expectedSha256?: string
  parentId?: number | null
  status: string
  expiresAt: string
  chunks?: { chunkIndex: number; byteSize: number; sha256: string }[]
  file?: FileItem
  replacementFileId?:number
  replacementGeneration?:string|null
}

interface SavedUpload {
  id: string
  name: string
  size: number
  parentId?: number
  uploadId?: string
  committedBytes: number
  expectedSha256?: string
  fingerprint?: string
  lastModified?: number
  notBefore?: number
  cancellationPending?: boolean
  ownerKey?: string
  replacement?:ReplacementMarker
  admissionPayload?:ReplacementAdmissionPayload
  creationUncertain?:boolean
  storageMode?:UploadLimits['storageMode']
}

export interface UploadTransport {
  errorMessage?(error: unknown): string
  request<T>(config: AxiosRequestConfig): Promise<T>
  limits(): Promise<UploadLimits>
  complete(uploadId: string, signal?: AbortSignal, onReceipt?: (file: FileItem) => void, timeout?: number): Promise<FileItem>
}

interface Job {
  replacement?:ReplacementMarker
  admissionPayload?:ReplacementAdmissionPayload
  createKey?: string
  ownerKey?: string
  preparedChunkSize?: number
  createDeadline?: number
  view: UploadQueueItem
  file?: File
  session?: Session
  concurrency?: number
  storageMode?: UploadLimits['storageMode']
  // Admission may require a whole digest independently of the storage mode.
  wholeSha256Required?: boolean
  expectedSha256?: string
  fingerprint?: string
  lastModified?: number
  budget: RetryBudget
  control?: AbortController
  pauseRequested: boolean
  cancellationPending: boolean
  cancelling: boolean
  verifyCommitted: boolean
  busy: boolean
  // При повторном выборе в основной форме не создавать вторую сессию, пока идёт проверка исходника.
  selectedAfterRestore?: boolean
  networkInterrupted?: boolean
  creationUncertain?: boolean
  hashVerifiedFile?: File
  retryTimer?: number
  autoRetries?: number
  // In-memory only: server has received all parts; replays are for this uploadId only.
  finalizationOnly?: boolean
  hddRetryAt?: number
  hddWaitDeadline?: number
  sending?: Map<number, { bytes: number }>
  sentFrontier?: Map<number, number>
  measuredBytes?: number
  maintenanceDeadline?: number
  maintenanceRetryAt?: number
  maintenanceNotBefore?: number
}

const CONCURRENT_FILES = 2
const WAIT_BUDGET_MS = 300_000
const MAX_HDD_WAIT_MS = 2 * 60 * 60_000
class HddWaitElapsed extends Error {}
class MaintenanceWaitElapsed extends Error {}
class SessionUnavailable extends Error {
  constructor() { super('Сессия больше недоступна или срок истёк. Проверьте папку назначения перед новой загрузкой.') }
}
const MAX_DEFERRED_RETRIES = 4
const MAX_DEFERRED_WAIT_MS = 60_000
const STORAGE_VERSION = 1
const LIVE_PROGRESS_INTERVAL_MS = 125
const MAINTENANCE_POLL_MS = 3000
const MAX_MAINTENANCE_WAIT_MS = 2 * 60 * 60_000
const REQUEST_TIMEOUT_MS = 120_000
const VERSION_ADMISSION_TIMEOUT_MS = 900_000
const SAMPLE_SIZE = 64 * 1024
const OWNER_DISCOVERY_LIMIT = 200

/** FIFO admission. Cancellation removes waiting work, never releases a running operation early. */
class UploadSlots {
  private readonly waiting = new Set<() => void>()

  constructor(private free: number) {}

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    if (this.free > 0) this.free--
    else {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          this.waiting.delete(admit)
          reject(signal?.reason)
        }
        const admit = () => {
          signal?.removeEventListener('abort', cancel)
          resolve()
        }
        this.waiting.add(admit)
        signal?.addEventListener('abort', cancel, { once: true })
      })
    }
    try {
      signal?.throwIfAborted()
      return await task()
    } finally {
      const next = this.waiting.values().next().value
      if (next) {
        this.waiting.delete(next)
        next()
      } else this.free++
    }
  }
}

/** Transfers and finalizers share four slots. Cancellation has an independent control slot. */
export class UploadQueue {
  private jobs = new Map<string, Job>()
  private listeners = new Set<() => void>()
  private snapshot: readonly UploadQueueItem[] = []
  private readonly transfers = new Set<Job>()
  private readonly requests = new UploadSlots(4)
  private readonly cancellationRequests = new UploadSlots(1)
  private readonly finalizers = new UploadSlots(2)
  private readonly treeMemory = new Map<string, string>()
  private treeSweep = 0
  private treeRecovery: TreeRecoveryOffer | null = null
  private treeDurability: string | null = null
  private readonly ssdTransfers = new UploadSlots(1)
  private ssdBackoffUntil = 0
  private disposed = false
  private storage: Storage | null
  private storageKey: string
  private sequence = 0
  private progressTimer?: number
  private progressPublishedAt = -Infinity
  private maintenanceTimer?: number
  private maintenanceProbe?: Job
  private maintenanceNextProbeAt = 0
  private readonly ownerGeneration = tokenStorage.getOwnerGeneration()
  private dismissedDuringDiscovery = new Set<string>()
  private discovery?: Promise<void>
  private discoveryFailed = false
  private discoveryMayBeTruncated = false
  private selections = new Map<string, { file: File; promise: Promise<void> }>()

  constructor(ownerId: number, storage?: Storage | null, private transport?: UploadTransport) {
    // В обычной установке origin уже изолирует localStorage. При отдельном API
    // дополнительно разделить реестры по адресу сервера/префиксу, не сохраняя userinfo/query.
    const scope = ownerStorageScope(import.meta.env.VITE_API_URL)
    this.storageKey = `homecloud.uploads.v${STORAGE_VERSION}${scope ?? ''}.owner.${ownerId}`
    this.storage = transport || scope === null ? null : storage === undefined ? safeStorage() : storage
    this.restore()
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getSnapshot = (): readonly UploadQueueItem[] => this.snapshot

  dismissCompleted() {
    for (const [id, job] of this.jobs) {
      if (!terminal(job) || job.cancellationPending) continue
      if (this.discovery && job.view.uploadId) this.dismissedDuringDiscovery.add(job.view.uploadId)
      this.jobs.delete(id)
    }
    this.publish()
  }

  enqueue(files: File[], parentId?: number, start = true, destinationPath?: string, ownerKey?: string, replacement?:ReplacementUploadTarget): string[] {
    if (this.disposed) return []
    if (replacement && (this.transport || files.length!==1 || !ownerKey)) throw new Error('Замена доступна только владельцу файла.')
    const ids = files.map((file) => {
      const id = `local-${Date.now()}-${++this.sequence}`
      const valid = Number.isSafeInteger(file.size) && file.size > 0
      this.jobs.set(id, {
        createKey: this.transport ? crypto.randomUUID() : undefined,
        ownerKey: !this.transport && files.length === 1 ? ownerKey : undefined,
        replacement:replacement?{fileId:replacement.fileId,generation:replacement.generation}:undefined,
        view: { id, name: replacement?.name??file.name, replacement:replacement?true:undefined, size: file.size, parentId, destinationPath, state: valid ? (start ? 'queued' : 'selected') : 'error',
          committedBytes: 0, percent: 0, needsFile: false,
          error: valid ? undefined : 'Пустые файлы пока не поддерживаются. Размер должен быть положительным.' },
        file, budget: { remainingWaitMs: WAIT_BUDGET_MS }, pauseRequested: false,
        cancellationPending: false, cancelling: false, verifyCommitted: false, busy: false,
      })
      return id
    })
    this.publish()
    this.pump()
    return ids
  }

  enqueueReplacement(file:File,target:ReplacementUploadTarget,destinationPath?:string):string {
    if(!Number.isSafeInteger(target.fileId)||target.fileId<=0||!target.name||this.transport||typeof crypto.randomUUID!=="function")
      throw new Error('Явная замена файла недоступна.')
    const [id]=this.enqueue([file],target.parentId,true,destinationPath,newOwnerAdmissionKey(),target)
    if(!id) throw new Error('Очередь загрузки недоступна.')
    return id
  }

  /** Владелец повторно выбирает файл обычным диалогом или перетаскивает в ту же папку. */
  async addOwnerFile(file: File, parentId?: number, destinationPath?: string, resolveNewFile?: NewOwnerUploadResolver): Promise<string | undefined> {
    if (this.transport || this.disposed) return
    // Не опередить авторизованный GET сессий при первом открытии страницы.
    const pendingDiscovery = this.discovery
    if (pendingDiscovery) await pendingDiscovery.catch(() => {})
    if (this.disposed) return
    const findCandidates = () => [...this.jobs.values()].filter(job => !job.replacement && job.view.uploadId && !terminal(job) &&
      job.view.state !== 'unavailable' && (job.view.needsFile || job.selectedAfterRestore || job.cancellationPending) &&
      job.view.name === file.name && job.view.parentId === parentId && job.view.size === file.size)
    let candidates = findCandidates()
    if (!candidates.length && this.discoveryMayBeTruncated && !pendingDiscovery) {
      // После завершения/отмены прежних сессий следующее ручное добавление
      // переспросит сервер. Отсутствие совпадения в ограниченном списке не доказательство.
      await this.discover().catch(() => {})
      if (this.disposed) return
      candidates = findCandidates()
    }
    if (!candidates.length) {
      if (this.discoveryFailed) throw new Error('Не удалось сверить незавершённые загрузки. Нажмите «Проверить снова», затем повторите выбор.')
      if (this.discoveryMayBeTruncated)
        throw new Error('Сервер показал только 200 последних незавершённых загрузок. Чтобы не создать дубликат, завершите или отмените часть старых загрузок и повторите выбор.')
      // A collision choice applies exclusively to a new owner admission.
      // Never interrupt or reinterpret an existing resumable upload.
      if (!resolveNewFile) return this.enqueue([file], parentId, true, destinationPath)[0]
      const decision = await resolveNewFile(file, parentId)
      if (this.disposed || tokenStorage.getOwnerGeneration() !== this.ownerGeneration || decision.kind === 'cancel') return
      if (decision.kind === 'replace') {
        if (decision.target.name !== file.name || decision.target.parentId !== parentId)
          throw new Error('Файл назначения изменился. Выберите его заново.')
        return this.enqueueReplacement(file, decision.target, destinationPath)
      }
      return this.enqueue([file], parentId, true, destinationPath)[0]
    }
    const candidate = candidates[0]
    if (candidates.length !== 1 || candidate.cancellationPending || (!candidate.expectedSha256 && (!candidate.fingerprint || file.size > SAMPLE_SIZE))) {
      throw new Error('Нельзя однозначно определить исходник незавершённой загрузки. Укажите файл в нужной строке пульта загрузок: все ранее принятые части будут сверены с выбранным файлом.')
    }
    if (candidate.selectedAfterRestore && !candidate.view.needsFile)
      throw new Error('Этот файл уже докачивается. Дождитесь окончания или проверьте его в пульте загрузок.')
    await this.reselect(candidate.view.id, file)
    return candidate.view.id
  }

  reconnect() {
    // Только ранее прерванные сетью отправки. Не снимать ручную паузу и не обходить Retry-After.
    for (const job of this.jobs.values()) {
      if (job.networkInterrupted && job.view.state === 'error' && job.view.canRetry && !job.pauseRequested &&
          !job.cancellationPending && job.file) this.resume(job.view.id)
    }
  }

  forgetUnavailable(id: string) {
    if (!this.disposed && this.jobs.get(id)?.view.state === 'unavailable') {
      this.jobs.delete(id)
      this.publish()
    }
  }

  getTreeRecovery = () => this.treeRecovery
  getTreeDurability = () => this.treeDurability

  offerTreeRecovery(offer: TreeRecoveryOffer | null) {
    this.treeRecovery = offer
    this.publish()
  }

  clearOutdatedTreeRecovery() {
    if (this.treeRecovery && !this.treeRecovery.isCurrent()) this.offerTreeRecovery(null)
  }

  warnTreeDurability(message: string | null) {
    if (this.treeDurability === message) return
    this.treeDurability = message
    this.publish()
  }

  private compactTreeLedgers(prefix: string) {
    const storage = this.storage
    if (!storage) return
    try {
      // Cap the work per opening. Keep the small tombstone rather than
      // forgetting a batch and silently recreating an already written folder.
      const size = storage.length
      if (size === 0) return
      for (let scanned = 0; scanned < Math.min(size, 16); scanned++) {
        const name = storage.key((this.treeSweep++) % size)
        if (!name?.startsWith(prefix)) continue
        const original = storage.getItem(name)
        if (!original) continue
        try {
          const value = JSON.parse(original) as { keys?: unknown[] }
          if (Array.isArray(value.keys) && value.keys.some(key =>
            validOwnerAdmissionKey(key) && Number(key.slice(0, 13)) + OWNER_TREE_REPLAY_MS <= Date.now()) &&
            storage.getItem(name) === original) storage.setItem(name, '{"expired":true}')
        } catch { /* Corrupt batches retain explicit abandonment, not silent restart. */ }
      }
    } catch { /* In-memory fallback is announced before any folder changes. */ }
  }

  async ownerTreeLedger() {
    if (this.transport || typeof crypto.randomUUID !== 'function' || !crypto.subtle) return null
    const limits = await this.getLimits()
    if (!this.currentOwner()) throw new ApiError('Сеанс пользователя изменился. Передача остановлена.', 'authentication')
    if (!limits.ownerAdmissionReplay) return null
    const prefix = `${this.storageKey}.tree.`
    this.compactTreeLedgers(prefix)
    const key = (digest: string) => `${prefix}${digest}`
    return {
      get: (digest: string) => {
        if (this.treeMemory.has(digest)) return this.treeMemory.get(digest)
        try { return this.storage?.getItem(key(digest)) ?? undefined } catch { return undefined }
      },
      set: (digest: string, value: string) => {
        try {
          if (this.storage) {
            this.storage.setItem(key(digest), value)
            this.treeMemory.delete(digest)
            return true
          }
        } catch { /* same-page recovery still works */ }
        this.treeMemory.set(digest, value)
        return false
      },
      remove: (digest: string) => {
        this.treeMemory.delete(digest)
        try { this.storage?.removeItem(key(digest)) } catch {
          this.warnTreeDurability('Браузер не смог очистить запись загрузки. Уже сохранённые файлы не затронуты.')
        }
      },
    }
  }

  async continueTreeFile(file: File, parentId: number | undefined, destinationPath: string | undefined, key: string) {
    const prior = [...this.jobs.values()].find(job => job.ownerKey === key)
    if (!prior) return this.enqueue([file], parentId, true, destinationPath, key)[0]
    if (prior.view.needsFile) await this.reselect(prior.view.id, file)
    else if ((prior.view.state === 'error' && prior.view.canRetry) || prior.view.state === 'paused') this.resume(prior.view.id)
    return prior.view.id
  }

  trackTreeFile(id: string, done: () => void) {
    const existing = this.jobs.get(id)
    if (!existing) return
    if (terminal(existing)) { done(); return }
    const clean = this.subscribe(() => {
      const current = this.jobs.get(id)
      if (!current || terminal(current)) {
        clean()
        if (current) done()
      }
    })
  }

  startAll() {
    if (this.disposed) return
    for (const job of this.jobs.values()) {
      if (job.view.state === 'selected') job.view.state = 'queued'
    }
    this.publish()
    this.pump()
  }

  retryFailed() {
    for (const job of this.jobs.values()) {
      if (job.view.state === 'error' && job.view.canRetry && !job.cancellationPending) this.resume(job.view.id)
    }
  }

  pause(id: string) {
    const job = this.jobs.get(id)
    if (!job || terminal(job) || job.cancellationPending || job.view.state === 'completing') return
    this.clearDeferredRetry(job)
    this.clearMaintenance(job)
    job.pauseRequested = true
    job.control?.abort() // Interrupts waits only: in-flight HTTP requests settle normally.
    job.view.state = job.busy ? 'pausing' : 'paused'
    this.publish()
    this.scheduleMaintenance()
  }

  resume(id: string) { this.resumeJob(id, false) }

  private resumeJob(id: string, automatic: boolean) {
    const job = this.jobs.get(id)
    if (!job || this.disposed || terminal(job) || job.busy || job.view.state === 'unavailable') return
    if (automatic && (!job.view.maintenanceWaiting || job.pauseRequested || job.cancellationPending || !this.currentOwner())) return
    if (!automatic) this.clearMaintenance(job)
    if (job.cancellationPending) { this.cancel(id); return }
    if (job.creationUncertain && !this.transport && !job.ownerKey) {
      job.view.error = 'Ответ создания сессии потерян. Найденные серверные загрузки показаны отдельно: выберите исходный файл в нужной строке. Отмените эту локальную строку.'
      this.publish()
      void this.discover().catch(() => { /* Retry is explicit; no duplicate create request. */ })
      return
    }
    if (!job.file && !this.canFinishWithoutSource(job)) {
      job.view.state = 'needs-file'
      job.view.needsFile = true
      this.publish()
      return
    }
    if (job.file && (!Number.isSafeInteger(job.file.size) || job.file.size <= 0)) return
    // Восстановление уже принятых частей без локального файла — та же
    // незавершённая операция, а не повод для повторного создания сессии.
    if (!job.file) job.selectedAfterRestore = true
    job.view.needsFile = false
    job.networkInterrupted = false
    this.clearDeferredRetry(job)
    job.autoRetries = 0
    job.hddWaitDeadline = undefined // An explicit Continue opens a new window, not an earlier Retry-After.
    job.pauseRequested = false
    job.view.error = undefined
    job.view.canRetry = undefined
    job.view.retryReason = undefined
    job.view.state = 'queued'
    job.verifyCommitted = Boolean(job.view.uploadId)
    // Explicit Resume opens a new bounded retry window, while retaining Retry-After.
    job.budget.remainingWaitMs = WAIT_BUDGET_MS
    this.publish()
    this.pump()
  }

  cancel(id: string) {
    const job = this.jobs.get(id)
    if (!job || this.disposed || terminal(job) || job.cancelling || job.view.state === 'unavailable') return
    this.clearDeferredRetry(job)
    this.clearMaintenance(job)
    job.cancellationPending = true
    job.pauseRequested = false
    job.view.error = undefined
    job.view.state = 'cancelling'
    job.control?.abort()
    this.publish()
    if (!job.busy) void this.finishCancellation(job)
    this.scheduleMaintenance()
  }

  reselect(id: string, file: File): Promise<void> {
    const active = this.selections.get(id)
    if (active) return active.file === file ? active.promise : Promise.reject(new Error('Уже проверяется другой выбранный файл.'))
    const promise = this.attachSource(id, file).finally(() => this.selections.delete(id))
    this.selections.set(id, { file, promise })
    return promise
  }

  private async attachSource(id: string, file: File): Promise<void> {
    const job = this.jobs.get(id)
    if (!job || this.disposed || job.busy || terminal(job) || job.cancellationPending || job.view.state === 'unavailable') return
    try {
      if ((!job.replacement && file.name !== job.view.name) || file.size !== job.view.size) {
        throw new Error('Выберите исходный файл с тем же именем и размером.')
      }
      const fingerprint = await sampleFingerprint(file)
      if (job.fingerprint && fingerprint !== job.fingerprint) {
        throw new Error('Выбранный файл отличается от исходного. Загрузка не продолжена.')
      }
      if (this.disposed || job.busy || job.cancellationPending || terminal(job)) return
      // A replacement local File must still pass the ordinary full resume checks.
      if (job.file !== file) job.finalizationOnly = false
      job.selectedAfterRestore = true
      job.file = file
      job.fingerprint = fingerprint
      job.lastModified = file.lastModified
      job.view.needsFile = false
      job.verifyCommitted = true
      this.resume(id)
    } catch (error) {
      job.view.error = errorMessage(error)
      this.publish()
      throw error
    }
  }

  /** Discover owner-authorized server sessions, including a creation response lost to interruption. */
  discover(): Promise<void> {
    if (this.transport || !this.currentOwner()) return Promise.resolve()
    // Explicit authenticated remount reactivates the instance after StrictMode effect replay.
    this.disposed = false
    if (this.discovery) return this.discovery
    this.discovery = this.requests.run(() => this.request<Session[] | { sessions: Session[] }>({ method: 'GET', url: '/uploads/sessions' }))
      .then(async (result) => {
        if (this.disposed || !this.currentOwner()) return
        for(const job of [...this.jobs.values()].filter(item=>!item.view.uploadId&&item.creationUncertain&&item.admissionPayload&&!item.busy&&!item.cancelling).slice(0,4)) {
          try {
            await this.lookupReplacementAdmission(job)
            if(job.view.uploadId&&job.cancellationPending&&!job.cancelling) void this.finishCancellation(job)
          } catch { /* Missing/uncertain receipt remains explicitly pending. */ }
          if(this.disposed||!this.currentOwner())return
        }
        const sessions = Array.isArray(result) ? result : result.sessions
        this.discoveryFailed = false
        this.discoveryMayBeTruncated = sessions.length >= OWNER_DISCOVERY_LIMIT
        let imported = false
        for (const session of sessions) {
          if (!validSession(session) || this.dismissedDuringDiscovery.has(session.uploadId)) continue
          // A delayed list response can predate accepted chunks or finalization.
          // Никогда не уменьшать прогресс активных работ поздним ответом списка.
          const existing = [...this.jobs.values()].find(entry => entry.view.uploadId === session.uploadId)
          if (existing) {
            // Закрытие во время последнего HTTP-ответа: дать завершить без файла,
            // но только после повторной сверки полного манифеста в run().
            const marker=replacementMarker(session)
            if(marker&&!existing.replacement){existing.replacement=marker;existing.view.replacement=true}
            if (existing.view.needsFile && !existing.file && !existing.busy && !existing.cancellationPending &&
                existing.view.name === session.filename && existing.view.parentId === (session.parentId ?? undefined) &&
                existing.view.size === session.totalSize) {
              if (validWholeHash(session.expectedSha256)) existing.expectedSha256 ??= session.expectedSha256
              if (session.uploadedSize === session.totalSize) existing.view.committedBytes = session.totalSize
            }
            continue
          }
          const id = `server-${session.uploadId}`
          const job = this.restoredJob({ id, name: session.filename, size: session.totalSize,
            parentId: session.parentId ?? undefined, uploadId: session.uploadId,
            committedBytes: session.uploadedSize, expectedSha256: validWholeHash(session.expectedSha256) ? session.expectedSha256 : undefined, replacement:replacementMarker(session) })
          job.session = session
          this.jobs.set(id, job)
          imported = true
        }
        this.publish()
        if (imported) notifyStorageChanged()
      })
      .catch(error => { this.discoveryFailed = true; throw error })
      .finally(() => { this.discovery = undefined; this.dismissedDuringDiscovery.clear() })
    return this.discovery
  }

  /** Logout/unmount retains safe metadata and sessions; it never means Cancel. */
  dispose() {
    this.disposed = true
    if (this.maintenanceTimer !== undefined) window.clearTimeout(this.maintenanceTimer)
    this.maintenanceTimer = undefined
    this.treeRecovery = null
    this.treeDurability = null
    for (const job of this.jobs.values()) {
      this.clearDeferredRetry(job)
      this.clearMaintenance(job)
      if (terminal(job) || job.cancellationPending || job.view.state === 'unavailable') continue
      job.pauseRequested = true
      job.control?.abort()
      job.view.state = job.busy ? 'pausing' : 'paused'
    }
    this.publish()
    this.listeners.clear()
  }

  private request<T>(config: AxiosRequestConfig): Promise<T> {
    if (!this.currentOwner()) return Promise.reject(new ApiError('Сеанс пользователя изменился. Передача остановлена.', 'authentication'))
    return this.transport ? this.transport.request<T>(config) : apiRequest<T>({ ...config, ownerGenerationUsed: this.ownerGeneration })
  }

  private getLimits(signal?: AbortSignal): Promise<UploadLimits> {
    return this.transport ? this.transport.limits() : this.request<UploadLimits>({
      method: 'GET', url: '/uploads/limits', signal, timeout: REQUEST_TIMEOUT_MS,
    })
  }

  private complete(uploadId: string, signal?: AbortSignal, onReceipt?: (file: FileItem) => void, timeout?: number) {
    if (!this.currentOwner()) throw new ApiError('Сеанс пользователя изменился. Передача остановлена.', 'authentication')
    return this.transport ? this.transport.complete(uploadId, signal, onReceipt, timeout) : completeUploadSession(uploadId, signal, onReceipt, timeout)
  }

  private canFinishWithoutSource(job: Job) {
    return !this.transport && !job.file && Boolean(job.view.uploadId) && !job.cancellationPending && !terminal(job) &&
      job.view.state !== 'unavailable' && job.view.size > 0 && job.view.committedBytes === job.view.size
  }

  private currentOwner() {
    return Boolean(this.transport) || this.ownerGeneration === tokenStorage.getOwnerGeneration()
  }

  private pump() {
    if (this.disposed || !this.currentOwner()) return
    for (const job of this.jobs.values()) {
      if (this.transfers.size >= CONCURRENT_FILES) break
      if (job.view.state !== 'queued' || job.busy || (!job.file && !this.canFinishWithoutSource(job))) continue
      if (this.expireMaintenance(job)) { this.scheduleMaintenance(); continue }
      job.busy = true
      this.transfers.add(job)
      job.control = new AbortController()
      void this.run(job).finally(async () => {
        job.busy = false
        job.control = undefined
        this.transfers.delete(job)
        if (this.maintenanceProbe === job) this.maintenanceProbe = undefined
        if (job.cancellationPending && job.view.state !== 'completed') await this.finishCancellation(job)
        this.publish()
        this.scheduleMaintenance()
        this.pump()
      })
    }
  }

  private async run(job: Job) {
    try {
      const file = job.file
      job.view.state = 'preparing'
      this.publish()
      if (!file) {
        if (!this.canFinishWithoutSource(job)) throw new Error('Для докачки выберите исходный файл.')
        // Локальный счётчик только показывает кнопку. Решение принимает серверный манифест.
        const session = await this.reconcile(job)
        if (terminal(job) || this.stopped(job)) return
        if (session.uploadedSize !== session.totalSize || session.chunks?.length !== session.totalChunks) {
          throw new Error('На сервере принята только часть файла. Выберите исходный файл для докачки.')
        }
        await this.finishFile(job, session.uploadId)
        return
      }
      let chunkSize = job.preparedChunkSize
      if (!job.view.uploadId && !chunkSize) {
        job.fingerprint = await sampleFingerprint(file)
        job.lastModified = file.lastModified
        if (this.stopped(job)) return
        const limits = await withChunkRetry(() => this.requests.run(
          () => this.getLimits(job.control?.signal), job.control?.signal,
        ), job.control?.signal, 250, job.budget)
        if (this.stopped(job)) return
        if (!job.ownerKey && (!Number.isSafeInteger(limits.effectiveMaxFileBytes) || file.size > limits.effectiveMaxFileBytes)) {
          throw new Error('Размер файла превышает доступную квоту или предел загрузки.')
        }
        chunkSize = selectChunkSize(file.size, limits)
        job.storageMode = limits.storageMode ?? 'legacy'
        job.wholeSha256Required = Boolean(job.replacement || limits.wholeSha256Required || job.storageMode === 'ssd')
        if (job.ownerKey && !limits.ownerAdmissionReplay) throw new Error('Сервер больше не поддерживает безопасное продолжение этой папки.')
        if (!this.transport && !job.ownerKey && limits.ownerAdmissionReplay && typeof crypto.randomUUID === 'function')
          job.ownerKey = newOwnerAdmissionKey()
        if (job.ownerKey || job.storageMode === 'ssd' || this.transport) job.preparedChunkSize = chunkSize
        job.concurrency = this.transport ? 1 : chunkConcurrency(file.size, limits)
      }
      // Cached offsets survive a pre-admission pause, but do not prove that the
      // whole-file hash completed. This includes guest/legacy transports which
      // require SHA-256 without advertising SSD storage.
      if (!job.view.uploadId && job.wholeSha256Required && job.hashVerifiedFile !== file) {
        await this.hashWholeFile(job)
        if (this.stopped(job)) return
      }
      // The SSD workspace lock spans create, chunk ingress and completion.
      // Keep at most one authenticated SSD transfer active in this queue;
      // existing sessions of unknown mode take the conservative path.
      const transfer = () => this.transfer(job, file, chunkSize)
      if (!this.transport && job.storageMode !== 'legacy') {
        job.view.state = 'queued'
        this.publish()
        await this.ssdTransfers.run(async () => {
          await this.waitForSsdBackoff(job.control?.signal)
          try { await transfer() }
          catch (error) {
            // Publish the backoff barrier before admitting an already-waiting sibling.
            this.noteSsdBackoff(job, error)
            throw error
          }
        }, job.control?.signal)
      } else {
        await transfer()
      }
    } catch (error) {
      job.verifyCommitted = Boolean(job.view.uploadId)
      if (job.creationUncertain && !this.transport && !job.ownerKey && !this.disposed) {
        void this.discover().catch(() => { /* Resume offers discovery again without another create. */ })
      }
      if (job.cancellationPending) return
      if (job.pauseRequested || this.disposed) {
        job.view.state = job.file ? 'paused' : 'needs-file'
      } else if (error instanceof SessionUnavailable && !this.transport) {
        job.view.state = 'unavailable'
        job.view.needsFile = false
        job.view.canRetry = false
        job.view.error = error.message
        job.file = undefined
      } else if (error instanceof MaintenanceWaitElapsed) {
        this.clearMaintenance(job)
        job.view.state = job.file ? 'paused' : 'needs-file'
        job.view.error = 'Время автоматического ожидания обслуживания истекло. Нажмите «Продолжить».'
      } else if (error instanceof HddWaitElapsed) {
        job.view.state = 'paused'
        job.view.error = `Автоматическое ожидание записи на HDD закончилось. Части уже приняты сервером. Чтобы проверить сессию и завершить запись, нажмите «${this.transport ? 'Повторить неудачные операции' : 'Продолжить'}».`
      } else if (isUploadMaintenanceError(error)) {
        // Only a definitive manual-admission refusal opts in to auto-resume.
        // The separate host-updater inhibit still requires explicit continuation.
        job.view.state = job.file ? 'paused' : 'needs-file'
        if (!this.waitForManualMaintenance(job, error)) {
          this.clearMaintenance(job)
          job.view.error = 'На сервере обслуживание. Нажмите «Продолжить», когда приём новых загрузок будет открыт.'
        }
      } else if (job.view.maintenanceWaiting && error instanceof ApiError &&
        (error.kind === 'authentication' || (this.transport && [403,404,410].includes(error.status ?? 0)))) {
        // A failed authorization during a probe must not automatically try every
        // remaining guest file. Reopening requires an explicit user action.
        for (const waiting of this.jobs.values()) {
          if (!waiting.view.maintenanceWaiting) continue
          this.clearMaintenance(waiting)
          waiting.view.state = waiting.file ? 'paused' : 'needs-file'
          waiting.view.error = 'Доступ к загрузке больше не подтверждён. Проверьте авторизацию и продолжите вручную.'
        }
        job.view.state = 'error'
        job.view.error = 'Не удалось подтвердить доступ к загрузке.'
      } else if (job.view.maintenanceWaiting) {
        // Bounded retry of the probe itself already finished. Do not fork an
        // ordinary background retry window outside the authorized maintenance one.
        this.clearMaintenance(job)
        job.view.state = job.file ? 'paused' : 'needs-file'
        job.view.error = 'Не удалось подтвердить, что сервер открыл приём загрузок. Нажмите «Продолжить» после проверки связи.'
      } else if (this.scheduleDeferredRetry(job, error)) {
        this.clearMaintenance(job)
        return
      } else {
        this.clearMaintenance(job)
        job.view.state = job.file ? 'error' : 'needs-file'
        job.view.needsFile = !job.file
        job.networkInterrupted = error instanceof ApiError && error.kind === 'network'
        job.view.canRetry = Boolean(job.file && this.canDelay(error) && (!job.creationUncertain || job.ownerKey))
        const blockedDestination = !this.transport && Boolean(job.view.uploadId) && error instanceof ApiError &&
          error.status === 404 && /^(?:Finalization parent unavailable|Destination folder unavailable)$/i.test(error.message.trim())
        // The server refused publication, not this owner's session. The
        // accepted bytes remain available to resume after restoring the same
        // destination. Never direct the user to start a second admission.
        job.view.error = blockedDestination
          ? 'Папка назначения недоступна. Восстановите исходную папку, затем продолжите эту же загрузку или отмените её. Принятые части сохранены.'
          : `${job.view.completedFile ? 'Файл сохранён на HDD, но сервер не подтвердил завершение финализации. ' : ''}${this.transport?.errorMessage?.(error) ?? errorMessage(error)}${job.file && job.view.uploadId && !(error instanceof ApiError && /session.*expired|сесси.*истек/i.test(error.message)) ? ' Прогресс сохранён. Нажмите «Продолжить» или отмените загрузку.' : ''}`
      }
      this.publish()
    }
  }

  private clearMaintenance(job: Job) {
    if (this.maintenanceProbe === job && !job.busy) this.maintenanceProbe = undefined
    job.maintenanceDeadline = undefined
    job.maintenanceRetryAt = undefined
    job.maintenanceNotBefore = undefined
    job.view.maintenanceWaiting = false
  }

  private expireMaintenance(job: Job) {
    if (!job.view.maintenanceWaiting || Date.now() < (job.maintenanceDeadline ?? 0)) return false
    this.clearMaintenance(job)
    job.view.state = 'paused'
    job.view.error = 'Время автоматического ожидания обслуживания истекло. Нажмите «Продолжить».'
    this.publish()
    return true
  }

  private waitForManualMaintenance(job: Job, error: unknown) {
    if (!(error instanceof ApiError) || error.code !== 'UPLOAD_MAINTENANCE_PAUSED' || !job.file || job.view.uploadId ||
      job.creationUncertain || job.pauseRequested || job.cancellationPending || this.disposed || !this.currentOwner()) return false
    const now = Date.now()
    // Guest admission keys and owner replay keys are only valid within their original windows.
    const keyDeadline = job.ownerKey ? Number(job.ownerKey.split('.')[0]) + OWNER_TREE_REPLAY_MS : Infinity
    const deadline = job.maintenanceDeadline ?? Math.min(now + MAX_MAINTENANCE_WAIT_MS, job.createDeadline ?? Infinity, keyDeadline)
    const notBefore = Math.max(now + (retryAfterDelay(error.retryAfter) ?? 0), job.budget.notBefore ?? 0)
    const retryAt = Math.max(now + MAINTENANCE_POLL_MS, notBefore)
    if (Number.isFinite(notBefore)) job.budget.notBefore = notBefore
    if (retryAt >= deadline) return false
    this.maintenanceNextProbeAt = Math.max(this.maintenanceNextProbeAt, now + MAINTENANCE_POLL_MS)
    job.maintenanceDeadline = deadline
    job.maintenanceRetryAt = retryAt
    job.maintenanceNotBefore = notBefore
    job.view.maintenanceWaiting = true
    job.view.error = undefined
    return true
  }

  private scheduleMaintenance() {
    if (this.maintenanceTimer !== undefined) window.clearTimeout(this.maintenanceTimer)
    this.maintenanceTimer = undefined
    if (this.disposed || !this.currentOwner() || this.maintenanceProbe) return
    const waiting = [...this.jobs.values()].filter(job => job.view.maintenanceWaiting && !job.busy && !job.pauseRequested && !job.cancellationPending)
    if (!waiting.length) return
    const now = Date.now()
    for (const job of waiting) this.expireMaintenance(job)
    const next = waiting.filter(job => job.view.maintenanceWaiting).sort((a,b) => a.maintenanceRetryAt! - b.maintenanceRetryAt!)[0]
    if (!next) return
    // One admission probe per queue, no polling of private metadata or repeated requests for every waiting file.
    this.maintenanceTimer = window.setTimeout(() => {
      this.maintenanceTimer = undefined
      if (this.disposed || !this.currentOwner() || !next.view.maintenanceWaiting || next.pauseRequested || next.cancellationPending || next.busy) {
        this.scheduleMaintenance()
        return
      }
      if (Date.now() >= (next.maintenanceDeadline ?? 0)) { this.scheduleMaintenance(); return }
      this.maintenanceProbe = next
      this.resumeJob(next.view.id, true)
      if (next.view.state !== 'queued' && !next.busy) { this.maintenanceProbe = undefined; this.scheduleMaintenance() }
    }, Math.max(0, Math.min(Math.max(next.maintenanceRetryAt!, this.maintenanceNextProbeAt), next.maintenanceDeadline!) - now))
  }

  private admissionReopened(job: Job) {
    this.clearMaintenance(job)
    if (this.maintenanceProbe === job) this.maintenanceProbe = undefined
    this.maintenanceNextProbeAt = 0
    // An actual successful admission proves the window is open now. Each sibling
    // still goes through normal authorization, quota and replay checks.
    for (const candidate of this.jobs.values()) {
      if (!candidate.view.maintenanceWaiting || candidate.busy || candidate.pauseRequested || candidate.cancellationPending) continue
      if (Date.now() >= (candidate.maintenanceDeadline ?? 0)) continue
      if ((candidate.maintenanceNotBefore ?? 0) > Date.now()) continue // honour an explicit Retry-After
      this.resumeJob(candidate.view.id, true)
    }
    this.scheduleMaintenance()
  }

  private noteSsdBackoff(job: Job, error: unknown) {
    if (this.transport || job.storageMode === 'legacy' || !this.canDelay(error)) return
    const delay = Math.min(8000, 1000 * 2 ** (job.autoRetries ?? 0))
    const until = Math.max(Date.now() + delay, job.budget.notBefore ?? 0)
    if (until - Date.now() <= MAX_DEFERRED_WAIT_MS) this.ssdBackoffUntil = Math.max(this.ssdBackoffUntil, until)
  }

  private canDelay(error: unknown): boolean {
    return error instanceof ApiError && !isUploadCapacityError(error) && !isUploadMaintenanceError(error) &&
      (error.kind === 'network' || error.kind === 'busy' || error.kind === 'rate-limit' || error.status === 502 || error.status === 504)
  }

  private async waitForSsdBackoff(signal?: AbortSignal) {
    while (this.ssdBackoffUntil > Date.now()) {
      signal?.throwIfAborted()
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          window.clearTimeout(timer)
          reject(signal?.reason)
        }
        const timer = window.setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }, this.ssdBackoffUntil - Date.now())
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
  }

  private clearDeferredRetry(job: Job) {
    if (job.retryTimer !== undefined) window.clearTimeout(job.retryTimer)
    job.retryTimer = undefined
  }

  private scheduleDeferredRetry(job: Job, error: unknown): boolean {
    if (this.transport || job.storageMode === 'legacy' || !job.file || (job.creationUncertain && !job.ownerKey) ||
      (!job.view.uploadId && job.storageMode !== 'ssd') || !this.canDelay(error) ||
      (job.autoRetries ?? 0) >= MAX_DEFERRED_RETRIES) return false
    const now = Date.now()
    const until = Math.max(this.ssdBackoffUntil, job.budget.notBefore ?? 0, now + 1000)
    if (until - now > MAX_DEFERRED_WAIT_MS) return false
    job.autoRetries = (job.autoRetries ?? 0) + 1
    if (job.storageMode === 'ssd' && (job.concurrency ?? 1) > 1) {
      job.concurrency = Math.max(1, Math.floor(job.concurrency! / 2))
    }
    job.view.state = 'retrying'
    job.view.retryReason = error instanceof ApiError && error.kind === 'network' ? 'network' : 'server'
    job.view.error = undefined
    job.retryTimer = window.setTimeout(() => {
      job.retryTimer = undefined
      if (this.disposed || job.pauseRequested || job.cancellationPending || terminal(job)) return
      job.view.state = 'queued'
      job.view.retryReason = undefined
      this.publish()
      this.pump()
    }, until - now)
    this.publish()
    return true
  }

  private exactReplacementPayload(job:Job,file:File,chunkSize:number):ReplacementAdmissionPayload {
    if(!job.replacement||!job.ownerKey||!job.expectedSha256)throw new Error('Не удалось подготовить точный запрос замены.')
    const payload:ReplacementAdmissionPayload={filename:job.view.name,totalSize:file.size,chunkSize,expectedSha256:job.expectedSha256,requestKey:job.ownerKey,replacementFileId:job.replacement.fileId,replacementGeneration:job.replacement.generation,
      ...(job.view.parentId===undefined?{}:{parentId:job.view.parentId})}
    if(job.admissionPayload&&JSON.stringify(job.admissionPayload)!==JSON.stringify(payload))throw new Error('Параметры замены изменились. Проверьте прежний запрос, не создавая новую версию.')
    job.admissionPayload??=payload
    return job.admissionPayload
  }
  private checkpointReplacementAdmission(job:Job,previousUncertainty:boolean) {
    // Persist BEFORE sending bytes to the server. If persistence is unavailable,
    // the replacement must not leave an unrecoverable admission on tab close.
    this.publish()
    try {
      const raw=this.storage?.getItem(this.storageKey)
      const saved:unknown=raw?JSON.parse(raw):undefined
      if(!Array.isArray(saved)||!saved.some(item=>item.id===job.view.id&&item.creationUncertain===true&&JSON.stringify(item.admissionPayload)===JSON.stringify(job.admissionPayload)))
        throw new Error('checkpoint unavailable')
    } catch {
      job.creationUncertain=previousUncertainty
      this.publish()
      throw new Error('Не удалось сохранить данные безопасного повтора замены. Проверьте локальное хранилище браузера.')
    }
  }
  private async lookupReplacementAdmission(job:Job,signal?:AbortSignal):Promise<VersionAdmissionReceipt> {
    if(!job.admissionPayload||!job.creationUncertain)throw new Error('Результат приёма неизвестен. Повторите проверку, не создавая другую версию.')
    const receipt=await this.request<VersionAdmissionReceipt>({method:'POST',url:'/uploads/version-session/recover',data:job.admissionPayload,signal,timeout:10_000})
    if(this.disposed||!this.currentOwner()||signal?.aborted)throw new Error('Проверка сессии остановлена.')
    if(!receipt.found||typeof receipt.uploadId!=='string'||!receipt.uploadId||!['pending','uploading','aborted','completed'].includes(receipt.status??''))
      throw new Error('Сервер пока не подтвердил точную сессию замены. Повторите проверку.')
    job.view.uploadId=receipt.uploadId
    job.creationUncertain=false
    job.verifyCommitted=true
    this.publish()
    if(!this.transport)notifyStorageChanged()
    return receipt
  }

  private async transfer(job: Job, file: File, chunkSize?: number) {
    if (!job.view.uploadId) {
      if (this.expireMaintenance(job)) return
      if (!chunkSize) throw new Error('Не удалось определить размер части.')
      const retryAdmission = job.ownerKey ? withChunkRetry : withAdmissionRetry
      const session = await retryAdmission(() => this.requests.run(async () => {
        // A request slot or Retry-After can consume the rest of the window.
        // Recheck immediately before each actual admission attempt.
        if (job.view.maintenanceWaiting && Date.now() >= (job.maintenanceDeadline ?? 0)) throw new MaintenanceWaitElapsed()
        if (this.transport) {
          job.createDeadline ??= Date.now() + 23 * 60 * 60_000
          if (Date.now() >= job.createDeadline) throw new Error('Срок безопасного повтора создания истёк. Не создавайте дубликат; уточните результат у владельца.')
        }
        const previousUncertainty=Boolean(job.creationUncertain)
        const replacementPayload=job.replacement?this.exactReplacementPayload(job,file,chunkSize):undefined
        job.creationUncertain = true
        if(replacementPayload)this.checkpointReplacementAdmission(job,previousUncertainty)
        try {
          return await this.request<Session>({ method: 'POST', url: replacementPayload?'/uploads/session/version-admit/complete':'/uploads/session',
            ...(job.createKey ? { headers: { 'Idempotency-Key': job.createKey } } : {}),
            data: replacementPayload??{ filename:file.name, totalSize: file.size, chunkSize,
              ...(job.ownerKey ? { requestKey: job.ownerKey } : {}),
              ...(job.expectedSha256 ? { expectedSha256: job.expectedSha256 } : {}),
              ...(job.view.parentId === undefined ? {} : { parentId: job.view.parentId }) },
            ...(replacementPayload?{signal:job.control?.signal}:{}),timeout:replacementPayload?VERSION_ADMISSION_TIMEOUT_MS:REQUEST_TIMEOUT_MS })
        } catch (error) {
          // A definitive refusal clears only THIS attempt. Once an earlier ACK
          // was lost, a later 429/503 cannot establish absence of its receipt.
          if (!previousUncertainty && error instanceof ApiError && (isUploadBusyError(error) || isUploadCapacityError(error) || isUploadMaintenanceError(error) ||
            !['network', 'server'].includes(error.kind))) job.creationUncertain = false
          this.publish()
          throw error
        }
      }, job.control?.signal), job.control?.signal, 250, job.budget, () => { job.view.state = 'retrying'; this.publish() })
      job.creationUncertain = false
      this.admissionReopened(job)
      if (!this.transport) notifyStorageChanged()
      job.view.uploadId = session.uploadId
      if (job.ownerKey && (session.uploadedSize > 0 || session.status !== 'pending')) {
        job.session = session
        job.verifyCommitted = true
      } else {
        job.session = { ...session, filename: job.replacement?job.view.name:file.name, totalSize: file.size, chunkSize,
          totalChunks: Math.ceil(file.size / chunkSize), uploadedSize: 0, chunks: [], parentId: job.view.parentId }
      }
      this.publish()
    }
    if (this.stopped(job)) return
    if (job.finalizationOnly) return this.finishFile(job, job.view.uploadId!)
    let session = job.session!
    if (job.verifyCommitted || !session?.chunks) {
      session = await this.reconcile(job)
      if (terminal(job) || this.stopped(job)) return
      if (job.expectedSha256 && job.hashVerifiedFile !== file) {
        await this.hashWholeFile(job)
        if (this.stopped(job)) return
      }
      if (job.verifyCommitted) {
        for (const chunk of session.chunks ?? []) {
          if (this.stopped(job)) return
          const start = chunk.chunkIndex * session.chunkSize
          const hash = await digest(file.slice(start, Math.min(start + session.chunkSize, file.size)))
          if (hash !== chunk.sha256.toLowerCase()) {
            job.file = undefined
            job.view.needsFile = true
            throw new Error('Сохранённые части не совпадают с выбранным файлом. Выберите исходный файл.')
          }
        }
        job.verifyCommitted = false
      }
    }
    const accepted = new Set((session.chunks ?? []).map((chunk) => chunk.chunkIndex))
    // Restored sessions may belong to SSD storage. Keep them serial until their mode is known.
    const sendPart = async (index: number, scheduling: AbortSignal) => {
      if (accepted.has(index)) return
      const start = index * session.chunkSize
      const chunk = file.slice(start, Math.min(start + session.chunkSize, file.size))
      await this.requests.run(() => withChunkRetry(async () => {
        if (job.view.state !== 'uploading') {
          job.view.state = 'uploading'
          this.publish()
        }
        if (scheduling.aborted) throw new DOMException('Upload paused', 'AbortError')
        const form = new FormData()
        form.append('chunkIndex', String(index))
        form.append('chunk', chunk, file.name)
        const sending = job.sending ??= new Map()
        const attempt = { bytes: 0 }
        sending.set(index, attempt)
        try {
          await this.request({ method: 'POST', url: sessionUrl(session.uploadId, '/chunk'), data: form, timeout: chunkTimeoutMs(chunk.size),
            onUploadProgress: (event) => this.recordPartProgress(job, sending, index, attempt, chunk.size, event) })
          // Out-of-order acknowledgements count only the bytes actually confirmed.
          this.measurePart(job, index, chunk.size)
          sending.delete(index)
          job.view.committedBytes += chunk.size
          this.publish()
        } catch (error) {
          // An unconfirmed attempt is not durable; a later retry starts at zero.
          sending.delete(index)
          this.publishProgress()
          throw error
        }
      }, scheduling, 250, job.budget, () => {
        if (scheduling.aborted) return
        job.view.state = 'retrying'
        this.publish()
      }), scheduling)
    }
    if (!this.transport && job.storageMode === 'ssd') {
      await runAdaptiveSsdChunkPipeline(session.totalChunks, job.concurrency ?? 1, sendPart, job.control?.signal, accepted)
    } else await runChunkPipeline(session.totalChunks, job.concurrency ?? 1, sendPart, job.control?.signal)
    if (this.stopped(job)) return
    await this.finishFile(job, session.uploadId)
  }

  /** A typed /complete contention means no new work was accepted by this attempt. Poll just
   * this idempotent endpoint; ordinary 503/network errors retain their existing policy. */
  private async completeWhenReady(job: Job, session: Session | undefined, send: () => Promise<FileItem>): Promise<FileItem> {
    const signal = job.control?.signal
    let interval = 3_000
    const deadline = () => {
      const expiresAt = session?.status === 'completed' ? NaN : Date.parse(session?.expiresAt ?? '')
      return job.hddWaitDeadline ??= Math.min(Date.now() + MAX_HDD_WAIT_MS, Number.isFinite(expiresAt) ? expiresAt : Infinity)
    }
    for (;;) {
      signal?.throwIfAborted()
      const now = Date.now()
      if ((job.hddRetryAt ?? 0) > now) {
        const remaining = deadline() - now
        if (remaining <= 0) throw new HddWaitElapsed()
        job.view.state = 'waiting-hdd'
        this.publish()
        await abortableDelay(Math.min(job.hddRetryAt! - now, remaining), signal)
        continue
      }
      if (job.hddWaitDeadline !== undefined && now >= job.hddWaitDeadline) throw new HddWaitElapsed()
      job.view.state = 'completing'
      this.publish()
      try { return await send() }
      catch (error) {
        if (!isSsdFinalizationBusy(error)) {
          job.finalizationOnly = false // A lost response again needs ordinary reconciliation.
          throw error
        }
        job.finalizationOnly = true
        deadline()
        const delay = Math.min(30_000, Math.round(interval * (1 + Math.random() * 0.15)))
        job.hddRetryAt = Date.now() + Math.max(delay, retryAfterDelay(error.retryAfter) ?? 0)
        interval = Math.min(30_000, interval * 2)
      }
    }
  }

  private async finishFile(job: Job, uploadId: string) {
    // Keep the transfer slot until a finalizer accepts the file. Otherwise
    // slow disks could leave an entire batch staged but unpublished.
    job.view.state = 'queued'
    this.publish()
    const completed = await this.finalizers.run(() => {
      job.view.state = 'completing'
      this.publish()
      // Keep the existing public and SSD admission bounds, including recovered sessions of unknown mode.
      if (!this.transport && job.storageMode === 'legacy' && job.concurrency && !job.expectedSha256) {
        this.transfers.delete(job)
        this.pump()
      }
      return withChunkRetry(
        () => this.completeWhenReady(job, job.session, () => this.requests.run(() => this.complete(uploadId, undefined, (receipt) => {
          if (!this.transport) notifyStorageChanged()
          job.view.completedFile = receipt
          this.publish()
        }), job.control?.signal)), job.control?.signal, 250, job.budget,
      )
    }, job.control?.signal)
    // A late Pause/Cancel cannot pretend that a successfully finalized file is still an upload.
    job.cancellationPending = false
    job.view.state = 'completed'
    if (!this.transport) notifyStorageChanged()
    job.view.completedFile = completed
    job.view.committedBytes = job.view.size
    job.file = undefined
    job.view.needsFile = false
    this.publish()
  }

  private async hashWholeFile(job: Job) {
    const file = job.file!
    job.view.state = 'hashing'
    job.view.hashedBytes = 0
    this.publish()
    let lastPublishedAt = 0
    let lastPercent = -1
    const hash = await hashFileSha256(file, { signal: job.control?.signal, onProgress: (bytes) => {
      job.view.hashedBytes = bytes
      const percent = Math.floor(bytes / file.size * 100)
      if (percent !== lastPercent || Date.now() - lastPublishedAt >= 250) {
        lastPercent = percent
        lastPublishedAt = Date.now()
        this.publish()
      }
    } })
    if (job.expectedSha256 && hash !== job.expectedSha256) {
      job.file = undefined
      job.view.needsFile = true
      throw new Error('Контрольная сумма выбранного файла отличается от исходной. Выберите исходный файл.')
    }
    job.expectedSha256 = hash
    job.hashVerifiedFile = file
  }

  private async reconcile(job: Job, timeout?: number): Promise<Session> {
    const deadline = timeout === undefined ? undefined : Date.now() + timeout
    const control = timeout === undefined ? undefined : new AbortController()
    const timer = timeout === undefined ? undefined : window.setTimeout(() => control?.abort(), timeout)
    try {
      const scheduling = control?.signal ?? job.control?.signal
      // Only cancellation reconciliation has its own short deadline. Do not
      // queue its GET or publication replay behind the transfers it must unblock.
      const requests = control ? this.cancellationRequests : this.requests
      const session = await requests.run(() => this.request<Session>({
        method: 'GET', url: sessionUrl(job.view.uploadId!), timeout: timeout ?? REQUEST_TIMEOUT_MS, signal: control?.signal,
      }), scheduling).catch((error: unknown) => {
        if (!this.transport && error instanceof ApiError && (error.status === 404 || error.status === 410 ||
            (error.status === 400 && /session.*expired|сесси.*истек/i.test(error.message)))) throw new SessionUnavailable()
        throw error
      })
      if (!validSession(session) || session.uploadId !== job.view.uploadId || session.filename !== job.view.name || session.totalSize !== job.view.size ||
        (session.parentId ?? undefined) !== job.view.parentId) throw new Error('Параметры серверной сессии не совпадают с файлом.')
      if (session.status === 'completed' && session.file) {
        // A GET receipt can coexist with a pending global cleanup barrier.
        // Resume/cancel reconciliation must drive the idempotent server replay.
        job.view.completedFile = session.file
        job.view.state = 'completing'
        this.publish()
        const replayBudget = deadline === undefined ? job.budget : { remainingWaitMs: timeout!,
          deadline, notBefore: job.budget.notBefore }
        const send = () => requests.run(() => this.complete(session.uploadId, control?.signal, undefined,
          deadline === undefined ? undefined : Math.max(1, deadline - Date.now())), scheduling)
        // A cancellation reconciliation keeps its own strict deadline; never start a long wait there.
        const completed = await this.finalizers.run(() => withChunkRetry(
          () => control ? send() : this.completeWhenReady(job, session, send), scheduling, 250, replayBudget,
        ), scheduling)
        job.view.state = 'completed'
        if (!this.transport) notifyStorageChanged()
        job.view.completedFile = completed
        job.view.committedBytes = job.view.size
        job.file = undefined
        job.cancellationPending = false
        job.view.needsFile = false
        this.publish()
        return session
      }
      if (!this.transport && session.status === 'aborted') throw new SessionUnavailable()
      if (!['pending', 'uploading'].includes(session.status)) throw new Error('Сессия больше не доступна для продолжения.')
      if (!this.transport && validWholeHash(session.expectedSha256)) {
        if (job.expectedSha256 && job.expectedSha256 !== session.expectedSha256)
          throw new Error('Серверная сессия относится к другому содержимому. Загрузка не продолжена.')
        job.expectedSha256 = session.expectedSha256
      }
      const chunks = session.chunks
      if (!Array.isArray(chunks)) throw new Error('Сервер не вернул сохранённые части загрузки.')
      const indexes = new Set<number>()
      let committed = 0
      for (const chunk of chunks) {
        const expectedSize = Math.min(session.chunkSize, session.totalSize - chunk.chunkIndex * session.chunkSize)
        if (!Number.isSafeInteger(chunk.chunkIndex) || chunk.chunkIndex < 0 || chunk.chunkIndex >= session.totalChunks ||
          indexes.has(chunk.chunkIndex) || chunk.byteSize !== expectedSize || !/^[a-f\d]{64}$/i.test(chunk.sha256)) {
          throw new Error('Сервер вернул некорректные данные сохранённых частей.')
        }
        indexes.add(chunk.chunkIndex)
        committed += chunk.byteSize
      }
      if (committed !== session.uploadedSize) throw new Error('Серверный прогресс загрузки не согласован.')
      job.session = session
      job.view.committedBytes = committed
      this.publish()
      return session
    } finally { window.clearTimeout(timer); control?.abort() }
  }

  private stopped(job: Job): boolean {
    if (!job.pauseRequested && !job.cancellationPending && !this.disposed && this.currentOwner()) return false
    this.clearMaintenance(job)
    job.view.state = job.cancellationPending ? 'cancelling' : (job.file ? 'paused' : 'needs-file')
    this.publish()
    return true
  }

  private async finishCancellation(job: Job) {
    if (job.cancelling || terminal(job)) return
    job.cancelling = true
    try {
      let confirmedAborted=false
      if(!job.view.uploadId&&job.creationUncertain) {
        if(!job.admissionPayload) throw new Error('Сервер ещё не подтвердил результат приёма. Проверьте незавершённые загрузки.')
        const control=new AbortController()
        let timer:ReturnType<typeof window.setTimeout>|undefined
        try {
          const expired=new Promise<never>((_resolve,reject)=>{timer=window.setTimeout(()=>{control.abort();reject(new Error('Сервер не подтвердил точную сессию замены.'))},10_000)})
          const receipt=await Promise.race([this.lookupReplacementAdmission(job,control.signal),expired]);confirmedAborted=receipt.status==='aborted'
        } finally {window.clearTimeout(timer);control.abort()}
      }
      if (job.view.uploadId && !confirmedAborted) {
        const control = new AbortController()
        let timeout: ReturnType<typeof window.setTimeout> | undefined
        const deadline = Date.now() + 10_000
        try {
          // Bound admission and each attempt, even if a transport ignores abort.
          const expired = new Promise<never>((_resolve, reject) => {
            timeout = window.setTimeout(() => {
              control.abort()
              reject(new Error('Сервер не подтвердил отмену за отведённое время.'))
            }, 10_000)
          })
          const send = () => this.cancellationRequests.run(() => Promise.race([
            this.request({ method: 'DELETE', url: sessionUrl(job.view.uploadId!),
              signal: control.signal, timeout: Math.max(1, deadline - Date.now()) }),
            expired,
          ]), control.signal)
          await Promise.race([withChunkRetry(send, control.signal, 250, { remainingWaitMs: 10_000, deadline }), expired])
        } finally { window.clearTimeout(timeout); control.abort() }
      }
      if (job.view.uploadId && !this.transport) notifyStorageChanged()
      job.view.state = 'cancelled'
      // Confirmed abort deletes accepted chunks; they are no longer durable progress.
      job.view.committedBytes = 0
      job.view.needsFile = false
      job.file = undefined
      job.cancellationPending = false
      job.view.error = undefined
    } catch (error) {
      // Finalization may have succeeded before its response was lost. A failed
      // DELETE must not trap an already stored file in cancellation forever.
      try {
        if(!job.view.uploadId)throw error
        await this.reconcile(job, 5_000)
        if (job.view.state === 'completed') return
      } catch (recheck) {
        if (recheck instanceof SessionUnavailable && !this.transport) {
          // Сервер подтвердил отсутствие сессии, но не причину её исчезновения.
          job.view.state = 'unavailable'
          job.view.needsFile = false
          job.view.canRetry = false
          job.view.error = recheck.message
          job.cancellationPending = false
          job.file = undefined
          return
        }
      }
      job.view.state = 'error'
      job.view.error = `Не удалось подтвердить отмену: ${errorMessage(error)} Нажмите «Отменить» повторно.`
      // Persist this intent: do not convert an unconfirmed cancellation into a resumable upload.
      job.cancellationPending = true
    } finally {
      job.cancelling = false
      this.publish()
    }
  }

  private measurePart(job: Job, index: number, bytes: number) {
    const frontier = job.sentFrontier ??= new Map<number, number>()
    const previous = frontier.get(index) ?? 0
    if (bytes <= previous) return
    frontier.set(index, bytes)
    job.measuredBytes = (job.measuredBytes ?? 0) + bytes - previous
  }

  private recordPartProgress(job: Job, sending: Map<number, { bytes: number }>, index: number,
    attempt: { bytes: number }, size: number, event: AxiosProgressEvent) {
    if (this.disposed || !this.currentOwner() || sending.get(index) !== attempt || !Number.isSafeInteger(event.loaded) ||
      !Number.isSafeInteger(event.total) || event.total! < size || event.loaded < 0 || event.loaded > event.total!) return
    // Multipart headers/boundaries may be sent before payload. Subtract their
    // entire length to display a conservative lower bound of actual payload.
    const bytes = Math.min(size, Math.max(0, event.loaded - (event.total! - size)))
    if (bytes <= attempt.bytes) return
    attempt.bytes = bytes
    this.measurePart(job, index, bytes)
    this.publishProgress()
  }

  private publishProgress() {
    if (this.disposed) return
    if (this.progressTimer !== undefined) return
    const delay = Math.max(0, LIVE_PROGRESS_INTERVAL_MS - (Date.now() - this.progressPublishedAt))
    if (!delay) this.publish(false)
    else this.progressTimer = window.setTimeout(() => { this.progressTimer = undefined; if (!this.disposed) this.publish(false) }, delay)
  }

  private publish(persist = true) {
    if (this.progressTimer !== undefined) window.clearTimeout(this.progressTimer)
    this.progressTimer = undefined
    this.progressPublishedAt = Date.now()
    this.snapshot = [...this.jobs.values()].map((job) => {
      job.view.hashPercent = Math.min(100, Math.floor((job.view.hashedBytes ?? 0) / job.view.size * 100) || 0)
      if (terminal(job)) { job.sending = undefined; job.sentFrontier = undefined }
      const liveBytes = Math.max(0, Math.min(job.view.size, job.view.committedBytes + [...(job.sending?.values() ?? [])].reduce((sum, attempt) => sum + attempt.bytes, 0)))
      job.view.percent = job.view.state === 'completed' ? 100 : Math.min(99, Math.floor(liveBytes / job.view.size * 100) || 0)
      return { ...job.view, liveBytes, measuredBytes: job.measuredBytes ?? 0, canFinishWithoutSource: this.canFinishWithoutSource(job), cancellationPending: job.cancellationPending }
    })
    if (persist) {
      const saved: SavedUpload[] = [...this.jobs.values()].filter((job) => (job.view.uploadId || (job.creationUncertain&&job.admissionPayload)) && !terminal(job) && job.view.state !== 'unavailable')
        .map((job) => ({ id: job.view.id, name: job.view.name, size: job.view.size, parentId: job.view.parentId,
          uploadId: job.view.uploadId, committedBytes: job.view.committedBytes, fingerprint: job.fingerprint, expectedSha256: job.expectedSha256,
          lastModified: job.lastModified, notBefore: job.budget.notBefore, cancellationPending: job.cancellationPending, ownerKey: job.ownerKey,replacement:job.replacement,admissionPayload:job.admissionPayload,creationUncertain:job.creationUncertain,storageMode:job.storageMode }))
      try {
        if (saved.length) this.storage?.setItem(this.storageKey, JSON.stringify(saved))
        else this.storage?.removeItem(this.storageKey)
      } catch { /* Storage-disabled/private browsers keep same-page uploads fully functional. */ }
    }
    for (const listener of this.listeners) listener()
  }

  private restore() {
    try {
      const raw = this.storage?.getItem(this.storageKey)
      if (!raw) return
      const saved: unknown = JSON.parse(raw)
      if (!Array.isArray(saved)) return
      for (const value of saved) {
        if (!validSaved(value)) continue
        this.jobs.set(value.id, this.restoredJob(value))
      }
      this.publish()
    } catch { /* Corrupt or unavailable local metadata must not block ordinary uploads. */ }
  }

  private restoredJob(saved: SavedUpload): Job {
    return { ownerKey: validOwnerAdmissionKey(saved.ownerKey) ? saved.ownerKey : undefined, replacement:saved.replacement,admissionPayload:saved.admissionPayload,creationUncertain:saved.creationUncertain,
      preparedChunkSize:saved.admissionPayload?.chunkSize,wholeSha256Required:saved.replacement?true:undefined,storageMode:saved.storageMode,view: { id: saved.id, name: saved.name,replacement:saved.replacement?true:undefined, size: saved.size, parentId: saved.parentId,
      uploadId: saved.uploadId, committedBytes: saved.committedBytes, percent: 0, needsFile: !saved.cancellationPending,
      state: saved.cancellationPending ? 'error' : 'needs-file',
      error: saved.cancellationPending ? 'Отмена не подтверждена сервером. Нажмите «Отменить» повторно.' : saved.creationUncertain?'Ответ приёма потерян. Выберите исходный файл для безопасного повтора.':undefined },
      fingerprint: saved.fingerprint, expectedSha256: saved.expectedSha256, lastModified: saved.lastModified,
      budget: { remainingWaitMs: WAIT_BUDGET_MS, notBefore: saved.notBefore }, pauseRequested: true,
      cancellationPending: Boolean(saved.cancellationPending), cancelling: false, verifyCommitted: true, busy: false }
  }
}

export const OWNER_TREE_REPLAY_MS = 23 * 60 * 60_000

export function validOwnerAdmissionKey(value: unknown): value is string {
  return typeof value === 'string' && /^\d{13}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

export function newOwnerAdmissionKey() { return `${Date.now()}.${crypto.randomUUID()}` }

function ownerStorageScope(configured?: string): string | null {
  if (!configured?.trim() || configured.trim().replace(/\/$/, '') === '/api/v1') return ''
  try {
    const url = new URL(configured.trim(), window.location.origin)
    const path = url.pathname.replace(/\/$/, '')
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null
    if (url.origin === window.location.origin && path === '/api/v1') return ''
    return `.server.${encodeURIComponent(url.origin + path)}`
  } catch { return null }
}

function safeStorage(): Storage | null {
  try { return window.localStorage } catch { return null }
}

function terminal(job: Job) { return job.view.state === 'completed' || job.view.state === 'cancelled' }
function sessionUrl(id: string, suffix = '') { return `/uploads/session/${encodeURIComponent(id)}${suffix}` }
function errorMessage(error: unknown) {
  if (error instanceof ApiError) {
    if(error.code==='FILE_VERSION_LIMIT') return 'Лимит версий исчерпан. Удалите предыдущую версию в истории файла или увеличьте лимит.'
    if(error.code==='FILE_VERSION_CHANGED') return 'Файл изменился. Откройте его историю и начните замену заново.'
    if(error.code==='FILE_VERSION_BUSY') return 'С файлом уже выполняется операция. Дождитесь её завершения.'
    if(error.code==='FILE_VERSION_INTEGRITY'||error.code==='FILE_VERSION_UNATTESTED') return 'Не удалось безопасно проверить прежнюю версию. Исходный файл сохранён.'
    if(error.code==='FILE_VERSION_QUOTA') return 'Недостаточно места для новой версии; предыдущие версии не удалены.'
    if (/upload session.*expired|session.*expired|сесси.*истек/i.test(error.message)) return 'Сессия загрузки истекла. Выберите файл и начните загрузку заново.'
    if (/destination folder unavailable|invalid target folder|folder not found/i.test(error.message)) return 'Папка назначения недоступна. Откройте существующую папку перед новой загрузкой.'
    if (/different content|whole.file.*(?:mismatch|does not match)|chunk manifest changed|untrusted existing chunk|checksum mismatch/i.test(error.message)) return 'Содержимое частей не совпало. Если исходный файл менялся, отмените загрузку и выберите нужный файл заново.'
    if (/upload is incomplete|missing chunks/i.test(error.message)) return 'Сервер принял не все части файла. Нажмите «Продолжить», чтобы сверить прогресс и докачать недостающее.'
    if (/upload is being finalized|finalization is reserved/i.test(error.message)) return 'Сервер уже завершает сохранение. Подождите и продолжите эту загрузку, не создавая новую.'
    if (/chunk size exceeds allowed maximum/i.test(error.message)) return 'Размер части превышает предел сервера. Проверьте ограничение загрузки в настройках сервера.'
    if (error.status === 413) return 'Сервер отклонил слишком большой запрос. Проверьте ограничения загрузки.'
    if (/invalid filename/i.test(error.message)) return 'Имя файла не подходит. Переименуйте файл и добавьте его заново.'
    if (/file size|file.*too large|размер.*превыш|exceed.*maximum|exceed.*limit/i.test(error.message)) return 'Размер файла превышает допустимый предел загрузки.'
    if (/quota|storage.*exceeded|недостаточно.*мест|квот/i.test(error.message)) return 'Недостаточно места в хранилище.'
    if (error.kind === 'network') return 'Нет связи с сервером.'
    if (isUploadCapacityError(error)) {
      if (/insufficient hdd capacity/i.test(error.message)) return 'Недостаточно свободного места на HDD для сохранения файла. Освободите место и продолжите.'
      if (/insufficient ssd capacity/i.test(error.message)) return 'Недостаточно свободного места на SSD для новых частей. Освободите место или дождитесь записи других файлов.'
      return 'Недостаточно свободного места на SSD или HDD. Освободите место и продолжите загрузку.'
    }
    if (isUploadBusyError(error)) return 'Хранилище занято или временно недоступно. Подождите и продолжите загрузку.'
    if (error.kind === 'server') return 'Временная ошибка сервера.'
    if (error.kind === 'authentication') return 'Авторизация истекла. Войдите снова.'
    if (error.kind === 'authorization') return 'Нет доступа к этой загрузке.'
    if (error.kind === 'rate-limit') return 'Сервер ограничил частоту запросов. Подождите и продолжите.'
    if (error.kind === 'validation') return 'Сервер отклонил загрузку. Проверьте имя файла, размер, папку и доступную квоту.'
    if (error.status === 404) return 'Сессия загрузки больше не доступна: она могла истечь.'
    return 'Не удалось выполнить запрос к серверу.'
  }
  // Браузерные ошибки чтения локального файла (DOMException может не наследовать Error)
  // приходят на английском и ни о чём не говорят: чаще всего это пакет macOS
  // (каталог .app и т.п.) или dataless-файл iCloud.
  const localRead = localFileReadError(error)
  if (localRead) return localRead
  if (error instanceof Error) return error.message
  return 'Не удалось загрузить файл.'
}

/**
 * Понятное сообщение для браузерных ошибок чтения локального файла
 * (пакет macOS, dataless-файл iCloud); null, если ошибка другого рода.
 * Используется и очередью загрузки, и обработчиками добавления файлов на странице.
 */
export function localFileReadError(error: unknown): string | null {
  if (/no longer exists|no longer a directory|could not be read|NotReadableError|file.*changed|changed since/i.test(errorText(error))) {
    return 'Не удалось прочитать файл с диска. Если это пакет macOS (например, приложение .app), сожмите его в ZIP или загрузите как папку. Если файл лежит в iCloud, дождитесь его скачивания и повторите.'
  }
  return null
}

/** Текст и имя ошибки, включая DOMException без наследования от Error. */
function errorText(error: unknown): string {
  if (typeof error !== 'object' || error === null) return String(error ?? '')
  const holder = error as { message?: unknown; name?: unknown }
  const message = typeof holder.message === 'string' ? holder.message : ''
  const name = typeof holder.name === 'string' ? holder.name : ''
  return `${name} ${message}`.trim()
}

function validWholeHash(value: unknown): value is string { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) }

function validSession(session: Session): boolean {
  return typeof session?.uploadId === 'string' && typeof session.filename === 'string' &&
    Number.isSafeInteger(session.totalSize) && session.totalSize > 0 && Number.isSafeInteger(session.chunkSize) &&
    session.chunkSize > 0 && session.totalChunks === Math.ceil(session.totalSize / session.chunkSize) &&
    Number.isSafeInteger(session.uploadedSize) && session.uploadedSize >= 0 && session.uploadedSize <= session.totalSize
}

function validSaved(value: unknown): value is SavedUpload {
  if (!value || typeof value !== 'object') return false
  const item = value as SavedUpload
  return typeof item.id === 'string' && typeof item.name === 'string' && (typeof item.uploadId === 'string' || (item.creationUncertain===true && item.committedBytes===0 && validSavedAdmission(item))) &&
    Number.isSafeInteger(item.size) && item.size > 0 && Number.isSafeInteger(item.committedBytes) &&
    item.committedBytes >= 0 && item.committedBytes <= item.size &&
    (item.parentId === undefined || (Number.isSafeInteger(item.parentId) && item.parentId > 0)) &&
    (item.expectedSha256 === undefined || /^[a-f\d]{64}$/.test(item.expectedSha256)) &&
    (item.fingerprint === undefined || /^[a-f\d]{64}$/i.test(item.fingerprint)) &&
    (item.notBefore === undefined || Number.isFinite(item.notBefore)) &&
    (item.replacement===undefined || validReplacement(item.replacement)) &&
    (item.admissionPayload===undefined || validSavedAdmission(item))
}

function validSavedAdmission(item:SavedUpload):boolean {
  const p=item.admissionPayload
  return !!p&&typeof p==='object'&&validOwnerAdmissionKey(p.requestKey)&&p.requestKey===item.ownerKey&&
    p.filename===item.name&&p.totalSize===item.size&&Number.isSafeInteger(p.chunkSize)&&p.chunkSize>0&&p.parentId===item.parentId&&
    validWholeHash(p.expectedSha256)&&p.expectedSha256===item.expectedSha256&&validReplacement(item.replacement)&&
    item.replacement?.fileId===p.replacementFileId&&item.replacement?.generation===p.replacementGeneration
}
function validReplacement(value:unknown):value is ReplacementMarker {
  if(!value||typeof value!=="object")return false
  const marker=value as ReplacementMarker
  return Number.isSafeInteger(marker.fileId)&&marker.fileId>0&&(marker.generation===null||(typeof marker.generation==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(marker.generation)))
}
function replacementMarker(session:Session):ReplacementMarker|undefined {
  const marker={fileId:session.replacementFileId,generation:session.replacementGeneration}
  return validReplacement(marker)?marker:undefined
}

async function sampleFingerprint(file: File): Promise<string | undefined> {
  if (!globalThis.crypto?.subtle) return undefined
  const starts = [...new Set([0, Math.max(0, Math.floor(file.size / 2) - SAMPLE_SIZE / 2), Math.max(0, file.size - SAMPLE_SIZE)])]
  const samples: ArrayBuffer[] = []
  for (const start of starts) samples.push(await readBlob(file.slice(start, Math.min(file.size, start + SAMPLE_SIZE))))
  const combined = new Uint8Array(samples.reduce((size, buffer) => size + buffer.byteLength, 0))
  let offset = 0
  for (const buffer of samples) { combined.set(new Uint8Array(buffer), offset); offset += buffer.byteLength }
  return hashBytes(combined)
}

async function digest(blob: Blob): Promise<string> { return hashBytes(new Uint8Array(await readBlob(blob))) }
async function hashBytes(bytes: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error('Браузер не может проверить целостность файла. Используйте защищённое HTTPS-подключение.')
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
function readBlob(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = () => reject(new Error('Не удалось прочитать локальный файл.'))
    reader.readAsArrayBuffer(blob)
  })
}
