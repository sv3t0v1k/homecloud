import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { apiRequest } from '../api/client'
import { ToastProvider } from '../ui/toast'
import { FavoritesProvider, useFavorites } from './FavoritesContext'
import { type Favorite } from './favoriteTypes'
import { FavoritesPage } from './FavoritesPage'

vi.mock('../api/client', () => ({apiRequest: vi.fn()}))
const req=vi.mocked(apiRequest)
afterEach(()=>{cleanup();req.mockReset()})
function Add() {
  const favorites=useFavorites()!
  const item=favorites.action('f-101')
  return <button disabled={item.disabled} onClick={item.onSelect}>{item.label}</button>
}
it('renders local icons for owner and external favorite files', async () => {
  req.mockResolvedValue([
    {key:'f-101',source:'owner',kind:'file',name:'Таблица.xlsx',fileId:101,size:'123'},
    {key:'e-102',source:'external',kind:'file',name:'Проект.vwx',libraryId:'library',nodeId:'a'.repeat(64),size:'321'},
  ])
  render(app())
  expect((await screen.findByRole('button',{name:'Таблица.xlsx'})).closest('li')?.querySelector('[data-file-kind]')).toHaveAttribute('data-file-kind','spreadsheet')
  expect((await screen.findByRole('button',{name:'Проект.vwx'})).closest('li')?.querySelector('[data-file-kind]')).toHaveAttribute('data-file-kind','cad')
})
function app() { return <MemoryRouter><ToastProvider><FavoritesProvider><Add/><FavoritesPage/></FavoritesProvider></ToastProvider></MemoryRouter> }
it('adds/removes server-side, restores selection after remount and uses existing actions',async()=>{
  let pins:Favorite[]=[]
  req.mockImplementation(async ({method})=>{
    if(method==='PUT') pins=[{key:'f-101',source:'owner',kind:'folder',name:'Документы',fileId:101,folderId:10,size:null}]
    if(method==='DELETE') pins=[]
    return (method==='GET'?pins:{key:'f-101'}) as never
  })
  const user=userEvent.setup(), first=render(app())
  const add=screen.getByRole('button',{name:'В избранное'})
  await waitFor(()=>expect(add).toBeEnabled())
  await user.click(add)
  await screen.findByText('Документы')
  const notice = (await screen.findByText('Добавлено в избранное.')).closest('[role="status"]')!
  expect(notice.querySelector('[data-success-mark]')).toHaveAttribute('data-success-mark', 'favorite')
  expect(notice.querySelector('[data-success-mark]')).toHaveAttribute('aria-hidden', 'true')
  expect(req).toHaveBeenCalledWith(expect.objectContaining({method:'PUT',url:'/favorites/f-101'}))
  first.unmount()
  render(app())
  await screen.findByText('Документы')
  await user.click(screen.getByRole('button',{name:'Действия: Документы'}))
  await user.click(screen.getByRole('menuitem',{name:'Убрать из избранного'}))
  await screen.findByText('Сохраните нужное под рукой')
  expect(req).toHaveBeenCalledWith(expect.objectContaining({method:'DELETE',url:'/favorites/f-101'}))
})

it('does not celebrate a pending or failed favorite request', async () => {
  let reject!: (reason: Error) => void
  req.mockImplementation(async ({method}) => method === 'PUT' ? await new Promise((_, fail) => { reject = fail }) : [] as never)
  render(app())
  const add=screen.getByRole('button',{name:'В избранное'})
  await waitFor(()=>expect(add).toBeEnabled())
  await userEvent.click(add)
  await waitFor(()=>expect(reject).toBeTypeOf('function'))
  expect(document.querySelector('[data-success-mark]')).toBeNull()
  expect(add).toBeDisabled()
  reject(new Error('server rejected'))
  const error = await screen.findByText('Не удалось изменить избранное. Проверьте доступ и повторите.')
  expect(error.closest('[role="alert"]')).toBeInTheDocument()
  expect(document.querySelector('[data-success-mark]')).toBeNull()
})

it('only exposes preview for supported owner and external favorites', async () => {
  req.mockResolvedValue([
    { key:'f-900',source:'owner',kind:'file',name:'raw.bin',fileId:900,size:'1024',mimeType:'application/octet-stream' },
    { key:'f-901',source:'owner',kind:'file',name:'text.bin',fileId:901,size:'1024',mimeType:'text/plain' },
    { key:'e-902',source:'external',kind:'file',name:'big.pdf',libraryId:'library',nodeId:'a'.repeat(64),size:String(17*1024**2) },
    { key:'e-903',source:'external',kind:'file',name:'paper.pdf',libraryId:'library',nodeId:'b'.repeat(64),size:'1024' },
  ])
  render(app())
  await screen.findByRole('button', { name:'raw.bin' })
  expect(screen.queryByRole('button', { name:'Просмотреть raw.bin' })).toBeNull()
  expect(screen.queryByRole('button', { name:'Просмотреть big.pdf' })).toBeNull()
  expect(screen.getByRole('button', { name:'Просмотреть text.bin' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name:'Просмотреть paper.pdf' })).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name:'Действия: raw.bin' }))
  expect(screen.queryByRole('menuitem', { name:'Просмотр' })).toBeNull()
  expect(screen.getByRole('menuitem', { name:'Показать в папке' })).toBeInTheDocument()
})
