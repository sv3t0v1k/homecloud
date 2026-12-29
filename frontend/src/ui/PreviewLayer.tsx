import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

const PreviewHost = createContext<HTMLElement | null>(null)

export function PreviewLayerProvider({ host, children }: { host: HTMLElement | null; children: ReactNode }) {
  return <PreviewHost.Provider value={host}>{children}</PreviewHost.Provider>
}

/** A viewport-level surface, not a descendant of a clipped glass panel.
 * Retain React context and the opening page's lifetime/focus behavior. */
export function PreviewLayer({ children }: { children: ReactNode }) {
  const host = useContext(PreviewHost)
  return host ? createPortal(children, host) : children
}
