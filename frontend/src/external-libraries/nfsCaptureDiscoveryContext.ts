import { createContext, useContext } from 'react'
import type { NfsCaptureReceipt } from './nfsCaptureClient'

export type NfsCaptureRow = { target: string; receipts: NfsCaptureReceipt[] | null }
type Discovery = {
  targets: string[]
  rows: NfsCaptureRow[] | null
  checking: boolean
  refresh(): void
}
export const NfsCaptureDiscoveryContext = createContext<Discovery | null>(null)

export function useNfsCaptureDiscovery() {
  const discovery = useContext(NfsCaptureDiscoveryContext)
  if (!discovery) throw new Error('NAS transfer discovery requires an owner scope')
  return discovery
}
