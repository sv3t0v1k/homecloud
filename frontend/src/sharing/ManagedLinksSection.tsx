import { useEffect, useRef, useState } from 'react'
import { apiRequest } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { publicShareUrl } from './api'
import { QrCodeImage } from '../ui/QrCodeImage'
import { Icon } from '../ui/Icon'
import './managed-links.css'

const statuses = { active:'Действует', expired:'Истекла', limit:'Лимит исчерпан', revoked:'Отозвана', unavailable:'Недоступна' } as const
type LinkStatus = keyof typeof statuses
type Source='personal'|'external'
type Item = {id:number|string;kind:Source;name:string|null;status:LinkStatus;isFolder:boolean;allowUpload:boolean;canRead?:boolean;protected:boolean;expiresAt:string|null;createdAt:string;downloadCount:string|null;maxDownloads:string|null;revocable:boolean;token?:string}
type Page={items:Item[];nextCursor:number|string|null}
const decimal=(v:unknown)=>typeof v==='string'&&/^[0-9]{1,20}$/.test(v)
function decode(raw:unknown,source:Source):Page {
  const page=raw as Page
  const validId=(id:unknown)=>source==='personal'?Number.isSafeInteger(id)&&Number(id)>0:typeof id==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)
  if(!page||!Array.isArray(page.items)||page.items.length>25||(page.nextCursor!==null&&!validId(page.nextCursor)))throw new Error('Invalid response')
  for(const item of page.items) {
    if(!item||item.kind!==source||!validId(item.id)||!Object.prototype.hasOwnProperty.call(statuses,item.status)||(item.name!==null&&typeof item.name!=='string')||
       !['isFolder','allowUpload','protected','revocable'].every(key=>typeof item[key as keyof Item]==='boolean')||
       typeof item.createdAt!=='string'||!Number.isFinite(Date.parse(item.createdAt))||
       (item.expiresAt!==null&&(typeof item.expiresAt!=='string'||!Number.isFinite(Date.parse(item.expiresAt))))||
       (source==='external'?(typeof item.canRead!=='boolean'||item.downloadCount!==null||item.maxDownloads!==null||item.token!==undefined):
         (!decimal(item.downloadCount)||(item.maxDownloads!==null&&!decimal(item.maxDownloads))||
         (item.status==='active'?(typeof item.token!=='string'||!item.token||item.token.length>255):item.token!==undefined))))throw new Error('Invalid response')
  }
  return page
}
const endpoint=(source:Source)=>source==='personal'?'/sharing/managed':'/external-libraries/managed-links'
const live=(item:Item)=>item.status==='active'&&(item.expiresAt===null||Date.parse(item.expiresAt)>Date.now())
const expiration=(date:string|null)=>date===null?'Без срока':'До '+new Date(date).toLocaleDateString('ru-RU')
function accessDescription(item:Item) {
  if(item.status==='revoked'||item.status==='expired'||(item.expiresAt!==null&&Date.parse(item.expiresAt)<=Date.now()))return 'Доступ закрыт'
  if(item.status==='unavailable')return 'Ссылка сейчас недоступна'
  if(item.kind==='personal'&&item.status==='limit')return 'Лимит скачиваний исчерпан; ссылка не отозвана'+(item.isFolder&&item.allowUpload?'. Загрузка может быть разрешена':'')
  if(item.kind==='external')return item.canRead?(item.allowUpload?'Просмотр и загрузка':'Просмотр / скачивание'):'Только загрузка'
  return item.allowUpload?'Разрешена загрузка':'Просмотр / скачивание'
}

export function ManagedLinksSection({onMutationBusyChange}:{onMutationBusyChange(value:boolean):void}) {
  const owner=useRef(tokenStorage.getOwnerGeneration())
  const pending=useRef<AbortController|null>(null)
  const mutation=useRef<AbortController|null>(null)
  const [ownerLost,setOwnerLost]=useState(false)
  const [source,setSource]=useState<Source>('personal')
  const [status,setStatus]=useState<LinkStatus|'all'>('all')
  const [draft,setDraft]=useState('')
  const [search,setSearch]=useState('')
  const [cursors,setCursors]=useState<(string|number|null)[]>([null])
  const [reload,setReload]=useState(0)
  const [page,setPage]=useState<Page|null>(null)
  const [error,setError]=useState('')
  const [notice,setNotice]=useState('')
  const [confirm,setConfirm]=useState<Item|null>(null)
  const [qr,setQr]=useState<Item|null>(null)
  const [busy,setBusy]=useState(false)
  const cursor=cursors[cursors.length-1]??null
  useEffect(()=>{
    const clear=tokenStorage.onOwnerChange(()=>{
      pending.current?.abort();mutation.current?.abort();setOwnerLost(true);setPage(null);setConfirm(null);setQr(null);setError('');setNotice('')
    })
    return ()=>{clear();pending.current?.abort();mutation.current?.abort()}
  },[])
  useEffect(()=>{
    if(owner.current!==tokenStorage.getOwnerGeneration()||ownerLost)return
    const controller=new AbortController();pending.current=controller
    void apiRequest<unknown>({url:endpoint(source),signal:controller.signal,ownerGenerationUsed:owner.current,params:{status,q:search,limit:'25',...(cursor===null?{}:{cursor:String(cursor)})},timeout:10_000}).then(data=>{
      if(!controller.signal.aborted&&owner.current===tokenStorage.getOwnerGeneration()){setPage(decode(data,source));setError('')}
    }).catch(()=>{
      if(!controller.signal.aborted&&owner.current===tokenStorage.getOwnerGeneration()){setError('Не удалось загрузить ссылки. Повторите попытку.');setPage(null)}
    })
    return ()=>controller.abort()
  },[source,status,search,cursor,reload,ownerLost])
  function reset() {pending.current?.abort();setPage(null);setError('');setNotice('');setQr(null);setConfirm(null);setCursors([null])}
  async function copy(item:Item) {
    if(!live(item)||item.kind!=='personal'||!item.token||owner.current!==tokenStorage.getOwnerGeneration())return
    try {
      await navigator.clipboard.writeText(publicShareUrl(item.token))
      if(owner.current===tokenStorage.getOwnerGeneration())setNotice('Ссылка скопирована.')
    }catch{if(owner.current===tokenStorage.getOwnerGeneration())setError('Не удалось скопировать ссылку.')}
  }
  async function revoke() {
    if(!confirm?.revocable||mutation.current||owner.current!==tokenStorage.getOwnerGeneration())return
    const item=confirm
    const controller=new AbortController();mutation.current=controller;setBusy(true);onMutationBusyChange(true);setNotice('');setError('')
    try {
      await apiRequest({method:'DELETE',url:item.kind==='personal'?'/sharing/'+item.id:'/external-libraries/links/'+encodeURIComponent(String(item.id)),signal:controller.signal,ownerGenerationUsed:owner.current,timeout:10_000})
      if(!controller.signal.aborted&&owner.current===tokenStorage.getOwnerGeneration()) {
        reset();setNotice('Доступ закрыт.');setReload(v=>v+1)
      }
    } catch { if(!controller.signal.aborted&&owner.current===tokenStorage.getOwnerGeneration())setError('Не удалось подтвердить отзыв ссылки. Повторите проверку.') }
    finally {if(mutation.current===controller){mutation.current=null;setBusy(false);onMutationBusyChange(false)}}
  }
  function changePage(next:(string|number|null)[]) {reset();setCursors(next)}
  return <section className="account-section managed-links" aria-labelledby="managed-links-heading">
    <header className="managed-links-header"><h3 id="managed-links-heading">Мои ссылки</h3><button className="liquid-icon-control" type="button" aria-label="Обновить ссылки" disabled={busy||ownerLost} onClick={()=>{reset();setReload(v=>v+1)}}><Icon name="refresh"/></button></header>
    <p className="account-hint">Управляйте выданными вами публичными ссылками. Счётчик показывает допущенные скачивания, а не число завершённых передач.</p>
    {ownerLost?<p role="status">Сеанс изменился. Откройте настройки заново.</p>:<>
      <div className="storage-analyzer-tabs" role="group" aria-label="Источник ссылок">
        <button type="button" aria-pressed={source==='personal'} disabled={busy} onClick={()=>{if(source!=='personal'){reset();setSource('personal')}}}>Личные файлы</button>
        <button type="button" aria-pressed={source==='external'} disabled={busy} onClick={()=>{if(source!=='external'){reset();setSource('external')}}}>Внешние библиотеки</button>
      </div>
      <form className="managed-links-filters" onSubmit={event=>{event.preventDefault();reset();setSearch(draft.trim());setReload(v=>v+1)}}>
        <label className="field">Поиск по названию<input className="input" type="search" maxLength={200} disabled={busy} value={draft} onChange={event=>setDraft(event.target.value)} placeholder={source==='external'?'Название или ID':'Название файла'}/></label>
        <button className="button button--ghost" disabled={busy} type="submit">Найти</button>
      </form>
      <label className="field">Статус<select className="input" value={status} disabled={busy} onChange={event=>{reset();setStatus(event.target.value as LinkStatus|'all')}}>
        <option value="all">Все ссылки</option>{Object.entries(statuses).map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </select></label>
      {source==='external'?<p className="account-hint">Ссылки внешних библиотек выдаются один раз; повторное копирование, QR и статистика скачиваний недоступны. Поиск проходит по всей доступной истории порциями до 100 ссылок. Если поиск не завершён, нажмите «Дальше».</p>:null}
      {page?<ul className="managed-links-list">{page.items.map(item=><li key={item.id}>
        <div className="managed-link-main"><div className="managed-link-name"><Icon name={item.isFolder?'folder':'link'}/><strong>{item.name??(item.kind==='external'?'Внешняя ссылка · '+String(item.id).slice(-8):'Недоступный объект')}</strong></div><span className="managed-link-status" data-status={item.status}>{live(item)?statuses.active:item.status==='active'?statuses.expired:statuses[item.status]}</span></div>
        <div className="managed-link-details"><span>Создана {new Date(item.createdAt).toLocaleDateString('ru-RU')}</span><span>{expiration(item.expiresAt)}</span><span>{item.protected?'С паролем':'Без пароля'}</span><span>{accessDescription(item)}</span></div>
        {item.downloadCount!==null?<div className="managed-link-count"><span>Допущено скачиваний</span><strong>{item.downloadCount}{item.maxDownloads===null?'':' из '+item.maxDownloads}</strong></div>:null}
        <div className="managed-link-actions">
          {item.kind==='personal'&&live(item)&&item.token?<><button className="button button--ghost" type="button" disabled={busy} onClick={()=>void copy(item)}>Копировать ссылку</button><button className="button button--ghost" type="button" disabled={busy} aria-expanded={qr?.id===item.id} onClick={()=>setQr(qr?.id===item.id?null:item)}><Icon name="qr"/>QR-код</button></>:null}
          {item.revocable?<button className="button button--ghost" type="button" disabled={busy} onClick={()=>{setConfirm(item);setQr(null)}}>Закрыть доступ</button>:null}
        </div>
        {qr?.id===item.id&&item.kind==='personal'&&live(item)&&item.token?<QrCodeImage value={publicShareUrl(item.token)} label="QR-код публичной ссылки"/>:null}
        {confirm?.id===item.id?<div className="managed-link-confirm" role="group" aria-label="Подтверждение отзыва"><p>Получатели потеряют доступ по этой ссылке. Исходный файл или папка останутся на месте.</p><div className="managed-link-actions"><button className="button button--danger" type="button" disabled={busy} onClick={()=>void revoke()}>Подтвердить закрытие</button><button className="button button--ghost" type="button" disabled={busy} onClick={()=>setConfirm(null)}>Отмена</button></div></div>:null}
      </li>)}</ul>:!error?<p role="status">Загружаем ссылки…</p>:null}
      {page?.items.length===0?<p className="account-hint">{page.nextCursor!==null?'В этой порции совпадений нет. Нажмите «Дальше», чтобы продолжить поиск.':'Нет ссылок по выбранным условиям.'}</p>:null}
      {page?<div className="managed-links-pagination" aria-label="Страницы ссылок"><button type="button" className="button button--ghost" disabled={busy||cursors.length===1} onClick={()=>changePage(cursors.slice(0,-1))}>Назад</button><span>Страница {cursors.length}</span><button type="button" className="button button--ghost" disabled={busy||page.nextCursor===null} onClick={()=>changePage([...cursors,page.nextCursor])}>Дальше</button></div>:null}
      {error?<p role="alert">{error}</p>:null}{notice?<p role="status">{notice}</p>:null}
    </>}
  </section>
}
