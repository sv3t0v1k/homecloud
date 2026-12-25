import { useEffect,useId,useRef,useState } from 'react'
import { useDialogFocus } from '../accessibility/useDialogFocus'
import { LiquidCloseButton } from '../ui/LiquidCloseButton'
import { NfsAppendUploadForm } from './NfsAppendUpload'
import { readNfsAppendTargets } from './nfsAppendRecoveryTargets'

// Recovery is reachable even when the ordinary library is hidden/offline.
// The browser remembers opaque targets only. The server verifies each
// owner+signed target and returns metadata, no arbitrary global scan.
export function NfsAppendRecoveryShelf({ownerId}:{ownerId:string}){
  const [targets,setTargets]=useState(()=>readNfsAppendTargets(ownerId))
  const [path,setPath]=useState<string|null>(null)
  useEffect(()=>{
    const refresh=()=>setTargets(readNfsAppendTargets(ownerId))
    refresh();window.addEventListener('storage',refresh);window.addEventListener('focus',refresh);window.addEventListener('homecloud:nfs-append-target',refresh)
    return()=>{window.removeEventListener('storage',refresh);window.removeEventListener('focus',refresh);window.removeEventListener('homecloud:nfs-append-target',refresh)}
  },[ownerId])
  if(!targets.length)return null
  return <section className="nfs-append-recovery-shelf" aria-label="Восстановление загрузок NFS">
    {targets.map((target,i)=><button key={target} className="text-link" type="button" onClick={()=>setPath(target)}>
      Проверить загрузки NFS{targets.length>1?' · Папка '+(i+1):''}
    </button>)}
    {path?<RecoveryDialog key={path} ownerId={ownerId} path={path} close={()=>setPath(null)}/>:null}
  </section>
}
function RecoveryDialog({ownerId,path,close}:{ownerId:string;path:string;close():void}){
  const heading=useId(),button=useRef<HTMLButtonElement>(null),active=useRef(false),[busy,setBusy]=useState(false)
  const onClose=()=>{if(!active.current)close()}
  const ref=useDialogFocus(onClose,button)
  return <div className="dialog-overlay">
    <div ref={ref} className="dialog-surface library-folder-dialog" role="dialog" aria-modal="true" aria-labelledby={heading} tabIndex={-1}>
      <header className="dialog-header"><h2 id={heading}>Незавершённые загрузки NFS</h2><LiquidCloseButton ref={button} aria-label="Закрыть" disabled={busy} onClick={onClose}/></header>
      <div className="dialog-body"><NfsAppendUploadForm ownerId={ownerId} path={path} recoveryOnly onBusyChange={value=>{active.current=value;setBusy(value)}} onUploaded={()=>{}}/></div>
    </div>
  </div>
}
