import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { tokenStorage } from '../auth/tokenStorage'
import { externalTransfers, useExternalTransferStatus } from './externalTransferStatus'

afterEach(() => { cleanup(); tokenStorage.clear() })

it('tracks only live private route-mounted operations and clears them on unmount', () => {
  tokenStorage.set({ accessToken: 'a', refreshToken: 'r' })
  const { rerender, unmount } = renderHook(({busy, guest}) => useExternalTransferStatus('NAS', busy, guest), { initialProps: { busy: true, guest: true } })
  expect(externalTransfers.getSnapshot()).toEqual([])
  rerender({ busy: true, guest: false })
  expect(externalTransfers.getSnapshot()).toEqual([expect.objectContaining({ label: 'NAS' })])
  rerender({ busy:false, guest:false })
  expect(externalTransfers.getSnapshot()).toEqual([])
  rerender({ busy:true, guest:false })
  expect(externalTransfers.getSnapshot()).toHaveLength(1)
  unmount()
  expect(externalTransfers.getSnapshot()).toEqual([])
})

it('does not republish a stale mounted operation after the owner changes', () => {
  tokenStorage.set({ accessToken: 'a', refreshToken: 'r' })
  const { rerender } = renderHook(({busy}) => useExternalTransferStatus('NAS', busy, false), { initialProps: { busy:true } })
  expect(externalTransfers.getSnapshot()).toHaveLength(1)
  tokenStorage.set({ accessToken: 'b', refreshToken: 's' })
  expect(externalTransfers.getSnapshot()).toEqual([])
  rerender({busy:false}); rerender({busy:true})
  expect(externalTransfers.getSnapshot()).toEqual([])
})
