import { useCallback,useEffect,useRef,useState } from 'react'
import { tokenStorage } from '../auth/tokenStorage'
import { formatBytes,storagePercent } from '../ui/formatBytes'
import { decodeAdmin,decodeDuplicates,decodeLarge,decodeMembers,decodePersonal,labels,readAnalysis,type Aggregate,type Cursor,type FileRow,type Page,type Usage } from './storage-analyzer-api'
import './storage-analyzer.css'

function useAnalysis<T>(url:string,decode:(value:unknown)=>T){
  const [data,setData]=useState<T|null>(null)
  const [loading,setLoading]=useState(true)
  const [error,setError]=useState(false)
  const [ownerLost,setOwnerLost]=useState(false)
  const owner=useRef(tokenStorage.getOwnerGeneration())
  const pending=useRef<AbortController|null>(null)
  const read=useCallback(async(cursor?:Cursor,merge?:(previous:T|null,value:T)=>T)=>{
    if(pending.current||owner.current!==tokenStorage.getOwnerGeneration())return
    const controller=new AbortController();pending.current=controller;setLoading(true);setError(false)
    try{
      const value=await readAnalysis(url,decode,controller.signal,cursor)
      if(!controller.signal.aborted&&owner.current===tokenStorage.getOwnerGeneration()){
        setData(previous=>merge?merge(previous,value):value)
      }
    }catch{if(!controller.signal.aborted&&owner.current===tokenStorage.getOwnerGeneration()){setError(true);setData(null)}}
    finally{if(pending.current===controller){pending.current=null;setLoading(false)}}
  },[url,decode])
  useEffect(()=>{
    const stop=tokenStorage.onOwnerChange(()=>{pending.current?.abort();pending.current=null;setData(null);setLoading(false);setError(false);setOwnerLost(true)})
    void read()
    return()=>{stop();pending.current?.abort();pending.current=null}
  },[read])
  return {data,loading,error,ownerLost,read}
}
type ReaderState={loading:boolean;error:boolean;ownerLost:boolean;read:()=>void}
function ReadState({reader}:{reader:ReaderState}){
  if(reader.ownerLost)return <p role="status">Сеанс изменился. Откройте настройки заново.</p>
  if(reader.error)return <div><p role="alert">Не удалось получить анализ хранилища.</p><button className="button button--ghost" onClick={()=>reader.read()} type="button">Повторить</button></div>
  if(reader.loading)return <p role="status">Загружаем данные…</p>
  return null
}
function UsageRow({label,usage}:{label:string;usage:Usage}){
  return <div><dt>{label}<small>{BigInt(usage.count).toLocaleString('ru-RU')} файлов</small></dt><dd>{formatBytes(usage.bytes)}</dd></div>
}
function Allocation({data}:{data:Aggregate}){
  return <>
    <dl className="storage-analyzer-list"><UsageRow label="Активные файлы" usage={data.active}/><UsageRow label="Корзина" usage={data.trash}/><UsageRow label="Не классифицировано" usage={data.unclassified}/>{data.history?<UsageRow label="История версий" usage={data.history}/>:<div><dt>История версий: нет данных</dt></div>}</dl>
    <h4>По типам активных файлов</h4>
    <div className="storage-analyzer-categories">{data.categories.map(category=><div key={category.category}><span>{labels[category.category]}</span><strong>{formatBytes(category.bytes)}</strong><progress className="storage-analyzer-progress" aria-label={labels[category.category]} max={100} value={storagePercent(category.bytes,data.active.bytes)??0}/></div>)}</div>
    <p className="account-hint">Внешние библиотеки и NAS не входят в этот расчёт. Логические байты каталога не равны физической ёмкости диска.</p>
  </>
}
function PersonalOverview(){
  const reader=useAnalysis('/storage-analyzer/summary',decodePersonal),data=reader.data
  return <div><ReadState reader={reader}/>{data?<><div className="storage-analyzer-head"><small>Снимок каталога · {new Date(data.sampledAt).toLocaleTimeString('ru-RU')}</small><button className="button button--ghost" disabled={reader.loading} onClick={()=>void reader.read()} type="button">Обновить анализ</button></div>
    <Allocation data={data}/>
    <h4>Проверенные хеши</h4><dl className="storage-analyzer-list"><UsageRow label="Хеш подтверждён" usage={data.verified}/><UsageRow label="Хеш не подтверждён" usage={data.unknown}/></dl>
    <p className="account-hint">Логический объём повторных копий: {formatBytes(data.duplicateExtraBytes)}. Это не гарантия освобождения места. Непроверенные файлы не участвуют в поиске дубликатов.</p></>:null}</div>
}
function appendPage<T>(previous:Page<T>|null,next:Page<T>):Page<T>{return {items:[...(previous?.items??[]),...next.items],next:next.next}}
function FileRows({items}:{items:FileRow[]}){
  return <ul className="storage-analyzer-files">{items.map(file=><li key={file.id}><span title={file.name}>{file.name}<small>{file.parentId===null?'Мои файлы':(file.parentName??'Папка')} · {new Date(file.updatedAt).toLocaleDateString('ru-RU')}</small></span><strong>{formatBytes(file.size)}</strong></li>)}</ul>
}
function FilePage({url,members=false}:{url:string;members?:boolean}){
  const reader=useAnalysis(url,members?decodeMembers:decodeLarge),data=reader.data
  return <div><ReadState reader={reader}/>{data?<>{data.items.length?<FileRows items={data.items}/>:<p>Файлы не найдены.</p>}{data.next?<button className="button button--ghost" disabled={reader.loading} onClick={()=>void reader.read(data.next!,appendPage)} type="button">Показать ещё</button>:null}</>:null}</div>
}
function Duplicates(){
  const reader=useAnalysis('/storage-analyzer/duplicates',decodeDuplicates),data=reader.data
  const [open,setOpen]=useState<number|null>(null)
  return <div><p className="account-hint">Только совпадения подтверждённого SHA-256 и размера. Исторические версии и файлы с непроверенным хешем не участвуют.</p><ReadState reader={reader}/>
    {data?<>{data.items.length?<ul className="storage-analyzer-groups">{data.items.map(group=><li key={group.representativeId}><div className="storage-analyzer-head"><div><strong>{formatBytes(group.size)} · {BigInt(group.count).toLocaleString('ru-RU')} копий</strong><small>Повторные байты: {formatBytes(group.extraBytes)}</small></div><button className="button button--ghost" aria-expanded={open===group.representativeId} onClick={()=>setOpen(open===group.representativeId?null:group.representativeId)} type="button">{open===group.representativeId?'Скрыть':'Показать файлы'}</button></div>
      {open===group.representativeId?<FilePage key={group.representativeId} url={`/storage-analyzer/duplicates/${group.representativeId}/members`} members/>:null}</li>)}</ul>:<p>Подтверждённых дубликатов нет.</p>}
      {data.next?<button className="button button--ghost" disabled={reader.loading} onClick={()=>void reader.read(data.next!,appendPage)} type="button">Показать ещё</button>:null}</>:null}</div>
}
export function StorageAnalyzerSection(){
  const [tab,setTab]=useState<'overview'|'large'|'duplicates'>('overview')
  return <div className="storage-analyzer" aria-label="Анализатор хранилища">
    <div className="storage-analyzer-tabs" role="group" aria-label="Анализ хранилища">{([['overview','Обзор'],['large','Крупные'],['duplicates','Дубликаты']] as const).map(([id,label])=><button type="button" key={id} aria-pressed={tab===id} onClick={()=>setTab(id)}>{label}</button>)}</div>
    {tab==='overview'?<PersonalOverview/>:tab==='large'?<FilePage url="/storage-analyzer/large"/>:<Duplicates/>}
  </div>
}
export function AdminStorageDistribution(){
  const reader=useAnalysis('/admin/storage-analyzer/summary',decodeAdmin),data=reader.data
  const stateLabel={active:'Активные',trash:'Корзина',unclassified:'Не классифицировано'}
  return <section className="account-section storage-analyzer" aria-label="Распределение"><div className="storage-analyzer-head"><div><h3>Распределение</h3><small>Все внутренние аккаунты · агрегаты</small></div><button className="button button--ghost" disabled={reader.loading||reader.ownerLost} onClick={()=>void reader.read()} type="button">Обновить</button></div>
    <ReadState reader={reader}/>{data?<><Allocation data={data}/><h4>По местам хранения</h4><dl className="storage-analyzer-list">{data.locations.map(location=><div key={location.locationId+location.state}><dt>{location.label}<small>{stateLabel[location.state]} · {BigInt(location.count).toLocaleString('ru-RU')} файлов</small></dt><dd>{formatBytes(location.bytes)}</dd></div>)}</dl>{data.moreLocations?<p className="account-hint">Показаны первые 150 групп; итоговые показатели включают все места.</p>:null}</>:null}
  </section>
}
