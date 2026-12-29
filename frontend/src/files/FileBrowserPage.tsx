import { NfsCaptureCenter } from '../external-libraries/NfsCaptureCenter'
import { NfsCaptureDiscoveryProvider } from '../external-libraries/NfsCaptureDiscovery'
import { useNfsCaptureDiscovery } from '../external-libraries/nfsCaptureDiscoveryContext'
import { externalTransfers } from './externalTransferStatus'
import { CollectionDialog } from '../ui/CollectionDialog'
import { FileVersionPanel } from "./FileVersionPanel"
import { supportsThumbnail } from './previewPng'
import { canPreviewOwnedFile } from './previewCapability'
import { formatBytes } from '../ui/formatBytes'
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { WorkspaceDockItem } from '../ui/WorkspaceDock'
import { Icon } from '../ui/Icon'
import { ObjectName, OpenObjectButton } from './FileOpenControls'
import { DirectorySortMenu } from './DirectorySortMenu'
import { LiquidCloseButton } from '../ui/LiquidCloseButton'
import { useFavorites } from '../favorites/FavoritesContext'
import { ownFavoriteKey } from '../favorites/favoriteTypes'
import { ActionMenu } from '../ui/ActionMenu'
import { useDialogFocus } from '../accessibility/useDialogFocus'
import { Link, useLocation, useNavigate, useOutletContext, useParams } from 'react-router-dom'
import { WorkspaceDirectoryToolbar, WorkspaceEmptyState, WorkspaceNameFilter, WorkspacePageHeader } from '../workspace/WorkspaceSectionChrome'

import { ApiError } from '../api/errors'
import { DestinationBranch } from './DestinationBranch'
import type { FileItem, FolderContents, FolderItem } from '../types/files'
import { copyFile, createFolder, getFolder, getFolderContents, moveFile, moveFolder, moveToTrash, renameFile, renameFolder, restoreTrashItem } from './api'
import { downloadOriginalFile, downloadSelectionArchive } from './download'
import { fileBatchMessage, fileTargetKey, runFileBatch, type FileTarget } from './fileBatch'
import { droppedEntries, inputEntries, pickDirectory } from '../sharing/publicTree'
import { enqueueTree } from './treeUpload'
import { useUploadNameCollision } from './useUploadNameCollision'
import { localFileReadError, UploadQueue, uploadStateLabels, type UploadQueueItem, type NewOwnerUploadResolver } from './uploadQueue'
import { formatEta, formatUploadSpeed, liveUploadBytes, uploadTotals } from './uploadSpeed'
import { useFileUploadSpeed, useQueueUploadSpeed } from './useUploadMetrics'
import {
  ShareDialog,
  type ShareDialogTarget,
} from '../sharing/ShareDialog'
import { PreviewModal } from './PreviewModal'
import { FileThumbnail } from './FileThumbnail'
import { FileFormatIcon } from './FileFormatIcon'
import { safeOperationError } from './operationErrors'
import { locatedTarget, searchReturn } from './searchNavigation'
import { ToastProvider } from '../ui/toast'
import { useToast, type ToastOptions } from '../ui/toastContext'
import { tokenStorage } from '../auth/tokenStorage'
import { DIRECTORY_SHORTCUTS } from './shortcuts'
import { clearActiveDrag, encodeDragItems, setActiveDrag, useItemsDrop } from './dragItems'
import { ContextMenu, type ContextMenuItem } from '../ui/ContextMenu'
import {
  fileTypeLabel,
  filterByName,
  readSavedSort,
  saveSort,
  sortFiles,
  sortFolders,
  toggleSort,
  type DirectorySort,
  type SortKey,
  type SortDirection,
} from './directorySort'

interface Crumb { id: number; name: string }

type DirectoryDirection = 'enter' | 'back' | 'lateral'
type DirectoryMotionHistory = { current: string | null }

const DirectoryMotionContext =
  createContext<DirectoryMotionHistory | null>(null)

function directoryDirection(
  previous: string | null,
  next: string,
): DirectoryDirection | null {
  if (previous === null || previous === next) return null

  if (previous === '/' || next.startsWith(`${previous}/`)) {
    return 'enter'
  }

  if (next === '/' || previous.startsWith(`${next}/`)) {
    return 'back'
  }

  return 'lateral'
}
interface FolderLocationState { crumbs?: Crumb[] }

type PageState =
  | { status: 'loading' }
  | { status: 'ready'; folderId: number | null; contents: FolderContents; crumbs: Crumb[]; warning: string | null }
  | { status: 'error'; message: string }
  | { status: 'not-found' }
  | { status: 'forbidden' }

type SelectionItem = FileTarget & { name: string }

type TrashNotice = Pick<ToastOptions, 'message' | 'kind' | 'key'>

type FileWorkspace = {
  undoRevision: number
  getSignal(): AbortSignal | undefined
  isCurrent(generation: number, signal: AbortSignal): boolean
  reportTrash(
    notice: TrashNotice,
    targets: FileTarget[],
    generation: number,
    signal: AbortSignal,
    refresh: boolean,
  ): void
}

const FileWorkspaceContext = createContext<FileWorkspace | null>(null)

function useFileWorkspace(): FileWorkspace {
  const workspace = useContext(FileWorkspaceContext)
  if (!workspace) throw new Error('FileWorkspaceProvider is required')
  return workspace
}

export function FileWorkspaceProvider({ children }: { children: ReactNode }) {
  return <ToastProvider><FileWorkspaceScope>{children}</FileWorkspaceScope></ToastProvider>
}

function FileWorkspaceScope({ children }: { children: ReactNode }) {
  const toast = useToast()
  const [undoRevision, setUndoRevision] = useState(0)
  const controller = useRef<AbortController | null>(null)

  useLayoutEffect(() => {
    const lifetime = new AbortController()
    controller.current = lifetime
    return () => {
      controller.current = null
      lifetime.abort()
    }
  }, [])

  function getSignal() {
    return controller.current?.signal
  }

  function isCurrent(generation: number, signal: AbortSignal) {
    return controller.current?.signal === signal &&
      !signal.aborted &&
      generation === tokenStorage.getOwnerGeneration()
  }

  async function restore(targets: FileTarget[], generation: number, signal: AbortSignal) {
    if (!isCurrent(generation, signal)) return
    const outcome = await runFileBatch(targets, ({ kind, id }) => {
      if (!isCurrent(generation, signal)) {
        throw new ApiError('Сессия пользователя изменилась.', 'authentication')
      }
      return restoreTrashItem(kind, id, generation, signal)
    })

    if (!isCurrent(generation, signal)) return

    // Reload whichever directory is now open, not the original table.
    setUndoRevision((value) => value + 1)

    const summary = fileBatchMessage('Восстановлено', outcome)
    if (outcome.failed) {
      const remaining = [outcome.failed.item, ...outcome.notAttempted]
      toast.notify({
        kind: 'error',
        message: `${summary} ${safeOperationError(outcome.failed.cause, 'Не удалось отменить перемещение в корзину.')}`,
        actionLabel: 'Повторить восстановление',
        onAction: () => void restore(remaining, generation, signal),
      })
    } else {
      toast.notify({ kind: 'success', message: summary })
    }
  }

  function reportTrash(
    notice: TrashNotice,
    targets: FileTarget[],
    generation: number,
    signal: AbortSignal,
    refresh: boolean,
  ) {
    if (!isCurrent(generation, signal)) return
    if (refresh) setUndoRevision((value) => value + 1)
    toast.notify({
      ...notice,
      ...(targets.length ? {
        actionLabel: 'Отменить',
        onAction: () => void restore(targets, generation, signal),
      } : {}),
    })
  }

  return <FileWorkspaceContext.Provider value={{ undoRevision, getSignal, isCurrent, reportTrash }}>
    {children}
  </FileWorkspaceContext.Provider>
}

export function FileBrowserPage({ revision = 0, rootContent }: { revision?: number; rootContent?: ReactNode }) {
  const workspace = useContext(FileWorkspaceContext)
  if (!workspace) {
    return <FileWorkspaceProvider><FileBrowserContent revision={revision} rootContent={rootContent} /></FileWorkspaceProvider>
  }
  return <FileBrowserContent revision={revision} rootContent={rootContent} />
}

function useTreeRecoveryScope(queue: UploadQueue, destination: number | null | undefined) {
  const scope = useMemo(() => ({ active: false }), [queue, destination])
  useLayoutEffect(() => {
    scope.active = true
    return () => {
      scope.active = false
      queue.clearOutdatedTreeRecovery()
    }
  }, [queue, scope])
  return () => scope.active
}

function FileBrowserContent({ revision, rootContent }: { revision: number; rootContent?: ReactNode }) {
  const { undoRevision } = useFileWorkspace()
  const workspaceMode = Boolean(useOutletContext<{hubMode?:boolean} | null>()?.hubMode)
  const { folderId: folderIdParam } = useParams()
  const location = useLocation()
  const target = locatedTarget(location.state)
  const searchBack = searchReturn(location.state)
  const locatedKey = target ? `${target.kind}:${target.id}` : undefined
  const navigate = useNavigate()
  const [reloadKey, setReloadKey] = useState(0)
  const [page, setPage] = useState<PageState>({ status: 'loading' })
  const requestGeneration = useRef(0)
  const dropLock = useRef(false)
  const folderId = parseFolderId(folderIdParam)
  const providedQueue = useContext(UploadQueueContext)
  const sharedMotionHistory = useContext(DirectoryMotionContext)
  const localMotionHistory = useRef<string | null>(null)
  const motionHistory = sharedMotionHistory ?? localMotionHistory
  const [fallbackQueue] = useState(() => new UploadQueue(0, null))
  const queue = providedQueue ?? fallbackQueue
  const treeScopeIsCurrent = useTreeRecoveryScope(queue, folderId)
  const collision = useUploadNameCollision(queue, folderId ?? undefined)
  const [dragging, setDragging] = useState(false)
  const [dropError, setDropError] = useState<string | null>(null)
  const dragDepth = useRef(0)
  const alive = useRef(true)
  const [collecting, setCollecting] = useState(false)
  const collectionLock = useRef(false)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => () => fallbackQueue.dispose(), [fallbackQueue])
  useEffect(() => {
    const preventNavigation = (event: DragEvent) => {
      if (Array.from(event.dataTransfer?.types ?? []).includes('Files')) event.preventDefault()
    }
    window.addEventListener('dragover', preventNavigation)
    window.addEventListener('drop', preventNavigation)
    return () => {
      window.removeEventListener('dragover', preventNavigation)
      window.removeEventListener('drop', preventNavigation)
    }
  }, [])

  useEffect(() => {
    if (folderIdParam !== undefined && folderId === null) {
      setPage({ status: 'error', message: 'Некорректный адрес папки.' })
      return
    }

    const controller = new AbortController()
    const generation = ++requestGeneration.current
    setPage((current) => current.status === 'ready' && current.folderId === folderId ? current : { status: 'loading' })
    loadPage(folderId, location.state, controller.signal)
      .then(({ contents, crumbs }) => {
        if (generation === requestGeneration.current && !controller.signal.aborted) setPage({ status: 'ready', folderId, contents, crumbs, warning: null })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || generation !== requestGeneration.current) return
        if (error instanceof ApiError && error.status === 404) {
          setPage({ status: 'not-found' })
          return
        }
        if (error instanceof ApiError && error.status === 403) {
          setPage({ status: 'forbidden' })
          return
        }
        const message = safeOperationError(error, 'Не удалось загрузить папку.')
        setPage((current) => current.status === 'ready' && current.folderId === folderId ? { ...current, warning: message } : { status: 'error', message })
      })
    return () => controller.abort()
  }, [folderId, folderIdParam, location.state, reloadKey, revision, undoRevision])

  const readyPage = page.status === 'ready' && page.folderId === folderId ? page : null
  const crumbs = readyPage ? readyPage.crumbs : readStateCrumbs(location.state)
  const directoryPath = ['Мои файлы', ...crumbs.map((folder) => folder.name)].join(' / ')
  const title = crumbs[crumbs.length - 1]?.name ?? 'Мои файлы'

  function openFolder(folder: FolderItem) {
    navigate(`/files/folders/${folder.id}`, {
      state: { crumbs: [...crumbs, { id: folder.id, name: folder.name }] },
    })
  }

  function refresh(removed: FileTarget[] = []) {
    if (removed.length) {
      const removedKeys = new Set(removed.map(fileTargetKey))
      setPage((current) => current.status !== 'ready' || current.folderId !== folderId ? current : {
        ...current,
        contents: {
          files: current.contents.files.filter((item) => !removedKeys.has(`file:${item.id}`)),
          folders: current.contents.folders.filter((item) => !removedKeys.has(`folder:${item.id}`)),
        },
      })
    }
    requestGeneration.current += 1
    setReloadKey((key) => key + 1)
  }

  return (
    <section aria-labelledby="files-heading" className={`files-page workspace-section-page${dragging ? ' files-page--drop' : ''}`}
      onDragEnter={(event) => { if (!Array.from(event.dataTransfer.types).includes('Files')) return; event.preventDefault(); dragDepth.current += 1; setDragging(true) }}
      onDragOver={(event) => { if (!Array.from(event.dataTransfer.types).includes('Files')) return; event.preventDefault(); event.dataTransfer.dropEffect = readyPage ? 'copy' : 'none' }}
      onDragLeave={(event) => { event.preventDefault(); dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDragging(false) }}
      onDrop={(event) => {
        if (!Array.from(event.dataTransfer.types).includes('Files')) return
        event.preventDefault(); dragDepth.current = 0; setDragging(false)
        if (!readyPage) { setDropError('Дождитесь загрузки папки и повторите перетаскивание.'); return }
        if (collectionLock.current) { setDropError('Дождитесь добавления предыдущей папки.'); return }
        collectionLock.current = true; setCollecting(true); setDropError(null)
        const target = folderId ?? undefined
        void droppedEntries(event.dataTransfer.items ?? [] as unknown as DataTransferItemList, event.dataTransfer.files)
          .then((entries) => enqueueTree(entries, queue, target, () => alive.current, () => { if (alive.current) setReloadKey((key) => key + 1) }, directoryPath, { scopeIsCurrent: treeScopeIsCurrent, resolveNewFile: collision.makeResolver() }))
          .catch((cause: unknown) => { if (alive.current) setDropError(localFileReadError(cause) ?? (cause instanceof Error && !(cause instanceof ApiError) ? cause.message : 'Не удалось добавить дерево папки. Уже добавленные объекты сохранены. Проверьте папку перед повтором.')) })
          .finally(() => { collectionLock.current = false; if (alive.current) setCollecting(false) })
      }}>
      {dragging ? (
        <div
          className="upload-drop-status liquid-drop-surface"
          data-drop-ready={readyPage && !collecting
            ? 'true'
            : 'false'}
          role="status"
        >
          <div className="liquid-drop-message">
            <span
              className="liquid-drop-emblem"
              aria-hidden="true"
            >
              <Icon name="cloud" width={46} height={46} />
              <span className="liquid-drop-arrow">
                <Icon name="upload" width={18} height={18} />
              </span>
            </span>

            {readyPage && !collecting ? (
              <>
                <strong className="liquid-drop-title">
                  Отпустите файлы для загрузки
                </strong>

                <span className="liquid-drop-description">
                  Файлы будут добавлены в папку
                </span>

                <span className="liquid-drop-destination">
                  <Icon name="folder" />
                  <span>{title}</span>
                </span>

                <span className="liquid-drop-hint">
                  Можно перетаскивать файлы и целые папки
                </span>
              </>
            ) : (
              <>
                <strong className="liquid-drop-title">
                  {collecting
                    ? 'Добавляем предыдущие файлы'
                    : 'Папка пока недоступна для загрузки'}
                </strong>

                <span className="liquid-drop-description">
                  {collecting
                    ? 'Дождитесь завершения добавления.'
                    : 'Дождитесь загрузки папки и повторите попытку.'}
                </span>
              </>
            )}
          </div>
        </div>
      ) : null}
      {dropError ? <p className="inline-alert" role="alert">{dropError}</p> : null}
      {collecting ? <p role="status">Добавляем папки и файлы…</p> : null}
      {folderIdParam !== undefined || !workspaceMode ? <Breadcrumbs key={folderId ?? 'root'} crumbs={crumbs} onChanged={refresh} dropLock={dropLock} /> : null}
      {searchBack ? <div className="located-object-note"><Link className="text-link" to={searchBack}><Icon name="arrow-left" />Вернуться к результатам поиска</Link>{readyPage && target ? <span role="status">{(target.kind === 'file' ? readyPage.contents.files : readyPage.contents.folders).some(item => item.id === target.id) ? 'Объект найден в этой папке.' : 'Расположение изменилось или объект больше недоступен. Повторите поиск.'}</span> : null}</div> : null}
      <WorkspacePageHeader id="files-heading" title={title} description={folderIdParam === undefined ? 'Личное хранилище' : 'Личная папка'} actions={folderIdParam === undefined || folderId !== null ? (
          <UploadControl
            enabled={readyPage !== null}
            queue={queue}
            destinationPath={directoryPath}
            makeResolver={collision.makeResolver}
            onUploaded={() => setReloadKey((key) => key + 1)}
            parentId={folderId ?? undefined}
          />
        ) : null}/>
      {folderIdParam === undefined ? rootContent : null}
      {page.status === 'loading' ? (
        <div aria-live="polite" className="directory-loading" role="status"><p className="sr-only">Загрузка файлов…</p>{[1, 2, 3, 4].map((row) => <div aria-hidden="true" className="skeleton-row" key={row}><span className="skeleton-icon" /><span className="skeleton-line" /><span className="skeleton-line skeleton-short" /></div>)}</div>
      ) : null}
      {page.status === 'error' ? (
        <div className="inline-alert directory-error" role="alert">
          <p className="error-text">{page.message}</p>
          <div className="state-actions">
            <button className="text-link" onClick={() => setReloadKey((key) => key + 1)} type="button">Повторить</button>
            <Link className="text-link" to="/files">К моим файлам</Link>
          </div>
        </div>
      ) : null}
      {page.status === 'not-found' ? (
        <DirectoryAccessState message="Папка не существует или недоступна." />
      ) : null}
      {page.status === 'forbidden' ? (
        <DirectoryAccessState message="У вас нет доступа к этой папке." />
      ) : null}
      {readyPage ? (
        <>{readyPage.warning ? <div className="inline-alert" role="alert">{readyPage.warning} <button className="text-link" onClick={() => setReloadKey((key) => key + 1)} type="button">Повторить</button></div> : null}<DirectoryTable key={`directory-${folderId}`} queue={queue} destinationPath={directoryPath} contents={readyPage.contents} currentPath={readyPage.crumbs} onChanged={refresh} onOpenFolder={openFolder} locatedKey={locatedKey} locationKey={location.key} dropLock={dropLock}
          motionHistory={motionHistory}
          motionPath={`/${readyPage.crumbs.map(crumb => crumb.id).join('/')}`}
        /></>
      ) : null}
      {collision.prompt ? <SmallDialog title="Файл с таким именем уже есть" onClose={() => collision.respond('cancel')}>
        <div className="version-collision">
          <strong className="version-object-name" title={collision.prompt.file.name}>{collision.prompt.file.name}</strong>
          <div className="version-collision-values">
            {collision.prompt.existingSize !== undefined ? <p>Текущий файл: <strong>{formatBytes(collision.prompt.existingSize)}</strong></p> : null}
            <p>Новый файл: <strong>{formatBytes(collision.prompt.file.size)}</strong></p>
          </div>
          <p className="muted">Новая версия сохранит имя и ссылки. При сохранении обоих файлы останутся отдельными.</p>
          {collision.prompt.reason ? <p className="muted" role="status">{collision.prompt.reason}</p> : null}
          <div className="version-collision-actions">
            <button type="button" className="button button--primary" disabled={!collision.prompt.target} onClick={() => collision.respond('replace')}>Сохранить новой версией</button>
            <button type="button" className="button button--ghost" onClick={() => collision.respond('keep')}>Сохранить оба</button>
            <button type="button" className="button button--ghost" onClick={() => collision.respond('cancel')}>Отмена</button>
          </div>
        </div>
      </SmallDialog> : null}
      {!providedQueue ? <UploadManager queue={queue} /> : null}
    </section>
  )
}

function DirectoryAccessState({ message }: { message: string }) {
  return (
    <div className="empty-state" role="alert">
      <p className="muted">{message}</p>
      <Link className="text-link" to="/files">К моим файлам</Link>
    </div>
  )
}

async function loadPage(
  folderId: number | null,
  locationState: unknown,
  signal: AbortSignal,
) {
  if (folderId === null) {
    return { contents: await getFolderContents(undefined, signal), crumbs: [] }
  }
  const stateCrumbs = readStateCrumbs(locationState)
  let crumbs: Crumb[]
  if (stateCrumbs[stateCrumbs.length - 1]?.id === folderId) {
    const folder = await getFolder(folderId, signal)
    crumbs = [
      ...stateCrumbs.slice(0, -1),
      { id: folder.id, name: folder.name },
    ]
  } else {
    crumbs = await loadAncestors(folderId, signal)
  }
  return { contents: await getFolderContents(folderId, signal), crumbs }
}

async function loadAncestors(folderId: number, signal: AbortSignal): Promise<Crumb[]> {
  const reversed: Crumb[] = []
  const visited = new Set<number>()
  let currentId: number | null = folderId
  while (currentId !== null) {
    if (visited.has(currentId)) throw new Error('Folder ancestry contains a cycle')
    visited.add(currentId)
    const folder = await getFolder(currentId, signal)
    reversed.push({ id: folder.id, name: folder.name })
    currentId = folder.parentId
  }
  return reversed.reverse()
}

function Breadcrumbs({ crumbs, onChanged, dropLock }: {
  crumbs: Crumb[]
  onChanged(removed: FileTarget[]): void
  dropLock: { current: boolean }
}) {
  const [expanded, setExpanded] = useState(false)
  const collapsible = crumbs.length > 2
  const itemsDrop = useItemsDrop(onChanged, dropLock)
  const rootKey = 'folder:root'
  return (
    <nav aria-label="Путь к папке" data-expanded={expanded} data-root={!crumbs.length} className={`breadcrumbs${collapsible ? ' breadcrumbs--collapsible' : ''}`}>
      <ol id="directory-path" className="breadcrumb-list">
        <li
          className={itemsDrop.dropKey === rootKey ? 'is-drop-target' : undefined}
          {...(crumbs.length > 0 ? itemsDrop.targetHandlers(rootKey, null) : {})}
        >{crumbs.length === 0 ? <span aria-current="page">Мои файлы</span> : <Link className="text-link" to="/files">Мои файлы</Link>}</li>
        {collapsible ? <li className="breadcrumb-ellipsis"><button type="button" className="icon-button" aria-label={expanded ? 'Свернуть путь' : 'Показать весь путь'} aria-expanded={expanded} aria-controls="directory-path" onClick={() => setExpanded(!expanded)}><Icon name="more" /></button></li> : null}
        {crumbs.map((crumb, index) => {
          const current = index === crumbs.length - 1
          const middle = collapsible && index < crumbs.length - 1
          const targetKey = `folder:${crumb.id}`
          return (
            <li
              className={`breadcrumb-item${middle ? ' breadcrumb-item--middle' : ''}${itemsDrop.dropKey === targetKey ? ' is-drop-target' : ''}`}
              key={crumb.id}
              {...(!current ? itemsDrop.targetHandlers(targetKey, crumb.id) : {})}
            >
              <span aria-hidden="true">/</span>
              {current ? <span aria-current="page">{crumb.name}</span> : (
                <Link className="text-link" state={{ crumbs: crumbs.slice(0, index + 1) }} to={`/files/folders/${crumb.id}`}>{crumb.name}</Link>
              )}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

type ItemAction = { kind: 'file' | 'folder'; item: FileItem | FolderItem; action: 'rename' | 'move' | 'copy' | 'trash' }

function SortableTh({ column, label, sort, onSort }: { column: SortKey; label: string; sort: DirectorySort; onSort(key: SortKey): void }) {
  const active = sort.key === column
  return (
    <th aria-sort={active ? (sort.direction === 'asc' ? 'ascending' : 'descending') : undefined} scope="col">
      <button
        aria-label={`Сортировать: ${label}`}
        className={`column-sort${active ? ' is-active' : ''}`}
        onClick={() => onSort(column)}
        type="button"
      >
        <span>{label}</span>
        <Icon name={active ? (sort.direction === 'asc' ? 'sort-asc' : 'sort-desc') : 'sort'} />
      </button>
    </th>
  )
}

function DirectoryTable({
  contents, currentPath, onChanged, onOpenFolder, queue, destinationPath,
  locatedKey, locationKey, motionHistory, motionPath, dropLock,
}: {
  contents: FolderContents
  queue:UploadQueue
  destinationPath:string
  currentPath: Crumb[]
  onChanged(removed?: FileTarget[]): void
  onOpenFolder(folder: FolderItem): void
  locatedKey?: string
  locationKey: string
  dropLock: { current: boolean }
  motionHistory: DirectoryMotionHistory
  motionPath: string
}) {
  const directoryRef = useRef<HTMLDivElement>(null)

  const motionDecision = useRef<{
    path: string
    direction: DirectoryDirection | null
  } | null>(null)

  useLayoutEffect(() => {
    if (motionDecision.current?.path !== motionPath) {
      motionDecision.current = {
        path: motionPath,
        direction: directoryDirection(
          motionHistory.current, motionPath,
        ),
      }
    }

    motionHistory.current = motionPath

    const element = directoryRef.current
    const direction = motionDecision.current.direction

    if (!element || !direction) return

    element.dataset.directoryMotion = direction

    const timer = window.setTimeout(() => {
      delete element.dataset.directoryMotion
    }, 1050)

    return () => {
      window.clearTimeout(timer)
      delete element.dataset.directoryMotion
    }
  }, [motionHistory, motionPath])

  const [shareTarget, setShareTarget] = useState<ShareDialogTarget | null>(null)
  const [previewFile, setPreviewFile] = useState<FileItem | null>(null)
  const [versionDialog,setVersionDialog]=useState<number|null>(null)
  const [action, setAction] = useState<ItemAction | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [view, setView] = useState<'list' | 'grid'>('list')
  const [viewMotion, setViewMotion] =
    useState<'list' | 'grid' | null>(null)

  type ViewTransitionHandle = {
    ready: Promise<void>
    finished: Promise<void>
    skipTransition(): void
  }

  type ViewRequest = {
    next: 'list' | 'grid'
    stop(): void
    dispose(): void
  }

  const viewTransitionRef =
    useRef<ViewRequest | null>(null)

  const viewToggleRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    // Chromium may hit-test html for a primary press during the brief native
    // capture phase, even when the visual overlay has pointer-events:none.
    // Recover that exact press via native pointer capture on the real button,
    // never synthesize clicks or retarget another control's input.
    let captured: { pointerId: number; button: HTMLButtonElement; x: number; y: number } | null = null
    function inside(button: HTMLButtonElement, event: PointerEvent) {
      const rect = button.getBoundingClientRect()
      return button === viewToggleRef.current && button.isConnected && rect.width > 0 && rect.height > 0 &&
        event.clientX >= rect.left && event.clientX < rect.right &&
        event.clientY >= rect.top && event.clientY < rect.bottom
    }
    function release() {
      const current = captured
      captured = null
      if (current?.button.hasPointerCapture(current.pointerId)) {
        try { current.button.releasePointerCapture(current.pointerId) } catch { /* pointer ended */ }
      }
    }
    function pointerDown(event: PointerEvent) {
      release()
      const button = viewToggleRef.current
      if (!viewTransitionRef.current || !button || !event.isTrusted || !event.isPrimary || event.button !== 0 ||
        event.target !== document.documentElement || !inside(button, event) || document.querySelector('[aria-modal="true"], [role="menu"]')) return
      try {
        button.setPointerCapture(event.pointerId)
        captured = { pointerId: event.pointerId, button, x: event.clientX, y: event.clientY }
      } catch { /* browser already ended this pointer */ }
    }
    function pointerMove(event: PointerEvent) {
      if (captured?.pointerId !== event.pointerId) return
      if (!inside(captured.button, event) || Math.hypot(event.clientX - captured.x, event.clientY - captured.y) > 8) release()
    }
    function pointerUp(event: PointerEvent) {
      if (captured?.pointerId !== event.pointerId) return
      if (document.querySelector('[aria-modal="true"], [role="menu"]')) release()
      else pointerMove(event)
      // Let the browser implicitly release a completed in-bounds press, and
      // deliver its trusted click to the captured native button.
      captured = null
    }
    function pointerCancel(event: PointerEvent) {
      if (captured?.pointerId === event.pointerId) release()
    }
    document.addEventListener('pointerdown', pointerDown, true)
    document.addEventListener('pointermove', pointerMove, true)
    document.addEventListener('pointerup', pointerUp, true)
    document.addEventListener('pointercancel', pointerCancel, true)
    document.addEventListener('dragstart', release, true)
    window.addEventListener('scroll', release, true)
    window.addEventListener('blur', release)
    return () => {
      release()
      document.removeEventListener('pointerdown', pointerDown, true)
      document.removeEventListener('pointermove', pointerMove, true)
      document.removeEventListener('pointerup', pointerUp, true)
      document.removeEventListener('pointercancel', pointerCancel, true)
      document.removeEventListener('dragstart', release, true)
      window.removeEventListener('scroll', release, true)
      window.removeEventListener('blur', release)
    }
  }, [])

  useEffect(() => {
    if (!viewMotion) return
    const timer = window.setTimeout(
      () => setViewMotion(null), 650,
    )
    return () => window.clearTimeout(timer)
  }, [viewMotion])

  useLayoutEffect(() => {
    return () => {
      const request = viewTransitionRef.current
      request?.stop()
      request?.dispose()
    }
  }, [])

  function changeView(next: 'list' | 'grid') {
    const previous = viewTransitionRef.current

    if (next === (previous?.next ?? view)) return

    // Do not queue visual transitions on rapid clicks.
    if (previous) {
      previous.stop()
      previous.dispose()
    }

    if (next === view) return

    const table = directoryRef.current
      ?.querySelector<HTMLTableElement>('.directory-list')

    const transitionDocument = document as unknown as {
      startViewTransition?: (
        update: () => void,
      ) => ViewTransitionHandle
    }

    const reducedMotion =
      window.matchMedia?.(
        '(prefers-reduced-motion: reduce)',
      ).matches ?? false

    if (
      !table ||
      reducedMotion ||
      !transitionDocument.startViewTransition
    ) {
      setView(next)
      setViewMotion(reducedMotion ? null : next)
      return
    }

    // A snapshot is visual only. The actual table remains
    // the same React component with the same state.
    table.dataset.viewCrossfade = 'true'

    let transition: ViewTransitionHandle | undefined

    const request: ViewRequest = {
      next,
      stop: () => transition?.skipTransition(),
      dispose: () => {
        if (viewTransitionRef.current !== request) return

        viewTransitionRef.current = null
        delete table.dataset.viewCrossfade

        document.removeEventListener(
          'pointerdown', interrupt, true,
        )
        document.removeEventListener(
          'keydown', interrupt, true,
        )
      },
    }

    function interrupt() {
      // Input should never have to wait for the animation.
      request.stop()
    }

    viewTransitionRef.current = request

    try {
      transition = transitionDocument.startViewTransition(
        () => {
          if (viewTransitionRef.current !== request) return

          flushSync(() => {
            setViewMotion(null)
            setView(next)
          })
        },
      )

      document.addEventListener(
        'pointerdown', interrupt, true,
      )
      document.addEventListener(
        'keydown', interrupt, true,
      )

      // Aborted animations must not leave stale styles.
      void transition.ready.catch(() => undefined)

      void transition.finished.then(
        request.dispose,
        request.dispose,
      )
    } catch {
      request.dispose()
      setView(next)
      setViewMotion(next)
    }
  }
  const [selection, setSelection] = useState<Set<string>>(new Set())
  const [bulk, setBulk] = useState<{ visible: SelectionItem[]; hidden: SelectionItem[]; includeHidden: boolean } | null>(null)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [archivePending, setArchivePending] = useState(false)
  const [archiveError, setArchiveError] = useState<string | null>(null)
  const archivePendingRef = useRef(false)
  const toast = useToast()
  const favorites = useFavorites()
  const favoriteItems = (id: number) => favorites ? [favorites.action(ownFavoriteKey(id))] : []
  const workspace = useFileWorkspace()
  const [filter, setFilter] = useState('')
  const [highlight, setHighlight] = useState<{ key: string; navigation: string } | null>(null)
  const appliedLocation = useRef<string>()
  useEffect(() => {
    if (!locatedKey || appliedLocation.current === locationKey) return
    const exists = [...contents.files.map(item => `file:${item.id}`), ...contents.folders.map(item => `folder:${item.id}`)].includes(locatedKey)
    if (!exists) return
    const row = directoryRef.current?.querySelector<HTMLElement>(`[data-object-key="${locatedKey}"]`)
    if (!row) {
      // A navigation to an exact object must not be hidden by an earlier
      // name filter. Wait for the newly rendered row before consuming it.
      if (filter.trim()) setFilter('')
      return
    }
    appliedLocation.current = locationKey
    setHighlight({ key: locatedKey, navigation: locationKey })
    row.scrollIntoView?.({ block: 'center' })
    row?.querySelector<HTMLButtonElement>('.file-name')?.focus({ preventScroll: true })
  }, [locatedKey, locationKey, contents, filter])
  useEffect(() => {
    if (!highlight) return
    const timer = window.setTimeout(() => setHighlight(null), 4000)
    return () => window.clearTimeout(timer)
  }, [highlight])
  const highlightedKey = highlight?.navigation === locationKey ? highlight.key : undefined
  useEffect(() => {
    const valid = new Set([...contents.folders.map((item) => `folder:${item.id}`), ...contents.files.map((item) => `file:${item.id}`)])
    setSelection((previous) => new Set([...previous].filter((key) => valid.has(key))))
  }, [contents])
  const anchor = useRef<string>()

  useEffect(() => {
    if (!selection.size) return

    function clearSelectionOnBackground(event: MouseEvent) {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        !(event.target instanceof HTMLElement) ||
        document.querySelector('[aria-modal="true"]')
      ) return

      const target = event.target
      const page = directoryRef.current?.closest('.files-page')

      if (!page) return

      const workspace = page.closest('.workspace')
      const frame = page.closest('.app-frame')
      const table = page.querySelector<HTMLTableElement>(
        '.directory-list',
      )

      // Only actual background surfaces, never file rows,
      // menus, controls, breadcrumbs or upload panels.
      const isBackground =
        target === page ||
        target === workspace ||
        target === frame ||
        target === table ||
        target === table?.parentElement ||
        target === table?.tBodies[0]

      if (!isBackground) return

      anchor.current = undefined
      setSelection(new Set())
    }

    document.addEventListener(
      'click', clearSelectionOnBackground, true,
    )

    return () => document.removeEventListener(
      'click', clearSelectionOnBackground, true,
    )
  }, [selection.size])
  const [sort, setSort] = useState<DirectorySort>(() => readSavedSort(typeof sessionStorage === 'undefined' ? undefined : sessionStorage))
  const [compactTools, setCompactTools] = useState(() => Boolean(window.matchMedia?.('(max-width: 700px)').matches))
  useEffect(() => {
    const media = window.matchMedia?.('(max-width: 700px)')
    if (!media) return
    const update = () => setCompactTools(media.matches)
    update()
    media.addEventListener?.('change', update)
    return () => media.removeEventListener?.('change', update)
  }, [])
  function changeDirection(direction: SortDirection) {
    setSort(current => {
      if (current.direction === direction) return current
      const next = { ...current, direction }
      saveSort(next, typeof sessionStorage === 'undefined' ? undefined : sessionStorage)
      return next
    })
  }
  function changeSort(key: SortKey) {
    setSort((current) => {
      const next = toggleSort(current, key)
      saveSort(next, typeof sessionStorage === 'undefined' ? undefined : sessionStorage)
      return next
    })
  }
  const folders = useMemo(
    () => sortFolders(filterByName(contents.folders, filter), sort),
    [contents.folders, filter, sort],
  )
  const files = useMemo(
    () => sortFiles(filterByName(contents.files, filter), sort),
    [contents.files, filter, sort],
  )
  const filtering = filter.trim().length > 0
  const visibleKeys = [...folders.map((item) => `folder:${item.id}`), ...files.map((item) => `file:${item.id}`)]
  const visibleKeySet = new Set(visibleKeys)
  const visibleSelection: SelectionItem[] = []
  const hiddenSelection: SelectionItem[] = []
  for (const item of [
    ...contents.folders.map(({ id, name }) => ({ kind: 'folder' as const, id, name })),
    ...contents.files.map(({ id, name }) => ({ kind: 'file' as const, id, name })),
  ]) {
    const key = fileTargetKey(item)
    if (selection.has(key)) {
      const targets = visibleKeySet.has(key) ? visibleSelection : hiddenSelection
      targets.push(item)
    }
  }

  const canOpenBulk = visibleSelection.length + hiddenSelection.length > 0 && !pending && !archivePending
  const bulkTargets = bulk?.includeHidden ? [...bulk.visible, ...bulk.hidden] : bulk?.visible ?? []

  function selectAllVisible() {
    anchor.current = visibleKeys[0]
    setSelection((current) => new Set([...current, ...visibleKeys]))
  }

  function openBulk() {
    if (canOpenBulk) setBulk({ visible: visibleSelection, hidden: hiddenSelection, includeHidden: false })
  }

  function select(key: string, event: React.MouseEvent, toggle = false) {
    setHighlight(null)
    if (!toggle) event.currentTarget.querySelector<HTMLElement>('.file-name')?.focus({ preventScroll: true })
    setSelection((previous) => {
      if (event.shiftKey && anchor.current && visibleKeys.includes(anchor.current)) {
        const indices = [visibleKeys.indexOf(anchor.current), visibleKeys.indexOf(key)].sort((a, b) => a - b)
        return new Set([...previous, ...visibleKeys.slice(indices[0], indices[1] + 1)])
      }
      anchor.current = key
      if (toggle || event.metaKey || event.ctrlKey) { const next = new Set(previous); if (next.has(key)) next.delete(key); else next.add(key); return next }
      return new Set([key])
    })
  }
  const [menuState, setMenuState] = useState<{ x: number; y: number; key: string; name: string } | null>(null)
  const menuReturnFocus = useRef<HTMLElement | null>(null)
  function contextMenu(event: React.MouseEvent<HTMLTableRowElement>, key: string, name: string) {
    if ((event.target as HTMLElement).closest('.file-actions, input, label')) return
    event.preventDefault()
    if (!selection.has(key)) {
      anchor.current = key
      setSelection(new Set([key]))
    }
    menuReturnFocus.current = event.currentTarget.querySelector<HTMLElement>('.file-name')
    menuReturnFocus.current?.focus({ preventScroll: true })
    setMenuState({ x: event.clientX, y: event.clientY, key, name })
  }
  function closeContextMenu() {
    setMenuState(null)
    menuReturnFocus.current?.focus({ preventScroll: true })
    menuReturnFocus.current = null
  }
  function contextMenuItems(key: string): ContextMenuItem[] {
    const [kind, id] = key.split(':')
    const numericId = Number(id)
    if (kind === 'folder') {
      const folder = contents.folders.find((item) => item.id === numericId)
      if (!folder) return []
      return [
        { label: 'Открыть', icon: 'folder', onSelect: () => onOpenFolder(folder) },
        ...favoriteItems(folder.shareFileId),
        { label: 'Поделиться', icon: 'link', onSelect: () => setShareTarget({ fileId: folder.shareFileId, folderId: folder.id, name: folder.name, isFolder: true }) },
        { label: 'Переименовать', icon: 'edit', onSelect: () => openAction({ kind: 'folder', item: folder, action: 'rename' }) },
        { label: 'Переместить', icon: 'move', onSelect: () => openAction({ kind: 'folder', item: folder, action: 'move' }) },
        { label: 'В корзину', icon: 'trash', danger: true, onSelect: () => openAction({ kind: 'folder', item: folder, action: 'trash' }) },
      ]
    }
    const file = contents.files.find((item) => item.id === numericId)
    if (!file) return []
    return [
      ...(canPreviewOwnedFile(file) ? [{ label: 'Просмотр', icon: 'file' as const, onSelect: () => setPreviewFile(file) }] : []),
      ...favoriteItems(file.id),
      { label: 'Скачать', icon: 'download', onSelect: () => void downloadFromMenu(file) },
      { label: 'Версии файла', icon: 'undo', onSelect: () => setVersionDialog(file.id) },
      { label: 'Поделиться', icon: 'link', onSelect: () => setShareTarget({ fileId: file.id, name: file.name, isFolder: false, mimeType: file.mimeType, updatedAt: file.updatedAt }) },
      { label: 'Переименовать', icon: 'edit', onSelect: () => openAction({ kind: 'file', item: file, action: 'rename' }) },
      { label: 'Переместить', icon: 'move', onSelect: () => openAction({ kind: 'file', item: file, action: 'move' }) },
      { label: 'Копировать', icon: 'copy', onSelect: () => openAction({ kind: 'file', item: file, action: 'copy' }) },
      { label: 'В корзину', icon: 'trash', danger: true, onSelect: () => openAction({ kind: 'file', item: file, action: 'trash' }) },
    ]
  }
  async function downloadFromMenu(file: FileItem) {
    toast.dismissKey('file-download')
    try {
      await downloadOriginalFile(file)
      toast.notify({ kind: 'success', successMark: 'none', key: 'file-download', message: 'Скачивание передано браузеру. Состояние смотрите в его загрузках.' })
    } catch (cause) {
      toast.notify({ kind: 'error', key: 'file-download', message: downloadErrorMessage(cause) })
    }
  }
  function onShortcut(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || !(event.target instanceof HTMLElement)) return
    if (!event.target.closest('.directory-list, .liquid-selection-dock')) return
    if (event.target.closest('input:not([type="checkbox"]), textarea, select, [contenteditable="true"]')) return
    if (document.querySelector('[aria-modal="true"], [role="menu"], #homecloud-spotlight')) return

    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      selectAllVisible()
      return
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (event.key === 'Escape' && selection.size) {
      event.preventDefault()
      anchor.current = undefined
      setSelection(new Set())
      return
    }
    if (event.key === '?') {
      event.preventDefault()
      setShortcutsOpen(true)
      return
    }
    if (event.key === 'Delete' && canOpenBulk) {
      event.preventDefault()
      openBulk()
      return
    }
    if (event.key === 'F2' && !pending && !archivePending && visibleSelection.length === 1) {
      const [target] = visibleSelection
      const item = target.kind === 'folder'
        ? folders.find((folder) => folder.id === target.id)
        : files.find((file) => file.id === target.id)
      if (item) {
        event.preventDefault()
        openAction({ kind: target.kind, item, action: 'rename' })
      }
    }
  }
  function onTableKeyDown(event: React.KeyboardEvent<HTMLTableElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    // Стрелки/Home/End внутри открытого меню действий принадлежат меню.
    if ((event.target as HTMLElement).closest('[role="menu"], [role="menuitem"], .action-menu')) return
    const names = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('.file-name'))
    if (!names.length) return
    event.preventDefault()
    const active = document.activeElement as HTMLElement | null
    const currentIndex = names.findIndex((element) => element === active || element.contains(active))
    let nextIndex: number
    if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = names.length - 1
    else if (currentIndex === -1) nextIndex = event.key === 'ArrowDown' ? 0 : names.length - 1
    else nextIndex = Math.min(names.length - 1, Math.max(0, currentIndex + (event.key === 'ArrowDown' ? 1 : -1)))
    names[nextIndex]?.focus()
  }
  async function downloadArchive() {
    if (archivePendingRef.current || pendingRef.current || visibleSelection.length < 2) return
    archivePendingRef.current = true
    setArchivePending(true)
    setArchiveError(null)
    toast.dismissKey('archive-download')
    const items = visibleSelection.map(({ kind, id }) => ({ kind, id }))
    try {
      await downloadSelectionArchive(items)
      if (mounted.current) toast.notify({ kind: 'success', successMark: 'none', key: 'archive-download', message: 'ZIP передан браузеру. Состояние смотрите в его загрузках.' })
    } catch (cause) {
      if (mounted.current) setArchiveError(archiveDownloadErrorMessage(cause))
    } finally {
      archivePendingRef.current = false
      if (mounted.current) setArchivePending(false)
    }
  }
  async function trashSelection() {
    if (pendingRef.current || archivePendingRef.current || !bulkTargets.length) return
    const signal = workspace.getSignal()
    if (!signal || signal.aborted) return
    const generation = tokenStorage.getOwnerGeneration()
    pendingRef.current = true
    setPending(true)
    try {
      const outcome = await runFileBatch(bulkTargets, ({ kind, id }) => {
        if (!workspace.isCurrent(generation, signal)) {
          throw new ApiError('Сессия пользователя изменилась.', 'authentication')
        }
        return moveToTrash(kind, id, generation, signal)
      })
      if (!workspace.isCurrent(generation, signal)) return
      if (mounted.current) {
        if (outcome.succeeded.length) {
          const succeeded = new Set(outcome.succeeded.map(fileTargetKey))
          setSelection((previous) => new Set([...previous].filter((key) => !succeeded.has(key))))
        }
        onChanged(outcome.succeeded)
        setBulk(null)
      }
      const message = fileBatchMessage('Перемещено в корзину', outcome)
      workspace.reportTrash({
        kind: outcome.failed ? 'error' : 'success',
        message: outcome.failed ? `${message} ${safeOperationError(outcome.failed.cause, 'Не удалось переместить объекты в корзину.')}` : message,
      }, outcome.succeeded, generation, signal, !mounted.current)
    } finally {
      pendingRef.current = false
      if (mounted.current) setPending(false)
    }
  }
  const pendingRef = useRef(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  function openAction(next: ItemAction) { setError(null); setAction(next) }

  async function mutate(name: string, destination: string) {
    if (!action || pendingRef.current) return
    const signal = workspace.getSignal()
    if (!signal || signal.aborted) return
    pendingRef.current = true
    setPending(true)
    setError(null)
    const generation = tokenStorage.getOwnerGeneration()
    const { kind, item, action: operation } = action
    const parent = destination === '' ? undefined : Number(destination)
    try {
      if (operation === 'rename') await (kind === 'file' ? renameFile(item.id, name) : renameFolder(item.id, name))
      if (operation === 'move') await (kind === 'file' ? moveFile(item.id, parent) : moveFolder(item.id, parent ?? null))
      if (operation === 'copy') await copyFile(item.id, parent)
      if (operation === 'trash') {
        await moveToTrash(kind, item.id, generation, signal)
        workspace.reportTrash({
          message: kind === 'folder' ? 'Папка перемещена в корзину' : 'Файл перемещён в корзину',
          key: `trash-${kind}-${item.id}`,
        }, [{ kind, id: item.id }], generation, signal, !mounted.current)
      }
      if (!mounted.current || !workspace.isCurrent(generation, signal)) return
      setAction(null)
      onChanged(operation === 'trash' ? [{ kind, id: item.id }] : undefined)
    } catch (caught) {
      if (mounted.current) setError(safeOperationError(caught, 'Не удалось выполнить действие.'))
    } finally {
      pendingRef.current = false
      if (mounted.current) setPending(false)
    }
  }

  const empty = folders.length === 0 && files.length === 0
  const trulyEmpty = contents.folders.length === 0 && contents.files.length === 0
  const itemsDrop = useItemsDrop(onChanged, dropLock)
  function rowDragStart(event: React.DragEvent, key: string) {
    if (pendingRef.current || archivePendingRef.current || dropLock.current) {
      event.preventDefault()
      return
    }
    const keys = selection.has(key) ? visibleSelection.map(fileTargetKey) : [key]
    if (!selection.has(key)) {
      anchor.current = key
      setSelection(new Set([key]))
    }
    setActiveDrag(keys)
    encodeDragItems(event.dataTransfer, keys)
  }
  function rowDragEnd() {
    clearActiveDrag()
  }
  return (
    <div onKeyDown={onShortcut} ref={directoryRef}>
      <WorkspaceDirectoryToolbar summary={<>Папок: {contents.folders.length} · Файлов: {contents.files.length}{filtering ? ` · По фильтру: ${folders.length + files.length}` : ''}</>} compact={compactTools}>
            <WorkspaceNameFilter label="Фильтр по имени в этой папке" value={filter} onChange={setFilter} compact={compactTools}/>
            <div className={`directory-sort${view === 'grid' ? ' directory-sort--grid' : ''}`}>
              <DirectorySortMenu sortKey={sort.key} direction={sort.direction} compact={compactTools} onChange={changeSort} onDirectionChange={changeDirection} />
              {!compactTools && <button className="icon-button" type="button" aria-label={sort.direction === 'asc' ? 'По возрастанию. Сменить направление' : 'По убыванию. Сменить направление'} onClick={() => changeSort(sort.key)}>
                <Icon name={sort.direction === 'asc' ? 'sort-asc' : 'sort-desc'} />
              </button>}
            </div>
            <button type="button" className="view-switch" ref={viewToggleRef} aria-label="Вид плиткой" aria-pressed={view === 'grid'}
              title={view === 'grid' ? 'Текущий вид: Плитка. Переключить на список' : 'Текущий вид: Список. Переключить на плитку'}
              onClick={() => changeView((viewTransitionRef.current?.next ?? view) === 'list' ? 'grid' : 'list')}>
              <span className="view-switch-icon" data-active={view === 'list'} aria-hidden="true"><Icon name="list" /></span>
              <span className="view-switch-icon" data-active={view === 'grid'} aria-hidden="true"><Icon name="grid" /></span>
            </button>
            <button aria-label="Горячие клавиши" className="icon-button shortcuts-trigger" onClick={() => setShortcutsOpen(true)} title="Горячие клавиши (?)" type="button"><Icon name="keyboard" /></button>
      </WorkspaceDirectoryToolbar>
      {selection.size ? <><WorkspaceDockItem><div
        className="selection-toolbar liquid-selection-dock"
        data-has-archive={visibleSelection.length >= 2}
        role="region"
        aria-label="Выделенные объекты"
      >
        <div className="selection-dock-count">
          <span className="sr-only">
            Выбрано: {selection.size}
          </span>

          <span
            aria-hidden="true"
            className="selection-dock-number"
          >
            {selection.size}
          </span>

          <span
            aria-hidden="true"
            className="selection-dock-caption"
          >
            Выбрано
          </span>

          {filtering ? (
            <small className="muted">Видимых: {visibleSelection.length} · Скрытых: {hiddenSelection.length}</small>
          ) : null}
        </div>

        <span
          aria-hidden="true"
          className="selection-dock-divider"
        />

        <button
          aria-label="Выбрать всё"
          className="icon-button selection-dock-action"
          disabled={!visibleKeys.length || pending}
          onClick={selectAllVisible}
          type="button"
        >
          <Icon name="check-check" />
          <span
            className="selection-dock-label"
            aria-hidden="true"
          >
            Выбрать всё
          </span>
        </button>

        {visibleSelection.length >= 2 ? (
          <button
            aria-label={archivePending
              ? 'Подготавливаем ZIP…'
              : 'Скачать ZIP'}
            className="icon-button selection-dock-action"
            disabled={archivePending || pending}
            onClick={() => void downloadArchive()}
            type="button"
          >
            <Icon name="download" />
            <span
              aria-hidden="true"
              className="selection-dock-label"
            >
              {archivePending
                ? 'Подготавливаем ZIP…'
                : 'Скачать ZIP'}
            </span>
          </button>
        ) : null}

        <button
          aria-label="В корзину"
          className="icon-button selection-dock-action selection-dock-trash"
          disabled={!canOpenBulk}
          onClick={(event) => {
            event.currentTarget.focus()
            openBulk()
          }}
          type="button"
        >
          <Icon name="trash" />
          <span
            className="selection-dock-label"
            aria-hidden="true"
          >
            В корзину
          </span>
        </button>

        <span
          aria-hidden="true"
          className="selection-dock-divider"
        />

        <button
          aria-label="Снять выделение"
          className="icon-button selection-dock-action selection-dock-clear"
          onClick={() => {
            anchor.current = undefined
            setSelection(new Set())
          }}
          type="button"
        >
          <Icon name="close" />
          <span
            className="selection-dock-label"
            aria-hidden="true"
          >
            Снять выделение
          </span>
        </button>
      </div></WorkspaceDockItem>{archiveError ? <p className="inline-alert" role="alert">{archiveError}</p> : null}</> : null}
      {bulk ? (
        <SmallDialog
          title="Переместить выбранное в корзину?"
          onClose={() => { if (!pending) setBulk(null) }}
          restoreFallback={() =>
            directoryRef.current?.querySelector<HTMLElement>('.file-name') ??
            directoryRef.current?.querySelector<HTMLElement>('.directory-filter-input') ??
            null
          }
        >
          {bulk.hidden.length ? (
            <label className="field">
              <span><input
                checked={bulk.includeHidden}
                disabled={pending}
                onChange={(event) => setBulk({ ...bulk, includeHidden: event.target.checked })}
                type="checkbox"
              /> Включить скрытые фильтром объекты ({bulk.hidden.length})</span>
            </label>
          ) : null}
          <p>Объектов: {bulkTargets.length}. Их можно будет восстановить.</p>
          {bulkTargets.length ? <ul>{bulkTargets.map((item) => <li key={fileTargetKey(item)}>{item.name}</li>)}</ul> : null}
          <div className="dialog-actions">
            <button className="button button--ghost" disabled={pending} onClick={() => setBulk(null)} type="button">Отмена</button>
            <button className="button button--danger" disabled={pending || !bulkTargets.length} onClick={() => void trashSelection()} type="button">{pending ? 'Выполняется…' : 'Переместить выбранное'}</button>
          </div>
        </SmallDialog>
      ) : null}
      {shortcutsOpen ? <SmallDialog title="Горячие клавиши" onClose={() => setShortcutsOpen(false)}><ul className="shortcuts-list">{DIRECTORY_SHORTCUTS.map((hint) => <li key={hint.keys}><kbd>{hint.keys}</kbd><span>{hint.description}</span></li>)}</ul></SmallDialog> : null}
      <div className="workspace-section-body">
      {trulyEmpty ? <WorkspaceEmptyState icon="folder" title="В этой папке пока пусто" description="Перетащите файлы сюда или воспользуйтесь кнопкой «Добавить»."/> : empty ? (
        <WorkspaceEmptyState icon="search" title="По фильтру ничего не найдено" description={`В этой папке нет имён, содержащих «${filter.trim()}».`} status action={<button className="text-link" onClick={() => setFilter('')} type="button">Сбросить фильтр</button>}/>
      ) : (
        <table
          className={view === 'grid' ? 'directory-list directory-grid' : 'directory-list'}
          data-view-motion={viewMotion ?? undefined}
          onKeyDown={onTableKeyDown}
          onPointerDownCapture={() => setViewMotion(null)}
          onFocusCapture={() => setViewMotion(null)}
        >
          <caption className="sr-only">Файлы и папки в текущем расположении</caption>
          <thead className="directory-header"><tr>
            <SortableTh column="name" label="Название" onSort={changeSort} sort={sort} />
            <SortableTh column="type" label="Тип" onSort={changeSort} sort={sort} />
            <SortableTh column="size" label="Размер" onSort={changeSort} sort={sort} />
            <SortableTh column="updatedAt" label="Изменено" onSort={changeSort} sort={sort} />
            <th scope="col"><span className="sr-only">Действия</span></th>
          </tr></thead>
          <tbody>
            {folders.map((folder) => <tr data-object-key={`folder:${folder.id}`} className={`directory-row${selection.has(`folder:${folder.id}`) ? ' is-selected' : ''}${highlightedKey === `folder:${folder.id}` ? ' is-located' : ''}${itemsDrop.dropKey === `folder:${folder.id}` ? ' is-drop-target' : ''}`} key={`folder-${folder.id}`} draggable onDragStart={(event) => rowDragStart(event, `folder:${folder.id}`)} onDragEnd={rowDragEnd} {...itemsDrop.targetHandlers(`folder:${folder.id}`, folder.id)} onContextMenu={(event) => contextMenu(event, `folder:${folder.id}`, folder.name)} onClick={(event) => { if (!(event.target as HTMLElement).closest('.file-actions, input, label')) select(`folder:${folder.id}`, event) }}>
              <td className="file-name-cell"><label className="selection-hit"><input aria-label={`Выбрать ${folder.name}`} type="checkbox" checked={selection.has(`folder:${folder.id}`)} onChange={() => {}} onClick={(event) => select(`folder:${folder.id}`, event, true)} /></label><span className="file-icon file-icon-folder"><Icon name="folder" /></span><ObjectName name={folder.name} onOpen={() => onOpenFolder(folder)} /></td>
              <td className="file-meta"><span className="mobile-label">Тип: </span>Папка</td><td className="file-meta file-meta-empty" /><td className="file-meta"><span className="mobile-label">Изменено: </span>{formatDate(folder.updatedAt)}</td>
              <td className="file-actions"><OpenObjectButton icon="chevron" label={`Открыть папку ${folder.name}`} onOpen={() => onOpenFolder(folder)} /><ActionMenu objectName={folder.name} label={`Действия: ${folder.name}`} disabled={pending} items={[
                { label: 'Открыть', icon: 'folder', onSelect: () => onOpenFolder(folder) },
        ...favoriteItems(folder.shareFileId),
                { label: 'Поделиться', icon: 'link', onSelect: () => setShareTarget({ fileId: folder.shareFileId, folderId: folder.id, name: folder.name, isFolder: true }) },
                { label: 'Переименовать', icon: 'edit', onSelect: () => openAction({ kind: 'folder', item: folder, action: 'rename' }) },
                { label: 'Переместить', icon: 'move', onSelect: () => openAction({ kind: 'folder', item: folder, action: 'move' }) },
                { label: 'В корзину', icon: 'trash', danger: true, onSelect: () => openAction({ kind: 'folder', item: folder, action: 'trash' }) },
              ]} /></td>
            </tr>)}
            {files.map((file) => <FileRow highlighted={highlightedKey === `file:${file.id}`} selected={selection.has(`file:${file.id}`)} onSelect={(event, toggle) => select(`file:${file.id}`, event, toggle)} onContextMenu={(event) => contextMenu(event, `file:${file.id}`, file.name)} onDragStart={(event) => rowDragStart(event, `file:${file.id}`)} onDragEnd={rowDragEnd} disabled={pending} file={file} key={`file-${file.id}`} onAction={(operation) => openAction({ kind: 'file', item: file, action: operation })} onDownloadStarted={() => toast.dismissKey('file-download')} onDownloadHandedOff={() => toast.notify({ kind: 'success', successMark: 'none', key: 'file-download', message: 'Скачивание передано браузеру. Состояние смотрите в его загрузках.' })} onPreview={() => setPreviewFile(file)} onVersions={() => setVersionDialog(file.id)} onShare={() => setShareTarget({
      fileId: file.id,
      name: file.name,
      isFolder: false,
      mimeType: file.mimeType,
      updatedAt: file.updatedAt,
    })} />)}
          </tbody>
        </table>
      )}
      </div>
      {!action && !bulk && pending ? <p className="muted" role="status">Операция продолжается…</p> : null}
      {!action && error ? <p className="inline-alert" role="alert">{error}</p> : null}
      {versionDialog!==null?<SmallDialog title="Версии файла" onClose={()=>setVersionDialog(null)}><FileVersionPanel fileId={versionDialog} currentUpdatedAt={contents.files.find(file=>file.id===versionDialog)?.updatedAt} queue={queue} destinationPath={destinationPath} onChanged={()=>onChanged()} onClose={()=>setVersionDialog(null)} /></SmallDialog>:null}
      {shareTarget ? <ShareDialog onClose={() => setShareTarget(null)} target={shareTarget} /> : null}
      {previewFile ? <PreviewModal
        file={previewFile}
        siblings={files.filter(canPreviewOwnedFile)}
        latestFiles={contents.files}
        onClose={() => setPreviewFile(null)}
      /> : null}
      {menuState ? (
        <ContextMenu
          items={contextMenuItems(menuState.key)}
          objectName={menuState.name}
          label="Действия с объектом"
          onClose={closeContextMenu}
          x={menuState.x}
          y={menuState.y}
        />
      ) : null}
      {action ? <OperationDialog key={`${action.kind}-${action.item.id}-${action.action}`} action={action} busy={pending} currentPath={currentPath} error={error} onClose={() => { setAction(null); setError(null) }} onSubmit={mutate} /> : null}
    </div>
  )
}

function FileRow({ highlighted, disabled, file, onAction, onDownloadStarted, onDownloadHandedOff, onPreview, onVersions, onShare, selected, onSelect, onContextMenu, onDragStart, onDragEnd }: { highlighted: boolean; selected: boolean; onSelect(event: React.MouseEvent, toggle?: boolean): void; onContextMenu(event: React.MouseEvent<HTMLTableRowElement>): void; onDragStart(event: React.DragEvent<HTMLTableRowElement>): void; onDragEnd(event: React.DragEvent<HTMLTableRowElement>): void; disabled: boolean; file: FileItem; onAction(action: ItemAction['action']): void; onDownloadStarted(): void; onDownloadHandedOff(): void; onPreview(): void; onVersions():void; onShare(): void }) {
  const [downloadState, setDownloadState] = useState<'idle' | 'downloading' | 'handed-off'>('idle')
  const [downloadError, setDownloadError] = useState<string | null>(null)
  const downloadPending = useRef(false)
  async function download() {
    if (downloadPending.current) return
    downloadPending.current = true
    onDownloadStarted()
    setDownloadState('downloading')
    setDownloadError(null)
    try { await downloadOriginalFile(file); setDownloadState('handed-off'); onDownloadHandedOff() }
    catch (error) { setDownloadError(downloadErrorMessage(error)); setDownloadState('idle') }
    finally { downloadPending.current = false }
  }
  const favorites = useFavorites()
  const previewable = canPreviewOwnedFile(file)
  return <tr data-object-key={`file:${file.id}`} className={`directory-row${selected ? ' is-selected' : ''}${highlighted ? ' is-located' : ''}`} draggable onDragStart={onDragStart} onDragEnd={onDragEnd} onContextMenu={onContextMenu} onClick={(event) => { if (!(event.target as HTMLElement).closest('.file-actions, input, label')) onSelect(event) }}>
    <td className="file-name-cell"><label className="selection-hit"><input aria-label={`Выбрать ${file.name}`} type="checkbox" checked={selected} onChange={() => {}} onClick={(event) => onSelect(event, true)} /></label>{supportsThumbnail(file.mimeType) ? <FileThumbnail key={`${file.id}:${file.updatedAt}`} fileId={file.id} name={file.name} mimeType={file.mimeType} /> : <FileFormatIcon name={file.name} mimeType={file.mimeType} />}<ObjectName name={file.name} onOpen={previewable ? onPreview : undefined} /></td>
    <td className="file-meta"><span className="mobile-label">Тип: </span>{fileTypeLabel(file.mimeType)}</td>
    <td className="file-meta"><span className="mobile-label">Размер: </span>{formatBytes(file.size)}</td>
    <td className="file-meta"><span className="mobile-label">Изменено: </span>{formatDate(file.updatedAt)}</td>
    <td className="file-actions">{previewable ? <OpenObjectButton icon="preview" label={`Просмотреть ${file.name}`} onOpen={onPreview} /> : null}<ActionMenu objectName={file.name} label={`Действия: ${file.name}`} disabled={disabled} items={[
      ...(previewable ? [{ label: 'Просмотр', icon: 'file' as const, onSelect: onPreview }] : []),
      ...(favorites ? [favorites.action(ownFavoriteKey(file.id))] : []),
      { label: downloadState === 'downloading' ? 'Подготавливаем…' : 'Скачать', icon: 'download', disabled: downloadState === 'downloading', onSelect: () => void download() },
      { label: 'Версии файла', icon: 'undo', onSelect: onVersions },
      { label: 'Поделиться', icon: 'link', onSelect: onShare },
      { label: 'Переименовать', icon: 'edit', onSelect: () => onAction('rename') },
      { label: 'Переместить', icon: 'move', onSelect: () => onAction('move') },
      { label: 'Копировать', icon: 'copy', onSelect: () => onAction('copy') },
      { label: 'В корзину', icon: 'trash', danger: true, onSelect: () => onAction('trash') },
    ]} />
    {downloadError ? <p className="inline-alert" role="alert">{downloadError}</p> : null}</td>
  </tr>
}

function SmallDialog({ title, children, onClose, restoreFallback }: {
  title: string
  children: ReactNode
  onClose(): void
  restoreFallback?: () => HTMLElement | null
}) {
  const ref = useDialogFocus(onClose, undefined, true, restoreFallback)
  return (
    <div className="dialog-overlay liquid-operation-overlay">
      <div
        aria-labelledby="file-operation-title"
        aria-modal="true"
        className="dialog-surface liquid-operation-dialog"
        ref={ref}
        role="dialog"
        tabIndex={-1}
      >
        <div className="dialog-header">
          <h3 id="file-operation-title">{title}</h3>
          <LiquidCloseButton
            aria-label="Закрыть"
            onClick={onClose}
          />
        </div>
        {children}
      </div>
    </div>
  )
}

function OperationDialog({ action, busy, currentPath, error, onClose, onSubmit }: { action: ItemAction; busy: boolean; currentPath: Crumb[]; error: string | null; onClose(): void; onSubmit(name: string, destination: string): Promise<void> }) {
  const [name, setName] = useState(action.item.name)
  const [path, setPath] = useState<Crumb[]>(action.action === 'copy' ? currentPath : [])
  const destination = path[path.length - 1]?.id ?? null
  const [validation, setValidation] = useState<string | null>(null)
  const titles = { rename: 'Переименовать', move: 'Переместить', copy: 'Копировать', trash: 'Переместить в корзину' }
  const selecting = action.action === 'move' || action.action === 'copy'
  return <SmallDialog title={titles[action.action]} onClose={onClose}><form onSubmit={(event) => { event.preventDefault(); if (busy) return; if (action.action === 'rename' && (!name.trim() || name.trim().length > 255)) { setValidation('Введите название от 1 до 255 символов.'); return } setValidation(null); void onSubmit(name.trim(), String(destination ?? '')) }}>
    <p className="muted dialog-item-name">{action.item.name}</p>
    {action.action === 'rename' ? <label className="field">Новое название<input className="input" disabled={busy} maxLength={255} onChange={(event) => { setName(event.target.value); setValidation(null) }} value={name} /></label> : null}
    {selecting ? <div className="field">
      <span className="field-label" id="destination-tree-label">Папка назначения</span>
      <p className="muted" role="status">Выбрано: {['Мои файлы', ...path.map((folder) => folder.name)].join(' / ')}</p>
      <div aria-labelledby="destination-tree-label" className="folder-tree" role="group">
        <button aria-pressed={destination === null} className={`folder-tree-option folder-tree-root${destination === null ? ' is-selected' : ''}`}
          disabled={busy} onClick={() => setPath([])} type="button">Мои файлы</button>
        <DestinationBranch path={[]} selected={destination} excluded={action.kind === 'folder' ? action.item.id : undefined} busy={busy} onSelect={setPath} />
      </div>
    </div> : null}
    {action.action === 'trash' ? <p>{action.kind === 'folder' ? 'Папка и её содержимое попадут в корзину.' : 'Файл попадёт в корзину.'} Вы сможете восстановить их позже.</p> : null}
    {validation || error ? <p className="inline-alert" role="alert">{validation || error}</p> : null}
    <div className="dialog-actions"><button className="button button--ghost" onClick={onClose} type="button">{busy ? 'Закрыть' : 'Отмена'}</button><button className={action.action === 'trash' ? 'button button--danger' : 'button button--primary'} disabled={busy} type="submit">{busy ? 'Выполняется…' : titles[action.action]}</button></div>
  </form></SmallDialog>
}

function CreateFolderControl({ enabled, parentId, onCreated, open, setOpen, onBusyChange }: { onBusyChange(value: boolean): void; enabled: boolean; parentId?: number; onCreated(): void; open: boolean; setOpen(value: boolean): void }) {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const busyRef = useRef(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  async function submit(event: React.FormEvent) {
    event.preventDefault()
    const trimmed = name.trim()
    if (busyRef.current || !enabled) return
    if (!trimmed || trimmed.length > 255) { setError('Введите название от 1 до 255 символов.'); return }
    busyRef.current = true
    onBusyChange(true)
    setBusy(true)
    setError(null)
    try { await createFolder(trimmed, parentId); if (mounted.current) { setName(''); setOpen(false); onCreated() } }
    catch (caught) { if (mounted.current) setError(safeOperationError(caught, 'Не удалось создать папку.')) }
    finally { busyRef.current = false; onBusyChange(false); if (mounted.current) setBusy(false) }
  }
  function close() { setOpen(false); setError(null) }
  return <>{open ? <SmallDialog onClose={close} title="Новая папка"><form onSubmit={(event) => void submit(event)}><label className="field" htmlFor="new-folder-name">Название папки</label><input className="input" disabled={busy} id="new-folder-name" maxLength={255} onChange={(event) => setName(event.target.value)} placeholder="Например, Документы" value={name} />{error ? <p className="inline-alert" role="alert">{error}</p> : null}<div className="dialog-actions"><button className="button button--ghost" onClick={close} type="button">{busy ? 'Закрыть' : 'Отмена'}</button><button className="button button--primary" disabled={busy || !name.trim()} type="submit">{busy ? 'Создание…' : 'Создать папку'}</button></div></form></SmallDialog> : null}{!open && busy ? <p className="muted" role="status">Создание папки продолжается…</p> : null}{!open && error ? <p className="inline-alert" role="alert">{error}</p> : null}</>
}

const UploadQueueContext = createContext<UploadQueue | null>(null)

export function UploadQueueProvider({ ownerId, children, centerMode = false }: { ownerId: number; children: ReactNode; centerMode?: boolean }) {
  const [queue] = useState(() => new UploadQueue(ownerId))
  const motionHistory = useRef<string | null>(null)
  const [discoveryError, setDiscoveryError] = useState(false)
  useEffect(() => {
    void queue.discover().catch(() => setDiscoveryError(true))
    const online = () => queue.reconnect()
    window.addEventListener('online', online)
    return () => { window.removeEventListener('online', online); queue.dispose() }
  }, [queue])
  return <DirectoryMotionContext.Provider value={motionHistory}>
    <UploadQueueContext.Provider value={queue}><NfsCaptureDiscoveryProvider key={ownerId} ownerId={String(ownerId)}>{discoveryError ? <p className="inline-alert" role="alert">Не удалось проверить незавершённые загрузки. <button className="text-link" onClick={() => { void queue.discover().then(() => setDiscoveryError(false)).catch(() => setDiscoveryError(true)) }} type="button">Проверить снова</button></p> : null}{children}{!centerMode && <WorkspaceDockItem><UploadManager queue={queue} /></WorkspaceDockItem>}</NfsCaptureDiscoveryProvider></UploadQueueContext.Provider>
    </DirectoryMotionContext.Provider>
}

type TransferTab = 'active' | 'attention' | 'finished'
function transferTab(item: UploadQueueItem): TransferTab {
  if (['completed', 'cancelled'].includes(item.state)) return 'finished'
  if (item.state === 'error' || item.state === 'unavailable' || item.state === 'paused' || item.needsFile || item.cancellationPending) return 'attention'
  return 'active'
}

// A live capture can also appear in its durable NAS list. Count it once,
// while keeping ordinary external replacements/uploads as separate activity.
function useExternalTransferOverview() {
  const discovery = useNfsCaptureDiscovery()
  const external = useSyncExternalStore(externalTransfers.subscribe, externalTransfers.getSnapshot)
  const nasKeys = new Set(discovery.rows?.flatMap(row => row.receipts?.map(receipt => row.target + ':' + receipt.operationId) ?? []) ?? [])
  const live = new Map<string, string>()
  const unmatched = external.filter(operation => {
    if (!operation.captureKey) return true
    if (live.has(operation.captureKey)) return false
    live.set(operation.captureKey, operation.label)
    return !nasKeys.has(operation.captureKey)
  })
  const unknown = discovery.targets.length > 0 && (discovery.checking || discovery.targets.some(target =>
    !discovery.rows?.some(row => row.target === target && row.receipts !== null)))
  return { discovery, unmatched, live, nasCount: nasKeys.size, unknown }
}

export function TransferLauncher({ onOpen, expanded = false }: { onOpen(): void; expanded?: boolean }) {
  const queue = useContext(UploadQueueContext)
  if (!queue) throw new Error('Transfer launcher requires an upload queue')
  const items = useSyncExternalStore(queue.subscribe, queue.getSnapshot)
  const { discovery, unmatched, nasCount, unknown } = useExternalTransferOverview()
  const pending = items.filter(item => transferTab(item) !== 'finished').length + unmatched.length + nasCount
  return <button className="button button--ghost liquid-topbar-button liquid-topbar-transfers" type="button" aria-label="Передачи" aria-haspopup="dialog" aria-expanded={expanded} aria-description={pending > 0 ? `Незавершённых передач: ${pending}` : unknown ? "Состояние NAS не подтверждено" : undefined} onClick={event => { if (!expanded) discovery.refresh(); onOpen(); event.currentTarget.focus() }}>
    <span className="transfer-launcher-icon" aria-hidden="true"><Icon name="sort" />{pending > 0 && <span className="transfer-badge">{Math.min(pending, 99)}{pending > 99 ? '+' : ''}</span>}</span>
    <span className="liquid-topbar-label" aria-hidden="true">Передачи</span>
  </button>
}

export function TransferCenter({ onClose, ownerId, open = true }: { onClose(): void; ownerId?: number; open?: boolean }) {
  const queue = useContext(UploadQueueContext)
  if (!queue) throw new Error('Transfer center requires an upload queue')
  const items = useSyncExternalStore(queue.subscribe, queue.getSnapshot)
  const { unmatched: external, live, nasCount, unknown } = useExternalTransferOverview()
  const speed = useQueueUploadSpeed(items)
  const destinations = useUploadDestinations(items)
  const recovery = useSyncExternalStore(queue.subscribe, queue.getTreeRecovery, queue.getTreeRecovery)
  const durability = useSyncExternalStore(queue.subscribe, queue.getTreeDurability, queue.getTreeDurability)
  const activeRecovery = recovery?.isCurrent() ? recovery : null
  const active = items.filter(item => transferTab(item) === 'active')
  const attention = items.filter(item => transferTab(item) === 'attention')
  const rows = (group: UploadQueueItem[]) => <ul className="upload-queue">{group.map(item => <UploadRow center key={item.id} item={item} queue={queue} destination={item.destinationPath ?? (item.parentId === undefined ? 'Мои файлы' : destinations.get(item.parentId) ?? `Папка №${item.parentId}`)} />)}</ul>
  return <CollectionDialog kind="transfers" open={open} onClose={onClose}>
    <div className="transfer-center">
      {(active.length > 0 || attention.length > 0 || external.length > 0 || nasCount > 0) && <div className="transfer-center-summary"><div><strong>Личные загрузки в работе: {active.length}</strong></div>
        {attention.length > 0 && <div><strong>Личные загрузки требуют действия: {attention.length}</strong></div>}
        {nasCount > 0 && <div><strong>Незавершённые загрузки NAS: {nasCount}</strong></div>}
        {external.length > 0 && <div><strong>Внешние операции в работе: {external.length}</strong></div>}
        {speed && <div><strong>{formatUploadSpeed(speed.bytesPerSecond)}</strong>{speed.etaSeconds != null && <small>До конца передачи {formatEta(speed.etaSeconds)}</small>}</div>}</div>}
      {(activeRecovery || durability) && <div className="inline-alert" role="status"><p>{activeRecovery?.message ?? durability}</p>{activeRecovery && <><p>Папка назначения: <strong>{activeRecovery.destination}</strong></p><button className="button button--ghost" type="button" onClick={() => { queue.offerTreeRecovery(null); void activeRecovery.run().catch((error: unknown) => {if (!queue.getTreeRecovery()) queue.warnTreeDurability(error instanceof Error ? error.message : 'Не удалось продолжить папку.')}) }}>{activeRecovery.label}</button></>}</div>}
      {!active.length && !attention.length && !external.length && !nasCount && !unknown && !activeRecovery && !durability && <div className="empty-state transfer-empty"><Icon name="sort"/><h3>Нет текущих передач</h3><p className="muted">Новые загрузки появятся здесь.</p></div>}
      {active.length > 0 && <section className="transfer-group" aria-label="В работе"><h3>В работе <span>{active.length}</span></h3>{rows(active)}</section>}
      {attention.length > 0 && <section className="transfer-group transfer-attention" aria-label="Требуют действия"><h3>Требуют действия <span>{attention.length}</span></h3>{rows(attention)}
      {attention.some(item => item.state === 'error' && item.canRetry && !item.cancellationPending) && <button className="button button--ghost" type="button" onClick={() => queue.retryFailed()}>Повторить временные сбои</button>}</section>}
      {external.length > 0 && <section className="transfer-downloads" aria-label="Внешние операции"><h3>Внешние операции</h3><ul>{external.map((operation, index) => <li className="transfer-external-row" key={index}><Icon name="server"/><strong>{operation.label}</strong><span>В работе</span></li>)}</ul></section>}
      {ownerId && <NfsCaptureCenter key={ownerId} ownerId={String(ownerId)} live={live} />}
    </div>
  </CollectionDialog>
}

function UploadControl({ enabled, parentId, onUploaded, queue, destinationPath, makeResolver }: { destinationPath: string; enabled: boolean; parentId?: number; onUploaded(): void; queue: UploadQueue; makeResolver(): NewOwnerUploadResolver }) {
  const items = useSyncExternalStore(queue.subscribe, queue.getSnapshot)
  const treeScopeIsCurrent = useTreeRecoveryScope(queue, parentId)
  const [createOpen, setCreateOpen] = useState(false)
  const [createBusy, setCreateBusy] = useState(false)
  useEffect(() => setCreateOpen(false), [parentId])
  const [collecting, setCollecting] = useState(false)
  const [treeError, setTreeError] = useState<string | null>(null)
  const busy = useRef(false)
  const alive = useRef(true)
  const inputRef = useRef<HTMLInputElement>(null)
  const folderRef = useRef<HTMLInputElement>(null)
  const knownCompleted = useRef(new Set<string>())
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  useEffect(() => {
    let changed = false
    for (const item of items) if (item.state === 'completed' && !knownCompleted.current.has(item.id)) { knownCompleted.current.add(item.id); changed = true }
    if (changed) onUploaded()
  }, [items, onUploaded])
  async function add(entries: Parameters<typeof enqueueTree>[0], target = parentId) {
    if (busy.current || !enabled) return
    busy.current = true; setCollecting(true); setTreeError(null)
    try { await enqueueTree(entries, queue, target, () => alive.current, onUploaded, destinationPath, { scopeIsCurrent: treeScopeIsCurrent, resolveNewFile: makeResolver() }) }
    catch (cause) { if (alive.current) setTreeError(localFileReadError(cause) ?? (cause instanceof Error && !(cause instanceof ApiError) ? cause.message : 'Не удалось добавить папку. Уже добавленные объекты сохранены. Проверьте результат перед повтором.')) }
    finally { busy.current = false; if (alive.current) setCollecting(false) }
  }
  async function chooseFolder() {
    const target = parentId
    try {
      const entries = await pickDirectory()
      if (!alive.current) return
      if (entries) await add(entries, target)
      else folderRef.current?.click()
    } catch (cause) {
      if ((cause as { name?: string }).name !== 'AbortError') setTreeError('Не удалось прочитать папку. Повторите выбор или перетащите её в окно.')
    }
  }
  return <section aria-label="Добавление и загрузки" className="upload-control">
    <ActionMenu label="Добавить" triggerLabel="Добавить" disabled={!enabled || collecting} items={[
      { label: 'Загрузить файлы', icon: 'upload', onSelect: () => inputRef.current?.click() },
      { label: 'Загрузить папку', icon: 'folder', onSelect: () => void chooseFolder() },
      { label: 'Новая папка', icon: 'plus', disabled: createBusy, onSelect: () => setCreateOpen(true) },
    ]} />
    <input ref={inputRef} aria-label="Выбрать файл для загрузки" className="sr-only upload-input" disabled={!enabled || collecting} multiple type="file"
      onChange={(event) => { try { void add(inputEntries(event.target.files ?? [])) } catch (cause) { setTreeError(localFileReadError(cause) ?? (cause instanceof Error ? cause.message : 'Не удалось прочитать файлы.')) } event.target.value = '' }} />
    <input ref={folderRef} aria-label="Выбрать папку для загрузки" className="sr-only upload-input" disabled={!enabled || collecting} multiple type="file" {...{ webkitdirectory: '', directory: '' }}
      onChange={(event) => { try { void add(inputEntries(event.target.files ?? [])) } catch (cause) { setTreeError(localFileReadError(cause) ?? (cause instanceof Error ? cause.message : 'Не удалось прочитать папку.')) } event.target.value = '' }} />
    <CreateFolderControl key={`create-${parentId}`} enabled={enabled} parentId={parentId} onCreated={onUploaded} open={createOpen} setOpen={setCreateOpen} onBusyChange={setCreateBusy} />
    {collecting ? <p role="status">Добавляем папки и файлы…</p> : null}
    {treeError ? <p className="inline-alert" role="alert">{treeError}</p> : null}

  </section>
}

function UploadManager({ queue }: { queue: UploadQueue }) {
  const items = useSyncExternalStore(queue.subscribe, queue.getSnapshot)
  const [collapsed, setCollapsed] = useState(false)
  const speed = useQueueUploadSpeed(items)
  const uploading = items.filter(item => item.state === 'uploading')
  const count = (...states: string[]) => items.filter(item => states.includes(item.state)).length
  const saving = count('completing')
  const waiting = count('waiting-hdd')
  const completed = count('completed')
  const cancelled = count('cancelled')
  const problems = items.filter(item => item.state === 'unavailable' || (!item.canFinishWithoutSource && (item.state === 'error' || item.needsFile))).length
  const needSaving = items.filter(item => item.canFinishWithoutSource && ['needs-file','paused','error'].includes(item.state)).length
  const maintenance = items.filter(item => item.maintenanceWaiting).length
  const paused = items.filter(item => item.state === 'paused' && !item.maintenanceWaiting && !item.canFinishWithoutSource && !item.needsFile).length
  const preparing = count('preparing','hashing')
  const pending = count('selected','queued')
  const retrying = count('retrying')
  const stopping = count('pausing','cancelling')
  const retryable = items.filter(item => item.state === 'error' && item.canRetry && !item.cancellationPending).length
  const phases = [
    items.length - cancelled > 0 ? `Готово: ${completed} из ${items.length - cancelled}` : null,
    uploading.length ? `Загружается: ${uploading.length}` : null,
    saving ? `Сохраняется: ${saving}` : null,
    waiting ? `Ждут записи: ${waiting}` : null,
    needSaving ? `Завершить сохранение: ${needSaving}` : null,
    preparing ? `Подготовка: ${preparing}` : null,
    pending ? `В очереди: ${pending}` : null,
    retrying ? `Повтор: ${retrying}` : null,
    maintenance ? `Ждут окончания обслуживания: ${maintenance}` : null,
    paused ? `На паузе: ${paused}` : null,
    stopping ? `Приостановка/отмена: ${stopping}` : null,
    cancelled ? `Отменено: ${cancelled}` : null,
    problems ? `Требуют внимания: ${problems}` : null,
  ].filter(Boolean).join(' · ')
  // The numerator includes current network progress, the durable counter is shown separately.
  const totals = uploadTotals(items)
  const percent = totals.percent
  const destinations = useUploadDestinations(items)
  const treeRecovery = useSyncExternalStore(queue.subscribe, queue.getTreeRecovery, queue.getTreeRecovery)
  const treeDurability = useSyncExternalStore(queue.subscribe, queue.getTreeDurability, queue.getTreeDurability)
  const activeTreeRecovery = treeRecovery?.isCurrent() ? treeRecovery : null
  const treeNotice = activeTreeRecovery || treeDurability ? <div className="inline-alert" role="status">
    <p>{activeTreeRecovery?.message ?? treeDurability}</p>
    {activeTreeRecovery ? <p>Папка назначения: <strong>{activeTreeRecovery.destination}</strong></p> : null}
    {activeTreeRecovery ? <button className="button button--ghost" onClick={() => {
      queue.offerTreeRecovery(null)
      void activeTreeRecovery.run().catch((error: unknown) => {
        if (!queue.getTreeRecovery()) queue.warnTreeDurability(error instanceof Error ? error.message : 'Не удалось продолжить папку.')
      })
    }} type="button">{activeTreeRecovery.label}</button> : null}
  </div> : null
  if (!items.length && !treeNotice) return null
  const allCompleted = items.length > 0 && completed === items.length && !treeNotice
  const transferPhase = allCompleted ? 'completed' : uploading.some(item => !item.maintenanceWaiting) ? 'uploading' : saving ? 'saving' : 'idle'
  return <section
    className="upload-manager liquid-upload-dock"
    aria-label="Загрузки"
    data-collapsed={collapsed ? 'true' : 'false'}
    data-completed={allCompleted ? 'true' : 'false'}
    data-transfer-phase={transferPhase}
  >
    <button
      className="button button--ghost upload-summary"
      aria-expanded={!collapsed}
      aria-controls="upload-list"
      aria-label="Пульт загрузок"
      aria-describedby="upload-dock-phases upload-dock-metrics"
      onClick={(event) => {
        if (!collapsed) event.currentTarget.focus()
        setCollapsed(value => !value)
      }}
      type="button"
    >
      <span className="upload-dock-mark" aria-hidden="true"><Icon name={allCompleted ? 'check' : 'upload'} /></span>
      <span className="upload-dock-heading">
        <strong>Пульт загрузок</strong>
        <span className="upload-dock-subtitle" id="upload-dock-phases">{phases || "Нужно продолжить папку"}</span>
        <span className="upload-dock-metrics" id="upload-dock-metrics">
          {percent === null ? null : <span className="upload-dock-total"><span>Передано {formatBytes(totals.sent)} из {formatBytes(totals.size)}</span><strong>{percent}%</strong></span>}
          {totals.sent > totals.received ? <span className="upload-dock-rate">Подтверждено сервером: {formatBytes(totals.received)}</span> : null}
          {speed ? <span className="upload-dock-rate">{formatUploadSpeed(speed.bytesPerSecond)}{speed.etaSeconds != null ? ` · До конца передачи ${formatEta(speed.etaSeconds)}` : ''}</span> : null}
        </span>
        {percent !== null && <span className="upload-dock-track" aria-hidden="true">
          <span style={{ width: `${percent}%` }} />
        </span>}
      </span>
      <span className="upload-dock-chevron" aria-hidden="true"><Icon name="chevron" /></span>
    </button>
    <span className="sr-only" role="status">{phases}</span>
    <div className="upload-dock-body" aria-hidden={collapsed || undefined} {...(collapsed ? { inert: '' } : {})}>
      <div className="upload-dock-reveal">
        <div id="upload-list">
          {treeNotice}
          {items.some(item => item.needsFile && !item.canFinishWithoutSource && !item.cancellationPending) ? <p className="upload-resume-hint muted">Выберите исходный файл или папку для докачки. Принятые части не отправятся повторно.</p> : null}
          <ul className="upload-queue">{items.map((item) => <UploadRow key={item.id} item={item} queue={queue} destination={item.destinationPath ?? (item.parentId === undefined ? 'Мои файлы' : destinations.get(item.parentId) ?? `Папка №${item.parentId}`)} />)}</ul>
          {retryable > 0 ? <button type="button" className="button button--ghost upload-clear" onClick={() => queue.retryFailed()}>Повторить временные сбои ({retryable})</button> : null}
          {completed + cancelled > 0 ? (
            <button type="button" className="button button--ghost upload-clear" onClick={() => queue.dismissCompleted()}>Очистить завершённые</button>
          ) : null}
        </div>
      </div>
    </div>
  </section>
}

function useUploadDestinations(items: readonly UploadQueueItem[]) {
  // Local jobs carry their captured path. Restored sessions only carry an ID.
  const folderIds = [...new Set(items.flatMap((item) => item.parentId !== undefined && !item.destinationPath ? [item.parentId] : []))].sort((a, b) => a - b).join(',')
  const names = useRef(new Map<number, string>())
  const [paths, setPaths] = useState<Map<number, string>>(() => new Map())
  useEffect(() => {
    const controller = new AbortController()
    async function resolve() {
      for (const id of folderIds.split(',').filter(Boolean).map(Number)) {
        if (controller.signal.aborted || names.current.size >= 32) return
        if (names.current.has(id)) continue
        let label = `Папка №${id}`
        try {
          const folder = await getFolder(id, controller.signal)
          if (folder.id === id && folder.name) label = `${folder.name} · №${id}`
        } catch { /* Missing or inaccessible destinations retain their number. */ }
        if (controller.signal.aborted) return
        names.current.set(id, label)
        setPaths(new Map(names.current))
      }
    }
    void resolve()
    return () => controller.abort()
  }, [folderIds])
  return paths
}

function UploadRow({ item, queue, destination, center = false }: { item: UploadQueueItem; queue: UploadQueue; destination: string; center?: boolean }) {
  const canPause = item.maintenanceWaiting || ['queued', 'preparing', 'hashing', 'uploading', 'retrying', 'waiting-hdd'].includes(item.state)
  const canResume = ['paused', 'error'].includes(item.state) && !item.maintenanceWaiting && !item.needsFile && !item.cancellationPending && !item.canFinishWithoutSource
  const canCancel = !['completed', 'cancelled', 'cancelling', 'completing', 'unavailable'].includes(item.state)
  const [reselectionError, setReselectionError] = useState<string | null>(null)
  const speedReading = useFileUploadSpeed(item)
  const sentBytes = liveUploadBytes(item)

  const completed = item.state === 'completed'
  const stateLabel = item.maintenanceWaiting ? 'Ждём окончания обслуживания' : item.state === 'uploading' ? 'Загружается'
    : item.state === 'completing' ? 'Сохраняется'
    : item.state === 'retrying' && item.retryReason === 'network' ? 'Ждём сеть'
    : item.state === 'retrying' && item.retryReason === 'server' ? 'Ждём сервер'
    : completed ? 'Готово' : item.canFinishWithoutSource && ['needs-file', 'paused', 'error'].includes(item.state) ? 'Все части переданы' : uploadStateLabels[item.state]
  const checking = item.state === 'hashing' && !item.maintenanceWaiting
  const percent = checking ? item.hashPercent ?? 0 : completed ? 100 : item.percent
  const allAccepted = Number.isSafeInteger(item.size) && item.size > 0 && Boolean(item.uploadId) && item.committedBytes === item.size && !completed && !['unavailable', 'cancelled'].includes(item.state) && !item.cancellationPending
  const visibleError = item.error ?? (item.needsFile ? reselectionError : null)
  const showMeter = item.state !== 'unavailable' && item.state !== 'cancelled' && item.size > 0
  const percentText = checking ? `${percent}% проверено` : `${percent}% передано`
  return <li
      className="upload-queue-item"
      aria-label={`Загрузка: ${item.name}`}
      aria-describedby={`upload-destination-${item.id}`}
      data-upload-state={item.state}
      data-needs-file={item.needsFile ? 'true' : undefined}
      data-transferring={item.state === 'uploading' && !item.maintenanceWaiting ? 'true' : undefined}
      data-all-accepted={allAccepted ? 'true' : undefined}
    >
    <div className="upload-queue-title">
      <span
        aria-hidden="true"
        className="upload-file-mark"
      >
        <Icon name={completed ? 'check' : item.state === 'error' || item.state === 'unavailable' ? 'warning' : item.state === 'uploading' && !item.maintenanceWaiting ? 'upload' : 'file'} />
      </span>

      <div className="upload-file-copy">
        <strong title={item.name}>{item.name}</strong>
        <small className="muted" id={`upload-destination-${item.id}`} title={destination}>{item.replacement?'Замена · ':''}Куда: {destination}</small>
        <div className="upload-file-statusline">
          <span className="muted" role="status">
            {item.cancellationPending && item.state === 'error' ? 'Повторите отмену' : stateLabel}
          </span>
          {completed ? (
            <span className="upload-file-size">
              · {formatBytes(item.size)}
            </span>
          ) : null}
        </div>
      </div>

      {!completed && showMeter && !(center && allAccepted) ? (
        <span
          aria-hidden="true"
          className="upload-file-percent"
        >
          {percent}%
        </span>
      ) : null}
    </div>

    {center && allAccepted ? <><div className="transfer-stage">Передача: подтверждено {formatBytes(item.committedBytes)} из {formatBytes(item.size)}</div>{item.state === 'completing' && <progress aria-label={`Сохранение: ${item.name}`} className="upload-progress-bar" max={100} />}</> : showMeter ? <progress
      aria-label={`Прогресс: ${item.name}`}
      aria-valuetext={completed ? "Файл сохранён" : percentText}
      className="upload-progress-bar"
      max={100}
      value={percent}
    >
      {percent}%
    </progress> : null}

    {!completed ? (
      <div className="upload-details muted">
        {!(center && allAccepted) && <p>{checking
          ? `Проверено ${formatBytes(item.hashedBytes ?? 0)} из ${formatBytes(item.size)}`
          : ['unavailable', 'cancelled'].includes(item.state) ? `Размер файла: ${formatBytes(item.size)}` : `Передано ${formatBytes(sentBytes)} из ${formatBytes(item.size)}`}
          {speedReading && !allAccepted ? ` · ${formatUploadSpeed(speedReading.bytesPerSecond)}` : ''}
          {speedReading?.etaSeconds != null && !allAccepted ? ` · осталось ${formatEta(speedReading.etaSeconds)}` : ''}
        </p>}
        {!checking && sentBytes > item.committedBytes ? <p>Подтверждено сервером: {formatBytes(item.committedBytes)}</p> : null}
        {item.maintenanceWaiting ? <p>Продолжим автоматически, когда сервер откроет приём загрузок.</p> : null}
        {allAccepted ? <p className="upload-save-note">Сохранение ещё не подтверждено.</p> : null}
        {item.state === 'retrying' ? <p>Повторим автоматически.{item.committedBytes > 0 ? ' Принятые части сохраняются.' : ''}</p> : null}
      </div>
    ) : null}
    {visibleError ? <p className="inline-alert" role="alert">{visibleError}</p> : null}
    <div className="state-actions">
      {canPause ? <button aria-label={`Пауза: ${item.name}`} className="button button--ghost" onClick={() => queue.pause(item.id)} type="button">{item.maintenanceWaiting ? 'Остановить ожидание' : 'Пауза'}</button> : null}
      {canResume ? <button aria-label={`Продолжить: ${item.name}`} className="button button--primary" onClick={() => queue.resume(item.id)} type="button">{item.state === 'error' && !item.uploadId ? 'Повторить загрузку' : 'Продолжить'}</button> : null}
      {item.state === 'unavailable' ? <button className="button button--ghost" onClick={() => queue.forgetUnavailable(item.id)} type="button">Убрать из списка</button> : null}
      {item.canFinishWithoutSource && ['needs-file', 'paused', 'error'].includes(item.state) ? <button aria-label={`Завершить сохранение: ${item.name}`} className="button button--primary" onClick={() => queue.resume(item.id)} type="button">Завершить сохранение</button> : null}
      {item.needsFile && !item.cancellationPending && !item.canFinishWithoutSource ? <label className="button button--primary">Выбрать исходный файл<input aria-label={`Исходный файл: ${item.name}`} className="sr-only upload-input" type="file" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; if (!file) return; setReselectionError(null); void queue.reselect(item.id, file).catch((error: unknown) => setReselectionError(localFileReadError(error) ?? (error instanceof Error ? error.message : 'Не удалось проверить исходный файл.'))) }} /></label> : null}
      {canCancel ? <button aria-label={`Отменить загрузку: ${item.name}`} className="button button--ghost" onClick={() => queue.cancel(item.id)} type="button">Отменить загрузку</button> : null}
    </div>
  </li>
}

function downloadErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.kind === 'network') return 'Сервер недоступен. Не удалось начать скачивание.'
    if (error.kind === 'authentication') return 'Сессия истекла. Войдите снова.'
    if (error.status === 404) return 'Этот файл больше недоступен.'
  }
  return 'Не удалось скачать файл. Попробуйте ещё раз.'
}

function archiveDownloadErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.kind === 'network') return 'Сервер недоступен. Не удалось начать скачивание ZIP.'
    if (error.kind === 'authentication') return 'Сессия истекла. Войдите снова.'
    if (error.status === 403) return 'Нет доступа к одному из выбранных объектов.'
    if (error.status === 404) return 'Один из выбранных объектов больше недоступен. Обновите список.'
    if (error.status === 409) return 'Состав архива изменился. Обновите список и попробуйте снова.'
    if (error.status === 400 || error.status === 413 || error.status === 422) return 'Выбор превышает ограничения архива или содержит недоступные объекты. Уменьшите выбор и попробуйте снова.'
    if (error.status === 429) return 'Слишком много запросов. Подождите и попробуйте снова.'
    if (error.status === 503) return 'Сервер сейчас занят. Попробуйте позже.'
  }
  return 'Не удалось подготовить ZIP. Попробуйте ещё раз.'
}

function parseFolderId(value?: string): number | null {
  if (value === undefined) return null
  if (!/^[1-9]\d*$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

function readStateCrumbs(state: unknown): Crumb[] {
  const candidate = (state as FolderLocationState | null)?.crumbs
  if (!Array.isArray(candidate)) return []
  return candidate.filter((crumb): crumb is Crumb => Number.isSafeInteger(crumb?.id) && crumb.id > 0 && typeof crumb.name === 'string')
}

function formatDate(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? 'Неизвестно' : date.toLocaleDateString('ru-RU')
}
