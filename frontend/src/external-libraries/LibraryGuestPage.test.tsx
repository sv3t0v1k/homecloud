import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { apiRequest } from '../api/client'
import { ApiError } from '../api/errors'
import { LibraryGuestPage } from './LibraryGuestPage'

vi.mock('../api/client', () => ({ apiRequest: vi.fn() }))
vi.mock('../files/download', () => ({ nativeDownloadUrl: (path:string) => path }))

const token = 'a'.repeat(64)
const base = '/external-library-guest/' + token

function start() {
  render(<MemoryRouter initialEntries={['/library-share/' + token]}>
    <Routes><Route path="/library-share/:token" element={<LibraryGuestPage />} /></Routes>
  </MemoryRouter>)
}

beforeEach(() => vi.clearAllMocks())
afterEach(cleanup)

it('a no-account deposit-only link never requests a directory listing', async () => {
  vi.mocked(apiRequest).mockResolvedValue({ read:false, deposit:true })
  start()
  expect(await screen.findByRole('heading', { name:'Приём файлов' })).toBeVisible()
  expect(screen.getByLabelText('Файл для загрузки')).toBeVisible()
  expect(screen.queryByRole('region', {name:'Файлы для скачивания'})).toBeNull()
  expect(vi.mocked(apiRequest).mock.calls.map(([call])=>call.url)).toEqual([base])
})

it('does not request files until the guest unlocks a protected read link', async () => {
  let unlocked=false
  vi.mocked(apiRequest).mockImplementation(async (call) => {
    if(call.url===base+'/unlock'){unlocked=true;return {unlocked:true} as never}
    if(!unlocked)throw new ApiError('Protected','authentication',401)
    if(call.url===base)return {read:true,deposit:false} as never
    return {name:'Общий архив',entries:[{id:'one',name:'test.pdf',kind:'file'}],nextOffset:null} as never
  })
  start()
  const password=await screen.findByLabelText('Пароль ссылки')
  expect(vi.mocked(apiRequest).mock.calls.some(([call])=>call.url===base+'/entries')).toBe(false)
  fireEvent.change(password,{target:{value:'valid-password'}})
  fireEvent.click(screen.getByRole('button',{name:'Открыть доступ'}))
  expect((await screen.findByRole('link',{name:'test.pdf'})).querySelector('[data-file-kind]')).toHaveAttribute('data-file-kind','pdf')
  expect(screen.queryByLabelText('Файл для загрузки')).toBeNull()
})
