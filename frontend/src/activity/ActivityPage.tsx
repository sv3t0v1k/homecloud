import { PERSONAL_PATH } from '../workspace/workspacePaths'
import { CollectionDialog } from '../ui/CollectionDialog'
import { useEffect, useRef, useState } from 'react'
import { Link,useNavigate } from 'react-router-dom'
import { apiRequest } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { FileFormatIcon } from '../files/FileFormatIcon'
import { ObjectName,OpenObjectButton } from '../files/FileOpenControls'
import { canPreviewOwnedFile } from '../files/previewCapability'
import { PreviewModal } from '../files/PreviewModal'
import { Icon } from '../ui/Icon'
import { ActionMenu } from '../ui/ActionMenu'
import type { ContextMenuItem } from '../ui/ContextMenu'
import { activityLabels,type ActivityItem,type ActivityResult } from './activityTypes'
import './activity.css'

const PAGE_SIZE=50
type Tab='recent'|'history'
const formatDate=(date:string)=>new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'short'}).format(new Date(date))

export function ActivityPage({onClose}:{onClose?:()=>void} = {}){
  const navigate=useNavigate()
  const owner=useRef(tokenStorage.getOwnerGeneration())
  const [ownerLost,setOwnerLost]=useState(false)
  const [tab,setTab]=useState<Tab>('recent')
  const [offset,setOffset]=useState(0)
  const [revision,setRevision]=useState(0)
  const [result,setResult]=useState<ActivityResult|null>(null)
  const [error,setError]=useState(false)
  const [preview,setPreview]=useState<ActivityItem|null>(null)
  const controller=useRef<AbortController|null>(null)
  useEffect(()=>{
    const stop=tokenStorage.onOwnerChange(()=>{
      controller.current?.abort();setResult(null);setPreview(null);setError(false);setOwnerLost(true)
    })
    return()=>{stop();controller.current?.abort()}
  },[])
  useEffect(()=>{
    const control=new AbortController();controller.current=control
    if(owner.current!==tokenStorage.getOwnerGeneration())return
    void apiRequest<ActivityResult>({method:'GET',url:'/activity/'+tab,params:{offset},signal:control.signal,timeout:10_000}).then(data=>{
      if(!control.signal.aborted&&owner.current===tokenStorage.getOwnerGeneration())setResult(data)
    }).catch(()=>{
      if(!control.signal.aborted&&owner.current===tokenStorage.getOwnerGeneration())setError(true)
    })
    return()=>control.abort()
  },[tab,offset,revision])
  function reset(){
    controller.current?.abort();setResult(null);setError(false);setPreview(null)
  }
  function changeTab(next:Tab){
    if(tab===next)return
    reset();setTab(next);setOffset(0)
  }
  function page(next:number){reset();setOffset(next)}
  function refresh(){reset();setRevision(value=>value+1)}
  function locate(item:ActivityItem){
    if(ownerLost)return
    const id=item.isFolder?item.folderId:item.parentId
    onClose?.()
    navigate(id?'/files/folders/'+id:PERSONAL_PATH,item.isFolder?undefined:{state:{target:{kind:'file',id:item.fileId}}})
  }
  function open(item:ActivityItem){
    if(ownerLost)return
    if(item.isFolder||!canPreviewOwnedFile(item))locate(item)
    else setPreview(item)
  }
  function actions(item:ActivityItem):ContextMenuItem[]{
    return [
      ...(item.isFolder?[{label:'Открыть',icon:'folder' as const,onSelect:()=>open(item)}]:[]),
      ...(!item.isFolder&&canPreviewOwnedFile(item)?[{label:'Просмотр',icon:'preview' as const,onSelect:()=>open(item)}]:[]),
      ...(!item.isFolder?[{label:'Показать в папке',icon:'folder' as const,onSelect:()=>locate(item)}]:[]),
    ]
  }
  const refreshButton = <button className={onClose ? "icon-button collection-refresh" : "button button--ghost activity-refresh"} aria-label="Обновить активность" title="Обновить активность" type="button" onClick={refresh} disabled={ownerLost||(!result&&!error)}><Icon name="refresh"/></button>
  const content = <section className="files-page activity-page" aria-labelledby={onClose ? undefined : "activity-heading"}>
    {!onClose && <nav className="breadcrumbs" aria-label="Путь"><Link className="text-link" to={PERSONAL_PATH}>Мои файлы</Link><span aria-hidden="true"> / </span><span aria-current="page">Активность</span></nav>}
    {!onClose && <header className="files-page-header"><div className="page-heading"><h2 id="activity-heading">Активность</h2></div>{refreshButton}</header>}
    <div className="activity-tabs" role="group" aria-label="Раздел активности">
      <button type="button" aria-pressed={tab==='recent'} onClick={()=>changeTab('recent')}>Недавние</button>
      <button type="button" aria-pressed={tab==='history'} onClick={()=>changeTab('history')}>История</button>
    </div>
    <p className="muted activity-note">{tab==='recent'?'Предпросмотры файлов в HomeCloud. Список обновляется после выдачи содержимого.':'Последние успешные действия за 30 дней. Имена показываются в актуальном состоянии.'}</p>
    {!result&&!error&&!ownerLost?<p role="status">Загружаем активность…</p>:null}
    {error?<p role="alert" className="inline-alert">Не удалось загрузить активность. Проверьте соединение и обновите список.</p>:null}
    {ownerLost?<p role="status">Сессия изменилась.</p>:null}
    {result&&!result.items.length?<div className="empty-state"><Icon name="clock"/><h3>{tab==='recent'?'Недавних просмотров пока нет':'История пока пуста'}</h3><>{onClose ? <button className="text-link" type="button" onClick={onClose}>К моим файлам</button> : <Link className="text-link" to={PERSONAL_PATH}>К моим файлам</Link>}</></div>:null}
    {result?.items.length?<ul className="activity-list" aria-label={tab==='recent'?'Недавние просмотры':'История действий'}>
      {result.items.map(item=><li className="directory-row activity-row" key={item.id}>
        <FileFormatIcon name={item.name} mimeType={item.mimeType} isFolder={item.isFolder}/>
        <div className="activity-label"><ObjectName name={item.name} onOpen={()=>open(item)}/>
          <small className="muted">{item.kind?<><span>{activityLabels[item.kind]}</span> · </>:null}<time dateTime={item.occurredAt}>{formatDate(item.occurredAt)}</time></small>
        </div>
        <div className="file-actions activity-actions">
          {item.isFolder?<OpenObjectButton icon="chevron" label={'Открыть '+item.name} onOpen={()=>open(item)}/>:null}
          {!item.isFolder&&canPreviewOwnedFile(item)?<OpenObjectButton icon="preview" label={'Просмотреть '+item.name} onOpen={()=>open(item)}/>:null}
          <ActionMenu label={'Действия: '+item.name} objectName={onClose ? undefined : item.name} items={actions(item)}/>
        </div>
      </li>)}
    </ul>:null}
    {(offset>0||result?.hasMore)?<nav className="activity-pagination" aria-label="Страницы активности">
      <button className="icon-button" type="button" aria-label="Предыдущая страница" disabled={offset===0||!result} onClick={()=>page(offset-PAGE_SIZE)}><Icon name="chevron-left"/></button>
      <span className="muted">Страница {offset/PAGE_SIZE+1}</span>
      <button className="icon-button" type="button" aria-label="Следующая страница" disabled={!result?.hasMore} onClick={()=>page(offset+PAGE_SIZE)}><Icon name="chevron"/></button>
    </nav>:null}
  </section>
  const viewer = preview?<PreviewModal file={{id:preview.fileId,name:preview.name,mimeType:preview.mimeType,size:preview.size,updatedAt:preview.updatedAt}} onClose={()=>{setPreview(null);refresh()}}/>:null
  return onClose ? <CollectionDialog kind="activity" onClose={onClose} viewer={viewer} headerActions={refreshButton}>{content}</CollectionDialog> : <>{content}{viewer}</>
}
