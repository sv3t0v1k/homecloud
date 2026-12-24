import { afterEach, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { apiRequest } from '../api/client'
import { ToastProvider } from '../ui/toast'
import { FavoritesProvider, useFavorites } from './FavoritesContext'
import { type Favorite } from './favoriteTypes'
import { FavoritesPage } from './FavoritesPage'

vi.mock('../api/client', () => ({apiRequest: vi.fn()}))
const req=vi.mocked(apiRequest)
afterEach(()=>req.mockReset())
function Add() {
  const favorites=useFavorites()!
  const item=favorites.action('f-101')
  return <button disabled={item.disabled} onClick={item.onSelect}>{item.label}</button>
}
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
  expect(req).toHaveBeenCalledWith(expect.objectContaining({method:'PUT',url:'/favorites/f-101'}))
  first.unmount()
  render(app())
  await screen.findByText('Документы')
  await user.click(screen.getByRole('button',{name:'Действия: Документы'}))
  await user.click(screen.getByRole('menuitem',{name:'Убрать из избранного'}))
  await screen.findByText('Сохраните нужное под рукой')
  expect(req).toHaveBeenCalledWith(expect.objectContaining({method:'DELETE',url:'/favorites/f-101'}))
})
