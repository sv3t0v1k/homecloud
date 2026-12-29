import { useEffect, useRef } from 'react'
import { tokenStorage } from '../auth/tokenStorage'

interface ExternalOperation {
  id: symbol
  label: string
  captureKey?: string
}

const operations = new Map<symbol, ExternalOperation>()
let snapshot: readonly ExternalOperation[] = []
const listeners = new Set<() => void>()
function publish() {
  snapshot = [...operations.values()]
  for (const listener of listeners) listener()
}

tokenStorage.onOwnerChange(() => { operations.clear(); publish() })

export const externalTransfers = {
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
  getSnapshot: () => snapshot,
}

/** Records live UI activity only, not a server receipt or transferable task.
 * Unmount/idle removes the registration. No file names, grant IDs, paths,
 * guest requests, or owner credentials are persisted. A running resumable
 * capture may also carry an in-memory opaque target/operation identity for deduplication.
 */
export function useExternalTransferStatus(label: string, busy: boolean, guest: boolean, captureKey?: string) {
  const identity = useRef(Symbol('external-operation'))
  const generation = useRef(tokenStorage.getOwnerGeneration())
  useEffect(() => {
    if (!busy || guest || !tokenStorage.getAccessToken() || generation.current !== tokenStorage.getOwnerGeneration()) return
    const id = identity.current
    operations.set(id, { id, label, ...(captureKey ? { captureKey } : {}) })
    publish()
    return () => { if (operations.delete(id)) publish() }
  }, [label, busy, guest, captureKey])
}
