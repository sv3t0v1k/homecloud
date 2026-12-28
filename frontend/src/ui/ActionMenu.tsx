import { useEffect, useId, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from './Icon'
import { ObjectActionSheet } from './ObjectActionSheet'
import { touchObjectActions } from './objectActionMode'

interface MenuItem { label: string; icon: ComponentProps<typeof Icon>['name']; disabled?: boolean; danger?: boolean; onSelect(): void }

export function ActionMenu({ label, disabled, items, triggerLabel, objectName }: { label: string; objectName?: string; disabled?: boolean; items: MenuItem[]; triggerLabel?: string }) {
  const [presentation, setPresentation] = useState<'popover' | 'sheet' | null>(null)
  const open = presentation !== null
  const popover = presentation === 'popover'
  const [position, setPosition] = useState<CSSProperties>({ position: 'fixed', right: 'auto', maxHeight: 'calc(100dvh - 16px)', maxWidth: 'calc(100vw - 16px)' })
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const id = useId()
  function close() { setPresentation(null); if (presentation !== 'sheet') trigger.current?.focus({ preventScroll: true }) }
  function show() {
    if (disabled) return
    const sheet = Boolean(objectName && touchObjectActions())
    if (sheet) trigger.current?.focus({ preventScroll: true })
    setPresentation(sheet ? 'sheet' : 'popover')
  }
  useLayoutEffect(() => {
    if (!popover) return
    function updatePosition() {
      if (!trigger.current || !menu.current) return
      const anchor = trigger.current.getBoundingClientRect()
      const bounds = menu.current.getBoundingClientRect()
      const margin = 8
      const gap = 4
      const maxHeight = Math.max(0, window.innerHeight - margin * 2)
      const maxWidth = Math.max(0, window.innerWidth - margin * 2)
      const contentHeight = bounds.height + Math.max(0, menu.current.scrollHeight - menu.current.clientHeight)
      const height = Math.min(contentHeight, maxHeight)
      const width = Math.min(bounds.width, maxWidth)
      const below = anchor.bottom + gap
      const preferredTop = below + height <= window.innerHeight - margin ? below : anchor.top - gap - height
      setPosition({
        position: 'fixed', right: 'auto',
        top: Math.max(margin, Math.min(preferredTop, window.innerHeight - margin - height)),
        left: Math.max(margin, Math.min(anchor.right - width, window.innerWidth - margin - width)),
        maxHeight, maxWidth,
      })
    }
    updatePosition()
    // The Add trigger animates its width, so keyboard opening during that
    // animation must keep the menu next to the moving anchor.
    const observer = triggerLabel && typeof ResizeObserver !== 'undefined' && trigger.current
      ? new ResizeObserver(updatePosition) : null
    if (observer && trigger.current) observer.observe(trigger.current)
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [popover, triggerLabel])
  useEffect(() => {
    if (!popover) return
    menu.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    function outside(event: PointerEvent) { if (event.target instanceof Node && !root.current?.contains(event.target) && !menu.current?.contains(event.target)) setPresentation(null) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [popover])
  const popup = popover ? <div aria-label={label} className={objectName ? "action-menu-popover object-action-popover" : "action-menu-popover"} id={id} onClick={event => event.stopPropagation()} onKeyDown={(event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return }
      if (event.key === 'Tab') { close(); return }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      event.stopPropagation()
      const buttons = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
      buttons[index]?.focus()
    }} ref={menu} role="menu" style={position}>{items.map((item) => <button className={item.danger ? 'action-menu-item is-danger' : 'action-menu-item'} disabled={item.disabled} key={item.label} onClick={() => { close(); item.onSelect() }} role="menuitem" tabIndex={-1} type="button"><Icon name={item.icon} />{item.label}</button>)}</div> : null
  return <div className="action-menu" ref={root} onBlur={(event) => { if (popover && !event.currentTarget.contains(event.relatedTarget) && !menu.current?.contains(event.relatedTarget)) setPresentation(null) }}>
    <button aria-controls={open ? id : undefined} aria-expanded={open} aria-haspopup={(presentation === 'sheet' || (!open && objectName && touchObjectActions())) ? 'dialog' : 'menu'} aria-label={label} className={triggerLabel ? "button button--primary workspace-add-button" : "icon-button"} aria-disabled={disabled || undefined} onClick={() => { if (!disabled) { if (open) close(); else show() } }} onKeyDown={(event) => { if (disabled) return; if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); show() } }} ref={trigger} type="button"><Icon name={triggerLabel ? "plus" : "more"} />{triggerLabel ? <span className="action-menu-trigger-label">{triggerLabel}</span> : null}</button>
    {presentation === 'sheet' && objectName ? <ObjectActionSheet id={id} name={objectName} items={items} onClose={close} /> : null}
    {popup && objectName ? createPortal(popup, document.body) : popup}
  </div>
}
