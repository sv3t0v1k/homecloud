import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icon'
import { ObjectActionSheet } from './ObjectActionSheet'
import { touchObjectActions } from './objectActionMode'
import { useCollectionMenuHost } from './CollectionMenuLayer'
import { menuCoordinateSpace } from './menuPosition'

export interface ContextMenuItem {
  label: string
  icon: ComponentProps<typeof Icon>['name']
  disabled?: boolean
  danger?: boolean
  onSelect(): void
}

/**
 * Контекстное меню у курсора. Переиспользует внешний вид ActionMenu,
 * но позиционируется по координатам указателя с ограничением по вьюпорту.
 */
interface ContextMenuProps {
  objectName?: string
  label: string
  x: number
  y: number
  items: ContextMenuItem[]
  onClose(): void
}

export function ContextMenu(props: ContextMenuProps) {
  const collectionHost = useCollectionMenuHost()
  if (props.objectName && touchObjectActions()) {
    return <ObjectActionSheet name={props.objectName} items={props.items} onClose={props.onClose} />
  }
  const popup = <PointerContextMenu {...props} collectionHost={collectionHost} />
  return collectionHost || props.objectName ? createPortal(popup, collectionHost ?? document.body) : popup
}

function PointerContextMenu({ label, x, y, items, onClose, collectionHost }: ContextMenuProps & { collectionHost: HTMLElement | null }) {
  const menu = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<CSSProperties>({
    position: 'fixed', left: x, top: y,
    maxHeight: 'calc(100dvh - 16px)', maxWidth: 'calc(100vw - 16px)',
  })

  useLayoutEffect(() => {
    const element = menu.current
    if (!element) return
    function updatePosition() {
      if (!element) return
      const margin = 8
      const bounds = element.getBoundingClientRect()
      const maxHeight = Math.max(0, window.innerHeight - margin * 2)
      const maxWidth = Math.max(0, window.innerWidth - margin * 2)
      const coordinates = menuCoordinateSpace(collectionHost)
      const contentHeight = bounds.height + Math.max(0, element.scrollHeight - element.clientHeight) * coordinates.scaleY
      const height = Math.min(contentHeight, maxHeight)
      const width = Math.min(bounds.width, maxWidth)
      setPosition(coordinates.style(
        Math.max(margin, Math.min(x, window.innerWidth - margin - width)),
        Math.max(margin, Math.min(y, window.innerHeight - margin - height)),
        maxWidth, maxHeight,
      ))
    }
    updatePosition()
    let frame = 0
    const animations = collectionHost?.parentElement?.getAnimations?.() ?? []
    function followOpening() {
      updatePosition()
      if (animations.some(a => a.playState === 'running' || a.pending)) frame = requestAnimationFrame(followOpening)
    }
    if (animations.some(a => a.playState === 'running' || a.pending)) frame = requestAnimationFrame(followOpening)
    return () => cancelAnimationFrame(frame)
  }, [x, y, collectionHost])

  useEffect(() => {
    menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) onClose()
    }
    function dismiss(event: Event) {
      // A long menu can scroll itself. Scrolling the page still dismisses it.
      if (event.target instanceof Node && menu.current?.contains(event.target)) return
      onClose()
    }
    document.addEventListener('pointerdown', outside)
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    return () => {
      document.removeEventListener('pointerdown', outside)
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [onClose])

  return (
    <div
      aria-label={label}
      className="action-menu-popover context-menu-popover"
      onClick={event => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return }
        if (event.key === 'Tab') { onClose(); return }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        event.stopPropagation()
        const buttons = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
        buttons[index]?.focus()
      }}
      ref={menu}
      role="menu"
      style={position}
    >
      {items.map((item) => (
        <button
          className={item.danger ? 'action-menu-item is-danger' : 'action-menu-item'}
          disabled={item.disabled}
          key={item.label}
          onClick={() => { onClose(); item.onSelect() }}
          role="menuitem"
          tabIndex={-1}
          type="button"
        >
          <Icon name={item.icon} />{item.label}
        </button>
      ))}
    </div>
  )
}
