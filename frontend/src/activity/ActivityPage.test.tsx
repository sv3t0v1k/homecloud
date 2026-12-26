import { cleanup,render,screen,waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach,expect,it,vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { apiRequest } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { ActivityPage } from './ActivityPage'
import { ActivitySummarySection } from './ActivitySummarySection'

vi.mock('../api/client',()=>({apiRequest:vi.fn()}))
const req=vi.mocked(apiRequest)
const doc={id:'1',fileId:101,folderId:null,parentId:10,isFolder:false,name:'Отчёт.txt',size:'18',mimeType:'text/plain',updatedAt:'2026-12-26T01:00:00Z',occurredAt:'2026-12-26T02:00:00Z'}
afterEach(()=>{cleanup();req.mockReset();tokenStorage.clear()})
const view=()=>render(<MemoryRouter><ActivityPage/></MemoryRouter>)
it('switches recent and history, labels received uploads and offers no unsupported preview',async()=>{
  req.mockImplementation(async ({url})=>url==='/activity/recent'?{items:[doc],hasMore:false}:{items:[{...doc,name:'Архив.zip',mimeType:'application/zip',kind:'public-upload'}],hasMore:false})
  view()
  await screen.findByRole('button',{name:'Отчёт.txt'})
  expect(screen.getByRole('button',{name:'Просмотреть Отчёт.txt'})).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button',{name:'История'}))
  expect(await screen.findByText('Получен по ссылке')).toBeInTheDocument()
  expect(screen.queryByRole('button',{name:'Просмотреть Архив.zip'})).toBeNull()
  await userEvent.click(screen.getByRole('button',{name:'Действия: Архив.zip'}))
  expect(screen.getByRole('menuitem',{name:'Показать в папке'})).toBeInTheDocument()
  expect(screen.queryByRole('menuitem',{name:'Просмотр'})).toBeNull()
})
it('uses bounded pages and clears private rows after owner change',async()=>{
  req.mockResolvedValue({items:[doc],hasMore:true})
  view()
  await screen.findByRole('button',{name:'Отчёт.txt'})
  await userEvent.click(screen.getByRole('button',{name:'Следующая страница'}))
  await waitFor(()=>expect(req).toHaveBeenLastCalledWith(expect.objectContaining({url:'/activity/recent',params:{offset:50}})))
  await screen.findByRole('button',{name:'Отчёт.txt'})
  tokenStorage.clear()
  await waitFor(()=>expect(screen.queryByRole('button',{name:'Отчёт.txt'})).toBeNull())
})
it('renders aggregates without personal metadata',async()=>{
  req.mockResolvedValue([{day:'2026-12-26',kind:'upload',count:3},{day:'2026-12-25',kind:'upload',count:2}])
  render(<ActivitySummarySection/>)
  expect(await screen.findByText('5')).toBeInTheDocument()
  expect(screen.getByText('За последние 30 дней')).toBeInTheDocument()
  expect(req).toHaveBeenCalledWith(expect.objectContaining({url:'/activity/summary'}))
})
