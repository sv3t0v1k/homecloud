import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { ApiError } from '../api/errors'
import { tokenStorage } from '../auth/tokenStorage'
import { NasProbeForm } from './NasProbeForm'
import { canProbe, describeError, describeReason, getNasStatus, modeLabel, sendNasAction, type NasAction, type NasStatus, type Probe } from './nasEnrollmentApi'

type Props = { blocked:boolean; onSending:(value:boolean)=>void; onConnected:(key:string)=>void }
const titles:Record<NasStatus['state'],string> = {
  disabled:'Подключение NAS не разрешено', idle:'Новый сетевой источник', queued:'Заявка принята хостом', probing:'Сверяем источник',
  verified:'Источник проверен', activating:'Подключаем источник', connected:'Источник подключён на хосте',
  failed:'Проверка или подключение не завершились', 'manual-recovery-required':'Нужно вмешательство оператора',
}
const running = (s:NasStatus|null) => s?.state === 'queued' || s?.state === 'probing' || s?.state === 'activating'
const digestRef = (s:NasStatus) => [s.state,s.requestId,s.receiptSha256].join(':')
const transient = (e:unknown) => e instanceof ApiError && (e.kind === 'network' || e.status === 429 || (e.status ?? 0) >= 500)
function backoff(e:unknown, previous:number) {
  const hint = e instanceof ApiError ? e.retryAfter : undefined
  const ms = !hint ? 0 : /^\d+$/.test(hint) ? Number(hint)*1000 : Date.parse(hint)-Date.now()
  return Math.min(300000,Math.max(3000,Math.min(previous*2,30000),Number.isFinite(ms)?ms:0))
}

export function NasEnrollment(props:Props) {
  const [open,setOpen] = useState(false), [visited,setVisited] = useState(false)
  const region = useId()
  return <section className="nas-enrollment" aria-label="Сетевое хранилище">
    <header className="nas-enrollment__header"><div><h3>Сетевое хранилище</h3><span className="account-hint">Новый источник NFSv4.2</span></div>
      <button className="button button--ghost" type="button" aria-controls={region} aria-expanded={open} onClick={()=>{
        setVisited(true);setOpen(!open)
      }}>{open?'Свернуть настройки NAS':'Подключить NAS'}</button>
    </header>
    <div id={region} hidden={!open}>{visited && <NasPanel {...props} visible={open}/>}</div>
  </section>
}

function NasPanel({visible,blocked,onSending,onConnected}:Props & {visible:boolean}) {
  const [draft,setDraft] = useState<Probe|null>(null), [another,setAnother] = useState(false)
  const [state,setState] = useState<NasStatus|null>(null), [error,setError] = useState('')
  const [reading,setReading] = useState(false), [writing,setWriting] = useState(false)
  const [uncertain,setUncertain] = useState(false), [retry,setRetry] = useState(false), [ownerChanged,setOwnerChanged] = useState(false)
  const reader = useRef<AbortController|null>(null), writer = useRef<AbortController|null>(null)
  const fence = useRef<{before:NasStatus; action:NasAction['action']}|null>(null)
  const connected = useRef<string|null>(null), delay = useRef(3000), owner = useRef(tokenStorage.getOwnerGeneration())
  const heading = useRef<HTMLParagraphElement>(null)
  const receive = useCallback((next:NasStatus) => {
    const f = fence.current
    const unchanged = !!f && digestRef(f.before) === digestRef(next)
    // An accepted activation can be queued before the host updates its verified receipt.
    // Keep that receipt consumed, even if an old status is observed after a 202 or lost reply.
    if (!unchanged && !(f && f.action !== 'probe' && running(next))) fence.current = null
    setUncertain(unchanged); setRetry(false); delay.current=3000
    setState(next);setError('')
    if (next.state === 'connected' && next.sourceKey && next.requestId !== connected.current) {
      connected.current=next.requestId; setDraft(null);setAnother(false);onConnected(next.sourceKey)
    }
  },[onConnected])

  const read = useCallback(async () => {
    if (reader.current || writer.current || owner.current !== tokenStorage.getOwnerGeneration()) return
    const r = new AbortController(); reader.current=r; setReading(true)
    try {
      const next = await getNasStatus(r.signal)
      if (!r.signal.aborted && owner.current === tokenStorage.getOwnerGeneration()) receive(next)
    } catch (e) {
      if (!r.signal.aborted && owner.current === tokenStorage.getOwnerGeneration()) {
        setState(null);setError(describeError(e));setRetry(transient(e));delay.current=backoff(e,delay.current)
      }
    } finally { if (reader.current === r) {reader.current=null;setReading(false)} }
  },[receive])

  useEffect(()=>{
    const reset = () => {
      reader.current?.abort(); reader.current=null
      if (writer.current) {writer.current.abort();writer.current=null;onSending(false)}
      fence.current=null; connected.current=null
    }
    const stop = tokenStorage.onOwnerChange(()=>{
      reset();setDraft(null);setAnother(false);setState(null);setWriting(false);setReading(false);setUncertain(false);setRetry(false);setOwnerChanged(true)
      setError('Сеанс изменился. Откройте настройки заново.')
    })
    return ()=>{stop();reset()}
  },[onSending])
  useEffect(()=>{ if (visible && !ownerChanged) void read() },[visible,ownerChanged,read])
  useEffect(()=>{
    if (!visible || ownerChanged || reading || writing || !(running(state) || retry || (uncertain && state))) return
    let timer:number|undefined
    const schedule = () => {
      window.clearTimeout(timer)
      if (!document.hidden) timer=window.setTimeout(()=>void read(),delay.current)
    }
    schedule();document.addEventListener('visibilitychange',schedule)
    return ()=>{window.clearTimeout(timer);document.removeEventListener('visibilitychange',schedule)}
  },[visible,ownerChanged,reading,writing,state,retry,uncertain,read])
  const disabled = blocked || reading || writing || uncertain || ownerChanged
  async function send(operation:NasAction) {
    if (disabled || writer.current || !state || owner.current !== tokenStorage.getOwnerGeneration()) return
    if (operation.action === 'probe' ? !canProbe(state) :
      state.state !== 'verified' || operation.data.requestId !== state.requestId || operation.data.receiptSha256 !== state.receiptSha256) return
    if (operation.action === 'probe') setDraft(operation.data)
    const w = new AbortController();writer.current=w
    reader.current?.abort();reader.current=null;setReading(false)
    fence.current={before:state,action:operation.action};setWriting(true);setError('');setRetry(false);onSending(true)
    try {
      const next = await sendNasAction(operation,w.signal)
      if (!w.signal.aborted && owner.current === tokenStorage.getOwnerGeneration()) receive(next)
    } catch (e) {
      if (!w.signal.aborted && owner.current === tokenStorage.getOwnerGeneration()) {
        // Only a definitive refusal can release the local fence without observing a different host receipt.
        const refused = e instanceof ApiError && !!e.status && e.status >= 400 && e.status < 500 && e.status !== 408
        if (refused) fence.current=null
        setState(null);setError(describeError(e));setUncertain(!refused);setRetry(!refused && transient(e))
        delay.current=backoff(e,delay.current)
      }
    } finally {
      if (writer.current === w) {writer.current=null;setWriting(false);onSending(false);heading.current?.focus({preventScroll:true})}
    }
  }
  const reason = describeReason(state?.reasonCode ?? null)
  return <div className="nas-enrollment__stack">
    <p className="nas-enrollment__title" role="status" tabIndex={-1} ref={heading}>{writing?'Отправляем заявку…':state?titles[state.state]:reading?'Проверяем состояние NAS…':'Состояние NAS не подтверждено'}</p>
    {error && <p className="inline-alert" role="alert">{error}</p>}
    {uncertain && <p className="account-hint" role="status">Ждём подтверждения хоста. Заявку не повторяем: проверяем только её состояние.</p>}
    {state && (reason || state.state === 'disabled') && <p>{reason ?? describeReason('POLICY_DISABLED')}</p>}
    {state && state.state === 'verified' && !uncertain && <>
      <dl className="nas-enrollment__receipt">
        <dt>Ключ источника</dt><dd>{state.sourceKey}</dd>
        <dt>Проверенный экспорт</dt><dd><code>{state.server}:{state.exportPath}</code></dd>
        <dt>Режим доступа</dt><dd>{modeLabel[state.mode!]}</dd>
        {state.mode === 'append-only' && <><dt>Папка для добавления</dt><dd>{state.uploadDirectory}</dd></>}
        <dt>SHA-256 маркера на NAS</dt><dd><code>{state.markerSha256}</code></dd>
        <dt>SHA-256 квитанции проверки</dt><dd><code>{state.receiptSha256}</code></dd>
      </dl>
      <p className="account-hint">Сверьте источник и режим. Для подключения потребуется короткое окно обслуживания. Сначала должны завершиться активные загрузки.</p>
      <div className="nas-enrollment__actions">
        <button className="button button--primary" disabled={disabled} type="button" onClick={()=>void send({action:'activate',data:{requestId:state.requestId!,receiptSha256:state.receiptSha256!}})}>Подтвердить подключение</button>
        <button className="button button--ghost" disabled={disabled} type="button" onClick={()=>void send({action:'cancel',data:{requestId:state.requestId!,receiptSha256:state.receiptSha256!}})}>Отменить заявку</button>
      </div>
    </>}
    {running(state) && <p className="account-hint">Состояние обновляется автоматически. Во время подключения интерфейс может ненадолго стать недоступным. После возврата откройте мастер снова.</p>}
    {state?.state === 'connected' && <div className="nas-enrollment__next"><p><strong>{state.sourceKey}</strong>: выберите источник ниже, задайте название библиотеки, затем запустите индексацию и настройте права. Подключение NAS само по себе никому не даёт доступ.</p>
      <button type="button" className="text-link" disabled={blocked || writing} onClick={()=>onConnected(state.sourceKey!)}>Обновить список источников</button></div>}
    {state?.state === 'connected' && !another && <div><button className="button button--ghost" disabled={disabled} type="button" onClick={()=>setAnother(true)}>Настроить другой источник</button></div>}
    {state && canProbe(state) && !uncertain && (state.state !== 'connected' || another) && <NasProbeForm servers={state.allowedServers}
      draft={draft} busy={disabled} onProbe={data=>void send({action:'probe',data})}/>}
    {!ownerChanged && <div><button type="button" className="button button--ghost" disabled={reading || writing} onClick={()=>void read()}>Обновить состояние NAS</button></div>}
  </div>
}
