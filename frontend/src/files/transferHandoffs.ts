import { tokenStorage } from '../auth/tokenStorage'

interface DownloadHandoff {
  id: number
  name: string
  state: 'handed-off'
}

const listeners = new Set<() => void>()
let snapshot: readonly DownloadHandoff[] = []
let id = 0

function publish(next: readonly DownloadHandoff[]) {
  snapshot = next
  for (const listener of listeners) listener()
}

// This is per-owner, in-memory UI activity only. No capability, path, token,
// download bytes, browser outcome, or persistent history is ever retained.
tokenStorage.onOwnerChange(() => publish([]))

export const downloadHandoffs = {
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  },
  getSnapshot: () => snapshot,
  record(name: string, generation: number) {
    if (generation !== tokenStorage.getOwnerGeneration() || !tokenStorage.getAccessToken()) return
    publish([{ id: ++id, name, state: 'handed-off' as const }, ...snapshot].slice(0, 100))
  },
  clear() { publish([]) },
}
