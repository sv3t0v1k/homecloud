import { useEffect, useRef } from 'react'

/** Decorative only: the light reacts to navigation, not to transfers or
 * server state. Keep the scene mounted while the workspace morphs. */
export function WorkspaceAtmosphere({ active }: { active: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    const workspace = el?.parentElement
    const motion = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    if (!active || !el || !workspace) return
    let frame = 0
    let x = 0, y = 0
    const paint = () => {
      frame = 0
      el.style.setProperty('--atmosphere-dx', x + 'px')
      el.style.setProperty('--atmosphere-dy', y + 'px')
    }
    const reset = () => {
      if (frame) cancelAnimationFrame(frame)
      frame = 0
      x = y = 0
      el.style.removeProperty('--atmosphere-dx')
      el.style.removeProperty('--atmosphere-dy')
    }
    const move = (event: PointerEvent) => {
      if (motion?.matches || event.pointerType !== 'mouse') return
      const bounds = workspace.getBoundingClientRect()
      if (!bounds.width || !bounds.height) return
      x = Math.max(-1, Math.min(1, (event.clientX - bounds.left) / bounds.width * 2 - 1)) * -9
      y = Math.max(-1, Math.min(1, (event.clientY - bounds.top) / bounds.height * 2 - 1)) * -6
      if (!frame) frame = requestAnimationFrame(paint)
    }
    workspace.addEventListener('pointermove', move, { passive: true })
    workspace.addEventListener('pointerleave', reset)
    motion?.addEventListener?.('change', reset)
    return () => {
      workspace.removeEventListener('pointermove', move)
      workspace.removeEventListener('pointerleave', reset)
      motion?.removeEventListener?.('change', reset)
      reset()
    }
  }, [active])
  return <div ref={ref} className="workspace-atmosphere" data-active={active ? 'true' : 'false'} aria-hidden="true">
    <div className="workspace-atmosphere-art"/>
    <div className="workspace-atmosphere-glow"/>
    <svg className="workspace-atmosphere-network" viewBox="0 0 1672 941" preserveAspectRatio="xMidYMid slice" fill="none" focusable="false">
      <path className="atmosphere-trace atmosphere-trace--mine" pathLength="100" d="M170 541 C283 542 359 633 492 689 S700 754 805 747"/>
      <path className="atmosphere-trace atmosphere-trace--received" pathLength="100" d="M491 689 C612 761 706 776 839 751 S1068 705 1162 669"/>
      <path className="atmosphere-trace atmosphere-trace--libraries" pathLength="100" d="M805 747 C1019 740 1122 690 1260 620 S1402 569 1496 569"/>
    </svg>
  </div>
}
