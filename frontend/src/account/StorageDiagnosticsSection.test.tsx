import { render, screen, cleanup, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StorageDiagnosticsSection } from './StorageDiagnosticsSection'
import { apiClient } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
const capacity={state:'online',totalBytes:'1099511627776',usedBytes:'549755813888',availableBytes:'549755813888',observedAt:'2026-12-26T01:00:00Z'}
const unknown={state:'not-configured',totalBytes:null,usedBytes:null,availableBytes:null,observedAt:null}
const fixture={sampledAt:'2026-12-26T01:00:00Z',hdd:capacity,ssd:unknown,ssdEnabled:false,transfers:null,nas:{localConfigured:1,nasConfigured:1,readOnly:1,appendConfigured:0,available:0,unavailable:0,unknown:1,freshnessSeconds:120},telemetry:{speedWindowSeconds:60,intakeBytesPerSecond:null,durableBytesPerSecond:null,errorWindowSeconds:300,errors:{invalid:0,limit:0,conflict:1,busy:2,unavailable:3,interrupted:0,server:0}}}
afterEach(()=>{cleanup();apiClient.defaults.adapter=undefined;vi.restoreAllMocks()})
describe('storage diagnostics',()=>{
  it('only reads, explicitly displays unavailable samples and NAS uncertainty',async()=>{
    const calls:string[]=[];apiClient.defaults.adapter=async config=>{calls.push(`${config.method}:${config.url}`);return {data:{success:true,data:fixture},status:200,statusText:'OK',headers:{},config}}
    render(<StorageDiagnosticsSection />)
    expect(await screen.findByText('SSD не настроен')).toBeInTheDocument()
    expect(screen.getByText('1 · нет свежей проверки')).toBeInTheDocument()
    expect(screen.getByText('Сведения об операциях недоступны')).toBeInTheDocument()
    expect(screen.getByText('SSD-режим выключен')).toBeInTheDocument()
    expect(screen.getByRole('progressbar',{name:'Занято на HDD'})).toHaveAttribute('value','50')
    await userEvent.click(screen.getByRole('button',{name:'Обновить показатели'}))
    await waitFor(()=>expect(calls).toEqual(['get:/admin/storage-diagnostics','get:/admin/storage-diagnostics']))
  })
  it('clears private results on session owner change and rejects malformed data',async()=>{
    apiClient.defaults.adapter=async config=>({data:{success:true,data:fixture},status:200,statusText:'OK',headers:{},config})
    render(<StorageDiagnosticsSection />)
    await screen.findByText('SSD не настроен')
    tokenStorage.clear()
    await waitFor(()=>expect(screen.queryByText('SSD не настроен')).not.toBeInTheDocument())
    cleanup()
    apiClient.defaults.adapter=async config=>({data:{success:true,data:{...fixture,hdd:{state:'online',totalBytes:'private-path'}}},status:200,statusText:'OK',headers:{},config})
    render(<StorageDiagnosticsSection />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось получить диагностику')
    expect(screen.queryByText('private-path')).not.toBeInTheDocument()
  })
})

it('retains last observed actual processing speed independently from an idle 60 second rate',async()=>{
 const sample={last:{bytesPerSecond:2097152,durationMs:750,completedAt:'2026-12-26T01:00:00Z'},averageBytesPerSecond:1572864};
 apiClient.defaults.adapter=async config=>({data:{success:true,data:{...fixture,ssdEnabled:true,telemetry:{...fixture.telemetry,intakeBytesPerSecond:0,durableBytesPerSecond:0,intakeProcessing:sample,durableProcessing:null}}},status:200,statusText:'OK',headers:{},config});
 render(<StorageDiagnosticsSection/>);
 const heading=await screen.findByRole('heading',{name:'Приём на SSD'});
 const card=heading.closest('article')!;
 expect(within(card).getByText('Последняя подтверждённая часть')).toBeVisible();
 expect(within(card).getByText('2 МБ/с')).toBeVisible();
 expect(within(card).getByText('1,5 МБ/с')).toBeVisible();
 expect(within(card).getByText('Средняя за 60 с')).toBeVisible();
 expect(within(card).getByText('0 Б/с')).toBeVisible();
 expect(card.querySelector('time')).toHaveAttribute('datetime',sample.last.completedAt);
 const durable=screen.getByRole('heading',{name:'Финальная запись на HDD'}).closest('article')!;
 expect(within(durable).getAllByText('Нет данных').length).toBeGreaterThan(0);
});
