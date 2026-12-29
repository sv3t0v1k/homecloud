import { useEffect,useRef,useState } from 'react'
import { tokenStorage } from '../auth/tokenStorage'
import { formatBytes } from '../ui/formatBytes'
import { NfsCaptureUploadForm } from './NfsCaptureUpload'
import { createNfsCaptureClient,type NfsCaptureReceipt } from './nfsCaptureClient'
import { captureTargetEvent,readNfsCaptureTargets } from './nfsCaptureTargets'
export { readNfsCaptureTargets,rememberNfsCaptureTarget } from './nfsCaptureTargets'

type Row={target:string;receipts:NfsCaptureReceipt[]|null}
export function NfsCaptureCenter({ownerId}:{ownerId:string}){
  const owner=useRef(tokenStorage.getOwnerGeneration())
  const [targets,setTargets]=useState(()=>readNfsCaptureTargets(ownerId)),[rows,setRows]=useState<Row[]|null>(null),[selection,setSelection]=useState<string|null>(null),[refresh,setRefresh]=useState(0),[busy,setBusy]=useState(false),[invalid,setInvalid]=useState(false)
  useEffect(()=>{
    const changed=()=>setTargets(readNfsCaptureTargets(ownerId))
    const unsubscribe=tokenStorage.onOwnerChange(()=>{setInvalid(true);setRows(null);setSelection(null)})
    window.addEventListener(captureTargetEvent,changed);window.addEventListener('storage',changed)
    return()=>{unsubscribe();window.removeEventListener(captureTargetEvent,changed);window.removeEventListener('storage',changed)}
  },[ownerId])
  useEffect(()=>{
    const controller=new AbortController();setRows(null)
    if(invalid||!targets.length)return()=>controller.abort()
    void (async()=>{
      const output:Row[]=[]
      for(const path of targets){
        if(controller.signal.aborted||owner.current!==tokenStorage.getOwnerGeneration())return
        let receipts:NfsCaptureReceipt[]|null=null;try{receipts=await createNfsCaptureClient(path,controller.signal).list()}catch{/* show only unavailable, never cached names */}
        if(controller.signal.aborted||owner.current!==tokenStorage.getOwnerGeneration())return
        output.push({target:path,receipts})
      }
      setRows(output)
    })()
    return()=>controller.abort()
  },[targets,refresh,invalid])
  if(invalid||!targets.length)return null
  return <section className="transfer-downloads" aria-label="Загрузки NAS"><h3>Загрузки NAS</h3>
    {selection?<><button className="button button--ghost" disabled={busy} type="button" onClick={()=>{setSelection(null);setRefresh(r=>r+1)}}>Назад к передачам NAS</button><NfsCaptureUploadForm key={selection} path={selection} ownerId={ownerId} onBusyChange={setBusy} onUploaded={()=>setRefresh(r=>r+1)}/></>:<>
      {rows===null?<p role="status">Проверяем загрузки NAS…</p>:rows.every(x=>x.receipts?.length===0)?<p className="muted">Нет незавершённых загрузок NAS.</p>:<ul>{rows.flatMap((row,i)=>row.receipts===null?[<li key={row.target}><span>Папка NAS {i+1}: сведения недоступны</span></li>]:row.receipts.map(r=><li key={row.target+':'+r.operationId}><div><strong>{r.name}</strong><p>{formatBytes(r.confirmedBytes)} / {formatBytes(r.size)} подтверждено на NAS</p><small>{r.active?'Ожидает подтверждения':r.state==='uploading'?'Нужен исходный файл':r.state==='verifying'?'Проверка целостности':'Нужно проверить состояние'}</small></div><button className="button button--ghost" type="button" onClick={()=>setSelection(row.target)}>Открыть загрузки</button></li>))}</ul>}
      <button className="button button--ghost" type="button" onClick={()=>setRefresh(r=>r+1)}>Проверить загрузки NAS</button>
    </>}
  </section>
}
