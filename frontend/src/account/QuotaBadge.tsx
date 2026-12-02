import { useEffect, useState } from 'react'

import { formatBytes, remainingBytes, storagePercent } from '../ui/formatBytes'
import { observeStorageChanges } from './storageChanges'
import { getStorageInfo, type StorageInfo } from './api'

type QuotaState =
  | { status: 'loading' }
  | { status: 'ready'; info: StorageInfo }
  | { status: 'error' }

export function QuotaBadge() {
  const [state, setState] = useState<QuotaState>({ status: 'loading' })
  useEffect(() => {
    let current: AbortController
    function load() {
      current?.abort()
      const controller = new AbortController()
      current = controller
      void getStorageInfo(controller.signal)
        .then((info) => { if (!controller.signal.aborted) setState({ status: 'ready', info }) })
        .catch(() => { if (!controller.signal.aborted) setState({ status: 'error' }) })
    }
    load()
    const unsubscribe = observeStorageChanges(load)
    window.addEventListener('focus', load)
    return () => {
      current.abort()
      unsubscribe()
      window.removeEventListener('focus', load)
    }
  }, [])

  if (state.status !== 'ready') return null

  const percent = storagePercent(state.info.storageUsed, state.info.storageQuota)
  const { storageAvailable, storageQuota, storageUsed, storageReserved } = state.info
  const free = storageAvailable ?? remainingBytes(storageQuota, storageUsed, storageReserved)
  if (percent === null && free === null) return null
  const available = formatBytes(free)

  const freePercent = storagePercent(free, storageQuota)
  const occupiedPercent = freePercent === null ? (String(free) === '0' ? 100 : percent ?? 0) : 100 - freePercent
  const level = occupiedPercent >= 85 ? 'danger' : occupiedPercent >= 70 ? 'warning' : 'ok'
  const used = formatBytes(state.info.storageUsed)
  const quota = formatBytes(state.info.storageQuota)

  return (
    <span
      className="quota-badge"
      data-level={level}
      role="status"
      title={`Свободно ${available}. Занято ${used} из ${quota}`}
    >
      <span className="quota-badge-track" aria-hidden="true">
        <span className="quota-badge-fill" style={{ width: `${occupiedPercent}%` }} />
      </span>
      <span className="quota-badge-value">Свободно {available}</span>
      <span className="sr-only">
        {`Занято ${used} из ${quota} ${percent !== null ? `(${percent}%)` : ''}`}
      </span>
    </span>
  )
}
