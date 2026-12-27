import { useEffect, useRef, useState } from 'react'
import { apiRequest } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { formatBytes } from '../ui/formatBytes'

const ranges={'1h':{label:'1 ч',minutes:60,bucket:1},'24h':{label:'24 ч',minutes:1440,bucket:5},'7d':{label:'7 д',minutes:10080,bucket:60}} as const
type Range=keyof typeof ranges
type Point={from:string;to:string;observedSeconds:number;transferSeconds:number;intakeBytesPerSecond:number|null;durableBytesPerSecond:number|null;cpuPercent:number|null;rssBytes:number|null}
type History={range:Range;bucketMinutes:number;sampledAt:string;points:Point[]}
type Metric='intakeBytesPerSecond'|'durableBytesPerSecond'|'cpuPercent'|'rssBytes'
const validNumber=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=Number.MAX_SAFE_INTEGER
function decode(value:unknown,range:Range):History{
  const h=value as History;
  const config=ranges[range];
  if(!h||h.range!==range||h.bucketMinutes!==config.bucket||!Number.isFinite(Date.parse(h.sampledAt))||!Array.isArray(h.points)||h.points.length!==config.minutes/config.bucket)throw Error('Invalid history');
  let prior:number|undefined;
  for(const p of h.points){
    if(!p||!Number.isFinite(Date.parse(p.from))||!Number.isFinite(Date.parse(p.to))||Date.parse(p.to)-Date.parse(p.from)!==config.bucket*60_000||(prior!==undefined&&Date.parse(p.from)!==prior)||
      !Number.isSafeInteger(p.observedSeconds)||p.observedSeconds<0||p.observedSeconds>config.bucket*75||
      !Number.isSafeInteger(p.transferSeconds)||p.transferSeconds<0||p.transferSeconds>p.observedSeconds||
      !(p.transferSeconds?[p.intakeBytesPerSecond,p.durableBytesPerSecond].every(validNumber):p.intakeBytesPerSecond===null&&p.durableBytesPerSecond===null)||
      !(p.observedSeconds?[p.cpuPercent,p.rssBytes].every(validNumber):p.cpuPercent===null&&p.rssBytes===null))throw Error('Invalid history point');
    prior=Date.parse(p.to);
  }
  return h;
}
const fmt=(metric:Metric,v:number|null)=>v===null?'Нет данных':metric==='cpuPercent'?v.toLocaleString('ru-RU',{maximumFractionDigits:1})+' %':formatBytes(v)+(metric==='rssBytes'?'':'/с')
const names:Record<Metric,string>={intakeBytesPerSecond:'Приём SSD',durableBytesPerSecond:'Запись HDD',cpuPercent:'CPU backend',rssBytes:'RAM backend (RSS)'}
const time=(value:string)=>new Date(value).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'})
function Chart({title,points,metrics}:{title:string;points:Point[];metrics:Metric[]}){
  const max=Math.max(1,...points.flatMap(p=>metrics.map(m=>p[m]??0)));
  const x=(i:number)=>10+300*i/Math.max(1,points.length-1)
  const y=(v:number)=>106-96*v/max;
  return <div className="storage-history-chart"><h5>{title}</h5><div className="storage-history-legend">{metrics.map((m,i)=><span key={m} data-series={i}>{names[m]}</span>)}</div>
    <div className="storage-history-axis">{fmt(metrics[0],max)}</div>
    <svg role="img" aria-label={title} viewBox="0 0 320 116" preserveAspectRatio="none">
      {[10,58,106].map(value=><line key={value} x1={10} x2={310} y1={value} y2={value} className="storage-history-gridline"/>)}
      {metrics.map((m,i)=>{const paths:string[]=[];let drawing=false;points.forEach((p,index)=>{const v=p[m];if(v===null){drawing=false;return}if(!drawing)paths.push('M '+x(index)+' '+y(v));else paths[paths.length-1]+=' L '+x(index)+' '+y(v);drawing=true});return <g key={m} data-series={i}>{paths.map((path,index)=><path key={index} d={path} fill="none" strokeWidth={2} vectorEffect="non-scaling-stroke"/>)}{points.map((p,index)=>p[m]!==null&&(points[index-1]?.[m]??null)===null&&(points[index+1]?.[m]??null)===null?<circle key={index} cx={x(index)} cy={y(p[m]!)} r={2}/>:null)}</g>})}
    </svg>
    <div className="storage-history-axis"><span>0</span><span>{time(points[0].from)} — {time(points[points.length-1].to)}</span></div>
  </div>
}
export function StorageHistoryPanel(){
 const [range,setRange]=useState<Range>('1h')
 const [history,setHistory]=useState<History|null>(null)
 const [error,setError]=useState(false)
 const [lost,setLost]=useState(false)
 const owner=useRef(tokenStorage.getOwnerGeneration())
 useEffect(()=>{
  let stopped=false;let controller:AbortController|null=null;
  const read=async()=>{
    if(controller||stopped||owner.current!==tokenStorage.getOwnerGeneration())return
    const active=new AbortController();controller=active
    try{
      const data=decode(await apiRequest<unknown>({method:'GET',url:'/admin/storage-diagnostics/history',params:{range},signal:active.signal,timeout:10_000}),range)
      if(!stopped&&!active.signal.aborted&&owner.current===tokenStorage.getOwnerGeneration()){setHistory(data);setError(false)}
    }catch{if(!stopped&&!active.signal.aborted&&owner.current===tokenStorage.getOwnerGeneration()){setHistory(null);setError(true)}}
    finally{if(controller===active)controller=null}
  }
  const stop=tokenStorage.onOwnerChange(()=>{stopped=true;controller?.abort();setHistory(null);setError(false);setLost(true)})
  void read();const timer=setInterval(()=>{if(document.visibilityState!=='hidden')void read()},60_000)
  return()=>{stopped=true;stop();controller?.abort();clearInterval(timer)}
 },[range])
 const shown=history?.range===range?history:null;
 const last=shown?.points[shown.points.length-1]
 return <article className="storage-diagnostic-card storage-history">
  <header><h4>История диагностики</h4><div className="storage-history-ranges" role="group" aria-label="Период истории">{(Object.keys(ranges) as Range[]).map(r=><button type="button" className="button button--ghost" disabled={lost} key={r} aria-pressed={range===r} onClick={()=>{setRange(r);setError(false)}}>{ranges[r].label}</button>)}</div></header>
  <p>Показатели backend-процесса и логической передачи. Пропуски не означают нулевую нагрузку.</p>
  {lost?<p role="status">Сеанс изменился. Откройте настройки заново.</p>:error?<p role="alert">Не удалось получить историю. Повторите попытку позже.</p>:!shown?<p role="status">Загружаем историю…</p>:<>
   <div className="storage-diagnostics-grid storage-history-stats">
    <div aria-label="Последние CPU backend"><span>CPU backend</span><strong>{fmt('cpuPercent',last!.cpuPercent)}</strong><small>100 % — одно ядро</small></div>
    <div aria-label="Последние RAM backend"><span>RAM backend</span><strong>{fmt('rssBytes',last!.rssBytes)}</strong><small>RSS, не память VM</small></div>
   </div>
   <p>Сумма длительностей выборок: {shown.points.reduce((n,p)=>n+p.observedSeconds,0)} с · окно {ranges[range].label}</p>
   <p>Сумма наблюдений передачи: {shown.points.reduce((n,p)=>n+p.transferSeconds,0)} с; средняя включает простой только наблюдавшихся интервалов.</p>
   <Chart title="Скорость передачи — история" points={shown.points} metrics={['intakeBytesPerSecond','durableBytesPerSecond']}/>
   <div className="storage-diagnostics-grid"><Chart title="CPU процесса — история" points={shown.points} metrics={['cpuPercent']}/><Chart title="RAM процесса — история" points={shown.points} metrics={['rssBytes']}/></div>
   <details><summary>Таблица измерений</summary><div className="storage-history-table"><table><thead><tr><th>До</th><th>Наблюдение</th><th>Передача</th><th>SSD</th><th>HDD</th><th>CPU</th><th>RSS</th></tr></thead><tbody>{shown.points.map(p=><tr key={p.to}><td>{time(p.to)}</td><td>{p.observedSeconds} с</td><td>{p.transferSeconds} с</td>{(Object.keys(names) as Metric[]).map(m=><td key={m}>{fmt(m,p[m])}</td>)}</tr>)}</tbody></table></div></details>
   <p>Выборка обновляется раз в минуту. Получено: {time(shown.sampledAt)}</p>
  </>}
 </article>
}
