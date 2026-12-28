import { useEffect, useRef, useState } from 'react'
import { tokenStorage } from '../auth/tokenStorage'
import { ApiError } from '../api/errors'
import { createPrivateShare, outgoing, revokePrivateShare, type PrivateShareItem } from './api'
import { InitialsAvatar } from '../ui/InitialsAvatar'

const validEmail=(value:string)=>value.length<=254&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
function failure(error:unknown){
  if(error instanceof ApiError){
    if(error.status===429)return 'Слишком много запросов. Попробуйте позже.'
    if(error.status===404||error.status===400||error.status===409)return 'Не удалось предоставить доступ. Проверьте точный email и доступность объекта.'
    if(error.status===401||error.status===403)return 'Доступ к операции недоступен.'
  }
  return 'Не удалось обновить личный доступ. Попробуйте ещё раз.'
}
export function PrivateAccessPanel({fileId}:{fileId:number}){
  const owner=useRef(tokenStorage.getOwnerGeneration()).current
  const lifetime=useRef<AbortController|null>(null)
  const lock=useRef(false)
  const [email,setEmail]=useState(''),[rows,setRows]=useState<PrivateShareItem[]>([]),[cursor,setCursor]=useState<string|null>(null)
  const [loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('')
  function alive(controller:AbortController){return !controller.signal.aborted&&tokenStorage.getOwnerGeneration()===owner}
  async function load(controller:AbortController,next?:string){
    setLoading(true);setError('')
    try{const result=await outgoing(fileId,owner,controller.signal,next);if(alive(controller)){setRows(prev=>next?[...prev,...result.items]:result.items);setCursor(result.nextCursor)}}catch(cause){if(alive(controller))setError(failure(cause))}finally{if(alive(controller))setLoading(false)}
  }
  useEffect(()=>{
    const controller=new AbortController();lifetime.current=controller
    const stop=tokenStorage.onOwnerChange(()=>{controller.abort();setRows([]);setEmail('');setCursor(null);setError('');setNotice('');setBusy(false);setLoading(false)})
    void load(controller)
    return()=>{stop();controller.abort();lifetime.current=null}
    // Component is keyed by target in ShareDialog; only create a new request for target lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[fileId])
  async function mutate(action:'create'|'revoke',id?:string){
    const controller=lifetime.current
    if(!controller||!alive(controller)||lock.current||loading||(action==='create'&&!validEmail(email.trim())))return
    lock.current=true;setBusy(true);setNotice('');setError('')
    try{
      if(action==='create'){await createPrivateShare(fileId,email.trim(),owner,controller.signal);if(alive(controller)){setEmail('');setNotice('Личный доступ предоставлен.')}}
      else{await revokePrivateShare(id!,owner,controller.signal);if(alive(controller)){setRows(prev=>prev.filter(item=>item.id!==id));setNotice('Доступ отозван.')}}
      if(alive(controller))await load(controller)
    }catch(cause){if(alive(controller))setError(failure(cause))}finally{lock.current=false;if(alive(controller))setBusy(false)}
  }
  const active=rows.filter(item=>item.revokedAt===null)
  return <section className="private-access-panel" aria-label="Личный доступ">
    <p className="share-policy-description">Доступ только для зарегистрированного пользователя. Просмотр и скачивание без создания копии.</p>
    <form className="private-access-form" onSubmit={event=>{event.preventDefault();void mutate('create')}}>
      <label className="field">Email получателя<input className="input" type="email" autoComplete="off" required maxLength={254} value={email} onChange={event=>setEmail(event.target.value)} disabled={busy}/></label>
      <button className="button button--primary" disabled={!validEmail(email.trim())||busy||loading} type="submit">Предоставить доступ</button>
    </form>
    <p className="muted">Файл остаётся у вас. В корзине он недоступен; если восстановить его, доступ возобновится, пока не отозван.</p>
    {notice&&<p role="status" className="alert alert--success">{notice}</p>}
    {error&&<p role="alert" className="alert alert--danger">{error}</p>}
    <div className="section-heading"><h4>Кому предоставлен доступ</h4></div>
    {loading&&<p role="status">Загружаем доступы…</p>}
    {!loading&&!error&&!active.length&&<p className="empty-state">{cursor?'На этой странице нет активных доступов.':'Личный доступ пока никому не предоставлен.'}</p>}
    <ul className="private-access-list">{active.map(item=><li key={item.id} className="private-access-row"><InitialsAvatar name={item.recipientName??item.recipientEmail??'Пользователь'}/><div className="private-access-person"><strong>{item.recipientName??'Пользователь'}</strong><small>{item.recipientEmail}</small><small className="muted">Только чтение</small></div><button type="button" className="button button--danger" disabled={busy||loading} aria-label={`Отозвать доступ: ${item.recipientName??'Пользователь'}`} onClick={()=>void mutate('revoke',item.id)}>Отозвать</button></li>)}</ul>
    {cursor&&<button type="button" disabled={loading||busy} className="button button--ghost" onClick={()=>{if(lifetime.current)void load(lifetime.current,cursor)}}>Показать ещё</button>}
    {error&&!loading&&<button type="button" className="text-link" onClick={()=>{if(lifetime.current)void load(lifetime.current)}}>Повторить</button>}
  </section>
}
