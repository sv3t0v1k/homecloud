import { useEffect, useState, useSyncExternalStore } from 'react'
import { apiRequest } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { incoming, isGrantId } from '../private-sharing/api'

type Access = 'pending' | 'present' | 'empty' | 'unknown'
export type WorkspaceAvailability = { received: Access; libraries: Access }
const initial: WorkspaceAvailability = { received: 'pending', libraries: 'pending' }
const REFRESH_MS = 60_000
const MAX_PAGES = 10

// An empty page can have a continuation: the server reauthorizes each
// candidate and may omit revoked/deleted rows. Never confuse that with no grants.
async function receivedAccess(owner: number, signal: AbortSignal): Promise<Access> {
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await incoming(owner, signal, '', cursor)
    if (!result || !Array.isArray(result.items)) return 'unknown'
    if (result.items.some(item => item && item.revokedAt === null && isGrantId(item.id))) return 'present'
    if (result.items.length) return 'unknown'
    if (result.nextCursor === null) return 'empty'
    if (typeof result.nextCursor !== 'string' || !isGrantId(result.nextCursor) || seen.has(result.nextCursor)) return 'unknown'
    cursor = result.nextCursor
    seen.add(cursor)
  }
  return 'unknown'
}

async function libraryAccess(owner: number, signal: AbortSignal): Promise<Access> {
  const result = await apiRequest<unknown>({ url: '/external-libraries', ownerGenerationUsed: owner, signal, timeout: 15_000 })
  if (!Array.isArray(result)) return 'unknown'
  if (result.length === 0) return 'empty'
  // Temporarily unavailable NAS is still an authorized section.
  return result.every(item => item && typeof item.id === 'string' && typeof item.name === 'string') ? 'present' : 'unknown'
}

// Keep the last confirmed layout while moving between real routes; only
// revalidate while the hub is visible. No cross-user or persistent cache.
export function useWorkspaceAvailability(userId: number | undefined, home: boolean, libraryRevision: number): WorkspaceAvailability {
  const owner = useSyncExternalStore(tokenStorage.onOwnerChange, tokenStorage.getOwnerGeneration)
  const [snapshot, setSnapshot] = useState<{ owner: number; userId: number; access: WorkspaceAvailability } | null>(null)
  useEffect(() => {
    if (!home || userId === undefined) return
    let controller: AbortController | null = null
    let disposed = false
    let queued = false
    let commitTimer: number | undefined
    const refresh = () => {
      if (disposed || document.visibilityState === 'hidden') return
      if (controller) { queued = true; return }
      const request = new AbortController()
      controller = request
      const current = () => !disposed && !request.signal.aborted && owner === tokenStorage.getOwnerGeneration()
      void Promise.all([
        receivedAccess(owner, request.signal).catch((): Access => 'unknown'),
        libraryAccess(owner, request.signal).catch((): Access => 'unknown'),
      ]).then(([received, libraries]) => {
        if (!current()) return
        const publish = () => {
          if (!current()) return
          // Do not change the geometry of the moving glass surface or its
          // destination mid-flight. Publish together after the morph.
          if (document.documentElement.dataset.workspacePhase) {
            commitTimer = window.setTimeout(publish, 50)
            return
          }
          controller = null
          if (queued) { queued = false; refresh(); return }
          const focused = document.activeElement?.closest<HTMLElement>('[data-workspace-tile]')?.dataset.workspaceTile
          if ((focused === 'received' && received === 'empty') || (focused === 'libraries' && libraries === 'empty')) {
            document.querySelector<HTMLElement>('[data-workspace-tile="mine"]')?.focus()
          }
          setSnapshot({ owner, userId, access: { received, libraries } })
        }
        publish()
      })
    }
    const visible = () => { if (document.visibilityState === 'visible') refresh() }
    refresh()
    const timer = window.setInterval(refresh, REFRESH_MS)
    window.addEventListener('focus', refresh)
    window.addEventListener('online', refresh)
    document.addEventListener('visibilitychange', visible)
    return () => {
      disposed = true
      controller?.abort()
      window.clearTimeout(commitTimer)
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('online', refresh)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [owner, userId, home, libraryRevision])
  return snapshot?.owner === owner && snapshot.userId === userId ? snapshot.access : initial
}
