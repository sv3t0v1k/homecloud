import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { tokenStorage } from '../auth/tokenStorage'
import { createNfsCaptureClient, type NfsCaptureReceipt } from './nfsCaptureClient'
import { captureTargetEvent, readNfsCaptureTargets } from './nfsCaptureTargets'
import { NfsCaptureDiscoveryContext, type NfsCaptureRow as Row } from './nfsCaptureDiscoveryContext'

/** Discover only this owner's remembered opaque targets, even when the transfer
 * popover has not opened. Receipt names and bytes remain in memory. */
export function NfsCaptureDiscoveryProvider({ ownerId, children }: { ownerId: string; children: ReactNode }) {
  const owner = useRef(tokenStorage.getOwnerGeneration())
  const [targets, setTargets] = useState(() => readNfsCaptureTargets(ownerId))
  const [rows, setRows] = useState<Row[] | null>(null)
  const [checking, setChecking] = useState(targets.length > 0)
  const [revision, setRevision] = useState(0)
  const [invalid, setInvalid] = useState(false)
  const refresh = useCallback(() => {
    if (owner.current !== tokenStorage.getOwnerGeneration()) return
    const next = readNfsCaptureTargets(ownerId)
    setChecking(next.length > 0)
    setTargets(old => old.length === next.length && old.every((path, i) => path === next[i]) ? old : next)
    if (!next.length) setRows([])
    setRevision(r => r + 1)
  }, [ownerId])

  useEffect(() => {
    const changed = () => refresh()
    const storage = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith('homecloud.nfsCapture.target:' + ownerId + ':')) refresh()
    }
    const unsubscribe = tokenStorage.onOwnerChange(() => { setInvalid(true); setRows(null); setChecking(false); setTargets([]) })
    window.addEventListener(captureTargetEvent, changed)
    window.addEventListener('storage', storage)
    window.addEventListener('focus', changed)
    window.addEventListener('online', changed)
    return () => {
      unsubscribe()
      window.removeEventListener(captureTargetEvent, changed)
      window.removeEventListener('storage', storage)
      window.removeEventListener('focus', changed)
      window.removeEventListener('online', changed)
    }
  }, [ownerId, refresh])

  useEffect(() => {
    const controller = new AbortController()
    const current = () => !controller.signal.aborted && owner.current === tokenStorage.getOwnerGeneration()
    if (invalid || !targets.length) return () => controller.abort()
    // Retain the last verified count while rechecking so the badge does not
    // vanish on every refresh; never retain names for a failed target.
    void (async () => {
      const output: Row[] = []
      for (const path of targets) {
        if (!current()) return
        let receipts: NfsCaptureReceipt[] | null = null
        try { receipts = await createNfsCaptureClient(path, controller.signal).list() } catch { /* unavailable, never present cached names as current */ }
        if (!current()) return
        output.push({ target: path, receipts })
      }
      setRows(output)
      setChecking(false)
    })()
    return () => controller.abort()
  }, [targets, revision, invalid])

  // Filter removed targets synchronously, including a change from another tab.
  const visibleRows = rows?.filter(row => targets.includes(row.target)) ?? null
  return <NfsCaptureDiscoveryContext.Provider value={{
    targets: invalid ? [] : targets,
    rows: invalid ? null : visibleRows,
    checking: !invalid && checking,
    refresh,
  }}>{children}</NfsCaptureDiscoveryContext.Provider>
}
