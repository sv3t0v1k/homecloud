import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ActionMenu } from './ActionMenu'
import { ContextMenu } from './ContextMenu'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
const name = 'Проект у моря.mp4'
const items = [
  { label: 'Просмотр', icon: 'preview' as const, onSelect: vi.fn() },
  { label: 'Скачать', icon: 'download' as const, onSelect: vi.fn() },
]
function touchPhone() {
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: media.includes('pointer: coarse'), media,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }))
}

describe('действия файлов', () => {
  it('opens a named touch dialog from one tap and restores focus on Escape', async () => {
    touchPhone()
    const user = userEvent.setup()
    render(<ActionMenu label={`Действия: ${name}`} objectName={name} items={items} />)
    const trigger = screen.getByRole('button', { name: `Действия: ${name}` })
    await user.click(trigger)
    const dialog = screen.getByRole('dialog', { name: `Действия: ${name}` })
    expect(within(dialog).getByRole('heading', { name })).toBeVisible()
    expect(within(dialog).getByRole('button', { name: 'Просмотр' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('uses the same sheet for a touch context menu and does not close on internal scroll', async () => {
    touchPhone()
    const close = vi.fn()
    const download = vi.fn()
    render(<ContextMenu label={`Действия: ${name}`} objectName={name} x={150} y={450}
      items={[{ label: 'Скачать', icon: 'download', onSelect: download }]} onClose={close} />)
    const dialog = screen.getByRole('dialog', { name: `Действия: ${name}` })
    fireEvent.scroll(within(dialog).getByRole('button', { name: 'Скачать' }).parentElement!)
    expect(close).not.toHaveBeenCalled()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Скачать' }))
    expect(download).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('opens the desktop popup outside a transformed file card without selecting that card', async () => {
    const select = vi.fn()
    const user = userEvent.setup()
    render(<section data-testid="card" style={{ transform: 'translateZ(0)' }} onClick={select}>
      <ActionMenu label="Действия файла" objectName={name} items={items} />
    </section>)
    await user.click(screen.getByRole('button', { name: 'Действия файла' }))
    const menu = screen.getByRole('menu')
    expect(screen.getByTestId('card')).not.toContainElement(menu)
    select.mockClear()
    await user.keyboard('{End}{Enter}')
    expect(items[1].onSelect).toHaveBeenCalledOnce()
    expect(select).not.toHaveBeenCalled()
  })

  it('keeps desktop context menus open while scrolling their own actions, not the page', () => {
    const close = vi.fn()
    render(<ContextMenu label="Действия с файлом" objectName={name} x={150} y={450} items={items} onClose={close} />)
    fireEvent.scroll(screen.getByRole('menu'))
    expect(close).not.toHaveBeenCalled()
    fireEvent.scroll(window)
    expect(close).toHaveBeenCalledOnce()
  })
})
