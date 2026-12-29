import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
} from 'react'

import { apiRequest, clearSession, refreshSession } from '../api/client'
import { canUseBrowserAuth } from './browserSession'
import type { Tokens, User } from '../types/auth'
import { login as loginRequest, logout as logoutRequest } from './api'
import { subscribeToSessionExpired } from './sessionEvents'
import { tokenStorage } from './tokenStorage'

type SessionState =
  | { status: 'bootstrapping'; user: null; notice: null }
  | { status: 'anonymous'; user: null; notice: string | null }
  | { status: 'authenticated'; user: User; notice: null }
  | { status: 'unavailable'; user: null; notice: null }

type SessionContextValue = SessionState & {
  establishSession(tokens: Tokens): Promise<void>
  updateUser(user: User): void
  endSession(): void
  login(email: string, password: string): Promise<void>
  logout(): Promise<void>
  retryBootstrap(): Promise<void>
}

type SessionAction =
  | { type: 'BOOTSTRAP' }
  | { type: 'AUTHENTICATED'; user: User }
  | { type: 'UPDATE_USER'; user: User }
  | { type: 'ANONYMOUS'; notice?: string }
  | { type: 'UNAVAILABLE' }

const SessionContext = createContext<SessionContextValue | null>(null)

function reducer(state: SessionState, action: SessionAction): SessionState {
  if (action.type === 'UPDATE_USER') return state.status === 'authenticated' && state.user.id === action.user.id ? { ...state, user: action.user } : state
  if (action.type === 'BOOTSTRAP') return { status: 'bootstrapping', user: null, notice: null }
  if (action.type === 'AUTHENTICATED') {
    return { status: 'authenticated', user: action.user, notice: null }
  }
  if (action.type === 'UNAVAILABLE') return { status: 'unavailable', user: null, notice: null }
  return { status: 'anonymous', user: null, notice: action.notice ?? null }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, {
    status: 'bootstrapping',
    user: null,
    notice: null,
  })

  const loadUser = useCallback(async () => {
    const owner=tokenStorage.getOwnerGeneration()
    const user = await apiRequest<User>({ method: 'GET', url: '/users/me' })
    if(!tokenStorage.verifyBrowserOwner()||owner!==tokenStorage.getOwnerGeneration())throw new Error('The session changed while loading the profile')
    dispatch({ type: 'AUTHENTICATED', user })
  }, [])

  const bootstrap = useCallback(async () => {
    dispatch({ type: 'BOOTSTRAP' })
    if(canUseBrowserAuth())tokenStorage.restoreBrowserSession()
    if (!tokenStorage.hasRefreshCredential()) {
      dispatch({ type: 'ANONYMOUS' })
      return
    }

    try {
      await refreshSession()
      await loadUser()
    } catch {
      dispatch({
        type: tokenStorage.hasRefreshCredential() ? 'UNAVAILABLE' : 'ANONYMOUS',
      })
    }
  }, [loadUser])

  useEffect(() => {
    void bootstrap()
    return subscribeToSessionExpired(() =>
      dispatch({ type: 'ANONYMOUS', notice: 'Сессия истекла. Войдите снова.' }),
    )
  }, [bootstrap])

  const value = useMemo<SessionContextValue>(
    () => ({
      ...state,
      async establishSession(tokens) {
        tokenStorage.set(tokens)
        try {
          await loadUser()
        } catch (error) {
          clearSession()
          dispatch({ type: 'ANONYMOUS' })
          throw error
        }
      },
      updateUser(user) {
        dispatch({ type: 'UPDATE_USER', user })
      },
      endSession() {
        clearSession()
        dispatch({ type: 'ANONYMOUS' })
      },
      async login(email, password) {
        await loginRequest({ email, password })
        try {
          await loadUser()
        } catch (error) {
          clearSession()
          dispatch({ type: 'ANONYMOUS' })
          throw error
        }
      },
      async logout() {
        await logoutRequest()
        clearSession()
        dispatch({ type: 'ANONYMOUS' })
      },
      retryBootstrap: bootstrap,
    }),
    [bootstrap, loadUser, state],
  )

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}

// eslint-disable-next-line react-refresh/only-export-components
export function useSession() {
  const context = useContext(SessionContext)
  if (!context) throw new Error('useSession must be used inside SessionProvider')
  return context
}
