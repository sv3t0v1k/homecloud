import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

const DockHost = createContext<HTMLElement | null>(null)

export function WorkspaceDockProvider({ host, children }: { host: HTMLElement | null; children: ReactNode }) {
  return <DockHost.Provider value={host}>{children}</DockHost.Provider>
}

export function WorkspaceDockItem({ children }: { children: ReactNode }) {
  const host = useContext(DockHost)
  return host ? createPortal(children, host) : children
}
