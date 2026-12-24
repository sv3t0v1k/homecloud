import { apiRequest } from '../api/client'

export interface SiteMaintenanceState {
  available: boolean
  closed: boolean
  hostInhibited: boolean
  coordinationBusy: boolean
  pending: number
}

const endpoint = '/admin/site-maintenance'

function check(value: unknown): SiteMaintenanceState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid site maintenance state')
  const { available, closed, hostInhibited, coordinationBusy, pending } = value as Record<string, unknown>
  if (typeof available !== 'boolean' || typeof closed !== 'boolean' || typeof hostInhibited !== 'boolean' ||
      typeof coordinationBusy !== 'boolean' || typeof pending !== 'number' || !Number.isSafeInteger(pending) || pending < 0) {
    throw new Error('Invalid site maintenance state')
  }
  return { available, closed, hostInhibited, coordinationBusy, pending }
}

export async function getSiteMaintenance(signal: AbortSignal) {
  return check(await apiRequest<unknown>({ method: 'GET', url: endpoint, signal, timeout: 15000 }))
}

export async function changeSiteMaintenance(closed: boolean, signal: AbortSignal) {
  const state = check(await apiRequest<unknown>({ method: 'PUT', url: endpoint, data: { closed }, signal, timeout: 15000 }))
  if (!state.available || state.closed !== closed) throw new Error('Site maintenance change not confirmed')
  return state
}
