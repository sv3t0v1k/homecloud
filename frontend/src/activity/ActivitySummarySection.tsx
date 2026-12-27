import { useEffect,useRef,useState } from 'react'
import { apiRequest } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { activityLabels,type ActivityCount,type ActivityKind } from './activityTypes'
import { Icon } from '../ui/Icon'
import './activity.css'
const summaryLabels:Record<ActivityKind,string>={
  upload:'Загрузки',
  'public-upload':'Получено по ссылкам',
  move:'Перемещения',
  'share-create':'Создано ссылок',
  'share-revoke':'Закрыто ссылок',
  replace:'Замены версий',
  restore:'Восстановления версий',
}

export function ActivitySummarySection(){
  const owner=useRef(tokenStorage.getOwnerGeneration())
  const [counts,setCounts]=useState<ActivityCount[]|null>(null)
  const [error,setError]=useState(false)
  const [lost,setLost]=useState(false)
  const [refresh,setRefresh]=useState(0)
  useEffect(()=>{
    const control=new AbortController()
    const stop=tokenStorage.onOwnerChange(()=>{control.abort();setCounts(null);setError(false);setLost(true)})
    if(owner.current===tokenStorage.getOwnerGeneration())void apiRequest<ActivityCount[]>({method:'GET',url:'/activity/summary',signal:control.signal,timeout:10_000}).then(data=>{
      if(!control.signal.aborted&&owner.current===tokenStorage.getOwnerGeneration())setCounts(data)
    }).catch(()=>{if(!control.signal.aborted&&owner.current===tokenStorage.getOwnerGeneration())setError(true)})
    return()=>{stop();control.abort()}
  },[refresh])
  const totals=(Object.keys(activityLabels) as ActivityKind[]).map(kind=>({kind,count:counts?.filter(row=>row.kind===kind).reduce((sum,row)=>sum+row.count,0)??0}))
  return <section className="account-section activity-summary" aria-labelledby="activity-summary-title">
    <header className="activity-summary-header"><h3 id="activity-summary-title">Активность сервера</h3>
      <button type="button" className="icon-button" aria-label="Обновить статистику активности" disabled={lost||(!counts&&!error)} onClick={()=>{setCounts(null);setError(false);setRefresh(value=>value+1)}}><Icon name="refresh"/></button></header>
    <p className="account-hint">За последние 30 дней</p>
    <p className="account-hint">Суммарные операции по сохранённой истории, без имён файлов и данных отдельных пользователей.</p>
    {!counts&&!error&&!lost?<p role="status">Получаем статистику…</p>:null}
    {error?<p role="alert">Не удалось загрузить статистику активности.</p>:null}
    {lost?<p role="status">Сессия изменилась.</p>:null}
    {counts?<dl className="activity-summary-counts">{totals.map(row=><div key={row.kind}><dt>{summaryLabels[row.kind]}</dt><dd>{row.count.toLocaleString('ru-RU')}</dd></div>)}</dl>:null}
  </section>
}
