import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { CollectionDialog, type CollectionKind } from './CollectionDialog'

it.each<CollectionKind>(['activity', 'favorites', 'transfers'])('keeps %s transparent until the close commit', async kind => {
  let finish!: () => void
  const finished = new Promise<void>(resolve => { finish = resolve })
  const cancel = vi.fn()
  const onClose = vi.fn(() => expect(cancel).not.toHaveBeenCalled())
  const view = render(<CollectionDialog kind={kind} open onClose={onClose}>Content</CollectionDialog>)
  const overlay = view.container.querySelector<HTMLElement>('.collection-overlay')!
  Object.defineProperty(overlay, 'animate', { configurable: true, value: vi.fn(() => ({ finished, cancel })) })
  await userEvent.click(screen.getByRole('button', { name: 'Закрыть окно' }))
  expect(overlay.animate).toHaveBeenCalledOnce()
  await act(async () => { finish(); await finished })
  expect(onClose).toHaveBeenCalledOnce()
  expect(cancel).not.toHaveBeenCalled()
  view.rerender(<CollectionDialog kind={kind} open={false} onClose={onClose}>Content</CollectionDialog>)
  expect(overlay).not.toBeVisible()
  expect(cancel).toHaveBeenCalledOnce()
})
