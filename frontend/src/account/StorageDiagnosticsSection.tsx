import { useCallback, useEffect, useRef, useState } from 'react'
import { apiRequest } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { formatBytes, storagePercent } from '../ui/formatBytes'
import './storage-diagnostics.css'
import { StorageHistoryPanel } from './StorageHistoryPanel'

type VolumeState='online'|'read-only'|'unavailable'|'unverified'|'not-configured'
type Volume={state:VolumeState;totalBytes:string|null;usedBytes:string|null;availableBytes:string|null;observedAt:string|null}
const reasons={invalid:'Некорректный запрос',limit:'Лимит размера / места',conflict:'Конфликт',busy:'Ограничение запросов',unavailable:'Сервис недоступен',interrupted:'Соединение прервано',server:'Другая серверная ошибка'} as const
const reasonKeys=Object.keys(reasons) as (keyof typeof reasons)[]
type ProcessingSample={last:{bytesPerSecond:number;durationMs:number;completedAt:string};averageBytesPerSecond:number}
type Diagnostics={sampledAt:string;hdd:Volume;ssd:Volume;ssdEnabled:boolean;transfers:{personal:number;finalizing:number;external:number;nfs:number}|null;nas:{localConfigured:number;nasConfigured:number;readOnly:number;appendConfigured:number;available:number;unavailable:number;unknown:number;freshnessSeconds:number};telemetry:{speedWindowSeconds:number;intakeBytesPerSecond:number|null;durableBytesPerSecond:number|null;intakeProcessing?:ProcessingSample|null;durableProcessing?:ProcessingSample|null;errorWindowSeconds:number;errors:Record<keyof typeof reasons,number>}}
const states:Record<VolumeState,string>={'online':'Доступно','read-only':'Только чтение','unavailable':'Хранилище недоступно','unverified':'Подключение не подтверждено','not-configured':'SSD не настроен'}
const integer=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0
const decimal=(v:unknown):v is string=>typeof v==='string'&&/^(0|[1-9][0-9]{0,39})$/.test(v)
const timestamp=(v:unknown):v is string=>typeof v==='string'&&v.length<=30&&Number.isFinite(Date.parse(v))
function isVolume(v:Volume){
  if(!v||!Object.prototype.hasOwnProperty.call(states,v.state))return false
  if(v.state==='online'||v.state==='read-only')return decimal(v.totalBytes)&&decimal(v.usedBytes)&&decimal(v.availableBytes)&&BigInt(v.totalBytes)>0n&&BigInt(v.usedBytes)+BigInt(v.availableBytes)<=BigInt(v.totalBytes)&&timestamp(v.observedAt)
  return v.totalBytes===null&&v.usedBytes===null&&v.availableBytes===null&&v.observedAt===null
}
function isProcessing(value:unknown):boolean{
  if(value===undefined||value===null)return true;
  if(typeof value!=='object')return false;
  const sample=value as ProcessingSample;
  return integer(sample.averageBytesPerSecond)&&Boolean(sample.last)&&integer(sample.last.bytesPerSecond)&&integer(sample.last.durationMs)&&sample.last.durationMs>0&&timestamp(sample.last.completedAt)
}
function decode(value:unknown):Diagnostics{
  const d=value as Diagnostics
  if(!d||!timestamp(d.sampledAt)||!isVolume(d.hdd)||!isVolume(d.ssd)||typeof d.ssdEnabled!=='boolean'||(d.transfers!==null&&(!d.transfers||!['personal','finalizing','external','nfs'].every(k=>integer(d.transfers?.[k as keyof NonNullable<Diagnostics['transfers']>]))))||!d.nas||!['localConfigured','nasConfigured','readOnly','appendConfigured','available','unavailable','unknown','freshnessSeconds'].every(k=>integer(d.nas[k as keyof Diagnostics['nas']]))||d.nas.available+d.nas.unavailable+d.nas.unknown!==d.nas.nasConfigured||d.nas.readOnly+d.nas.appendConfigured!==d.nas.nasConfigured||!d.telemetry||d.telemetry.speedWindowSeconds!==60||!integer(d.telemetry.errorWindowSeconds)||d.telemetry.errorWindowSeconds>300||![d.telemetry.intakeBytesPerSecond,d.telemetry.durableBytesPerSecond].every(v=>v===null||integer(v))||!isProcessing(d.telemetry.intakeProcessing)||!isProcessing(d.telemetry.durableProcessing)||!d.telemetry.errors||!reasonKeys.every(k=>integer(d.telemetry.errors[k])))throw new Error('Invalid diagnostics')
  return d
}
function VolumeCard({title,kind,volume}:{title:string;kind:'HDD'|'SSD';volume:Volume}){
  const percent=storagePercent(volume.usedBytes,volume.totalBytes)
  return <article className="storage-diagnostic-card"><header><h4>{title}</h4><span className="storage-diagnostic-state" data-state={volume.state}>{states[volume.state]}</span></header>
    {percent!==null?<><div className="storage-diagnostic-capacity"><strong>{formatBytes(volume.availableBytes)}</strong><span>доступно из {formatBytes(volume.totalBytes)}</span></div><progress aria-label={`Занято на ${kind}`} value={percent} max={100}/><div className="storage-diagnostic-detail"><span>Занято {formatBytes(volume.usedBytes)}</span><span>{percent.toLocaleString('ru-RU') }%</span></div></>:<p className="account-hint">Ёмкость недоступна: измерение не подтверждено.</p>}
  </article>
}
const rate=(v:number|null)=>v===null?'Нет данных':`${formatBytes(v)}/с`
function SpeedCard({title,lastLabel,processing,windowRate}:{title:string;lastLabel:string;processing?:ProcessingSample|null;windowRate:number|null}){
  const last=processing?.last;
  return <article className="storage-diagnostic-card storage-diagnostic-speed"><h4>{title}</h4>
    <p>{lastLabel}</p><strong className="storage-diagnostic-rate">{rate(last?.bytesPerSecond??null)}</strong>
    {last?<p className="storage-diagnostic-completion"><time dateTime={last.completedAt}>{new Date(last.completedAt).toLocaleString('ru-RU')}</time><span>За {(last.durationMs/1000).toLocaleString('ru-RU',{maximumFractionDigits:3})} с</span></p>:<p>Нет наблюдавшихся завершений</p>}
    <dl className="storage-diagnostic-list storage-diagnostic-speed-detail"><div><dt>Средняя за обработку</dt><dd>{rate(processing?.averageBytesPerSecond??null)}</dd></div><div><dt>Средняя за 60 с</dt><dd>{rate(windowRate)}</dd></div></dl>
  </article>
}
export function StorageDiagnosticsSection(){
  const [snapshot,setSnapshot]=useState<Diagnostics|null>(null)
  const [error,setError]=useState(false)
  const [loading,setLoading]=useState(true)
  const [ownerLost,setOwnerLost]=useState(false)
  const owner=useRef(tokenStorage.getOwnerGeneration())
  const reader=useRef<AbortController|null>(null)
  const read=useCallback(async()=>{
    if(reader.current||owner.current!==tokenStorage.getOwnerGeneration())return
    const controller=new AbortController();reader.current=controller;setLoading(true)
    try{
      const d=decode(await apiRequest<unknown>({method:'GET',url:'/admin/storage-diagnostics',signal:controller.signal,timeout:10_000}))
      if(!controller.signal.aborted&&owner.current===tokenStorage.getOwnerGeneration()){setSnapshot(d);setError(false)}
    }catch{if(!controller.signal.aborted&&owner.current===tokenStorage.getOwnerGeneration()){setSnapshot(null);setError(true)}}
    finally{if(reader.current===controller){reader.current=null;setLoading(false)}}
  },[])
  useEffect(()=>{
    const stop=tokenStorage.onOwnerChange(()=>{reader.current?.abort();reader.current=null;setSnapshot(null);setError(false);setLoading(false);setOwnerLost(true)})
    void read()
    const timer=setInterval(()=>{if(document.visibilityState!=='hidden')void read()},10_000)
    return()=>{stop();clearInterval(timer);reader.current?.abort();reader.current=null}
  },[read])
  return <section className="account-section storage-diagnostics-section" aria-labelledby="storage-diagnostics-title">
    <header className="storage-diagnostics-heading"><div><h3 id="storage-diagnostics-title">Хранилище сервера</h3><p className="account-hint">Состояние файловых систем и передачи данных. Только чтение.</p></div><button className="button button--ghost" type="button" disabled={loading||ownerLost} onClick={()=>void read()}>Обновить показатели</button></header>
    {ownerLost?<p role="status">Сеанс изменился. Откройте настройки заново.</p>:null}
    {loading&&!snapshot?<p role="status">Загружаем диагностику…</p>:null}
    {error?<p role="alert">Не удалось получить диагностику. Повторите попытку.</p>:null}
    {snapshot?<>
      <div className="storage-diagnostics-grid"><VolumeCard title="HDD · постоянное хранение" kind="HDD" volume={snapshot.hdd}/><VolumeCard title="SSD · временная загрузка" kind="SSD" volume={snapshot.ssd}/></div>
      <p className="storage-diagnostic-note">Свободно — пространство, доступное сервису. Резерв файловой системы может не входить в него.</p>
      <div className="storage-diagnostics-grid"><SpeedCard title="Приём на SSD" lastLabel="Последняя подтверждённая часть" processing={snapshot.telemetry.intakeProcessing} windowRate={snapshot.telemetry.intakeBytesPerSecond}/><SpeedCard title="Финальная запись на HDD" lastLabel="Последняя завершённая запись" processing={snapshot.telemetry.durableProcessing} windowRate={snapshot.telemetry.durableBytesPerSecond}/></div>
      <p className="storage-diagnostic-note">{snapshot.ssdEnabled?'Скорости логические, не мгновенная скорость диска или сети. Обработка — суммарные подтверждённые байты за измеренное время успешных операций с запуска, без учёта простоя. Средняя за 60 с по-прежнему включает простой; после запуска требуется 60 с измерений. После перезапуска последние значения появляются с новыми завершениями.':'SSD-режим выключен'}</p>
      <article className="storage-diagnostic-card"><h4>Операции в работе</h4>{snapshot.transfers?<dl className="storage-diagnostic-list">{([['Загрузки (резервы)',snapshot.transfers.personal],['Финализация SSD',snapshot.transfers.finalizing],['Внешние загрузки',snapshot.transfers.external],['Запись NFS',snapshot.transfers.nfs]] as const).map(([label,count])=><div key={label}><dt>{label}</dt><dd>{count}</dd></div>)}</dl>:<p>Сведения об операциях недоступны</p>}<p className="storage-diagnostic-note">Состояния могут пересекаться; это не количество подключённых пользователей.</p></article>
      <article className="storage-diagnostic-card"><h4>Внешние хранилища</h4><dl className="storage-diagnostic-list"><div><dt>Локальные источники</dt><dd>{snapshot.nas.localConfigured}</dd></div><div><dt>NAS / NFS</dt><dd>{snapshot.nas.nasConfigured}</dd></div><div><dt>Только чтение</dt><dd>{snapshot.nas.readOnly}</dd></div><div><dt>Разрешено добавление (настроено)</dt><dd>{snapshot.nas.appendConfigured}</dd></div></dl>{snapshot.nas.nasConfigured>0?<><div className="storage-diagnostic-statuses"><span data-state="online">{snapshot.nas.available} · подтверждено</span><span data-state="unavailable">{snapshot.nas.unavailable} · проверка не прошла</span><span data-state="unverified">{snapshot.nas.unknown} · нет свежей проверки</span></div><p className="storage-diagnostic-note">Последние штатные проверки чтения не старше {snapshot.nas.freshnessSeconds/60} мин. Страница не опрашивает NAS; разрешение записи не означает проверку writer.</p></>:<p>NAS не настроен.</p>}</article>
      <article className="storage-diagnostic-card"><h4>Недавние ошибки передачи</h4><p className="storage-diagnostic-note">За {snapshot.telemetry.errorWindowSeconds} с; учтённые сервером категории HTTP-ошибок передачи, не полный журнал сетевых отказов и не диагноз диска.</p><dl className="storage-diagnostic-list">{reasonKeys.map(key=><div key={key}><dt>{reasons[key]}</dt><dd>{snapshot.telemetry.errors[key]}</dd></div>)}</dl></article>
      <StorageHistoryPanel/><p className="storage-diagnostic-note">Обновлено: {new Date(snapshot.sampledAt).toLocaleTimeString('ru-RU')} · автоматически раз в 10 с</p>
    </>:null}
  </section>
}
