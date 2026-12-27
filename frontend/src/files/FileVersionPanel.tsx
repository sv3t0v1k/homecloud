import { useEffect, useRef, useState } from 'react'
import { ApiError } from '../api/errors'
import { tokenStorage } from '../auth/tokenStorage'
import { formatBytes } from '../ui/formatBytes'
import { Icon } from '../ui/Icon'
import { deleteFileVersion, getFileVersions, restoreFileVersion, setFileVersionLimit, type FileVersions, type HistoricalVersion } from './fileVersionsApi'
import type { UploadQueue } from './uploadQueue'

function versionError(error:unknown):string {
  if(error instanceof ApiError){
    if(error.code==='FILE_VERSION_LIMIT')return 'Лимит версий исчерпан. Удалите предыдущую версию или увеличьте лимит.'
    if(error.code==='FILE_VERSION_CHANGED')return 'Файл уже изменился. Обновите историю.'
    if(error.code==='FILE_VERSION_REQUEST_ABORTED')return 'Проверка содержимого остановлена по времени. Повторите операцию.'
    if(error.code==='FILE_VERSION_BUSY')return 'С файлом выполняется операция. Дождитесь окончания.'
    if(error.code==='FILE_VERSION_INTEGRITY'||error.code==='FILE_VERSION_UNATTESTED')return 'Не удалось безопасно проверить содержимое. Файл не изменён.'
    if(error.status===404)return 'Файл или версия больше недоступны.'
    if(error.status===429)return 'Сервер проверяет другие файлы. Повторите немного позже.'
    if(error.kind==='network')return 'Нет связи с сервером. Повторите запрос, не выбирая другую версию.'
  }
  return 'Не удалось выполнить операцию с версиями.'
}
function versionDate(value:string) { const date=new Date(value);return Number.isNaN(date.getTime())?'Дата неизвестна':date.toLocaleString('ru-RU',{dateStyle:'medium',timeStyle:'short'}) }
export function FileVersionPanel({fileId,currentUpdatedAt,queue,destinationPath,onChanged,onClose}:{fileId:number;currentUpdatedAt?:string;queue:UploadQueue;destinationPath:string;onChanged():void;onClose():void}) {
  const [history,setHistory]=useState<FileVersions|null>(null)
  const [limit,setLimit]=useState('3')
  const [loading,setLoading]=useState(true)
  const [working,setWorking]=useState(false)
  const [error,setError]=useState<string|null>(null)
  const [notice,setNotice]=useState<string|null>(null)
  const [source,setSource]=useState<{file:File;target:FileVersions}|null>(null)
  const picker=useRef<HTMLInputElement>(null)
  const [confirm,setConfirm]=useState<{kind:'restore'|'delete';version:HistoricalVersion;requestId:string;target:FileVersions}|null>(null)
  const [revision,setRevision]=useState(0)
  const owner=useRef(tokenStorage.getOwnerGeneration())
  const active=useRef(true)
  const busyRef=useRef(false)
  useEffect(()=>{active.current=true;return()=>{active.current=false}},[])
  useEffect(()=>{
    const controller=new AbortController();setLoading(true);setError(null)
    void getFileVersions(fileId,controller.signal).then(result=>{if(!controller.signal.aborted){setHistory(result);setLimit(String(result.limit))}}).catch(cause=>{if(!controller.signal.aborted)setError(versionError(cause))}).finally(()=>{if(!controller.signal.aborted)setLoading(false)})
    return()=>controller.abort()
  },[fileId,revision])
  const full=history!==null&&history.versions.length+1>=history.limit
  const blocked=working||loading||!history||history.busy
  const numericLimit=Number(limit)
  async function mutate(intent=confirm){
    if(!intent||busyRef.current)return
    busyRef.current=true;setConfirm(intent);setWorking(true);setError(null);setNotice(null)
    try{
      if(intent.kind==='restore')await restoreFileVersion(intent.target,intent.version.id,intent.requestId,owner.current)
      else{const result=await deleteFileVersion(intent.target,intent.version.id,intent.requestId,owner.current);if(active.current)setNotice(result.cleanupPending?'Версия удалена. Место освободится после проверки и очистки.':'Версия удалена.')}
      if(active.current){setConfirm(null);setRevision(value=>value+1);onChanged()}
    }catch(cause){if(active.current)setError(versionError(cause))}
    finally{busyRef.current=false;if(active.current)setWorking(false)}
  }
  async function changeLimit(){
    if(!history||busyRef.current||!Number.isInteger(numericLimit)||numericLimit<1||numericLimit>100)return
    busyRef.current=true;setWorking(true);setError(null)
    try{await setFileVersionLimit(numericLimit,owner.current);if(active.current)setRevision(value=>value+1)}catch(cause){if(active.current)setError(versionError(cause))}
    finally{busyRef.current=false;if(active.current)setWorking(false)}
  }
  function replace(){
    if(!history||!source||blocked||full||source.file.size===0)return
    if(source.target.fileId!==history.fileId||source.target.name!==history.name||source.target.parentId!==history.parentId||source.target.generation!==history.generation){setSource(null);setError('Файл изменился. Выберите новую версию ещё раз.');return}
    try{queue.enqueueReplacement(source.file,{fileId:source.target.fileId,name:source.target.name,generation:source.target.generation,parentId:source.target.parentId??undefined},destinationPath);onClose()}
    catch(cause){setError(cause instanceof Error?cause.message:versionError(cause))}
  }
  return <div className="file-version-panel">
    {loading?<p className="muted" role="status">Проверяем историю версий…</p>:null}
    {error?<p className="inline-alert" role="alert">{error}</p>:null}
    {notice?<p className="muted" role="status">{notice}</p>:null}
    {history?<>
      <div className="version-summary"><strong className="version-object-name" title={history.name}>{history.name}</strong><span className="muted">{history.versions.length+1} из {history.limit} версий</span></div>
      {history.busy?<p className="muted" role="status">Файл занят. Дождитесь завершения загрузки или очистки.</p>:null}
      <div className="version-history-row current version-current"><span><strong>Текущая версия</strong><small>{formatBytes(history.size)}{currentUpdatedAt?' · '+versionDate(currentUpdatedAt):''}</small></span><Icon name="check" /></div>
      {!confirm?<div className="version-replace">
        <p className="muted">{full?'Лимит исчерпан. Удалите предыдущую версию или увеличьте лимит.':'Имя, папка и ссылки сохранятся. Текущее содержимое станет предыдущей версией.'}</p>
        <input ref={picker} className="sr-only" aria-label="Выбрать новый файл" tabIndex={-1} type="file" disabled={blocked||full} onChange={event=>{const file=event.target.files?.[0];setSource(file?{file,target:history}:null);event.target.value=''}} />
        <button className={source?"button button--ghost":"button button--primary"} type="button" disabled={blocked||full} onClick={()=>picker.current?.click()}><Icon name="upload" />{source?'Выбрать другой файл':'Загрузить новую версию'}</button>
        {source?<div className="version-upload-selection"><p className="version-object-name" title={source.file.name}>{source.file.name} · {formatBytes(source.file.size)}</p><div className="dialog-actions"><button className="button button--ghost" type="button" onClick={()=>setSource(null)}>Отмена</button><button className="button button--primary" type="button" disabled={blocked||full||source.file.size===0} onClick={replace}>Подтвердить новую версию</button></div></div>:null}
      </div>:null}
      <h4 className="version-section-heading">Предыдущие версии</h4>
      <ul className="version-history-list">
        {history.versions.map(version=><li className="version-history-row" key={version.id}><span><strong>{versionDate(version.createdAt)}</strong><small>{formatBytes(version.size)}{!version.verified?' · не проверена':''}</small></span><div className="version-history-actions"><button className="icon-button" type="button" title="Восстановить" aria-label={`Восстановить версию ${versionDate(version.createdAt)}`} disabled={blocked||!version.verified||!history.generation} onClick={()=>void mutate({kind:'restore',version,requestId:crypto.randomUUID(),target:history})}><Icon name="undo" /></button><button className="icon-button" type="button" title="Удалить" aria-label={`Удалить версию ${versionDate(version.createdAt)}`} disabled={blocked||!version.verified||!history.generation} onClick={()=>setConfirm({kind:'delete',version,requestId:crypto.randomUUID(),target:history})}><Icon name="trash" /></button></div></li>)}
      </ul>
      {history.versions.length===0?<p className="muted">Предыдущих версий пока нет.</p>:null}
      {confirm?<div className="version-confirmation"><p>{confirm.kind==='restore'?'Выбранная версия станет текущей. Нынешняя сохранится в истории; квота не изменится.':'Удалить эту предыдущую версию навсегда? Текущий файл останется.'}</p><div className="dialog-actions"><button className="button button--ghost" disabled={working} type="button" onClick={()=>setConfirm(null)}>Отмена</button><button className={`button ${confirm.kind==='delete'?'button--danger':'button--primary'}`} type="button" disabled={working} onClick={()=>void mutate()}>{working?'Проверяем…':confirm.kind==='restore'?'Восстановить':'Удалить навсегда'}</button></div></div>:null}
      <div className="version-limit"><label className="field-label" htmlFor="version-limit-input">Лимит версий на файл</label><input id="version-limit-input" className="input" type="number" min="1" max="100" value={limit} disabled={blocked} onChange={event=>setLimit(event.target.value)} /><button className="button button--ghost" type="button" disabled={blocked||numericLimit===history.limit||!Number.isInteger(numericLimit)||numericLimit<1||numericLimit>100} onClick={()=>void changeLimit()}>Сохранить</button></div>
      <p className="muted version-hint">Лимит включает текущую версию и действует на ваш аккаунт. Все версии занимают место; автоматически не удаляются.</p>
    </>:null}
    <div className="dialog-actions"><button className="button button--ghost" type="button" disabled={loading||working} onClick={()=>setRevision(value=>value+1)}>Обновить</button></div>
  </div>
}
