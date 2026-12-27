import { useEffect, useRef, useState } from 'react'
import { inspectManagement, listPendingManagement, managementEvent, type PendingManagement } from './libraryManagement'
import { tokenStorage } from '../auth/tokenStorage'

// Recovery remains reachable when the server fences or hides the library.
// Only opaque operation IDs belonging to the current session owner are kept.
export function LibraryManagementRecovery({ownerId,libraryId,onSettled,blocked=false}:{ownerId:string;libraryId?:string;onSettled?():void;blocked?:boolean}){
  const [records,setRecords]=useState<PendingManagement[]>(()=>listPendingManagement(ownerId))
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState('')
  const flight=useRef<AbortController|null>(null)
  useEffect(()=>{
    const refresh=()=>setRecords(listPendingManagement(ownerId))
    refresh();window.addEventListener(managementEvent,refresh);window.addEventListener('focus',refresh)
    const stop=tokenStorage.onOwnerChange(()=>{flight.current?.abort();setRecords([]);setNotice('')})
    return()=>{window.removeEventListener(managementEvent,refresh);window.removeEventListener('focus',refresh);stop();flight.current?.abort()}
  },[ownerId])
  async function check(record:PendingManagement){
    if(flight.current||blocked)return
    const controller=new AbortController();flight.current=controller;setBusy(true);setNotice('')
    try{
      const result=await inspectManagement(ownerId,record,controller.signal)
      if(controller.signal.aborted)return
      if(result.state==='reconciled'||result.state==='rejected'){
        setNotice(result.state==='reconciled'?'Операция завершена.':'Операция отклонена. Объект не изменён.')
        onSettled?.()
      }else setNotice('Результат операции не подтверждён. Повторно запросите её состояние; действие не отправляется заново.')
    }catch{if(!controller.signal.aborted)setNotice('Результат операции не подтверждён. Не повторяйте действие; проверьте состояние позже.')}
    finally{if(flight.current===controller){flight.current=null;if(!controller.signal.aborted)setBusy(false)}}
  }
  const visible=records.filter(record=>!libraryId||record.libraryId===libraryId)
  if(!visible.length&&!notice)return null
  return <section className="library-management-recovery" aria-label="Восстановление операций библиотеки">
    {visible.length>0&&<p>Результат операции не подтверждён. Новое действие не будет отправлено до подтверждения.</p>}
    {visible.map((record,i)=><button key={record.operationId} className="button button--ghost" disabled={busy||blocked} type="button" onClick={()=>void check(record)}>Проверить операцию{visible.length>1?' · '+(i+1):''}</button>)}
    {notice&&<p role="status">{notice}</p>}
  </section>
}
