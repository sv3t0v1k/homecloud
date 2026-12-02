import { useEffect, useRef, type RefObject } from 'react'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

export function useDialogFocus(
  onClose: () => void,
  initialFocusRef?: RefObject<HTMLElement | null>,
  active = true,
  restoreFallback?: () => HTMLElement | null,
) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const restoreFocusRef = useRef<HTMLElement | null>(null)
  const activeRef = useRef(active)
  activeRef.current = active
  const restoreFallbackRef = useRef(restoreFallback)
  restoreFallbackRef.current = restoreFallback

  useEffect(() => {
    if (!active) return
    const previouslyFocused = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    if (!restoreFocusRef.current) restoreFocusRef.current = previouslyFocused
    const dialog = dialogRef.current
    const initialFocus = initialFocusRef?.current ?? (previouslyFocused && dialog?.contains(previouslyFocused) ? previouslyFocused : focusableElements(dialog)[0]) ?? dialog
    initialFocus?.focus()

    function keepFocusInside(event: FocusEvent) {
      const currentDialog = dialogRef.current
      if (currentDialog && event.target instanceof Node && !currentDialog.contains(event.target)) {
        const fallback = initialFocusRef?.current ?? focusableElements(currentDialog)[0] ?? currentDialog
        fallback.focus()
      }
    }

    let focusRepairTimer: ReturnType<typeof setTimeout> | undefined
    function repairLostFocus() {
      clearTimeout(focusRepairTimer)
      // Safari completes native focus transfer after the focusout microtask checkpoint.
      focusRepairTimer = setTimeout(() => {
        const currentDialog = dialogRef.current
        if (currentDialog?.isConnected && !currentDialog.contains(document.activeElement)) {
          const fallback = initialFocusRef?.current ?? focusableElements(currentDialog)[0] ?? currentDialog
          fallback.focus()
        }
      }, 0)
    }

    function handleKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current()
        return
      }
      if (event.key !== 'Tab') return

      const currentDialog = dialogRef.current
      const focusable = focusableElements(currentDialog)
      if (focusable.length === 0) {
        event.preventDefault()
        currentDialog?.focus()
        return
      }

      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (!currentDialog?.contains(document.activeElement)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    // Some dialogs put their role/ref on the overlay;
    // others put them on the inner surface.
    const backdrop = dialog?.closest<HTMLElement>(
      '.dialog-overlay',
    )

    let pointerStartedOnBackdrop: boolean | null = null

    function rememberBackdropPointer(event: PointerEvent) {
      pointerStartedOnBackdrop = event.target === backdrop
    }

    function cancelBackdropPointer() {
      pointerStartedOnBackdrop = null
    }

    function closeOnBackdropClick(event: MouseEvent) {
      const startedOnBackdrop = pointerStartedOnBackdrop
      pointerStartedOnBackdrop = null

      if (
        event.target !== backdrop ||
        event.button !== 0 ||
        !activeRef.current
      ) return

      // Do not let a backdrop click reach a file row or
      // another enclosing React click handler.
      event.stopPropagation()

      // A text selection or drag that started inside
      // the dialog must not dismiss the window.
      if (startedOnBackdrop === false) return

      // A nested confirmation has priority.
      if (dialogRef.current?.querySelector(
        '[aria-modal="true"]',
      )) return

      event.preventDefault()

      // Reuse the existing guarded close action.
      // Busy account mutations and other close locks
      // remain authoritative.
      onCloseRef.current()
    }

    backdrop?.addEventListener(
      'pointerdown', rememberBackdropPointer, true,
    )
    backdrop?.addEventListener(
      'pointercancel', cancelBackdropPointer, true,
    )
    backdrop?.addEventListener(
      'click', closeOnBackdropClick, true,
    )

    document.addEventListener('focusin', keepFocusInside)
    document.addEventListener('focusout', repairLostFocus)
    document.addEventListener('keydown', handleKeyDown)

    return () => {
      clearTimeout(focusRepairTimer)
      backdrop?.removeEventListener(
        'pointerdown', rememberBackdropPointer, true,
      )
      backdrop?.removeEventListener(
        'pointercancel', cancelBackdropPointer, true,
      )
      backdrop?.removeEventListener(
        'click', closeOnBackdropClick, true,
      )

      document.removeEventListener('focusin', keepFocusInside)
      document.removeEventListener('focusout', repairLostFocus)
      document.removeEventListener('keydown', handleKeyDown)
      if (!activeRef.current) return

      const opener = restoreFocusRef.current
      const getFallback = restoreFallbackRef.current

      // Existing dialogs retain their restoration behavior.
      if (!getFallback) {
        if (opener?.isConnected) opener.focus()
        return
      }

      // Navigation must not steal focus from the new page.
      const fallback = getFallback()
      if (!fallback?.isConnected) return

      const focused = document.activeElement
      if (
        focused &&
        focused !== document.body &&
        focused !== document.documentElement &&
        !dialog?.contains(focused)
      ) return

      // Another active modal layer owns focus.
      if (Array.from(document.querySelectorAll('[aria-modal="true"]'))
        .some((element) => element !== dialog)) return

      for (const target of [opener, fallback]) {
        if (
          !target?.isConnected ||
          target.matches(':disabled') ||
          target.closest('[inert], [hidden], [aria-hidden="true"]')
        ) continue

        target.focus()
        if (document.activeElement === target) break
      }
    }
  }, [initialFocusRef, active])

  return dialogRef
}

function focusableElements(container: HTMLElement | null): HTMLElement[] {
  return container
    ? Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    : []
}
