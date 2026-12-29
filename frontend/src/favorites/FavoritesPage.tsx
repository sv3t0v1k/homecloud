import { PERSONAL_PATH } from '../workspace/workspacePaths'
import { CollectionDialog } from '../ui/CollectionDialog'
import { useEffect, useRef, useState, type MouseEvent, type KeyboardEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Icon } from '../ui/Icon'
import { FileFormatIcon } from '../files/FileFormatIcon'
import { ContextMenu, type ContextMenuItem } from '../ui/ContextMenu'
import { ActionMenu } from '../ui/ActionMenu'
import { useToast } from '../ui/toastContext'
import { formatBytes } from '../ui/formatBytes'
import { PreviewModal } from '../files/PreviewModal'
import { canPreviewOwnedFile } from '../files/previewCapability'
import { canPreviewLibraryFile } from '../external-libraries/libraryPreviewCapability'
import { LibraryPreviewDialog } from '../external-libraries/LibraryPreviewDialog'
import { ObjectName, OpenObjectButton } from '../files/FileOpenControls'
import { useFavorites } from './FavoritesContext'
import { type Favorite } from './favoriteTypes'
import './favorites.css'

function canOpen(item: Favorite) {
  return item.kind === 'folder' || (item.source === 'owner' ? canPreviewOwnedFile(item) : canPreviewLibraryFile({ name: item.name, bytes: item.size }))
}

function directory(item: Favorite) {
  if (item.source === 'owner') {
    const id = item.kind === 'folder' ? item.folderId : item.parentId
    return id ? `/files/folders/${id}` : PERSONAL_PATH
  }
  const key = item.kind === 'folder' ? item.nodeId : item.parentNodeId
  return `/files/libraries/${item.libraryId}${key ? '?folder=' + encodeURIComponent(key) : ''}`
}

export function FavoritesPage({onClose}:{onClose?:()=>void} = {}) {
  const favorites = useFavorites()
  const refresh = favorites?.refresh
  const navigate = useNavigate()
  const toast = useToast()
  const active = useRef(true)
  const openingKey = useRef<string|null>(null)
  const [previewItem, setPreviewItem] = useState<Favorite | null>(null)
  const [opening, setOpening] = useState(true)
  const [menu, setMenu] = useState<{key:string;x:number;y:number} | null>(null)
  const opener = useRef<HTMLElement|null>(null)
  useEffect(() => {
    active.current = true
    let alive = true
    void refresh?.().finally(() => { if (alive) setOpening(false) })
    return () => { alive = false; active.current=false }
  }, [refresh])
  function showMenu(event: MouseEvent<HTMLElement>|KeyboardEvent<HTMLElement>, item: Favorite) {
    event.preventDefault()
    const trigger = event.currentTarget.querySelector<HTMLElement>('.file-name')
    opener.current = trigger
    trigger?.focus({ preventScroll: true })
    const box = (trigger ?? event.currentTarget).getBoundingClientRect()
    setMenu({key:item.key,x:'clientX' in event ? event.clientX : box.left,y:'clientY' in event ? event.clientY : box.bottom})
  }
  function closeMenu() { setMenu(null); opener.current?.focus({preventScroll:true}) }
  const menuItem = menu && favorites?.items.find(i=>i.key===menu.key)
  const preview = previewItem && favorites?.items.some(i=>i.key===previewItem.key) ? previewItem : null
  async function open(item: Favorite, locate = false) {
    if (!favorites || openingKey.current) return
    openingKey.current=item.key
    try {
      // Re-resolve the stored pin just before navigating. The existing viewer
      // and directory will again enforce their own permission boundaries.
      const current=await favorites.resolve(item.key)
      if (!active.current) return
      if (current.kind==='folder' || locate || !canOpen(current)) { onClose?.(); navigate(directory(current),current.kind==='file' && current.source==='owner'?{state:{target:{kind:'file',id:current.fileId}}}:undefined) }
      else {
        if(current.source==='external' && !/^[a-f0-9]{64}$/.test(current.pinVersion??'')) throw new Error('Missing favorite binding')
        setPreviewItem(current)
      }
    } catch {
      if(active.current){toast.notify({kind:'error',key:'favorite-open',message:'Объект изменился или больше недоступен.'});void refresh?.()}
    } finally {openingKey.current=null}
  }
  function actions(item: Favorite): ContextMenuItem[] {
    return [
      ...(canOpen(item) ? [{label:item.kind==='folder'?'Открыть':'Просмотр',icon:item.kind==='folder'?'folder' as const:'preview' as const,onSelect:()=>open(item)}] : []),
      ...(item.kind==='file'?[{label:'Показать в папке',icon:'folder' as const,onSelect:()=>void open(item,true)}]:[]),
      ...(favorites?[favorites.action(item.key)]:[]),
    ]
  }
  const refreshButton = <button className={onClose ? "icon-button collection-refresh" : "button button--ghost"} aria-label={onClose ? "Обновить избранное" : undefined} title="Обновить избранное" type="button" onClick={()=>void refresh?.()}><Icon name="refresh" />{!onClose && "Обновить"}</button>
  const content = <section className="files-page favorites-page" aria-labelledby={onClose ? undefined : "favorites-heading"}>
    {!onClose && <nav className="breadcrumbs" aria-label="Путь"><Link className="text-link" to={PERSONAL_PATH}>Мои файлы</Link><span aria-hidden="true"> / </span><span aria-current="page">Избранное</span></nav>}
    {!onClose && <header className="files-page-header"><div className="page-heading"><h2 id="favorites-heading">Избранное</h2></div>{refreshButton}</header>}
    {opening || favorites?.status === 'loading' ? <p role="status">Загружаем избранное…</p> : null}
    {favorites?.status === 'error' ? <p className="inline-alert" role="alert">Не удалось загрузить избранное. Проверьте связь и нажмите «Обновить».</p> : null}
    {!opening && favorites?.status === 'ready' && !favorites.items.length ? <div className="empty-state"><Icon name="star" /><h3>Сохраните нужное под рукой</h3><p>Откройте меню файла или папки и выберите «В избранное».</p><>{onClose ? <button className="text-link" type="button" onClick={onClose}>К моим файлам</button> : <Link className="text-link" to={PERSONAL_PATH}>К моим файлам</Link>}</></div> : null}
    {!opening && favorites?.status === 'ready' && favorites.items.length > 0 ? <ul className="favorites-list" aria-label="Избранные объекты">
      {favorites.items.map(item => <li className="directory-row favorite-row" key={item.key} onContextMenu={event=>showMenu(event,item)} onKeyDown={event=>{ if(event.key==="ContextMenu"||(event.shiftKey&&event.key==="F10")) showMenu(event,item) }}>
        <FileFormatIcon name={item.name} mimeType={item.mimeType} isFolder={item.kind==='folder'} />
        <div className="favorite-label"><ObjectName name={item.name} onOpen={()=>open(item,!canOpen(item))} /><small className="muted">{item.source==='external'?'Внешняя библиотека':'Мои файлы'}{item.kind==='file' && item.size!==null ? ' · '+formatBytes(item.size) : ''}</small></div>
        <div className="file-actions">
          {canOpen(item) ? <OpenObjectButton icon={item.kind==='folder'?'chevron':'preview'} label={`${item.kind==='folder'?'Открыть':'Просмотреть'} ${item.name}`} onOpen={()=>open(item)} /> : null}
          <ActionMenu objectName={onClose ? undefined : item.name} label={`Действия: ${item.name}`} items={actions(item)} />
        </div>
      </li>)}
    </ul> : null}
    {menu && menuItem ? <ContextMenu x={menu.x} y={menu.y} objectName={onClose ? undefined : menuItem.name} label={`Действия: ${menuItem.name}`} items={actions(menuItem)} onClose={closeMenu} /> : null}
  </section>
  const viewer = preview?.source==='owner'  && preview.fileId ? <PreviewModal file={{id:preview.fileId,name:preview.name,mimeType:preview.mimeType??null,size:preview.size??0,updatedAt:preview.updatedAt}} onClose={()=>setPreviewItem(null)} /> : preview?.source==='external' && preview.libraryId && preview.nodeId ? <LibraryPreviewDialog libraryId={preview.libraryId} favoriteVersion={preview.pinVersion} node={{id:preview.nodeId,name:preview.name,bytes:preview.size}} onClose={()=>setPreviewItem(null)} /> : null
  return onClose ? <CollectionDialog kind="favorites" onClose={onClose} viewer={viewer} headerActions={refreshButton}>{content}</CollectionDialog> : <>{content}{viewer}</>
}
