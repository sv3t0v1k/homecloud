import { useEffect, useRef, useState, type FormEvent } from 'react'
import { apiRequest } from '../api/client'
import { ApiError } from '../api/errors'
import { useSession } from '../auth/SessionContext'
import { tokenStorage } from '../auth/tokenStorage'
import { hashFileSha256 } from '../files/wholeSha256'
import { formatBytes } from '../ui/formatBytes'

const maxBytes=1024**3
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
type State='ready'|'waiting'|'inspect'|'partial'|'prepared'|'retry-publish'|'verify-publish'|'reconcile'|'conflict'|'done'|'cancelled'
type Receipt={operationId:string;name:string;size:string;revision:string;state:State;indexed?:boolean}
const states:State[]=['ready','waiting','inspect','partial','prepared','retry-publish','verify-publish','reconcile','conflict','done','cancelled']
function verified(value:unknown,operation:string):Receipt{
  if(!value||typeof value!=='object')throw Error()
  const v=value as Receipt
  if(v.operationId!==operation||typeof v.name!=='string'||!v.name||typeof v.size!=='string'||!/^(0|[1-9][0-9]{0,9})$/.test(v.size)||Number(v.size)>maxBytes||
    typeof v.revision!=='string'||!/^(0|[1-9][0-9]{0,18})$/.test(v.revision)||!states.includes(v.state)||
    (v.indexed!==undefined&&typeof v.indexed!=='boolean'))throw Error()
  return v
}
const stateText:Record<State,string>={
  ready:'Файл ещё не записан. Выберите тот же исходный файл.',
  waiting:'Запись ещё не подтверждена. Не отправляйте файл повторно. Проверьте эту операцию.',
  inspect:'Необходимо проверить состояние ранее начатой записи.',
  partial:'Осталась неполная запись. Повторная загрузка заблокирована. Обратитесь к администратору.',
  prepared:'Файл проверен. Нужно завершить добавление в папку.',
  'retry-publish':'Файл проверен и готов к завершению. Запросите новый допуск.',
  'verify-publish':'Добавление не подтверждено. Проверьте уже начатую операцию.',
  reconcile:'Проверяем, что файл добавлен полностью и доступен без промежуточных копий.',
  conflict:'В папке уже есть файл с таким именем. Существующий файл не изменён. Обратитесь к администратору.',
  done:'Файл добавлен.',
  cancelled:'Пустая загрузка отменена. Файлы на диске не изменены.',
}
type Props={path:string;onUploaded():void;onBusyChange?(busy:boolean):void}
export function NfsAppendUpload(props:Props){
  const {user}=useSession()
  return user?<NfsAppendUploadForm key={user.id+':'+props.path} {...props} ownerId={String(user.id)}/>:null
}
export function NfsAppendUploadForm({path,ownerId,onUploaded,onBusyChange}:Props&{ownerId:string}){
  // Persist only the opaque operation pointer scoped to owner and folder,
  // never filenames, source bytes, credentials or autostart instructions.
  const key='homecloud.nfsAppend.operation:'+ownerId+':'+path
  const getPointer=()=>{try{const id=sessionStorage.getItem(key);return id&&uuid.test(id)?id:null}catch{return null}}
  const [operation,setOperation]=useState(getPointer)
  const [receipt,setReceipt]=useState<Receipt|null>(null)
  const [file,setFile]=useState<File|null>(null)
  const [busy,setBusy]=useState(false),[label,setLabel]=useState(''),[progress,setProgress]=useState<number|null>(null)
  const [error,setError]=useState('')
  const flight=useRef<AbortController|null>(null)
  const mounted=useRef(true)
  const inputRef=useRef<HTMLInputElement>(null)
  const notify=useRef(onUploaded);notify.current=onUploaded
  const busyNotice=useRef(onBusyChange);busyNotice.current=onBusyChange
  useEffect(()=>{
    mounted.current=true
    const unsub=tokenStorage.onOwnerChange(()=>flight.current?.abort())
    return ()=>{mounted.current=false;flight.current?.abort();unsub()}
  },[])
  async function run(task:(signal:AbortSignal,ownerGenerationUsed:number)=>Promise<void>){
    if(flight.current)return
    const c=new AbortController();flight.current=c
    const generation=tokenStorage.getOwnerGeneration()
    setBusy(true);busyNotice.current?.(true);setError('');setProgress(null)
    try { await task(c.signal,generation) }
    catch(e){
      if(!c.signal.aborted&&mounted.current){
        // Display no stale positive receipt as actionable after unknown.
        setReceipt(null)
        setError(e instanceof ApiError&&e.code==='NFS_APPEND_BUSY'
          ?'Папка занята. Проверьте ту же операцию немного позже.'
          :'Результат операции не подтверждён. Не создавайте новую загрузку. Проверьте состояние или повторно выберите исходный файл.')
      }
    }finally{
      if(flight.current===c)flight.current=null
      if(mounted.current){setBusy(false);busyNotice.current?.(false);setProgress(null);setLabel('')}
    }
  }
  function apply(v:Receipt,signal:AbortSignal,generation:number){
    if(signal.aborted||!mounted.current||generation!==tokenStorage.getOwnerGeneration())throw Error()
    setReceipt(v)
    if(v.state==='done'||v.state==='cancelled'){setFile(null);if(inputRef.current)inputRef.current.value='';if(v.state==='done')notify.current()}
    return v
  }
  function options(signal:AbortSignal,generation:number){return {signal,ownerGenerationUsed:generation,skipRefresh:true,timeout:370_000}}
  function url(id:string){return path+'/'+encodeURIComponent(id)}
  async function step(id:string,v:Receipt,signal:AbortSignal,generation:number){
    setLabel(v.state==='prepared'||v.state==='retry-publish'?'Добавляем файл в папку…':'Проверяем сохранение…')
    const result=await apiRequest<unknown>({method:'POST',url:url(id)+'/advance',data:{revision:v.revision},...options(signal,generation)})
    return apply(verified(result,id),signal,generation)
  }
  // Straight-line happy path only. A timeout, conflict, unsure or lost
  // response stops here, with the original operation retained for recovery.
  async function finish(id:string,v:Receipt,signal:AbortSignal,generation:number){
    if(v.state==='prepared')v=await step(id,v,signal,generation)
    if(v.state==='reconcile')await step(id,v,signal,generation)
  }
  function checkStatus(id=operation){
    if(!id)return
    void run(async(signal,generation)=>{
      setLabel('Проверяем состояние…')
      const v=verified(await apiRequest<unknown>({url:url(id),signal,ownerGenerationUsed:generation,timeout:15_000}),id)
      apply(v,signal,generation)
    })
  }
  // Reopening never launches a write. One read checks the saved exact pointer.
  useEffect(()=>{const id=getPointer();if(id)checkStatus(id)
    // The form is keyed by owner and target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[])
  function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(!file||busy||file.size>maxBytes||(receipt&&receipt.state!=='ready'))return
    const picked=file
    void run(async(signal,generation)=>{
      let id=operation
      if(!id){
        id=crypto.randomUUID()
        if(!uuid.test(id))throw Error()
        // Fail closed if unable to preserve the operation pointer before any
        // possible mutation. Never mint a new ID after a lost response.
        sessionStorage.setItem(key,id);if(sessionStorage.getItem(key)!==id)throw Error()
        setOperation(id)
      }
      setLabel('Проверяем исходный файл…');setProgress(0)
      const sha256=await hashFileSha256(picked,{signal,onProgress:bytes=>{if(!signal.aborted)setProgress(picked.size?Math.min(99,Math.floor(bytes/picked.size*100)):0)}})
      signal.throwIfAborted()
      setLabel('Проверяем разрешение на загрузку…');setProgress(null)
      const reserved=apply(verified(await apiRequest<unknown>({method:'POST',url:path,data:{operationId:id,finalName:picked.name,size:String(picked.size),sha256},...options(signal,generation)}),id),signal,generation)
      // Same ID/different bytes is refused by the durable reservation. If a
      // previous action progressed, do not resend anything automatically.
      if(reserved.state!=='ready')return
      if(reserved.name!==picked.name||reserved.size!==String(picked.size))throw Error()
      setLabel('Передаём файл…');setProgress(0)
      const staged=apply(verified(await apiRequest<unknown>({
        method:'POST',url:url(id)+'/body',params:{revision:reserved.revision},data:picked,
        headers:{'Content-Type':'application/octet-stream'},...options(signal,generation),
        onUploadProgress:e=>{if(!signal.aborted&&e.total){const n=Math.floor(100*e.loaded/e.total);setProgress(Math.min(99,n));if(n>=100)setLabel('Проверяем запись на диске…')}}
      }),id),signal,generation)
      setProgress(null)
      await finish(id,staged,signal,generation)
    })
  }
  function recover(){
    if(!operation||!receipt||busy)return
    void run(async(signal,generation)=>{await step(operation,receipt,signal,generation)})
  }
  function cancelEmpty(){
    if(!operation||receipt?.state!=='ready'||busy)return
    const id=operation,revision=receipt.revision
    void run(async(signal,generation)=>{
      setLabel('Отменяем пустую загрузку…')
      const v=verified(await apiRequest<unknown>({method:'POST',url:url(id)+'/cancel',data:{revision},...options(signal,generation)}),id)
      apply(v,signal,generation)
    })
  }
  const eligible=!receipt||receipt.state==='ready'
  return <form className="nfs-append-upload" onSubmit={submit}>
    <p className="muted">Добавление нового файла. Существующие файлы не заменяются. До 1 ГиБ.</p>
    {receipt?<div className="nfs-append-upload__receipt">
      <strong>{receipt.name}</strong><small>{formatBytes(receipt.size)}</small>
      <p role="status">{stateText[receipt.state]}{receipt.state==='done'&&receipt.indexed!==true?' Список может обновиться позже.':''}</p>
    </div>:null}
    {eligible?<label>Файл для загрузки<input ref={inputRef} type="file" disabled={busy} onChange={event=>{
      const next=event.currentTarget.files?.[0]
      if(next&&next.size>maxBytes){setFile(null);setError('Максимальный размер файла: 1 ГиБ.');return}
      if(next&&receipt&&(receipt.name!==next.name||receipt.size!==String(next.size))){setFile(null);setError('Выберите тот же исходный файл.');return}
      setFile(next??null);setError('')
    }}/></label>:null}
    {busy?<div className="nfs-append-upload__progress"><p role="status">{label}</p><progress aria-label="Ход операции" max={100} {...(progress===null?{}:{value:progress})}/></div>:null}
    {error?<p className="inline-alert" role="alert">{error}</p>:null}
    <div className="external-libraries__actions">
      {eligible?<button className="button button--primary" disabled={!file||busy} type="submit">{operation?'Продолжить ту же загрузку':'Загрузить'}</button>:null}
      {operation&&receipt?.state!=='done'&&receipt?.state!=='cancelled'?<button className="button button--ghost" disabled={busy} type="button" onClick={()=>checkStatus()}>Проверить состояние</button>:null}
      {receipt&&(['waiting','inspect','prepared','retry-publish','verify-publish','reconcile'] as State[]).includes(receipt.state)?<button className="button button--primary" disabled={busy} type="button" onClick={recover}>{receipt.state==='prepared'||receipt.state==='retry-publish'?'Завершить добавление':'Проверить запись'}</button>:null}
      {receipt?.state==='ready'?<button className="button button--ghost" disabled={busy} type="button" onClick={cancelEmpty}>Отменить пустую загрузку</button>:null}
      {receipt?.state==='done'&&receipt.indexed!==true?<button className="button button--ghost" disabled={busy} type="button" onClick={recover}>Обновить список</button>:null}
      {receipt?.state==='done'||receipt?.state==='cancelled'?<button className="button button--primary" disabled={busy} type="button" onClick={()=>{try{sessionStorage.removeItem(key);setOperation(null);setReceipt(null);setFile(null);setError('')}catch{setError('Не удалось сохранить состояние загрузки.')}}}>Загрузить другой файл</button>:null}
    </div>
  </form>
}
