import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import { useDialogFocus } from '../accessibility/useDialogFocus'
import { LiquidCloseButton } from './LiquidCloseButton'
import './collection-dialog.css'

export type CollectionKind = 'activity' | 'favorites' | 'transfers'

/** One shared surface, without remounting the folder behind it. The viewer
 * temporarily owns the only active focus trap while retaining the collection. */
export function CollectionDialog({ kind, onClose, viewer, children, headerActions }: {
  kind: CollectionKind
  onClose(): void
  viewer?: ReactNode
  children: ReactNode
  headerActions?: ReactNode
}) {
  const title = kind === 'activity' ? 'Активность' : kind === 'transfers' ? 'Центр передач' : 'Избранное'
  const closeRef = useRef<HTMLButtonElement>(null)
  const showingViewer = Boolean(viewer)
  const closingAnimation = useRef<Animation | null>(null)
  const dialog = useDialogFocus(animateClose, closeRef, !showingViewer)
  function animateClose() {
    if (closingAnimation.current) return
    const overlay = dialog.current?.closest<HTMLElement>('.collection-overlay')
    if (!overlay || typeof overlay.animate !== 'function' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      onClose()
      return
    }
    const animation = overlay.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 450, easing: 'cubic-bezier(.4, 0, .3, 1)', fill: 'both' })
    closingAnimation.current = animation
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
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = overflow }
  }, [])
  return <>
    <div className="dialog-overlay collection-overlay" aria-hidden={showingViewer || undefined}>
      <div ref={dialog} role="dialog" aria-modal={!showingViewer || undefined} aria-labelledby="collection-title" tabIndex={-1} className="dialog-surface collection-dialog">
        <header className="dialog-header collection-header">
          <h2 id="collection-title">{title}</h2>
          <div className="collection-header-actions">{headerActions}<LiquidCloseButton ref={closeRef} aria-label="Закрыть окно" onClick={animateClose} /></div>
        </header>
        <div className="collection-body">{children}</div>
      </div>
    </div>
    {viewer}
  </>
}
