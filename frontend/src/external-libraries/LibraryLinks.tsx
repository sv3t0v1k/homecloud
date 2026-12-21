import { useEffect, useState, type FormEvent } from 'react'
import { apiRequest } from '../api/client'

type ExistingLink = { id: string; read: boolean; deposit: boolean; expiresAt: string }
export function LibraryLinks({ endpoint, canUpload }: { endpoint:string; canUpload:boolean }) {
  const [read,setRead]=useState(true)
  const [deposit,setDeposit]=useState(false)
  const [days,setDays]=useState(7)
  const [password,setPassword]=useState('')
  const [link,setLink]=useState('')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [existing,setExisting]=useState<ExistingLink[]>([])
  const [revision,setRevision]=useState(0)
  useEffect(()=>{
    const controller=new AbortController()
    void apiRequest<ExistingLink[]>({url:endpoint,signal:controller.signal}).then(
      (value)=>{if(!controller.signal.aborted)setExisting(value)},
      ()=>{if(!controller.signal.aborted)setError('Не удалось получить ссылки.')},
    )
    return ()=>controller.abort()
  },[endpoint,revision])

  async function create(event:FormEvent) {
    event.preventDefault()
    if(busy||(!read&&!deposit))return
    setBusy(true);setError('');setLink('')
    try {
      const result=await apiRequest<{path:string}>({method:'POST',url:endpoint,data:{read,deposit:canUpload&&deposit,days,password:password||null}})
      if(!/^\/library-share\/[a-f0-9]{64}$/.test(result.path))throw new Error('Invalid public link')
      setLink(new URL(result.path,window.location.origin).href)
      setPassword('');setRevision((n)=>n+1)
    } catch {setError('Не удалось создать ссылку. Проверьте права на папку.')}
    finally{setBusy(false)}
  }
  async function revoke(id:string) {
    if(busy)return
    setBusy(true);setError('')
    try {
      await apiRequest({method:'DELETE',url:`/external-libraries/links/${id}`})
      setRevision((n)=>n+1);setLink('')
    } catch {setError('Не удалось отозвать ссылку.')}
    finally{setBusy(false)}
  }
  return <section className="external-libraries__admin" aria-label="Гостевые ссылки">
    <h2>Гостевые ссылки</h2>
    <form className="external-libraries__policy" onSubmit={(event)=>void create(event)}>
      <label><span><input type="checkbox" checked={read} onChange={(event)=>setRead(event.currentTarget.checked)} /> Просмотр и скачивание</span></label>
      <label><span><input type="checkbox" checked={canUpload&&deposit} disabled={!canUpload} onChange={(event)=>setDeposit(event.currentTarget.checked)} /> Приём файлов без аккаунта</span></label>
      <label>Срок, дней<input type="number" min={1} max={30} value={days} onChange={(event)=>setDays(Number(event.currentTarget.value))} required /></label>
      <label>Пароль, необязательно<input type="password" autoComplete="new-password" value={password} onChange={(event)=>setPassword(event.currentTarget.value)} maxLength={64} /></label>
      <button className="button button--primary" disabled={busy||(!read&&(!deposit||!canUpload))} type="submit">Создать ссылку</button>
    </form>
    {link ? <label>Новая ссылка (скопируйте сейчас)<input readOnly value={link} onFocus={(event)=>event.currentTarget.select()} /></label> : null}
    {error ? <p className="inline-alert" role="alert">{error}</p> : null}
    {existing.map((item)=><div className="external-libraries__admin-row" key={item.id}>
      <span>{[item.read?'Просмотр':'',item.deposit?'Приём файлов':''].filter(Boolean).join(' и ')} · до {new Date(item.expiresAt).toLocaleDateString('ru-RU')}</span>
      <button className="button button--ghost" disabled={busy} type="button" onClick={()=>void revoke(item.id)}>Отозвать</button>
    </div>)}
  </section>
}
