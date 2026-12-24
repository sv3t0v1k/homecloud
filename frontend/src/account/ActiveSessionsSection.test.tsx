import { cleanup, render, screen, within, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ActiveSessionsSection } from './ActiveSessionsSection'
import { apiRequest, refreshSession } from '../api/client'
import { ApiError } from '../api/errors'
vi.mock('../api/client', () => ({ apiRequest: vi.fn(), refreshSession: vi.fn() }))
const current = { id: '11111111-1111-4111-8111-111111111111', deviceLabel:null, current:true, lastActivityAt:'2026-12-24T05:10:00.000Z' }
const other = { ...current, id:'22222222-2222-4222-8222-222222222222', deviceLabel: 'Safari · iOS/iPadOS', current:false }
const response = { current, items:[other], page:1, pageSize:25, total:1, legacyCount:1 }
const get = vi.mocked(apiRequest)

describe('ActiveSessionsSection', () => {
  beforeEach(() => { get.mockReset(); vi.mocked(refreshSession).mockReset() })
  afterEach(cleanup)
  it('distinguishes current, unknown legacy, dates and confirms only another session', async () => {
    get.mockResolvedValueOnce(response).mockResolvedValueOnce({revoked:true}).mockResolvedValueOnce({...response,items:[],total:0})
    const user = userEvent.setup()
    render(<ActiveSessionsSection busy={false} onMutationBusyChange={vi.fn()} />)
    expect(await screen.findByText('Текущий сеанс')).toBeVisible()
    expect(screen.getByText('Неизвестное устройство')).toBeVisible()
    expect(screen.getByText(/Старый формат: 1/)).toBeVisible()
    expect(screen.getByText(/последнее обновление токена/i)).toBeVisible()
    const row = screen.getByText(other.deviceLabel).closest('li')!
    await user.click(within(row).getByRole('button', {name:'Завершить сеанс'}))
    expect(get).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button',{name:'Отмена'}))
    expect(get).toHaveBeenCalledTimes(1)
    await user.click(within(row).getByRole('button', {name:'Завершить сеанс'}))
    await user.click(screen.getByRole('button',{name:'Подтвердить завершение'}))
    expect(await screen.findByText('Сеанс завершён.')).toBeVisible()
    expect(get.mock.calls[1][0]).toMatchObject({method:'DELETE',url:`/auth/sessions/${other.id}`})
    expect(screen.queryByText(other.deviceLabel)).not.toBeInTheDocument()
  })
  it('upgrades a legacy current session once and confirms bulk revoke; failed result is not shown as success', async () => {
    get.mockRejectedValueOnce(new ApiError('upgrade','unknown',409,undefined,'SESSION_UPGRADE_REQUIRED')).mockResolvedValueOnce(response).mockRejectedValueOnce(new Error('offline'))
    vi.mocked(refreshSession).mockResolvedValue({accessToken:'fixture',refreshToken:'fixture'})
    const user = userEvent.setup()
    render(<ActiveSessionsSection busy={false} onMutationBusyChange={vi.fn()} />)
    await user.click(await screen.findByRole('button',{name:'Завершить остальные сеансы'}))
    expect(refreshSession).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button',{name:'Подтвердить завершение всех остальных'}))
    expect(await screen.findByRole('alert')).toHaveTextContent('Сервер не подтвердил завершение')
    expect(get.mock.calls[2][0]).toMatchObject({method:'DELETE',url:'/auth/sessions/others'})
    expect(screen.queryByText('Все остальные сеансы завершены.')).not.toBeInTheDocument()
    expect(screen.getByRole('button',{name:'Обновить список'})).toBeEnabled()
    await waitFor(() => expect(screen.queryByRole('button',{name:'Подтвердить завершение всех остальных'})).not.toBeInTheDocument())
  })
})
