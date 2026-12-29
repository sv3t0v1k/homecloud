import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useSession } from '../auth/SessionContext'
import { tokenStorage } from '../auth/tokenStorage'
import { ApiError } from '../api/errors'
import { useExternalTransferStatus } from '../files/externalTransferStatus'
import { formatUploadSpeed } from '../files/uploadSpeed'
import { formatBytes } from '../ui/formatBytes'
import { createNfsCaptureClient, captureTerminal, type NfsCaptureReceipt, type NfsCaptureState } from './nfsCaptureClient'
import { captureTargetEvent, rememberNfsCaptureTarget } from './nfsCaptureTargets'

type Props={path:string;onUploaded():void;onBusyChange?(busy:boolean):void}
const text:Record<NfsCaptureState,string>={
  initializing:'Подготавливаем собственную временную запись.',allocating:'Резервируем физическое место на NAS.',uploading:'Продолжите передачу с последней подтверждённой части.',verifying:'Проверяем целостность файла на NAS.',prepared:'Файл проверен. Ожидает добавления в папку.',publishing:'Сохраняем файл в папке.',reconcile:'Проверяем сохранение.', 'retry-publish':'Файл проверен, можно завершить добавление.', 'verify-publish':'Нужно проверить сохранение.',held:'Состояние временной записи не подтверждено. Обратитесь к администратору.',conflict:'Имя занято. Существующий файл не изменён.', 'discard-conflict':'Имя занято. Можно удалить только свою временную запись.', 'discard-waiting':'Проверяем удаление временной записи.',partial:'Неполная запись требует проверки администратора.',cancelling:'Удаляем только свою временную запись.', 'cancel-pending':'Удаление временной записи пока не подтверждено.',done:'Файл добавлен.',cancelled:'Загрузка отменена.', 'cancelled-conflict':'Своя временная запись удалена. Существующий файл сохранён.',
}
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const canSend=(r:NfsCaptureReceipt)=>!r.active&&['initializing','allocating','uploading'].includes(r.state)
const canCheck=(r:NfsCaptureReceipt)=>r.active||['verifying','prepared','retry-publish','verify-publish','reconcile','done'].includes(r.state)
const canCancel=(r:NfsCaptureReceipt)=>!r.active&&['initializing','allocating','uploading','verifying','prepared','cancel-pending','discard-conflict','discard-waiting'].includes(r.state)
export function NfsCaptureUpload(props:Props){const {user}=useSession();return user?<NfsCaptureUploadForm key={String(user.id)+':'+props.path} ownerId={String(user.id)} {...props}/>:null}
export function NfsCaptureUploadForm({ownerId,path,onUploaded,onBusyChange}:Props&{ownerId:string}){
  const key='homecloud.nfsCapture.operation:'+ownerId+':'+path
  const flight=useRef<AbortController|null>(null),alive=useRef(true),notified=useRef(new Set<string>())
  const current=useRef<NfsCaptureReceipt|null>(null), input=useRef<HTMLInputElement>(null)
  const notify=useRef(onUploaded);notify.current=onUploaded
  const notifyBusy=useRef(onBusyChange);notifyBusy.current=onBusyChange
  const [rows,setRows]=useState<NfsCaptureReceipt[]|null>(null),[receipt,setReceipt]=useState<NfsCaptureReceipt|null>(null)
  const [pending,setPending]=useState<string|null>(null),[file,setFile]=useState<File|null>(null),[busy,setBusy]=useState(false),[phase,setPhase]=useState(''),[error,setError]=useState(''),[confirmCancel,setConfirmCancel]=useState(false),[speed,setSpeed]=useState<number|null>(null)
  const [allowNew,setAllowNew]=useState(false)
  const [mutationId,setMutationId]=useState<string|null>(null)
  const owner=useRef(tokenStorage.getOwnerGeneration())
  const durable=receipt?Number(receipt.confirmedBytes):0,total=receipt?Number(receipt.size):0
  const progressText=receipt?`${formatBytes(durable)} / ${formatBytes(total)}`:''
  const label=receipt?`NAS · ${receipt.state==='uploading'?progressText:text[receipt.state]}${speed!==null&&receipt.state==='uploading'?` · ${formatUploadSpeed(speed)}`:''}`:'NAS · '+(phase||'Проверка операций')
  useExternalTransferStatus(label,busy && mutationId !== null,false,mutationId ? path+':'+mutationId : undefined)
  function isCurrent(c:AbortController){return alive.current&&owner.current===tokenStorage.getOwnerGeneration()&&!c.signal.aborted}
  function remember(id:string){if(!uuid.test(id)||!/^[1-9][0-9]{0,9}$/.test(ownerId))throw Error();localStorage.setItem(key,id);if(localStorage.getItem(key)!==id)throw Error();setPending(id)}
  function forget(id:string){try{if(localStorage.getItem(key)===id)localStorage.removeItem(key)}catch{return}setPending(old=>old===id?null:old)}
  function show(r:NfsCaptureReceipt){
    current.current=r;setReceipt(r);setRows(old=>old===null?old:captureTerminal(r.state)?old.filter(x=>x.operationId!==r.operationId):[...old.filter(x=>x.operationId!==r.operationId),r])
    if(captureTerminal(r.state)){forget(r.operationId);if(r.state==='done'&&!notified.current.has(r.operationId)){notified.current.add(r.operationId);notify.current()}}
  }
  async function run(task:(c:ReturnType<typeof createNfsCaptureClient>,controller:AbortController)=>Promise<void>, mutation?:string){
    if(flight.current)return
    const controller=new AbortController();flight.current=controller;setMutationId(mutation??null);setBusy(true);notifyBusy.current?.(true);setError('');setSpeed(null);setConfirmCancel(false)
    try{await task(createNfsCaptureClient(path,controller.signal),controller)}catch(e){if(isCurrent(controller))setError(e instanceof ApiError&&e.code==='NFS_APPEND_NAME_EXISTS'?'Это имя уже занято. Существующий файл не изменён.':e instanceof ApiError&&e.kind==='authentication'?'Сессия истекла. Проверьте состояние этой же операции. Если сессия не восстановится, войдите снова.':'Результат не подтверждён. Проверьте эту же операцию; новый файл не создаётся автоматически.')}
    finally{if(flight.current===controller){flight.current=null;if(alive.current&&owner.current===tokenStorage.getOwnerGeneration()){setBusy(false);setMutationId(null);notifyBusy.current?.(false);window.dispatchEvent(new Event(captureTargetEvent))}}}
  }
  function refresh(){void run(async(c,signal)=>{
    setPhase('Проверяем ваши операции…');const list=await c.list();if(!isCurrent(signal))return;setRows(list)
    let id=current.current?.operationId;try{id=id??localStorage.getItem(key)??undefined}catch{/* server list is still authoritative */}
    if(id&&uuid.test(id)){
      setPending(id);try{const r=await c.status(id);if(isCurrent(signal))show(r)}catch(e){if(!isCurrent(signal))return;if(e instanceof ApiError&&e.status===404&&e.code==='NFS_APPEND_OPERATION_ABSENT'&&!list.some(r=>r.operationId===id)){forget(id);current.current=null;setReceipt(null);setAllowNew(false)}else throw e}
    }
  })}
  useEffect(()=>{alive.current=true;const unsub=tokenStorage.onOwnerChange(()=>flight.current?.abort());refresh();return()=>{alive.current=false;const c=flight.current;flight.current=null;c?.abort();unsub();notifyBusy.current?.(false)}
    // Component is keyed by owner and exact target; callbacks use refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[])
  function select(r:NfsCaptureReceipt){if(busy)return;setAllowNew(false);setFile(null);if(input.current)input.current.value='';show(r);setError('');setConfirmCancel(false)}
  function reset(){if(busy)return;current.current=null;setReceipt(null);setFile(null);setSpeed(null);setAllowNew(true);setError('');if(input.current)input.current.value=''}
  function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(!file||busy)return;const picked=file;const id=receipt?.operationId??crypto.randomUUID()
    void run(async(c,signal)=>{
      rememberNfsCaptureTarget(ownerId,path);remember(id);setPhase('Проверяем исходный файл…');const reserved=await c.reserve(id,picked);if(!isCurrent(signal))return;show(reserved)
      const baseline=Number(reserved.confirmedBytes),start=performance.now();setPhase('Передаём части на NAS…')
      await c.continue(reserved,picked,next=>{if(!isCurrent(signal))return;const elapsed=performance.now()-start,bytes=Number(next.confirmedBytes)-baseline;if(elapsed>0&&bytes>0)setSpeed(bytes*1000/elapsed);show(next)})
    },id)
  }
  function inspect(){if(!receipt||busy)return;const id=receipt.operationId;void run(async(c,signal)=>{
    setPhase('Проверяем состояние NAS…');const r=await c.status(id);if(!isCurrent(signal))return;show(r)
    if(canCheck(r)){const next=await c.advance(r);if(!isCurrent(signal))return;show(next);if(!next.active&&!captureTerminal(next.state)&&['verifying','prepared'].includes(next.state))await c.continue(next,null,v=>{if(isCurrent(signal))show(v)})}
  },id)}
  function cancel(){if(!receipt||!confirmCancel||busy)return;const id=receipt.operationId;void run(async(c,signal)=>{
    const r=await c.status(id);if(!isCurrent(signal))return;show(r);if(!canCancel(r))return
    const v=await c.cancel(r,['discard-conflict','discard-waiting'].includes(r.state));if(isCurrent(signal))show(v)
  },id)}
  function pause(){flight.current?.abort();setPhase('Передача приостановлена. Проверьте состояние NAS перед продолжением.');setError('Передача приостановлена. Последняя часть могла быть сохранена; сначала проверьте состояние.')}
  const pick=rows!==null&&!busy&&(receipt?canSend(receipt):!pending&&(rows.length===0||allowNew))
  return <form className="nfs-append-upload" onSubmit={submit}>
    <p className="muted">Добавление нового файла на NAS с возобновлением. Существующие файлы не заменяются. Место проверяется на NAS.</p>
    {rows?.length?<div className="nfs-append-upload__outstanding"><strong>Ваши незавершённые загрузки</strong><ul>{rows.map(r=><li key={r.operationId}><button className="button button--ghost" disabled={busy} type="button" aria-pressed={receipt?.operationId===r.operationId} onClick={()=>select(r)}><span>{r.name}</span><small>{formatBytes(r.confirmedBytes)} / {formatBytes(r.size)}</small></button></li>)}</ul></div>:null}
    {receipt?<div className="nfs-append-upload__receipt"><strong>{receipt.name}</strong><small>{formatBytes(total)}</small><p role="status">{receipt.active?'Операция ещё не подтверждена. ':''}{text[receipt.state]}{receipt.state==='done'&&receipt.indexed!==true?' Список может обновиться позже.':''}</p><small>Подтверждено на NAS</small><p>{progressText}{speed!==null&&receipt.state==='uploading'?` · ${formatUploadSpeed(speed)}`:''}</p>{!captureTerminal(receipt.state)&&<progress aria-label="Подтверждено на NAS" max={total} value={durable}/>}</div>:null}
    {pick?<label>Файл для загрузки<input ref={input} type="file" onChange={event=>{const f=event.currentTarget.files?.[0];if(f&&(!Number.isSafeInteger(f.size)||f.size<1||(receipt&&(f.name!==receipt.name||String(f.size)!==receipt.size)))){setFile(null);setError('Выберите тот же исходный файл.');return}setFile(f??null);setError('')}}/></label>:null}
    {busy?<div className="nfs-append-upload__progress"><p role="status">{phase||'Проверяем операцию…'}</p><button className="button button--ghost" type="button" onClick={pause}>Пауза</button></div>:null}
    {error?<p role="alert" className="inline-alert">{error}</p>:null}
    {confirmCancel?<p role="alert" className="inline-alert">Будет удалена только ваша временная запись NAS. Существующие файлы не изменятся.</p>:null}
    <div className="external-libraries__actions">
      {pick?<button className="button button--primary" type="submit" disabled={!file}>{receipt?'Продолжить загрузку':'Загрузить'}</button>:null}
      <button className="button button--ghost" type="button" disabled={busy} onClick={refresh}>Проверить состояние</button>
      {receipt&&canCheck(receipt)&&!(receipt.state==='done'&&receipt.indexed===true)?<button className="button button--ghost" type="button" disabled={busy} onClick={inspect}>Проверить операцию</button>:null}
      {receipt&&canCancel(receipt)?<button className="button button--ghost" type="button" disabled={busy} onClick={()=>confirmCancel?cancel():setConfirmCancel(true)}>{confirmCancel?'Подтвердить отмену':'Отменить загрузку'}</button>:null}
      {receipt&&captureTerminal(receipt.state)&&!busy?<button className="button button--primary" type="button" onClick={reset}>Загрузить другой файл</button>:null}
      {!receipt&&!pending&&rows?.length&&!allowNew?<button className="button button--ghost" type="button" disabled={busy} onClick={reset}>Начать отдельную загрузку</button>:null}
    </div>
  </form>
}
