import { useExternalTransferStatus } from '../files/externalTransferStatus'
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { apiRequest } from '../api/client'
import { useDialogFocus } from '../accessibility/useDialogFocus'
import { LiquidCloseButton } from '../ui/LiquidCloseButton'
import { Icon } from '../ui/Icon'
import { managementUuid, opaqueFolder, readyManagement, validManagementName, type ManagementCapability, type ManagementCommand, type ReplacementProgress } from './libraryManagement'
import './library-management.css'

export type ManagementEntry={id:string;name:string;kind:'folder'|'file';canManage?:boolean}
export type ManagementFolder={id:string;name:string}
export type TrashEntry={trashId:string;name:string;path:string[];destinationFolderId:string;kind:'file'|'folder';trashedAt:string}
export type ManagementDialogKind='mkdir'|'rename'|'move'|'trash'|'restore'|'replace'
export type ManagementDialogTarget=
  | {kind:'mkdir';folder:ManagementFolder}
  | {kind:'rename'|'move'|'trash'|'replace';folder:ManagementFolder;entry:ManagementEntry}
  | {kind:'restore';trash:TrashEntry}
const titles:Record<ManagementDialogKind,string>={mkdir:'Новая папка',rename:'Переименовать',move:'Переместить',trash:'Переместить в корзину?',restore:'Восстановить',replace:'Заменить файл'}
const actions:Record<ManagementDialogKind,string>={mkdir:'Создать',rename:'Переименовать',move:'Переместить',trash:'В корзину',restore:'Восстановить',replace:'Заменить файл'}
type DestinationPage=ManagementCapability & {entries:ManagementEntry[];nextOffset:number|null;folderName?:string;openRoot?:string}
function ManagementDialogShell({title,busy,close,children}:{title:string;busy:boolean;close():void;children:ReactNode}){
  const id=useId(),closeRef=useRef<HTMLButtonElement>(null)
  const ref=useDialogFocus(()=>{if(!busy)close()},closeRef)
  return <div className="dialog-overlay"><div ref={ref} className="dialog-surface liquid-settings-dialog library-management-dialog" role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1}>
    <header className="dialog-header"><h2 id={id}>{title}</h2><LiquidCloseButton ref={closeRef} aria-label="Закрыть" disabled={busy} onClick={close}/></header>
    <div className="dialog-body">{children}</div>
  </div></div>
}

export function LibraryManagementDialog({libraryId,target,generation,revision,busy,current,submit,close,rejected,replacementProgress,resumable,cancelReplacement}:{libraryId:string;target:ManagementDialogTarget;generation:string;revision:string;busy:boolean;current:boolean;submit(command:ManagementCommand):void;close():void;rejected:boolean;replacementProgress?:ReplacementProgress;resumable?:boolean;cancelReplacement?:()=>void}){
  const {kind}=target
  useExternalTransferStatus('Замена во внешней библиотеке', busy && kind === 'replace', false)
  const [name,setName]=useState(target.kind==='restore'?target.trash.name:'entry' in target?target.entry.name:'')
  const [destination,setDestination]=useState<ManagementFolder|null>(kind==='move'?null:kind==='restore'?{id:target.trash.destinationFolderId,name:target.trash.path.slice(0,-1).join(' / ')}:target.folder)
  const initial='entry' in target?target.entry.name:undefined
  const [picked,setPicked]=useState<File|null>(null),[confirmed,setConfirmed]=useState(false)
  const permitted=current&&!busy&&(kind==='replace'?Boolean(picked&&confirmed&&target.entry.kind==='file'):kind==='trash'||validManagementName(name)&&Boolean(destination)&&
    (kind!=='rename'||name!==initial)&&
    (kind!=='move'||destination?.id!==target.folder.id||name!==initial))
  const send=(event:FormEvent)=>{
    event.preventDefault()
    if(!permitted)return
    if(target.kind==='replace'){if(picked)submit({operation:'replace',sourceId:target.entry.id,file:picked})}
    else if(target.kind==='trash')submit({operation:'trash',sourceId:target.entry.id})
    else if(destination){
      if(target.kind==='mkdir')submit({operation:'mkdir',destinationFolderId:destination.id,name})
      else if(target.kind==='restore')submit({operation:'restore',trashId:target.trash.trashId,destinationFolderId:target.trash.destinationFolderId,name})
      else submit({operation:'move',sourceId:target.entry.id,destinationFolderId:destination.id,name})
    }
  }
  return <ManagementDialogShell title={titles[kind]} busy={busy} close={close}>
    <form className="library-management-form" onSubmit={send} noValidate>
      {'entry' in target&&<p className="library-management-name"><Icon name={target.entry.kind==='folder'?'folder':'file'}/><strong>{target.entry.name}</strong></p>}
      {kind==='replace'?<><p>Новый файл займёт место исходного с прежним именем. Исходный файл переместится в закрытую корзину библиотеки.</p>
        <p className="library-management-warning">Ссылки, привязанные к идентичности исходного файла, могут стать недоступны. История версий не ведётся.</p>
        <label className="field">Новый файл<input type="file" disabled={busy||!current} onChange={event=>{setPicked(event.currentTarget.files?.[0]??null);setConfirmed(false)}}/></label>
        {resumable&&<p role="status">Незавершённая передача. Выберите тот же файл, чтобы продолжить с сохранённой части.</p>}
        <label><input type="checkbox" disabled={!picked||busy||!current} checked={confirmed} onChange={event=>setConfirmed(event.currentTarget.checked)}/> Подтверждаю замену исходного файла</label>
        {busy&&<div role="status"><p>{replacementProgress?.phase==='uploading'?'Передаём файл…':replacementProgress?.phase==='saving'?'Проверяем и сохраняем файл…':'Вычисляем SHA-256…'}{replacementProgress?.percent!==undefined&&` ${replacementProgress.percent}%`}</p>{replacementProgress?.percent!==undefined&&<progress max={100} value={replacementProgress.percent} aria-label="Ход замены файла"/>}</div>}
      </>:kind==='trash'?<><p>Объект будет перемещён в закрытую корзину библиотеки. Восстановление возможно, окончательное удаление недоступно.</p>
        <p className="library-management-warning">Публичные ссылки на объект временно станут недоступны; после восстановления доступ возможен только при подтверждённой идентичности и действующих правах.</p></>:<>
        <label className="field">Название<input className="input" value={name} onChange={event=>{setName(event.currentTarget.value)}} disabled={busy||!current} maxLength={255} aria-invalid={Boolean(name)&&!validManagementName(name)}/></label>
        {name&&!validManagementName(name)&&<p className="inline-alert" role="alert">Введите допустимое имя без пути, служебных символов и префиксов.</p>}
        {kind==='move'&&<ManagementDestinationPicker key={generation+':'+revision} libraryId={libraryId} origin={target.folder} excluded={target.entry.kind==='folder'?target.entry.id:undefined} generation={generation} revision={revision} disabled={busy||!current} select={setDestination}/>}
        {kind==='restore'&&<p className="muted">Исходная папка: {target.trash.path.slice(0,-1).join(' / ')||'Корень библиотеки'}. Восстановление только в неё; можно изменить имя.</p>}
        {(kind==='rename'||kind==='move'||kind==='restore')&&<p className="library-management-warning">Существующие файлы не заменяются. При совпадении имени выберите другое имя.</p>}
      </>}
      {!current&&<p className="inline-alert" role="alert">Права или индекс изменились. Закройте окно и откройте папку заново.</p>}
      {rejected&&<p className="inline-alert" role="alert">{kind==='replace'&&resumable?'Передача не завершена или результат пока неизвестен. Выберите тот же файл, чтобы продолжить, либо отмените передачу.':'Операция отклонена. Объект не изменён. Проверьте права, состояние диска и наличие имени.'}</p>}
      <div className="library-management-actions">{kind==='replace'&&(busy||resumable)&&<button type="button" className="button button--ghost" onClick={cancelReplacement}>Отменить передачу</button>}<button type="button" className="button button--ghost" disabled={busy} onClick={close}>Отмена</button>
       <button type="submit" className={kind==='trash'||kind==='replace'?'button button--danger':'button button--primary'} disabled={!permitted}>{busy?'Проверяем…':actions[kind]}</button></div>
    </form>
  </ManagementDialogShell>
}

function ManagementDestinationPicker({libraryId,origin,excluded,generation,revision,disabled,select}:{libraryId:string;origin:ManagementFolder;excluded?:string;generation:string;revision:string;disabled:boolean;select(value:ManagementFolder|null):void}){
  const [trail,setTrail]=useState<ManagementFolder[]>([origin])
  const [atRoot,setAtRoot]=useState(false)
  const [page,setPage]=useState<DestinationPage|null>(null)
  const [offset,setOffset]=useState(0),[attempt,setAttempt]=useState(0),[error,setError]=useState(false)
  const parent=atRoot?undefined:trail[trail.length-1]?.id
  // Only names from a currently authorized listing and opaque folder IDs.
  // Never pick a destination until its own page confirms canManage and exact generation.
  useEffect(()=>{
    const controller=new AbortController()
    void apiRequest<DestinationPage>({url:`/external-libraries/${libraryId}/entries`,params:{parent,offset},signal:controller.signal}).then(value=>{
      if(controller.signal.aborted)return
      if(!readyManagement(value)||value.generation!==generation||value.revision!==revision||!Array.isArray(value.entries)||value.entries.length>100||value.entries.some(entry=>!entry||!opaqueFolder.test(entry.id)||typeof entry.name!=='string'||!['folder','file'].includes(entry.kind))){setError(true);return}
      setPage(value)
      select(parent&&value.canManage===true&&parent!==excluded?{id:parent,name:value.folderName??'Текущая папка'}:null)
    },()=>{if(!controller.signal.aborted)setError(true)})
    return()=>controller.abort()
  },[libraryId,parent,offset,attempt,generation,revision,excluded,select])
  function reset(){setPage(null);setError(false);setOffset(0);select(null)}
  function open(entry:ManagementEntry){if(!opaqueFolder.test(entry.id)||entry.id===excluded)return;reset();setAtRoot(false);setTrail(old=>atRoot?[entry]:[...old,entry])}
  function back(){reset();if(trail.length>1)setTrail(old=>old.slice(0,-1));else setAtRoot(true)}
  return <section className="library-management-picker" aria-label="Папка назначения">
    <div className="library-management-picker-heading"><strong>{page?.folderName??(atRoot?'Внешняя библиотека':trail[trail.length-1]?.name)}</strong>
      {!atRoot&&<button type="button" className="text-link" disabled={disabled} onClick={back}>Назад</button>}
    </div>
    {!page&&!error&&<p role="status">Загружаем папки…</p>}
    {error&&<p className="inline-alert" role="alert">Не удалось подтвердить папку назначения. <button type="button" className="text-link" disabled={disabled} onClick={()=>{reset();setAttempt(n=>n+1)}}>Повторить</button></p>}
    {page&&parent&&page.canManage!==true&&<p className="muted">Перемещение в эту папку недоступно.</p>}
    {page&&<ul className="library-management-picker-list">{page.entries.filter(entry=>entry.kind==='folder'&&entry.id!==excluded&&opaqueFolder.test(entry.id)).map(entry=><li key={entry.id}><button type="button" disabled={disabled} onClick={()=>open(entry)}><Icon name="folder"/><span>{entry.name}</span><Icon name="chevron"/></button></li>)}</ul>}
    {page&&parent&&page.canManage===true&&<p className="muted">Выбрана текущая папка.</p>}
    {page&&offset>0&&<button type="button" className="text-link" disabled={disabled} onClick={()=>{setPage(null);select(null);setOffset(Math.max(0,offset-100))}}>Предыдущая страница</button>}
    {page&&typeof page.nextOffset==='number'&&Number.isSafeInteger(page.nextOffset)&&page.nextOffset>offset&&<button type="button" className="text-link" disabled={disabled} onClick={()=>{setPage(null);select(null);setOffset(page.nextOffset!)}}>Следующие папки</button>}
  </section>
}

export function LibraryTrashDialog({libraryId,generation,revision,busy,close,restore}:{libraryId:string;generation:string;revision:string;busy:boolean;close():void;restore(entry:TrashEntry):void}){
  const [entries,setEntries]=useState<TrashEntry[]|null>(null),[error,setError]=useState(false),[attempt,setAttempt]=useState(0)
  const [offset,setOffset]=useState(0),[nextOffset,setNextOffset]=useState<number|null>(null),[loading,setLoading]=useState(true)
  useEffect(()=>{
    const controller=new AbortController()
    const fail=()=>{setEntries(null);setNextOffset(null);setError(true);setLoading(false)}
    void apiRequest<{entries:TrashEntry[];generation:string;revision:string;nextOffset:number|null}>({url:`/external-libraries/${libraryId}/trash`,params:{offset},signal:controller.signal}).then(result=>{
      if(controller.signal.aborted)return
      if(!result||result.generation!==generation||result.revision!==revision||!Array.isArray(result.entries)||result.entries.length>100||result.nextOffset!==null&&(!Number.isSafeInteger(result.nextOffset)||result.nextOffset<=offset)||result.entries.some(item=>!item||!managementUuid.test(item.trashId)||!opaqueFolder.test(item.destinationFolderId)||!validManagementName(item.name)||!Array.isArray(item.path)||item.path.some(part=>typeof part!=='string')||!['file','folder'].includes(item.kind)||!Number.isFinite(Date.parse(item.trashedAt)))){fail();return}
      if(new Set(result.entries.map(item=>item.trashId)).size!==result.entries.length){fail();return}
      // Use a bounded page rather than retaining unbounded history; a filtered
      // page may legitimately be empty while older pages still exist.
      setEntries(result.entries);setNextOffset(result.nextOffset);setLoading(false)
    },()=>{if(!controller.signal.aborted)fail()})
    return()=>controller.abort()
  },[libraryId,generation,revision,attempt,offset])
  function requestPage(next:number){setEntries(null);setNextOffset(null);setError(false);setLoading(true);setOffset(next);setAttempt(n=>n+1)}
  return <ManagementDialogShell title="Корзина библиотеки" busy={busy} close={close}>
    <p className="muted">Восстановление в исходную папку, без замены файлов. Окончательное удаление недоступно.</p>
    {loading&&<p role="status">Загружаем корзину…</p>}
    {error&&<p className="inline-alert" role="alert">Корзина недоступна или её состояние изменилось. <button type="button" className="text-link" disabled={busy} onClick={()=>requestPage(0)}>Повторить</button></p>}
    {entries?.length===0&&<p>{nextOffset===null&&offset===0?'Корзина пуста.':'На этой странице нет доступных объектов.'}</p>}
    {entries?.length?<ul className="library-management-trash">{entries.map(entry=><li key={entry.trashId}><Icon name={entry.kind==='folder'?'folder':'file'}/><span><strong>{entry.name}</strong><small>{entry.path.join(' / ')}</small><small>{new Date(entry.trashedAt).toLocaleString('ru-RU')}</small></span><button className="button button--ghost" type="button" disabled={busy||loading||error} onClick={()=>restore(entry)}>Восстановить</button></li>)}</ul>:null}
    {!loading&&!error&&(offset>0||nextOffset!==null)&&<nav className="library-management-actions" aria-label="Страницы корзины">{offset>0&&<button type="button" className="button button--ghost" disabled={busy} onClick={()=>requestPage(0)}>В начало</button>}{nextOffset!==null&&<button type="button" className="button button--ghost" disabled={busy} onClick={()=>requestPage(nextOffset)}>Показать ещё</button>}</nav>}
  </ManagementDialogShell>
}
