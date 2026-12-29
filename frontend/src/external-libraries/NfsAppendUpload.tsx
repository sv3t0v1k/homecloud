import { useExternalTransferStatus } from '../files/externalTransferStatus'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { apiRequest } from '../api/client'
import { ApiError } from '../api/errors'
import { useSession } from '../auth/SessionContext'
import { tokenStorage } from '../auth/tokenStorage'
import { hashFileSha256 } from '../files/wholeSha256'
import { formatBytes } from '../ui/formatBytes'
import { rememberNfsAppendTarget } from './nfsAppendRecoveryTargets'

const maxBytes=1024**3
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
type State='ready'|'waiting'|'inspect'|'partial'|'prepared'|'retry-publish'|'verify-publish'|'reconcile'|'conflict'|'discard-conflict'|'discard-waiting'|'done'|'cancelled'|'cancelled-conflict'
type Operation={operationId:string;revision:string;state:State}
type Receipt=Operation&{name:string;size:string;indexed?:boolean}
const states:State[]=['ready','waiting','inspect','partial','prepared','retry-publish','verify-publish','reconcile','conflict','discard-conflict','discard-waiting','done','cancelled','cancelled-conflict']
const terminal=(s:State)=>s==='done'||s==='cancelled'||s==='cancelled-conflict'
function metadata(value:unknown):Operation{
  if(!value||typeof value!=='object')throw Error()
  const v=value as Operation
  if(typeof v.operationId!=='string'||!uuid.test(v.operationId)||typeof v.revision!=='string'||!/^(0|[1-9][0-9]{0,18})$/.test(v.revision)||!states.includes(v.state))throw Error()
  return {operationId:v.operationId,revision:v.revision,state:v.state}
}
function verified(value:unknown,operation:string):Receipt{
  const v=value as Receipt,m=metadata(value)
  if(m.operationId!==operation||typeof v.name!=='string'||!v.name||typeof v.size!=='string'||!/^(0|[1-9][0-9]{0,9})$/.test(v.size)||Number(v.size)>maxBytes||(v.indexed!==undefined&&typeof v.indexed!=='boolean'))throw Error()
  return {...m,name:v.name,size:v.size,...(v.indexed!==undefined?{indexed:v.indexed}:{})}
}
function outstanding(value:unknown):Operation[]{
  if(!Array.isArray(value)||value.length>100)throw Error()
  const ids=new Set<string>()
  return value.map(x=>{
    if(!x||Object.keys(x).length!==3)throw Error()
    const m=metadata(x)
    if(terminal(m.state)||ids.has(m.operationId))throw Error()
    ids.add(m.operationId);return m
  })
}
const stateText:Record<State,string>={
  ready:'Выберите тот же исходный файл или отмените пустую загрузку.',
  waiting:'Запись ещё не подтверждена. Проверьте эту операцию.',
  inspect:'Необходимо проверить состояние ранее начатой записи.',
  partial:'Осталась неполная запись. Повторная загрузка заблокирована. Обратитесь к администратору.',
  prepared:'Файл проверен. Нужно завершить добавление в папку.',
  'retry-publish':'Файл проверен и готов к завершению. Запросите новый допуск.',
  'verify-publish':'Добавление не подтверждено. Проверьте уже начатую операцию.',
  reconcile:'Нужно подтвердить сохранение файла.',
  conflict:'Конфликт имён. Существующий файл не изменён. Обратитесь к администратору.',
  'discard-conflict':'Имя занято. Существующий файл не изменён. Можно удалить только свою подтверждённую временную копию.',
  'discard-waiting':'Удаление временной копии ещё не подтверждено. Проверьте ту же операцию.',
  done:'Файл добавлен.',
  cancelled:'Пустая загрузка отменена. Файлы на диске не изменены.',
  'cancelled-conflict':'Своя временная копия удалена. Существующий файл сохранён.',
}
const stateLabel:Record<State,string>={ready:'Ожидает файл',waiting:'Проверка записи',inspect:'Нужна проверка',partial:'Неполная запись',prepared:'Файл проверен','retry-publish':'Готов к добавлению','verify-publish':'Нужна проверка',reconcile:'Проверка сохранения',conflict:'Конфликт имён','discard-conflict':'Конфликт имён','discard-waiting':'Проверка удаления',done:'Добавлен',cancelled:'Отменён','cancelled-conflict':'Своя копия удалена'}
type Props={path:string;onUploaded():void;onBusyChange?(busy:boolean):void;recoveryOnly?:boolean}
export function NfsAppendUpload(props:Props){
  const {user}=useSession()
  return user?<NfsAppendUploadForm key={user.id+':'+props.path} {...props} ownerId={String(user.id)}/>:null
}
export function NfsAppendUploadForm({path,ownerId,onUploaded,onBusyChange,recoveryOnly=false}:Props&{ownerId:string}){
  // Tab pointer is a convenience for an unknown reserve response. The
  // server's owner+target outstanding list is authoritative after reopen.
  const key='homecloud.nfsAppend.operation:'+ownerId+':'+path
  const getPointer=()=>{try{const id=sessionStorage.getItem(key);return id&&uuid.test(id)?id:null}catch{return null}}
  const [operation,setOperation]=useState(getPointer)
  const [list,setList]=useState<Operation[]|null>(null)
  const [explicitNew,setExplicitNew]=useState(false)
  const [unreserved,setUnreserved]=useState<string|null>(null)
  const [receipt,setReceipt]=useState<Receipt|null>(null)
  const [file,setFile]=useState<File|null>(null)
  const [busy,setBusy]=useState(false),[label,setLabel]=useState(''),[progress,setProgress]=useState<number|null>(null)
  const [error,setError]=useState('')
  useExternalTransferStatus('Операция NAS', busy, false)
  const flight=useRef<AbortController|null>(null),mounted=useRef(true)
  const inputRef=useRef<HTMLInputElement>(null)
  const notify=useRef(onUploaded);notify.current=onUploaded
  const busyNotice=useRef(onBusyChange);busyNotice.current=onBusyChange
  useEffect(()=>{
    mounted.current=true
    const unsub=tokenStorage.onOwnerChange(()=>flight.current?.abort())
    return ()=>{mounted.current=false;const old=flight.current;flight.current=null;old?.abort();unsub()}
  },[])
  function check(signal:AbortSignal,generation:number){
    if(signal.aborted||!mounted.current||generation!==tokenStorage.getOwnerGeneration())throw Error()
  }
  async function run(task:(signal:AbortSignal,generation:number)=>Promise<void>){
    if(flight.current)return
    const c=new AbortController();flight.current=c
    const generation=tokenStorage.getOwnerGeneration()
    setBusy(true);busyNotice.current?.(true);setError('');setProgress(null);setUnreserved(null)
    try { await task(c.signal,generation) }
    catch(e){
      if(!c.signal.aborted&&mounted.current){
        setReceipt(null);setList(null);setExplicitNew(false)
        setError(e instanceof ApiError&&e.code==='NFS_APPEND_NAME_EXISTS'
          ?'Это имя уже есть в каталоге. Выберите другое имя после проверки этой операции.'
          :e instanceof ApiError&&e.code==='NFS_APPEND_BUSY'
          ?'Папка занята. Проверьте ту же операцию немного позже.'
          :recoveryOnly?'Журнал недоступен. Если источник отключён, обратитесь к администратору. Новая запись не начата.':'Результат не подтверждён. Проверьте список своих операций. Повторно отправлять файл вслепую нельзя.')
      }
    }finally{
      if(flight.current===c){flight.current=null;if(mounted.current){setBusy(false);busyNotice.current?.(false);setProgress(null);setLabel('')}}
    }
  }
  function apply(v:Receipt,signal:AbortSignal,generation:number){
    check(signal,generation);setReceipt(v)
    setList(prior=>{
      const next=(prior??[]).filter(x=>x.operationId!==v.operationId)
      return terminal(v.state)?next:[...next,metadata(v)]
    })
    if(terminal(v.state)){setFile(null);if(inputRef.current)inputRef.current.value='';if(v.state==='done')notify.current()}
    return v
  }
  function options(signal:AbortSignal,generation:number){return {signal,ownerGenerationUsed:generation,skipRefresh:true,timeout:240_000}}
  // The installed signed outer ingress already admits the exact owner
  // /upload location (bounded streaming body and 245s response timeout).
  // NFS actions use that transport, never a generic ingress exception,
  // legacy upload name/request headers or a query-based discriminator.
  function ownerTransport(action:'stage'|'advance'|'cancel',id:string,revision:string){
    if(!/^\/external-libraries\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/folders\/[a-f0-9]{64}\/nfs-append$/.test(path)||
       !uuid.test(id)||!/^(0|[1-9][0-9]{0,18})$/.test(revision)||BigInt(revision)>9223372036854775807n)throw Error('Invalid append transport')
    return {
      method:'POST' as const,
      url:path.replace(/\/nfs-append$/,'/upload'),
      headers:{
        'Content-Type':action==='stage'?'application/octet-stream':'application/json',
        'X-HomeCloud-NFS-Append-Action':action,
        'X-HomeCloud-NFS-Append-Operation':id,
        'X-HomeCloud-NFS-Append-Revision':revision,
      }
    }
  }
  function url(id:string){return path+'/'+encodeURIComponent(id)}
  function remember(id:string,required=true){
    try{
      rememberNfsAppendTarget(ownerId,path)
      sessionStorage.setItem(key,id);if(sessionStorage.getItem(key)!==id)throw Error()
    }catch(error){if(required)throw error}
    // An existing authoritative server record can still be selected and
    // safely recovered with storage disabled. New reserve requires a pointer.
    setOperation(id)
  }
  async function loadOne(id:string,signal:AbortSignal,generation:number,absentFromOutstanding=false){
    setReceipt(null)
    try{
      const v=verified(await apiRequest<unknown>({url:url(id),signal,ownerGenerationUsed:generation,timeout:30_000}),id)
      return apply(v,signal,generation)
    }catch(e){
      check(signal,generation)
      if(!recoveryOnly&&absentFromOutstanding&&e instanceof ApiError&&e.status===404&&e.code==='NFS_APPEND_OPERATION_ABSENT'){
        setUnreserved(id)
        setError('Операция не найдена в журнале. Можно начать загрузку другого файла.')
        return null
      }
      setError('Подробности загрузки недоступны. Можно проверить состояние или безопасно отменить только подтверждённую пустую операцию/свою временную копию.')
      return null
    }
  }
  function refresh(id=operation){
    void run(async(signal,generation)=>{
      setLabel('Проверяем свои операции…')
      const rows=outstanding(await apiRequest<unknown>({url:path,signal,ownerGenerationUsed:generation,timeout:30_000}))
      check(signal,generation);setList(rows);setExplicitNew(false)
      if(id)await loadOne(id,signal,generation,!rows.some(x=>x.operationId===id))
    })
  }
  useEffect(()=>{refresh(getPointer())
    // The form is keyed by owner and target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[])
  function select(id:string){
    if(busy||!list?.some(x=>x.operationId===id))return
    void run(async(signal,generation)=>{
      remember(id,false);setFile(null);if(inputRef.current)inputRef.current.value=''
      await loadOne(id,signal,generation)
    })
  }
  function reset(){
    try{sessionStorage.removeItem(key);setOperation(null);setReceipt(null);setFile(null);setError('');setUnreserved(null);if(inputRef.current)inputRef.current.value=''}
    catch{setError('Не удалось сохранить состояние загрузки.')}
  }
  async function step(id:string,v:Receipt,signal:AbortSignal,generation:number){
    setLabel(v.state==='prepared'||v.state==='retry-publish'?'Добавляем файл в папку…':'Проверяем сохранение…')
    return apply(verified(await apiRequest<unknown>({...ownerTransport('advance',id,v.revision),data:{revision:v.revision},...options(signal,generation)}),id),signal,generation)
  }
  const selected=operation?(receipt??list?.find(x=>x.operationId===operation)):undefined
  const canPick=list!==null&&(operation
    ?receipt?.state==='ready'
    :!recoveryOnly&&(list.length===0||explicitNew))
  function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(!file||busy||file.size>maxBytes||!canPick)return
    const picked=file
    void run(async(signal,generation)=>{
      let id=operation
      if(!id){id=crypto.randomUUID();if(!uuid.test(id))throw Error();remember(id)}
      setLabel('Проверяем исходный файл…');setProgress(0)
      const sha256=await hashFileSha256(picked,{signal,onProgress:bytes=>{if(!signal.aborted)setProgress(picked.size?Math.min(99,Math.floor(bytes/picked.size*100)):0)}})
      check(signal,generation);setLabel('Проверяем разрешение на загрузку…');setProgress(null)
      const reserved=apply(verified(await apiRequest<unknown>({method:'POST',url:path,data:{operationId:id,finalName:picked.name,size:String(picked.size),sha256},...options(signal,generation)}),id),signal,generation)
      if(reserved.state!=='ready')return
      if(reserved.name!==picked.name||reserved.size!==String(picked.size))throw Error()
      setLabel('Передаём файл…');setProgress(0)
      let staged=apply(verified(await apiRequest<unknown>({
        ...ownerTransport('stage',id,reserved.revision),data:picked,...options(signal,generation),
        onUploadProgress:e=>{if(!signal.aborted&&e.total){const n=Math.floor(100*e.loaded/e.total);setProgress(Math.min(99,n));if(n>=100)setLabel('Проверяем запись на диске…')}}
      }),id),signal,generation)
      setProgress(null)
      if(staged.state==='prepared')staged=await step(id,staged,signal,generation)
      if(staged.state==='reconcile')await step(id,staged,signal,generation)
    })
  }
  function recover(){
    if(!operation||!receipt||busy)return
    void run(async(signal,generation)=>{await step(operation,receipt,signal,generation)})
  }
  function cancel(kind:'empty'|'discard-conflict'){
    if(!operation||!selected||busy||(kind==='empty'?selected.state!=='ready':selected.state!=='discard-conflict'&&selected.state!=='discard-waiting'))return
    const id=operation,revision=selected.revision
    const state=selected.state
    void run(async(signal,generation)=>{
      setLabel(kind==='empty'?'Отменяем пустую загрузку…':state==='discard-waiting'?'Проверяем удаление временной копии…':'Удаляем только свою временную копию…')
      const v=verified(await apiRequest<unknown>({...ownerTransport('cancel',id,revision),data:kind==='empty'?{revision}:{revision,kind},...options(signal,generation)}),id)
      apply(v,signal,generation)
    })
  }
  return <form className="nfs-append-upload" onSubmit={submit}>
    {recoveryOnly?<p className="muted">Восстановление своих загрузок. Новая запись здесь не начинается.</p>:<p className="muted">Добавление нового файла. Существующие файлы не заменяются. До 1 ГиБ.</p>}
    {list?.length?<div className="nfs-append-upload__outstanding"><strong>Ваши незавершённые загрузки</strong>
      <ul>{list.map(x=><li key={x.operationId}><button className="button button--ghost" disabled={busy} type="button" aria-pressed={operation===x.operationId} onClick={()=>select(x.operationId)}><span>№ {x.operationId.slice(0,8)}</span><small>{stateLabel[x.state]}</small></button></li>)}</ul>
    </div>:null}
    {recoveryOnly&&list?.length===0&&!selected?<p role="status">Незавершённых загрузок нет.</p>:null}
    {selected?<div className="nfs-append-upload__receipt">
      <strong>{receipt?.name??'Операция № '+selected.operationId.slice(0,8)}</strong>{receipt?<small>{formatBytes(receipt.size)}</small>:null}
      <p role="status">{stateText[selected.state]}{selected.state==='done'&&receipt?.indexed!==true?' Список может обновиться позже.':''}</p>
    </div>:null}
    {canPick?<label>Файл для загрузки<input ref={inputRef} type="file" disabled={busy} onChange={event=>{
      const next=event.currentTarget.files?.[0]
      if(next&&next.size>maxBytes){setFile(null);setError('Максимальный размер файла: 1 ГиБ.');return}
      if(next&&receipt&&(receipt.name!==next.name||receipt.size!==String(next.size))){setFile(null);setError('Выберите тот же исходный файл.');return}
      setFile(next??null);setError('')
    }}/></label>:null}
    {busy?<div className="nfs-append-upload__progress"><p role="status">{label}</p><progress aria-label="Ход операции" max={100} {...(progress===null?{}:{value:progress})}/></div>:null}
    {error?<p className="inline-alert" role="alert">{error}</p>:null}
    <div className="external-libraries__actions">
      {canPick?<button className="button button--primary" disabled={!file||busy} type="submit">{operation?'Продолжить ту же загрузку':'Загрузить'}</button>:null}
      <button className="button button--ghost" disabled={busy} type="button" onClick={()=>refresh()}>Проверить состояние</button>
      {list!==null&&!recoveryOnly&&list.length>0&&(!operation||selected)&&!explicitNew&&!busy?<button className="button button--ghost" type="button" onClick={()=>{reset();setExplicitNew(true)}}>Начать отдельную загрузку</button>:null}
      {receipt&&(['waiting','inspect','prepared','retry-publish','verify-publish','reconcile'] as State[]).includes(receipt.state)?<button className="button button--primary" disabled={busy} type="button" onClick={recover}>{receipt.state==='prepared'||receipt.state==='retry-publish'?'Завершить добавление':'Проверить запись'}</button>:null}
      {selected?.state==='ready'?<button className="button button--ghost" disabled={busy} type="button" onClick={()=>cancel('empty')}>Отменить пустую загрузку</button>:null}
      {selected?.state==='discard-conflict'?<button className="button button--ghost" disabled={busy} type="button" onClick={()=>cancel('discard-conflict')}>Удалить только свою временную копию</button>:null}
      {selected?.state==='discard-waiting'?<button className="button button--ghost" disabled={busy} type="button" onClick={()=>cancel('discard-conflict')}>Проверить удаление временной копии</button>:null}
      {receipt?.state==='done'&&receipt.indexed!==true?<button className="button button--ghost" disabled={busy} type="button" onClick={recover}>Обновить список</button>:null}
      {!recoveryOnly&&operation&&unreserved===operation&&list!==null&&!list.some(x=>x.operationId===operation)&&!selected?<button className="button button--primary" disabled={busy} type="button" onClick={()=>{reset();setExplicitNew(true)}}>Загрузить другой файл</button>:null}
      {selected&&terminal(selected.state)?<button className="button button--primary" disabled={busy} type="button" onClick={()=>{reset();setExplicitNew(false)}}>{recoveryOnly?'К списку операций':'Загрузить другой файл'}</button>:null}
    </div>
  </form>
}
