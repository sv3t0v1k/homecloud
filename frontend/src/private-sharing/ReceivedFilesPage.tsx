import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Link, useNavigate, useOutletContext, useParams } from 'react-router-dom'
import { WorkspaceDirectoryToolbar, WorkspaceEmptyState, WorkspaceNameFilter, WorkspacePageHeader, WorkspaceRefreshButton } from '../workspace/WorkspaceSectionChrome'
import { tokenStorage } from '../auth/tokenStorage'
import { ApiError } from '../api/errors'
import { ActionMenu } from '../ui/ActionMenu'
import { Icon } from '../ui/Icon'
import { FileFormatIcon } from '../files/FileFormatIcon'
import { formatBytes } from '../ui/formatBytes'
import { OpenObjectButton } from '../files/FileOpenControls'
import { PreviewModal } from '../files/PreviewModal'
import { children, incoming, isFileId, isGrantId, isPrivatePreview, downloadPrivate, type PrivateShareItem, type PrivateSharePage } from './api'
import './private-sharing.css'

const ROOT='/files/received'
const destination=(item:PrivateShareItem)=>`${ROOT}/${item.id}/${item.folderId}`
export function ReceivedShelf(){return <section className="external-library-shelf private-received-shelf" aria-label="Доступно мне"><Link className="library-mount private-received-mount" to={ROOT}><span className="file-icon library-mount__icon"><Icon name="user"/></span><span className="library-mount__copy"><span className="library-mount__name">Доступно мне</span><small className="library-mount__mode">Личные доступы</small></span><Icon name="chevron"/></Link></section>}
export function ReceivedFilesPage(){
  const initial=useRef(tokenStorage.getOwnerGeneration()).current
  const generation=useSyncExternalStore(tokenStorage.onOwnerChange,tokenStorage.getOwnerGeneration)
  const {grantId,folderId}=useParams()
  if(initial!==generation)return null
  return <ReceivedDirectory key={`${grantId??'root'}:${folderId??''}`} owner={generation} grantId={grantId} folderId={folderId}/>
}
function ReceivedDirectory({owner,grantId,folderId}:{owner:number;grantId?:string;folderId?:string}){
  const navigate=useNavigate()
  const workspaceMode=Boolean(useOutletContext<{hubMode?:boolean}|null>()?.hubMode)
  const [query,setQuery]=useState(''),[filter,setFilter]=useState(''),[revision,setRevision]=useState(0)
  const [page,setPage]=useState<PrivateSharePage|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(true),[downloading,setDownloading]=useState(false),[downloadError,setDownloadError]=useState('')
  const [preview,setPreview]=useState<PrivateShareItem|null>(null)
  const request=useRef<AbortController|null>(null),download=useRef<AbortController|null>(null)
  const valid=!grantId&&!folderId||Boolean(grantId&&isGrantId(grantId)&&folderId&&/^\d+$/.test(folderId)&&isFileId(Number(folderId)))
  const live=(controller:AbortController)=>!controller.signal.aborted&&owner===tokenStorage.getOwnerGeneration()
  useEffect(()=>{const timer=setTimeout(()=>setFilter(query.trim()),220);return()=>clearTimeout(timer)},[query])
  async function load(cursor?:string){
    if(!valid){setError('Папка недоступна.');setBusy(false);return}
    request.current?.abort();const controller=new AbortController();request.current=controller;setBusy(true);setError('')
    try{
      const result=grantId?await children(grantId,Number(folderId),owner,controller.signal,filter,cursor):await incoming(owner,controller.signal,filter,cursor)
      if(!live(controller))return
      // Never display cross-grant or revoked rows if the server responds inconsistently.
      if(result.items.some(item=>item.revokedAt!==null||(grantId&&item.id!==grantId)))throw new Error('Unscoped page')
      if(result.currentFolder&&(result.currentFolder.id!==grantId||result.currentFolder.folderId!==Number(folderId)))throw new Error('Unscoped folder')
      setPage(prev=>cursor&&prev?{...result,items:[...prev.items,...result.items]}:result)
    }catch(cause){if(live(controller)){setPage(null);setPreview(null);setError(cause instanceof ApiError&&[401,403,404,410].includes(cause.status??0)?'Доступ закрыт или папка недоступна.':'Не удалось загрузить доступные файлы.')}}finally{if(live(controller))setBusy(false)}
  }
  useEffect(()=>{setPage(null);setPreview(null);void load();return()=>{request.current?.abort()}
    // Re-load on owner-scoped route, query or explicit retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[filter,revision,grantId,folderId,owner])
  useEffect(()=>()=>{download.current?.abort()},[])
  async function startDownload(item:PrivateShareItem){
    if(download.current)return
    const controller=new AbortController();download.current=controller;setDownloading(true);setDownloadError('')
    try{await downloadPrivate(item,controller.signal)}catch(cause){if(live(controller))setDownloadError(cause instanceof ApiError&&[403,404,410].includes(cause.status??0)?'Доступ к файлу закрыт.':'Не удалось передать файл браузеру.')}
    finally{if(download.current===controller){download.current=null;if(live(controller))setDownloading(false)}}
  }
  function open(item:PrivateShareItem){if(item.isFolder&&item.folderId&&isFileId(item.folderId)&&isGrantId(item.id))navigate(destination(item));else if(isPrivatePreview(item))setPreview(item)}
  const currentFolder=page?.currentFolder
  const heading=currentFolder?.name??(grantId?'Папка':'Доступно мне')
  const count=page ? (filter ? `${page.nextCursor?'Показано по фильтру':'По фильтру'}: ${page.items.length}` : page.nextCursor ? `Показано: ${page.items.length}` : `Папок: ${page.items.filter(item=>item.isFolder).length} · Файлов: ${page.items.filter(item=>!item.isFolder).length}`) : busy?'Загружаем файлы…':'Список недоступен'
  const clearFilter=<button className="text-link" type="button" onClick={()=>setQuery('')}>Сбросить фильтр</button>
  return <section className="files-page private-received-page workspace-section-page" aria-labelledby="received-heading">
    {grantId||!workspaceMode?<nav className="breadcrumbs" aria-label="Путь к доступным файлам"><ol>
      {!workspaceMode?<li><Link className="text-link" to="/files">Мои файлы</Link></li>:null}
      <li>{!workspaceMode?<Icon name="chevron"/>:null}{grantId?<Link className="text-link" to={ROOT}>Доступно мне</Link>:<span aria-current="page">Доступно мне</span>}</li>
      {grantId&&<li><Icon name="chevron"/><span aria-current="page">{currentFolder?.name??'Папка'}</span></li>}
    </ol></nav>:null}
    <WorkspacePageHeader id="received-heading" title={heading} description={`Только просмотр и скачивание${currentFolder?` · ${currentFolder.ownerName}`:''}`} actions={grantId?<Link className="button button--ghost" to={page?.parentFolderId?`${ROOT}/${grantId}/${page.parentFolderId}`:ROOT}><Icon name="arrow-left"/>Назад</Link>:null}/>
    <WorkspaceDirectoryToolbar secondary summary={count}>
      <WorkspaceNameFilter value={query} onChange={setQuery} maxLength={200}/>
      <WorkspaceRefreshButton busy={busy} onRefresh={()=>setRevision(value=>value+1)}/>
    </WorkspaceDirectoryToolbar>
    <div className="workspace-section-body">
    {busy&&!page&&<p role="status" className="loading-state">Загружаем файлы…</p>}
    {error&&<p role="alert" className="inline-alert">{error} <button type="button" className="text-link" onClick={()=>setRevision(value=>value+1)}>Повторить</button></p>}
    {downloadError&&<p role="alert" className="inline-alert">{downloadError}</p>}
    {page&&!busy&&!page.items.length&&<WorkspaceEmptyState status icon={filter?'search':grantId?'folder':'user'} title={page.nextCursor?'На этой странице нет доступных объектов.':filter?'По фильтру ничего не найдено':grantId?'В папке нет доступных файлов.':'Вам пока не предоставлен личный доступ.'} description={page.nextCursor?'Можно открыть следующую страницу.':filter?'Попробуйте изменить имя в фильтре.':grantId?'Доступные файлы этой папки появятся здесь.':'Здесь появятся файлы и папки, которыми с вами поделятся.'} action={filter?clearFilter:undefined}/>}
    {page&&<ul className="private-received-list">{page.items.map(item=><li className="private-received-row" key={`${item.id}:${item.fileId}`}><FileFormatIcon name={item.name} mimeType={item.mimeType} isFolder={item.isFolder}/><div className="private-received-info">{item.isFolder?<button className="file-name private-received-folder" type="button" title={item.name} aria-label={`Открыть папку: ${item.name}`} onClick={()=>open(item)}><span className="private-received-name">{item.name}</span><small>{item.ownerName}</small></button>:<><span className="private-received-name" title={item.name}>{item.name}</span><small><span>{item.ownerName}</span>{` · ${formatBytes(item.size)}`}</small></>}</div><div className="private-received-actions">{item.isFolder?<OpenObjectButton icon="chevron" label={`Перейти: ${item.name}`} onOpen={()=>open(item)}/>:isPrivatePreview(item)?<OpenObjectButton icon="preview" label={`Предпросмотр: ${item.name}`} onOpen={()=>open(item)}/>:null}<ActionMenu label={`Действия: ${item.name}`} objectName={item.name} items={item.isFolder?[{label:'Открыть',icon:'folder',onSelect:()=>open(item)}]:[...(isPrivatePreview(item)?[{label:'Предпросмотр',icon:'preview' as const,onSelect:()=>open(item)}]:[]),{label:'Скачать',icon:'download',disabled:downloading,onSelect:()=>void startDownload(item)}]}/></div></li>)}</ul>}
    {page?.nextCursor&&<button type="button" className="button button--ghost" disabled={busy} onClick={()=>void load(page.nextCursor!)}>Показать ещё</button>}
    </div>
    {preview&&<PreviewModal file={{id:preview.fileId,name:preview.name,mimeType:preview.mimeType,size:preview.size,updatedAt:preview.updatedAt}} privateGrantId={preview.id} privateDownload={signal=>downloadPrivate(preview,signal)} onClose={()=>setPreview(null)}/>}
  </section>
}
