import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig, type AxiosResponse } from 'axios'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SiteMaintenanceSection } from './SiteMaintenanceSection'
import { apiClient } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'

const openState = { available: true, closed: false, hostInhibited: false, coordinationBusy: false, pending: 0 }
const endpoint = '/admin/site-maintenance'
function response(config: InternalAxiosRequestConfig, data: unknown): AxiosResponse {
  return { data: { success: true, data }, status: 200, statusText: 'OK', headers: {}, config }
}
function refused(config: InternalAxiosRequestConfig, status: number, code: string) {
  return new AxiosError('internal detail', undefined, config, undefined, { config, status, statusText: '', headers: new AxiosHeaders(), data: { code, message: 'internal detail' } })
}
const closeName = 'Закрыть сайт'
const confirmName = 'Подтвердить закрытие сайта'
function show(busy = false, callback = vi.fn()) {
  return { callback, ...render(<SiteMaintenanceSection busy={busy} onMutationBusyChange={callback} />) }
}
afterEach(() => { cleanup(); apiClient.defaults.adapter = undefined; tokenStorage.clear() })

describe('Обслуживание сайта', () => {
  it.each([
    [{ ...openState, available: false }, 'Общий режим пока недоступен'],
    [{ ...openState, pending: 3 }, 'Сначала приостановите новые загрузки'],
    [{ ...openState, hostInhibited: true }, 'Идёт обслуживание хоста'],
    [{ ...openState, coordinationBusy: true }, 'Сервер согласует операции'],
  ] as const)('does not close when authority or drain is not ready (%o)', async (state, copy) => {
    const calls: string[] = []
    apiClient.defaults.adapter = async config => { calls.push(`${config.method}:${config.url}`); return response(config, state) }
    show()
    expect(await screen.findByText(new RegExp(copy))).toBeInTheDocument()
    expect(screen.getByRole('button', { name: closeName })).toBeDisabled()
    expect(screen.queryByRole('link', { name: /восстановления доступа/i })).not.toBeInTheDocument()
    expect(calls).toEqual([`get:${endpoint}`])
  })
  it('requires explicit confirm, waits for authoritative receipt, and keeps recovery available', async () => {
    const writes: unknown[] = []
    let finish!: () => void
    apiClient.defaults.adapter = async config => {
      expect(config.url).toBe(endpoint)
      if (config.method === 'put') {
        writes.push(JSON.parse(config.data as string))
        return await new Promise(resolve => { finish = () => resolve(response(config, { ...openState, closed: true })) })
      }
      return response(config, openState)
    }
    const { callback } = show()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: closeName }))
    expect(writes).toEqual([])
    expect(screen.getByRole('button', { name: 'Отмена' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Отмена' }))
    expect(writes).toEqual([])
    await user.click(screen.getByRole('button', { name: closeName }))
    await user.click(screen.getByRole('button', { name: confirmName }))
    expect(writes).toEqual([{ closed: true }])
    expect(callback).toHaveBeenLastCalledWith(true)
    expect(screen.queryByText('Сайт закрыт вручную')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Сохраняем…' })).toBeDisabled()
    finish()
    expect(await screen.findByText('Сайт закрыт вручную')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /восстановления доступа/i })).toHaveAttribute('href', '/maintenance-admin')
    expect(callback).toHaveBeenLastCalledWith(false)
  })
  it('reopens the manual state only when host authority and drain allow it', async () => {
    let current = { ...openState, closed: true, hostInhibited: true }
    const writes: unknown[] = []
    apiClient.defaults.adapter = async config => {
      if (config.method === 'put') { writes.push(JSON.parse(config.data as string)); current = openState }
      return response(config, current)
    }
    show()
    const user = userEvent.setup()
    expect(await screen.findByText('Сайт закрыт вручную')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Открыть сайт' })).toBeDisabled()
    expect(screen.getByText(/Идёт обслуживание хоста/)).toBeInTheDocument()
    current = { ...openState, closed: true }
    await user.click(screen.getByRole('button', { name: 'Обновить состояние сайта' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Открыть сайт' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Открыть сайт' }))
    expect(await screen.findByText('Сайт открыт')).toBeInTheDocument()
    expect(writes).toEqual([{ closed: false }])
    expect(screen.queryByRole('link', { name: /восстановления доступа/i })).not.toBeInTheDocument()
  })
  it('handles a 409 race without treating the site as closed, and requires a fresh state', async () => {
    let state = openState
    apiClient.defaults.adapter = async config => {
      if (config.method === 'put') { state = { ...openState, pending: 1 }; throw refused(config, 409, 'SITE_MAINTENANCE_BUSY') }
      return response(config, state)
    }
    show()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: closeName }))
    await user.click(screen.getByRole('button', { name: confirmName }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/не выполнено/i)
    expect(screen.queryByText(/internal detail/)).not.toBeInTheDocument()
    expect(screen.queryByText('Сайт закрыт вручную')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: closeName })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Обновить состояние сайта' }))
    expect(await screen.findByText(/Сначала приостановите новые загрузки/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: closeName })).toBeDisabled()
  })
  it('offers recovery after an ambiguous close response without claiming success', async () => {
    apiClient.defaults.adapter = async config => {
      if (config.method === 'put') throw refused(config, 503, 'SITE_MAINTENANCE')
      return response(config, openState)
    }
    show()
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: closeName }))
    await user.click(screen.getByRole('button', { name: confirmName }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/не подтвердил/i)
    expect(screen.queryByText('Сайт закрыт вручную')).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /восстановления доступа/i })).toHaveAttribute('href', '/maintenance-admin')
  })
  it('never applies a late GET after a confirmed mutation', async () => {
    let reads = 0
    let late!: () => void
    apiClient.defaults.adapter = async config => {
      if (config.method === 'put') return response(config, { ...openState, closed: true })
      if (++reads === 1) return response(config, openState)
      return await new Promise(resolve => { late = () => resolve(response(config, openState)) })
    }
    show()
    const user = userEvent.setup()
    await screen.findByText('Сайт открыт')
    await user.click(screen.getByRole('button', { name: 'Обновить состояние сайта' }))
    await user.click(screen.getByRole('button', { name: closeName }))
    await user.click(screen.getByRole('button', { name: confirmName }))
    expect(await screen.findByText('Сайт закрыт вручную')).toBeInTheDocument()
    late()
    await waitFor(() => expect(screen.getByText('Сайт закрыт вручную')).toBeInTheDocument())
  })
  it('invalidates an old owner state and ignores the earlier response after owner change', async () => {
    let complete!: () => void
    apiClient.defaults.adapter = async config => await new Promise(resolve => { complete = () => resolve(response(config, openState)) })
    show()
    await waitFor(() => expect(complete).toBeTypeOf('function'))
    act(() => tokenStorage.clear())
    expect(await screen.findByRole('alert')).toHaveTextContent('Сеанс изменился')
    await act(async () => { complete() })
    expect(screen.queryByRole('button', { name: closeName })).not.toBeInTheDocument()
  })
  it('rejects malformed state and blocks controls during a sibling mutation', async () => {
    apiClient.defaults.adapter = async config => response(config, { ...openState, pending: -1 })
    const first = show()
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: closeName })).not.toBeInTheDocument()
    first.unmount()
    apiClient.defaults.adapter = async config => response(config, openState)
    show(true)
    expect(await screen.findByRole('button', { name: closeName })).toBeDisabled()
  })
})
