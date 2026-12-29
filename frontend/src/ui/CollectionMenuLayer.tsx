import { createContext, useContext, type ReactNode } from 'react'

const CollectionMenuHost = createContext<HTMLElement | null>(null)

export function CollectionMenuProvider({ host, children }: { host: HTMLElement | null; children: ReactNode }) {
  return <CollectionMenuHost.Provider value={host}>{children}</CollectionMenuHost.Provider>
}

// Keep menus within the dialog's focus trap, but outside its scrolling body.
// eslint-disable-next-line react-refresh/only-export-components
export function useCollectionMenuHost() { return useContext(CollectionMenuHost) }
