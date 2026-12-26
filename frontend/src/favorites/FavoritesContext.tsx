import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation } from 'react-router-dom'
import { apiRequest } from '../api/client'
import type { ContextMenuItem } from '../ui/ContextMenu'
import { useToast } from '../ui/toastContext'

import type { Favorite } from './favoriteTypes'
type State = { items: Favorite[]; status: 'loading' | 'ready' | 'error' }
type Favorites = State & { refresh(): Promise<void>; resolve(key: string): Promise<Favorite>; action(key: string): ContextMenuItem }
const FavoritesContext = createContext<Favorites | null>(null)

export function FavoritesProvider({ children }: { children: ReactNode }) {
  const toast = useToast()
  const location = useLocation()
  const [state, setState] = useState<State>({ items: [], status: 'loading' })
  const pending = useRef(new Set<string>())
  const [, setRevision] = useState(0)
  const alive = useRef(false)
  const request = useRef<AbortController | null>(null)
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    request.current?.abort()
    const control = new AbortController()
    request.current = control
    const id = ++generation.current
    if (alive.current) setState(old => ({ ...old, status: "loading" }))
    try {
      const items = await apiRequest<Favorite[]>({ method: 'GET', url: '/favorites', signal: control.signal })
      if (!Array.isArray(items)) throw new Error('Invalid favorites response')
      if (alive.current && id === generation.current && !control.signal.aborted) setState({ items, status: 'ready' })
    } catch {
      if (alive.current && id === generation.current && !control.signal.aborted) setState({ items: [], status: 'error' })
    }
  }, [])
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; request.current?.abort() }
  }, [refresh])
  useEffect(() => { if (location.pathname !== "/files/favorites") void refresh() }, [location.key, location.pathname, refresh])

  async function toggle(key: string) {
    if (pending.current.has(key) || state.status !== 'ready') return
    const remove = state.items.some(item => item.key === key)
    pending.current.add(key); setRevision(value => value + 1)
    try {
      await apiRequest({ method: remove ? 'DELETE' : 'PUT', url: `/favorites/${encodeURIComponent(key)}` })
      if (!alive.current) return
      // Only a freshly authorized server list supplies names and object metadata.
      await refresh()
      if (alive.current) toast.notify({ kind: 'success', successMark: remove ? undefined : 'favorite', key: 'favorite-change', message: remove ? 'Убрано из избранного.' : 'Добавлено в избранное.' })
    } catch {
      if (alive.current) toast.notify({ kind: 'error', key: 'favorite-change', message: 'Не удалось изменить избранное. Проверьте доступ и повторите.' })
    } finally { pending.current.delete(key); if (alive.current) setRevision(v => v + 1) }
  }
  return <FavoritesContext.Provider value={{ ...state, refresh, resolve: key => apiRequest<Favorite>({method:'GET',url:`/favorites/${encodeURIComponent(key)}`}), action: key => ({
    icon: 'star', label: state.items.some(item => item.key === key) ? 'Убрать из избранного' : 'В избранное',
    disabled: state.status !== 'ready' || pending.current.has(key),
    onSelect: () => void toggle(key),
  }) }}>{children}</FavoritesContext.Provider>
}

// Optional for isolated components and guest views: no new authenticated actions in those views.
// eslint-disable-next-line react-refresh/only-export-components
export function useFavorites() { return useContext(FavoritesContext) }
