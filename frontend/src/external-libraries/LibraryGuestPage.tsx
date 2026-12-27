import { useEffect, useState, type FormEvent } from 'react'
import { useParams } from 'react-router-dom'
import { apiRequest } from '../api/client'
import { ApiError } from '../api/errors'
import { nativeDownloadUrl } from '../files/download'
import { FileFormatIcon } from '../files/FileFormatIcon'
import { LibraryUpload } from './LibraryUpload'
import './external-libraries.css'

type GuestMode={read:boolean;deposit:boolean}
type Item={id:string;name:string;kind:'file'|'folder'}
type GuestDirectory={name:string;entries:Item[];nextOffset:number|null}

export function LibraryGuestPage() {
  const { token }=useParams()
  const valid=typeof token==='string' && /^[a-f0-9]{64}$/.test(token)
  const base=`/external-library-guest/${token??''}`
  const [mode,setMode]=useState<GuestMode|null>(null)
  const [password,setPassword]=useState('')
  const [locked,setLocked]=useState(false)
  const [error,setError]=useState('')
  const [serial,setSerial]=useState(0)
  const [busy,setBusy]=useState(false)
  const [trail,setTrail]=useState<Item[]>([])
  const [directory,setDirectory]=useState<GuestDirectory|null>(null)
  const [offset,setOffset]=useState(0)
  const parent=trail[trail.length-1]?.id

  useEffect(()=>{
    if (!valid) return
    const controller=new AbortController()
    void apiRequest<GuestMode>({url:base,skipAuth:true,withCredentials:true,signal:controller.signal}).then(
      (value)=>{if(!controller.signal.aborted){setMode(value);setLocked(false);setError('')}},
      (err:unknown)=>{if(!controller.signal.aborted){setMode(null);if(err instanceof ApiError && err.status===401){setLocked(true);setError('')}else{setError('Ссылка недоступна или срок её действия истёк.')}}},
    )
    return ()=>controller.abort()
  },[valid,base,serial])

  useEffect(()=>{
    if (!mode?.read) return
    const controller=new AbortController()
    void apiRequest<GuestDirectory>({url:base+'/entries',params:{parent,offset},skipAuth:true,withCredentials:true,signal:controller.signal}).then(
      (value)=>{if(!controller.signal.aborted)setDirectory(value)},
      ()=>{if(!controller.signal.aborted){setDirectory(null);setError('Не удалось открыть папку. Проверьте ссылку.')}},
    )
    return ()=>controller.abort()
  },[mode,base,parent,offset,serial])

  async function unlock(event:FormEvent) {
    event.preventDefault(); if(busy)return
    setBusy(true);setError('')
    try {
      await apiRequest({method:'POST',url:base+'/unlock',data:{password},withCredentials:true,skipAuth:true})
      setPassword('');setSerial((n)=>n+1)
    } catch {setError('Пароль не подошёл или ссылка недоступна.')}
    finally{setBusy(false)}
  }
  return <main className="external-libraries">
    <header className="external-libraries__head"><div>
      <p className="external-libraries__eyebrow">HomeCloud</p>
      <h1>{mode?.read && directory ? directory.name : mode?.deposit && !mode.read ? 'Приём файлов' : 'Общая библиотека'}</h1>
    </div></header>
    {(!valid || error) ? <p role="alert" className="inline-alert">{error || 'Ссылка недоступна.'}</p> : null}
    {locked && valid ? <form className="external-libraries__form" onSubmit={(event)=>void unlock(event)}>
      <label className="field">Пароль ссылки<input className="input" type="password" value={password} onChange={(event)=>setPassword(event.currentTarget.value)} autoComplete="off" required /></label>
      <button className="button button--primary" type="submit" disabled={busy}>Открыть доступ</button>
    </form> : null}
    {valid && !mode && !locked && !error ? <p role="status">Проверяем ссылку…</p> : null}
    {mode?.deposit ? <LibraryUpload key={base} path={base+'/upload'} guest onUploaded={()=>{if(mode.read)setSerial((n)=>n+1)}} /> : null}
    {mode?.read && directory ? <section className="external-libraries__list" aria-label="Файлы для скачивания">
      <nav className="external-libraries__crumbs" aria-label="Путь библиотеки">
        <button className="button button--ghost" type="button" onClick={()=>{setTrail([]);setOffset(0);setDirectory(null)}} disabled={trail.length===0&&offset===0}>Главная папка</button>
        {trail.map((item,index)=><button key={item.id} className="button button--ghost" type="button" onClick={()=>{setTrail(trail.slice(0,index+1));setOffset(0);setDirectory(null)}} disabled={index===trail.length-1&&offset===0}>{item.name}</button>)}
      </nav>
      {directory.entries.map((item) => item.kind==='folder'
        ? <button className="external-libraries__row" type="button" key={item.id} onClick={()=>{setTrail([...trail,item]);setOffset(0);setDirectory(null)}}><FileFormatIcon name={item.name} isFolder className="external-libraries__row-icon" /><span>{item.name}</span></button>
        : <a className="external-libraries__row" key={item.id} href={nativeDownloadUrl(`${base}/files/${item.id}`)} rel="noreferrer"><FileFormatIcon name={item.name} className="external-libraries__row-icon" /><span>{item.name}</span></a>)}
      {directory.entries.length===0?<p>В папке пока нет файлов.</p>:null}
      <div className="external-libraries__actions">
        {offset>0?<button className="button button--ghost" type="button" onClick={()=>{setOffset(Math.max(0,offset-100));setDirectory(null)}}>Назад</button>:null}
        {directory.nextOffset!==null?<button className="button button--ghost" type="button" onClick={()=>{setOffset(directory.nextOffset!);setDirectory(null)}}>Дальше</button>:null}
      </div>
    </section>:null}
  </main>
}
