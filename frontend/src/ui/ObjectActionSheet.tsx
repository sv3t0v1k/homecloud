import { useId, useRef } from 'react'
import { createPortal } from 'react-dom'

import { useDialogFocus } from '../accessibility/useDialogFocus'
import type { ContextMenuItem } from './ContextMenu'
import { Icon } from './Icon'
import { LiquidCloseButton } from './LiquidCloseButton'

/** Only file actions opt in: toolbar and desktop popovers keep their own semantics. */
export function ObjectActionSheet({ id, name, items, onClose }: {
  id?: string
  name: string
  items: ContextMenuItem[]
  onClose(): void
}) {
  const titleId = useId()
  const firstAction = useRef<HTMLButtonElement>(null)
  const dialog = useDialogFocus(onClose, firstAction)
  const firstEnabled = items.findIndex(item => !item.disabled)

  return createPortal(
    <div className="dialog-overlay object-actions-overlay" onClick={event => event.stopPropagation()}>
      <div aria-label={`Действия: ${name}`} aria-modal="true" className="dialog-surface object-actions-sheet"
        id={id} ref={dialog} role="dialog" tabIndex={-1}>
        <header className="object-actions-heading">
          <div><p className="eyebrow">Действия с объектом</p><h2 id={titleId}>{name}</h2></div>
          <LiquidCloseButton aria-label="Закрыть" onClick={onClose} />
        </header>
        <div aria-labelledby={titleId} className="object-actions-list" role="group">
          {items.map((item, index) => <button
            className={item.danger ? 'action-menu-item is-danger' : 'action-menu-item'}
            disabled={item.disabled} key={item.label} ref={index === firstEnabled ? firstAction : undefined}
            onClick={() => { onClose(); item.onSelect() }} type="button"
          ><Icon name={item.icon} />{item.label}</button>)}
        </div>
      </div>
    </div>,
    document.body,
  )
}
