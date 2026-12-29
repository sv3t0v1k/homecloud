import { PERSONAL_PATH } from '../workspace/workspacePaths'
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { Link, useLocation, useNavigate, useOutletContext } from 'react-router-dom'
import { WorkspaceDirectoryToolbar, WorkspaceEmptyState, WorkspacePageHeader, WorkspaceRefreshButton } from '../workspace/WorkspaceSectionChrome'
import { apiRequest } from '../api/client'
import { ObjectName, OpenObjectButton } from '../files/FileOpenControls'
import { useFavorites } from '../favorites/FavoritesContext'
import { libraryFavoriteKey } from '../favorites/favoriteTypes'
import { ActionMenu } from '../ui/ActionMenu'
import { ContextMenu, type ContextMenuItem } from '../ui/ContextMenu'
import { Icon } from '../ui/Icon'
import { FileFormatIcon } from '../files/FileFormatIcon'
import { formatBytes } from '../ui/formatBytes'
import { downloadLibraryFile } from './libraryContent'
import { canPreviewLibraryFile } from './libraryPreviewCapability'
import { LibraryFolderDialog } from './LibraryFolderDialog'
import { beginManagement, readReplacementCapture, cancelReplacementCapture, managementEvent, managementUuid, opaqueFolder, readPendingManagement, readyManagement, type ManagementCapability, type ManagementCommand, type ReplacementProgress } from './libraryManagement'
import { LibraryManagementDialog, LibraryTrashDialog, type ManagementDialogTarget } from './LibraryManagementDialogs'
import { LibraryManagementRecovery } from './LibraryManagementRecovery'
import { tokenStorage } from '../auth/tokenStorage'
import { LibraryPreviewDialog } from './LibraryPreviewDialog'

export type Library = { id: string; name: string; available: boolean; readOnly?: boolean; appendOnly?: boolean }
type Entry = {
  id: string
  name: string
  kind: 'folder' | 'file'
  bytes: string | null
  canUpload?: boolean
  canAppend?: boolean
  canPublish?: boolean
  canManage?: boolean
}
type Directory = ManagementCapability & {
  entries: Entry[]
  nextOffset: number | null
  canUpload: boolean
  canAppend?: boolean
  canPublish: boolean
  readOnly?: boolean
  openRoot?: string
  folderName?: string
}
type Crumb = Pick<Entry, 'id' | 'name'>
type FolderAction = 'share' | 'upload' | 'append'
type Dialog = { kind: 'preview'; file: Entry } | { kind: FolderAction; folder: Crumb }
type MenuPosition = { x: number; y: number; item: Crumb }
const folderId = /^[a-f0-9]{64}$/
const pageSize = 100

function libraryPath(id: string) {
  return `/files/libraries/${encodeURIComponent(id)}`
}

function useLibraryContext() {
  const [context, setContext] = useState<MenuPosition | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const closeContext = useCallback(() => {
    setContext(null)
    opener.current?.focus({ preventScroll: true })
  }, [])

  function openContext(event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, item: Crumb) {
    event.preventDefault()
    event.stopPropagation()
    const trigger = event.currentTarget.querySelector<HTMLElement>('.file-name')
    const bounds = (trigger ?? event.currentTarget).getBoundingClientRect()
    opener.current = trigger
    trigger?.focus({ preventScroll: true })
    const pointer = 'clientX' in event && (event.clientX !== 0 || event.clientY !== 0)
    setContext({ item, x: pointer ? event.clientX : bounds.left, y: pointer ? event.clientY : bounds.bottom })
  }
  function keyboardContext(event: KeyboardEvent<HTMLElement>, item: Crumb) {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openContext(event, item)
  }
  return { context, closeContext, openContext, keyboardContext }
}

export function LibraryMount({ library }: { library: Library }) {
  const navigate = useNavigate()
  const { context, closeContext, openContext, keyboardContext } = useLibraryContext()
  const path = libraryPath(library.id)
  const label = `Действия: ${library.name}`
  const descriptionId=useId()
  const available=library.available===true
  // Shelf modes describe the prepared source, not a particular folder's ACL.
  const append=library.readOnly===true&&library.appendOnly===true
  const mode=!available?'Диск недоступен':library.readOnly===true?(append?'Добавление по правам':'NFS · По правам'):'Доступ по правам'
  const modeTone=!available?'offline':library.readOnly===true&&!append?'read':'rights'
  const content=<>
    <span className="file-icon library-mount__icon"><Icon name="server" /></span>
    <span className="library-mount__copy"><span className="library-mount__name">{library.name}</span>
      <small id={descriptionId} className="library-mount__mode" data-mode={modeTone}>{mode}</small>
    </span>
  </>
  const items: ContextMenuItem[] = [{ label: 'Открыть', icon: 'folder', onSelect: () => navigate(path) }]
  return <li className="library-mount" data-available={available}
    onContextMenu={available ? event => openContext(event, library) : undefined}
    onKeyDown={available ? event => keyboardContext(event, library) : undefined}>
    {available ? <>
      <Link className="file-name library-mount__open" aria-label={library.name} aria-describedby={descriptionId} title={library.name} draggable={false} to={path}>{content}</Link>
      <ActionMenu objectName={library.name} label={label} items={items} />
      {context ? <ContextMenu x={context.x} y={context.y} objectName={library.name} label={label} items={items} onClose={closeContext} /> : null}
    </> : <div className="library-mount__open library-mount__open--offline" title={library.name}>{content}</div>}
  </li>
}

export function LibraryDirectory({ library, ownerId }: { library: Library;ownerId:string }) {
  const location = useLocation()
  // Only authorized API responses and folders the current session has already
  // listed contribute breadcrumb labels; no name or path comes from the URL.
  // The URL contains an opaque key, never path components or display names.
  const trails = useRef(new Map<string, Crumb[]>())
  const param = new URLSearchParams(location.search).get('folder')
  if (param !== null && !folderId.test(param)) return <section className="files-page library-directory">
    <Link className="text-link" to={libraryPath(library.id)}>К библиотеке</Link>
    <p className="inline-alert" role="alert">Папка недоступна.</p>
  </section>
  return <DirectoryView key={location.key} library={library} ownerId={ownerId} parent={param ?? undefined}
    getTrail={id => trails.current.get(id) ?? []}
    saveTrail={(id, trail) => { trails.current.set(id, trail) }} />
}

function DirectoryView({ library, ownerId, parent, getTrail, saveTrail }: {
  library: Library
  ownerId:string
  parent?: string
  getTrail(id: string): Crumb[]
  saveTrail(id: string, trail: Crumb[]): void
}) {
  const navigate = useNavigate()
  const workspaceMode=Boolean(useOutletContext<{hubMode?:boolean}|null>()?.hubMode)
  const { context, closeContext, openContext, keyboardContext } = useLibraryContext()
  const [page, setPage] = useState<{ directory: Directory; resolvedParent?: string } | null>(null)
  const [offset, setOffset] = useState(0)
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState(false)
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const [selected, setSelected] = useState<string>()
  const [downloadMessage, setDownloadMessage] = useState<'success' | 'error'>()
  const [managementDialog,setManagementDialog]=useState<ManagementDialogTarget|null>(null)
  const [managementGeneration,setManagementGeneration]=useState('')
  const [managementRevision,setManagementRevision]=useState('')
  const [trashOpen,setTrashOpen]=useState(false)
  const [managementPending,setManagementPending]=useState(()=>readPendingManagement(ownerId,library.id))
  const [managementBusy,setManagementBusy]=useState(false)
  const [managementRejected,setManagementRejected]=useState(false)
  const [managementNotice,setManagementNotice]=useState('')
  const [replacementProgress,setReplacementProgress]=useState<ReplacementProgress>()
  const managementFlight=useRef<AbortController|null>(null)
  useEffect(()=>{
    const refresh=()=>setManagementPending(readPendingManagement(ownerId,library.id))
    window.addEventListener(managementEvent,refresh);window.addEventListener('focus',refresh)
    const stop=tokenStorage.onOwnerChange(()=>{managementFlight.current?.abort();setManagementDialog(null);setTrashOpen(false)})
    return()=>{window.removeEventListener(managementEvent,refresh);window.removeEventListener('focus',refresh);stop();managementFlight.current?.abort()}
  },[ownerId,library.id])
  const downloadRequest = useRef<AbortController | null>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const path = libraryPath(library.id)

  useEffect(() => {
    const controller = new AbortController()
    const url = `/external-libraries/${encodeURIComponent(library.id)}/entries`
    const get = (folder: string | undefined, at: number) => apiRequest<Directory>({
      url, params: { parent: folder, offset: at }, signal: controller.signal,
    })
    async function load() {
      let resolvedParent = parent
      // The API gives the authorized root hint only on the first entry-point page.
      let directory = await get(resolvedParent, resolvedParent ? offset : 0)
      if (controller.signal.aborted) return
      if (!resolvedParent && directory.openRoot && folderId.test(directory.openRoot)) {
        resolvedParent = directory.openRoot
        directory = await get(resolvedParent, offset)
      } else if (!resolvedParent && offset > 0) {
        directory = await get(undefined, offset)
      }
      if (!controller.signal.aborted) setPage({ directory, resolvedParent })
    }
    void load().catch(() => {
      if (!controller.signal.aborted) { setPage(null); setError(true) }
    })
    return () => controller.abort()
  }, [library.id, parent, offset, revision])

  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    return () => downloadRequest.current?.abort()
  }, [])

  const previousTrail = page && parent ? getTrail(parent) : []
  const currentName = page?.directory.folderName
  const trail = parent && typeof currentName === 'string' && currentName.length
    ? [...previousTrail.slice(0, -1), { id: parent, name: currentName }]
    : previousTrail
  const name = parent ? trail[trail.length - 1]?.name ?? 'Папка библиотеки' : library.name
  const currentFolder = page?.resolvedParent ? { id: page.resolvedParent, name } : null

  function folderPath(id: string) { return `${path}?folder=${encodeURIComponent(id)}` }
  function retry() { setPage(null); setError(false); setRevision(value => value + 1) }
  function switchPage(at: number) {
    heading.current?.focus({ preventScroll: true })
    setSelected(undefined); setPage(null); setError(false); setOffset(at)
  }
  function open(entry: Entry) {
    if (entry.kind === 'file') { if (canPreviewLibraryFile(entry)) setDialog({ kind: 'preview', file: entry }); return }
    // Record only the path actually traversed in the visible listing.
    saveTrail(entry.id, [...trail, { id: entry.id, name: entry.name }])
    navigate(folderPath(entry.id))
  }
  function openAction(kind: FolderAction, folder: Crumb) { setDialog({ kind, folder }) }
  async function download(entry: Entry) {
    if (downloadRequest.current) return
    const controller = new AbortController()
    downloadRequest.current = controller
    setDownloadMessage(undefined)
    try {
      await downloadLibraryFile(library.id, entry.id, controller.signal)
      if (!controller.signal.aborted) setDownloadMessage('success')
    } catch { if (!controller.signal.aborted) setDownloadMessage('error') }
    finally { if (downloadRequest.current === controller) downloadRequest.current = null }
  }

  const capability=managementUuid.test(library.id)&&readyManagement(page?.directory)?page.directory:null
  const canManageHere=Boolean(capability?.canManage===true&&currentFolder&&opaqueFolder.test(currentFolder.id)&&!managementPending&&!managementBusy)
  const canManageRow=(entry:Entry)=>Boolean(canManageHere&&entry.canManage===true&&opaqueFolder.test(entry.id))
  const canOpenTrash=Boolean(capability&&!managementPending&&!managementBusy&&(capability.canManage===true||page?.directory.entries.some(entry=>entry.canManage===true)))
  function showManagement(target:ManagementDialogTarget) {
    if(!capability||managementPending||managementBusy)return
    setManagementRejected(false);setManagementNotice('');setReplacementProgress(undefined);setManagementGeneration(capability.generation);setManagementRevision(capability.revision);setManagementDialog(target)
  }
  function refreshManagement(){setPage(null);setError(false);setSelected(undefined);setRevision(n=>n+1)}
  async function submitManagement(command:ManagementCommand){
    if(!managementDialog||!capability||capability.generation!==managementGeneration||capability.revision!==managementRevision||managementFlight.current||managementPending)return
    if(managementDialog.kind==='restore'?!canOpenTrash:!canManageHere)return
    if('entry' in managementDialog&&!page?.directory.entries.some(entry=>entry.id===managementDialog.entry.id&&canManageRow(entry)))return
    if(command.operation==='replace'&&(managementDialog.kind!=='replace'||capability.replacementAvailable!==true))return
    const controller=new AbortController();managementFlight.current=controller;setManagementBusy(true);setManagementRejected(false);setManagementNotice('')
    try{
      const result=await beginManagement(ownerId,library.id,managementGeneration,command,controller.signal,setReplacementProgress)
      if(controller.signal.aborted)return
      if(result.state==='reconciled'){
        setManagementDialog(null);setManagementNotice('Операция завершена.');refreshManagement();requestAnimationFrame(()=>heading.current?.focus({preventScroll:true}))
      }else if(result.state==='rejected'){
        setManagementRejected(true);refreshManagement()
      }else{
        setManagementDialog(null);refreshManagement()
      }
    }catch{
      if(controller.signal.aborted)return
      if(readPendingManagement(ownerId,library.id)){setManagementDialog(null);refreshManagement()}
      else setManagementRejected(true)
    }finally{
      if(managementFlight.current===controller){managementFlight.current=null;if(!controller.signal.aborted)setManagementBusy(false)}
    }
  }
  async function cancelReplacement(){
    if(!managementDialog||managementDialog.kind!=='replace')return
    const source=managementDialog.entry.id
    managementFlight.current?.abort();managementFlight.current=null
    const controller=new AbortController();managementFlight.current=controller;setManagementBusy(true)
    try{
      const state=await cancelReplacementCapture(ownerId,library.id,source,controller.signal)
      if(!controller.signal.aborted){setManagementDialog(null);setManagementNotice(state==='reconciled'||state==='finished'?'Операция завершена.':'Передача отменена.');refreshManagement()}
    }catch{if(!controller.signal.aborted)setManagementRejected(true)}
    finally{if(managementFlight.current===controller){managementFlight.current=null;setManagementBusy(false)}}
  }
  function managementActions(entry:Entry):ContextMenuItem[]{
    if(!canManageRow(entry)||!currentFolder)return []
    return [
      {label:'Переименовать',icon:'edit',onSelect:()=>showManagement({kind:'rename',entry,folder:currentFolder})},
      {label:'Переместить',icon:'move',onSelect:()=>showManagement({kind:'move',entry,folder:currentFolder})},
      ...(entry.kind==='file'&&capability?.replacementAvailable===true?[{label:'Заменить файл',icon:'upload' as const,onSelect:()=>showManagement({kind:'replace',entry,folder:currentFolder})}]:[]),
      {label:'В корзину',icon:'trash',danger:true,onSelect:()=>showManagement({kind:'trash',entry,folder:currentFolder})},
    ]
  }
  const readOnly = library.readOnly === true || page?.directory.readOnly === true
  function folderActions(folder: Crumb, canUpload: boolean | undefined, canPublish: boolean | undefined, canAppend?: boolean): ContextMenuItem[] {
    if (readOnly) return page?.directory.managementEnabled!==true && canAppend === true ? [{ label: 'Загрузить файл', icon: 'upload', onSelect: () => openAction('append', folder) }] : []
    const actions: ContextMenuItem[] = []
    if (canPublish === true) actions.push({ label: 'Поделиться', icon: 'link', onSelect: () => openAction('share', folder) })
    if (page?.directory.managementEnabled!==true && canUpload === true) actions.push({ label: 'Загрузить файл', icon: 'upload', onSelect: () => openAction('upload', folder) })
    return actions
  }
  const favorites = useFavorites()
  const favoriteItems = (id: string) => favorites ? [favorites.action(libraryFavoriteKey(library.id,id))] : []
  function actionsFor(item: Entry): ContextMenuItem[] {
    return item.kind === 'folder' ? [
      { label: 'Открыть', icon: 'folder', onSelect: () => open(item) },
      ...favoriteItems(item.id),
      ...folderActions(item, item.canUpload, item.canPublish, item.canAppend),
      ...managementActions(item),
    ] : [
      ...(canPreviewLibraryFile(item) ? [{ label: 'Просмотр', icon: 'preview' as const, onSelect: () => open(item) }] : []),
      ...favoriteItems(item.id),
      { label: 'Скачать', icon: 'download', onSelect: () => void download(item) },
      ...managementActions(item),
    ]
  }
  const uploadAction = page?.directory.managementEnabled!==true && currentFolder && (readOnly
    ? page?.directory.readOnly === true && page.directory.canAppend === true ? {kind: 'append' as const} : null
    : page?.directory.canUpload === true ? {kind: 'upload' as const} : null)
  // Same primary Add menu on all file sources; available actions are based on
  // the existing capability checks, never on a UI-only permission inference.
  const addItems: ContextMenuItem[] = currentFolder ? [
    ...(uploadAction ? [{ label: 'Загрузить файл', icon: 'upload' as const, onSelect: () => openAction(uploadAction.kind, currentFolder) }] : []),
    ...(canManageHere ? [{ label: 'Новая папка', icon: 'plus' as const, onSelect: () => showManagement({kind:'mkdir',folder:currentFolder}) }] : []),
  ] : []
  const toolbar = currentFolder ? [
    ...favoriteItems(currentFolder.id),
    ...(!readOnly && page?.directory.canPublish === true
      ? [{ label: 'Поделиться', icon: 'link' as const, onSelect: () => openAction('share', currentFolder) }]
      : []),
  ] : []
  const contextEntry = context && page?.directory.entries.find(entry => entry.id === context.item.id)
  const previous = offset > 0 ? Math.max(0, offset - pageSize) : null
  const next = page?.directory.nextOffset

  const count=page?(offset>0||next!=null?`Показано: ${page.directory.entries.length}`:`Папок: ${page.directory.entries.filter(entry=>entry.kind==='folder').length} · Файлов: ${page.directory.entries.filter(entry=>entry.kind==='file').length}`):error?'Список недоступен':'Загружаем папку…'
  return <section className="files-page library-directory workspace-section-page" aria-labelledby="library-directory-heading">
    <nav className="breadcrumbs" aria-label="Путь библиотеки">
      <ol>
        <li><Link className="text-link" to={workspaceMode?'/files/libraries':PERSONAL_PATH}>{workspaceMode?'Библиотеки':'Мои файлы'}</Link></li>
        {parent||!workspaceMode?<li><span aria-hidden="true">/</span>{parent
          ? <button className="text-link library-crumb" type="button" onClick={() => navigate(path)}>{library.name}</button>
          : <span aria-current="page">{library.name}</span>}</li>:null}
        {trail.slice(0, -1).map(crumb => <li key={crumb.id}><span aria-hidden="true">/</span>
          <button type="button" className="text-link library-crumb" onClick={() => navigate(folderPath(crumb.id))}>{crumb.name}</button>
        </li>)}
        {parent ? <li><span aria-hidden="true">/</span><span aria-current="page">{name}</span></li> : null}
      </ol>
    </nav>
    <WorkspacePageHeader id="library-directory-heading" title={name} headingRef={heading} description={capability ? (readOnly?'NFS · Управление по правам':'Управление по правам') : readOnly ? (page?.directory.canAppend===true ? 'NFS · Добавление новых файлов' : 'NFS · Только чтение') : 'Внешняя библиотека'} actionsClassName="library-directory__toolbar" actions={addItems.length || toolbar.length || canOpenTrash ? <>
        {addItems.length ? <ActionMenu label="Добавить" triggerLabel="Добавить" items={addItems} /> : null}
        {canOpenTrash?<button className="icon-button" aria-label="Корзина библиотеки" title="Корзина библиотеки" type="button" onClick={event=>{event.currentTarget.focus({preventScroll:true});setTrashOpen(true)}}><Icon name="trash"/></button>:null}
        {toolbar.length ? <ActionMenu objectName={name} label={`Действия папки: ${name}`} items={toolbar} /> : null}
      </> : null}/>
    <WorkspaceDirectoryToolbar secondary summary={count}><WorkspaceRefreshButton busy={!page&&!error} onRefresh={retry}/></WorkspaceDirectoryToolbar>
    <div className="workspace-section-body">
    <LibraryManagementRecovery ownerId={ownerId} libraryId={library.id} onSettled={refreshManagement} blocked={managementBusy}/>
    {managementNotice&&<p role="status">{managementNotice}</p>}
    {downloadMessage === 'success' ? <p role="status">Скачивание передано браузеру.</p> : null}
    {downloadMessage === 'error' ? <p className="inline-alert" role="alert">Не удалось начать скачивание. Возможно, файл или права изменились.</p> : null}
    {error ? <div className="inline-alert directory-error" role="alert">
      <p>Папка недоступна. Проверьте подключение диска и права.</p><button className="text-link" type="button" onClick={retry}>Повторить</button>
    </div> : null}
    {!page && !error ? <p role="status">Загружаем папку…</p> : null}
    {page?.directory.entries.length === 0 ? <WorkspaceEmptyState icon="folder" title="В этой папке пока нет файлов." description={addItems.length>0?'Воспользуйтесь доступными действиями в меню «Добавить».':'Доступные файлы этой папки появятся здесь.'}/> : null}
    {page?.directory.entries.length ? <table className="directory-list library-directory__list" aria-label="Содержимое папки">
      <thead><tr className="directory-header"><th scope="col">Имя</th><th scope="col">Размер</th><th scope="col">Действия</th></tr></thead>
      <tbody>{page.directory.entries.map(entry => {
        const isFolder = entry.kind === 'folder'
        const canOpen = isFolder || canPreviewLibraryFile(entry)
        return <tr className={`directory-row${selected === entry.id ? ' is-selected' : ''}`} key={entry.id}
          onClick={event => { if (!(event.target as HTMLElement).closest('.file-actions')) setSelected(entry.id) }}
          onContextMenu={event => { setSelected(entry.id); openContext(event, entry) }}
          onKeyDown={event => keyboardContext(event, entry)}>
          <td className="file-name-cell"><FileFormatIcon name={entry.name} isFolder={isFolder} />
            <ObjectName name={entry.name} onOpen={canOpen ? () => open(entry) : undefined} />
          </td>
          <td className={`file-meta${isFolder ? ' file-meta-empty' : ''}`}>{isFolder ? '—' : formatBytes(entry.bytes)}</td>
          <td className="file-actions"><div className="library-row-actions">{canOpen ? <OpenObjectButton icon={isFolder ? 'chevron' : 'preview'}
            label={isFolder ? `Открыть папку ${entry.name}` : `Просмотреть ${entry.name}`} onOpen={() => open(entry)} /> : null}
            <ActionMenu objectName={entry.name} label={`Действия: ${entry.name}`} items={actionsFor(entry)} />
          </div></td>
        </tr>
      })}</tbody>
    </table> : null}
    {previous !== null || next != null ? <nav className="external-libraries__actions library-pagination" aria-label="Страницы папки">
      {previous !== null ? <button className="button button--ghost" type="button" onClick={() => switchPage(previous)}>Назад</button> : null}
      {next != null ? <button className="button button--ghost" type="button" onClick={() => switchPage(next)}>Дальше</button> : null}
    </nav> : null}
    </div>
    {context && contextEntry ? <ContextMenu x={context.x} y={context.y} objectName={contextEntry.name} label={`Действия: ${contextEntry.name}`} items={actionsFor(contextEntry)} onClose={closeContext} /> : null}
    {trashOpen&&capability&&!managementDialog?<LibraryTrashDialog key={library.id+':'+capability.generation+':'+capability.revision} libraryId={library.id} generation={capability.generation} revision={capability.revision} busy={managementBusy} close={()=>setTrashOpen(false)} restore={entry=>{setTrashOpen(false);showManagement({kind:'restore',trash:entry})}}/>:null}
    {managementDialog?<LibraryManagementDialog key={managementDialog.kind} libraryId={library.id} target={managementDialog} generation={managementGeneration} revision={managementRevision} busy={managementBusy} current={Boolean(capability&&capability.generation===managementGeneration&&capability.revision===managementRevision&&(!managementPending||managementBusy)&&(managementDialog.kind==='restore'?canOpenTrash||managementBusy:canManageHere||managementBusy)&&(managementDialog.kind!=='replace'||capability.replacementAvailable===true))} rejected={managementRejected} replacementProgress={replacementProgress} resumable={managementDialog.kind==='replace'&&Boolean(readReplacementCapture(ownerId,library.id,managementDialog.entry.id))} cancelReplacement={()=>void cancelReplacement()} close={()=>setManagementDialog(null)} submit={command=>void submitManagement(command)}/>:null}
    {dialog?.kind === 'preview' ? <LibraryPreviewDialog libraryId={library.id} node={dialog.file} onClose={() => setDialog(null)} /> : null}
    {dialog && dialog.kind !== 'preview' ? <LibraryFolderDialog key={`${dialog.kind}:${dialog.folder.id}`} libraryId={library.id} folder={dialog.folder} kind={dialog.kind}
      onClose={() => setDialog(null)} onUploaded={retry} /> : null}
  </section>
}
