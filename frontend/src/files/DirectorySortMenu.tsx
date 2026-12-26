import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { Icon } from '../ui/Icon'
import type { SortDirection, SortKey } from './directorySort'

const OPTIONS: ReadonlyArray<{ key: SortKey; label: string }> = [
  { key: 'name', label: 'Название' },
  { key: 'type', label: 'Тип' },
  { key: 'size', label: 'Размер' },
  { key: 'updatedAt', label: 'Изменено' },
]

const DIRECTIONS: ReadonlyArray<{ key: SortDirection; label: string }> = [
  { key: 'asc', label: 'По возрастанию' },
  { key: 'desc', label: 'По убыванию' },
]

export function DirectorySortMenu({ sortKey, direction, compact, onChange, onDirectionChange }: {
  sortKey: SortKey
  direction: SortDirection
  compact: boolean
  onChange(key: SortKey): void
  onDirectionChange(direction: SortDirection): void
}) {
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<CSSProperties>({ position: 'fixed', right: 'auto', maxWidth: 'calc(100vw - 16px)', maxHeight: 'calc(100dvh - 16px)' })
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const id = useId()
  const label = OPTIONS.find(option => option.key === sortKey)?.label ?? OPTIONS[0].label

  const directionLabel = DIRECTIONS.find(option => option.key === direction)?.label ?? DIRECTIONS[0].label
  const triggerLabel = compact ? `Сортировка: ${label}, ${directionLabel.toLowerCase()}` : `Критерий сортировки: ${label}`

  function close(restoreFocus: boolean) {
    setOpen(false)
    if (restoreFocus) trigger.current?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    if (!open) return
    function updatePosition() {
      if (!trigger.current || !menu.current) return
      const anchor = trigger.current.getBoundingClientRect()
      const bounds = menu.current.getBoundingClientRect()
      const margin = 8
      const gap = compact ? 7 : 4
      const maxWidth = Math.max(0, window.innerWidth - margin * 2)
      const maxHeight = Math.max(0, window.innerHeight - margin * 2)
      const width = Math.min(bounds.width, maxWidth)
      const height = Math.min(bounds.height + Math.max(0, menu.current.scrollHeight - menu.current.clientHeight), maxHeight)
      const below = anchor.bottom + gap
      const preferredTop = below + height <= window.innerHeight - margin ? below : anchor.top - gap - height
      setPosition({ position: 'fixed', right: 'auto',
        left: Math.max(margin, Math.min(compact ? anchor.right - width : anchor.left, window.innerWidth - margin - width)),
        top: Math.max(margin, Math.min(preferredTop, window.innerHeight - margin - height)),
        maxHeight, maxWidth,
      })
    }
    updatePosition()
    menu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus({ preventScroll: true })
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [open, compact])

  useEffect(() => {
    if (!open) return
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])

  return <div className="directory-sort-menu" ref={root} onBlur={event => {
    if (open && event.relatedTarget instanceof Node && !root.current?.contains(event.relatedTarget)) setOpen(false)
  }}>
    <button type="button" className="directory-sort-trigger" ref={trigger}
      aria-label={triggerLabel} title={triggerLabel} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => open ? close(true) : setOpen(true)}
      onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          setOpen(true)
        }
      }}>
      {compact ? <Icon name="sort" /> : <><span>{label}</span><Icon name="chevron" /></>}
    </button>
    {open && <div role="menu" aria-label="Критерий сортировки" id={id} ref={menu} className={`action-menu-popover directory-sort-popover${compact ? ' directory-sort-popover--compact' : ''}`} style={position}
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return }
        if (event.key === 'Tab') { close(true); return }
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        event.stopPropagation()
        const buttons = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])
        const focused = buttons.indexOf(document.activeElement as HTMLButtonElement)
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (focused + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
        buttons[index]?.focus()
      }}>
      {compact && <div className="directory-sort-heading" role="presentation">Сортировать по</div>}
      {OPTIONS.map(option => <button type="button" className="action-menu-item directory-sort-option" role="menuitemradio" aria-checked={sortKey === option.key} tabIndex={-1} key={option.key}
        onClick={() => {
          close(true)
          // Selecting the current criterion must not reverse the direction.
          if (option.key !== sortKey) onChange(option.key)
        }}>
        <span>{option.label}</span><span className="directory-sort-check" aria-hidden="true">{sortKey === option.key ? <Icon name="check" /> : null}</span>
      </button>)}
      {compact && <>
        <div className="directory-sort-divider" role="separator" />
        <div className="directory-sort-heading" role="presentation">Порядок</div>
        {DIRECTIONS.map(option => <button type="button" className="action-menu-item directory-sort-option" role="menuitemradio" aria-checked={direction === option.key} tabIndex={-1} key={option.key}
          onClick={() => { close(true); if (direction !== option.key) onDirectionChange(option.key) }}>
          <span>{option.label}</span><span className="directory-sort-check" aria-hidden="true">{direction === option.key ? <Icon name="check" /> : null}</span>
        </button>)}
      </>}
    </div>}
  </div>
}
