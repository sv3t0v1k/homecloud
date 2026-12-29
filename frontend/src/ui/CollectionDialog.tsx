import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useDialogFocus } from '../accessibility/useDialogFocus'
import { LiquidCloseButton } from './LiquidCloseButton'
import { CollectionMenuProvider } from './CollectionMenuLayer'
import './collection-dialog.css'

export type CollectionKind = 'activity' | 'favorites' | 'transfers'

/** One shared surface, without remounting the folder behind it. The viewer
 * temporarily owns the only active focus trap while retaining the collection. */
export function CollectionDialog({ kind, onClose, viewer, children, headerActions, open = true }: {
  kind: CollectionKind
  onClose(): void
  viewer?: ReactNode
  children: ReactNode
  headerActions?: ReactNode
  open?: boolean
}) {
  const title = kind === 'activity' ? 'Активность' : kind === 'transfers' ? 'Центр передач' : 'Избранное'
  const closeRef = useRef<HTMLButtonElement>(null)
  const showingViewer = Boolean(viewer)
  const closingAnimation = useRef<Animation | null>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const [position, setPosition] = useState({ top: 76, right: 16 })
  const [menuHost, setMenuHost] = useState<HTMLDivElement | null>(null)
  const dialog = useDialogFocus(animateClose, closeRef, open && !showingViewer)
  useLayoutEffect(() => {
    if (!open) return
    const selector = kind === 'favorites' ? '.liquid-topbar-favorites' : kind === 'activity' ? '.liquid-topbar-activity' : '.liquid-topbar-transfers, .transfer-dock-launcher'
    const focused = document.activeElement
    const launcher = Array.from(document.querySelectorAll<HTMLElement>(selector)).find(element => element.getClientRects().length > 0)
    openerRef.current = focused instanceof HTMLElement && focused.matches(selector) ? focused : launcher ?? (focused instanceof HTMLElement ? focused : null)
    const opener = openerRef.current
    function updateAnchor() {
      const rect = opener?.getBoundingClientRect()
      const width = Math.min(456, window.innerWidth - 24)
      const left = Math.max(12, Math.min(window.innerWidth - width - 12, (rect?.right ?? window.innerWidth - 16) - width))
      setPosition({ top: Math.max(12, (rect?.bottom ?? 64) + 10), right: window.innerWidth - left - width })
    }
    updateAnchor()
    window.addEventListener('resize', updateAnchor)
    const observer = typeof ResizeObserver !== 'undefined' && opener ? new ResizeObserver(updateAnchor) : null
    if (opener) observer?.observe(opener)
    return () => { window.removeEventListener('resize', updateAnchor); observer?.disconnect() }
  }, [open, kind])
  useEffect(() => {
    if (open) return
    const animation = closingAnimation.current
    closingAnimation.current = null
    animation?.cancel()
    const opener = openerRef.current
    openerRef.current = null
    function restore() {
      const focused = document.activeElement
      if (opener?.isConnected && !opener.closest('[inert]') && (!focused || focused === document.body || dialog.current?.contains(focused))) opener.focus({ preventScroll: true })
    }
    restore()
    const frame = requestAnimationFrame(restore)
    return () => cancelAnimationFrame(frame)
  }, [open, dialog])
  function animateClose() {
    if (closingAnimation.current) return
    const overlay = dialog.current?.closest<HTMLElement>('.collection-overlay')
    if (!overlay || typeof overlay.animate !== 'function' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      onClose()
      return
    }
    const animation = overlay.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 450, easing: 'cubic-bezier(.4, 0, .3, 1)', fill: 'both' })
    closingAnimation.current = animation
    // Keep the final opacity until React actually hides/unmounts the surface.
    // Cancelling the filled effect before that commit flashes one opaque frame.
    const finish = () => { if (closingAnimation.current === animation) onClose() }
    void animation.finished.then(finish, finish)
  }
  useEffect(() => () => {
    const animation = closingAnimation.current
    closingAnimation.current = null
    animation?.cancel()
  }, [])
  useLayoutEffect(() => {
    if (dialog.current) dialog.current.inert = showingViewer
  }, [dialog, showingViewer])
  useEffect(() => {
    if (!open) return
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = overflow }
  }, [open])
  const style = { '--collection-top': `${position.top}px`, '--collection-right': `${position.right}px` } as CSSProperties
  return <>
    <div className="dialog-overlay collection-overlay" hidden={!open} aria-hidden={!open || showingViewer || undefined} style={style}>
      <div ref={dialog} role={open ? "dialog" : undefined} aria-modal={open && !showingViewer || undefined} aria-labelledby={`collection-title-${kind}`} tabIndex={-1} className="dialog-surface collection-dialog collection-popover">
        <header className="dialog-header collection-header">
          <h2 id={`collection-title-${kind}`}>{title}</h2>
          <div className="collection-header-actions">{headerActions}<LiquidCloseButton ref={closeRef} aria-label="Закрыть окно" onClick={animateClose} /></div>
        </header>
        <CollectionMenuProvider host={menuHost}><div className="collection-body">{children}</div></CollectionMenuProvider>
        <div className="collection-menu-layer" ref={setMenuHost} />
      </div>
    </div>
    {viewer}
  </>
}
