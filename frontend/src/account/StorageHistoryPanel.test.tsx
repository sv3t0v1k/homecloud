import { cleanup,render,screen,waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach,it,expect } from 'vitest'
import { StorageHistoryPanel } from './StorageHistoryPanel'
import { apiClient } from '../api/client'
const payload={range:'1h',bucketMinutes:1,sampledAt:'2026-12-28T00:01:00Z',points:Array.from({length:60},(_,i)=>({from:new Date(Date.UTC(2026,11,27,23,i)).toISOString(),to:new Date(Date.UTC(2026,11,27,23,i+1)).toISOString(),observedSeconds:i===58?60:0,transferSeconds:i===58?60:0,intakeBytesPerSecond:i===58?0:null,durableBytesPerSecond:i===58?1024:null,cpuPercent:i===58?25:null,rssBytes:i===58?1024:null}))}
afterEach(()=>{cleanup();apiClient.defaults.adapter=undefined})
it('reports observed coverage and absent latest values instead of synthetic zeros',async()=>{
 apiClient.defaults.adapter=async config=>({data:{success:true,data:payload},status:200,statusText:'OK',headers:{},config})
 render(<StorageHistoryPanel/>)
 expect(await screen.findByText('Сумма длительностей выборок: 60 с · окно 1 ч')).toBeVisible()
 expect(screen.getByRole('img',{name:'Скорость передачи — история'})).toBeVisible()
 expect(screen.getByLabelText('Последние CPU backend')).toHaveTextContent('Нет данных')
 await userEvent.click(screen.getByRole('button',{name:'24 ч'}))
 await waitFor(()=>expect(screen.getByRole('alert')).toHaveTextContent('Не удалось получить историю'))
})
