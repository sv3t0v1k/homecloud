import { flushSync } from 'react-dom'
import type { HubSection } from './WorkspaceHub'

type Box = { x: number; y: number; width: number; height: number }
type Optic = { inset: string; background: string; transform: string; opacity: number }
type Surface = {
  box: Box; background: string; border: string; borderColor: string; shadow: string
  radius: string; backdrop: string; optics: Optic[]; transform: string
}
type Flight = { cancel: (completeNavigation?: boolean) => void }
let running: Flight | null = null

const duration = 680
const departure = 240
const clamp = (n: number) => Math.min(1, Math.max(0, n))
const smooth = (n: number) => { const t = clamp(n); return t * t * (3 - 2 * t) }
const range = (n: number, start: number, end: number) => smooth((n - start) / (end - start))
const lerp = (a: number, b: number, n: number) => a + (b - a) * n
const mixBox = (a: Box, b: Box, n: number): Box => ({
  x: lerp(a.x, b.x, n), y: lerp(a.y, b.y, n), width: lerp(a.width, b.width, n), height: lerp(a.height, b.height, n),
})

/** All ink and geometry use this same clock. The text is never scaled, and
 * the destination begins revealing while the surface still moves. */
export function workspaceMotionFrame(t: number, opening: boolean) {
  const phase = clamp(t)
  // Settle most of the geometry first. On the rightmost tile in particular,
  // the panel's left edge must arrive before appreciable lettering appears.
  // Optical motion continues as the content fades in; no second animation.
  const geometry = smooth(phase / .77)
  return {
    geometry,
    ink: range(phase, opening ? .64 : .62, .99),
    siblings: range(phase, opening ? .30 : .48, .96),
    light: Math.sin(Math.PI * phase) ** 2,
  }
}

function readSurface(el: HTMLElement): Surface {
  const style = getComputedStyle(el)
  const box = el.getBoundingClientRect()
  const optics = el.matches('[data-workspace-tile]') ? ['::before', '::after'].map(pseudo => {
    const s = getComputedStyle(el, pseudo)
    return { inset: s.inset, background: s.background, transform: s.transform, opacity: Number(s.opacity) }
  }) : []
  return {
    box: { x: box.x, y: box.y, width: box.width, height: box.height },
    background: style.background,
    border: style.border,
    borderColor: style.borderTopColor,
    shadow: style.boxShadow,
    radius: style.borderRadius,
    backdrop: style.backdropFilter || style.getPropertyValue('-webkit-backdrop-filter') || 'none',
    optics,
    transform: style.transform,
  }
}

function selectedInk(surface: HTMLElement): HTMLElement[] {
  return surface.matches('[data-workspace-panel]')
    ? [...surface.querySelectorAll<HTMLElement>(':scope > .workspace-panel-content')]
    : [...surface.querySelectorAll<HTMLElement>(':scope > .workspace-glass-relief, :scope > .workspace-glass-copy, :scope > .workspace-glass-arrow')]
}
function otherInk(workspace: HTMLElement, surface: HTMLElement): HTMLElement[] {
  return [...workspace.querySelectorAll<HTMLElement>('.workspace-hub-heading, .workspace-hub-back, [data-workspace-tile]')].filter(el => el !== surface)
}

/** Fixed only for the flight, clipped to the actual scroll viewport.
 * This keeps the moving glass clear of both the header and mobile dock. */
function place(el: HTMLElement, box: Box, workspace: HTMLElement) {
  const view = workspace.getBoundingClientRect()
  const bleed = 34 // keep the edge lighting / natural shadow within the workspace
  Object.assign(el.style, {
    left: `${box.x}px`, top: `${box.y}px`, width: `${Math.max(1, box.width)}px`, height: `${Math.max(1, box.height)}px`,
    clipPath: `inset(${Math.max(-bleed, view.top - box.y)}px ${Math.max(-bleed, box.x + box.width - view.right)}px ${Math.max(-bleed, box.y + box.height - view.bottom)}px ${Math.max(-bleed, view.left - box.x)}px)`,
  })
}

function pauseAnimation(el: HTMLElement, keyframes: Keyframe[]) {
  const animation = el.animate(keyframes, { duration, fill: 'both', easing: 'linear' })
  animation.pause()
  animation.currentTime = 0
  return animation
}

/**
 * Use the real route's components for both sides. Departing ink fades on
 * its original, still-mounted surface; once it is transparent we transfer
 * that exact empty chrome to a single temporary DOM element. The actual
 * route then mounts behind it and the destination ink reveals through its
 * moving bounds. A single paint swaps the finished chrome back to the real
 * component. Unlike native view-transition snapshots this has one border
 * and does not depend on WebKit reconstructing incoming named layers.
 */
export function morphWorkspace(section: HubSection, destination: 'panel' | 'tile', navigate: () => void) {
  running?.cancel()
  const opening = destination === 'panel'
  const sourceSelector = `[data-workspace-${opening ? 'tile' : 'panel'}="${section}"]`
  const targetSelector = `[data-workspace-${destination}="${section}"]`
  const source = document.querySelector<HTMLElement>(sourceSelector)
  const workspace = source?.closest<HTMLElement>('.workspace')
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')
  if (!source || !workspace || typeof source.animate !== 'function' || reduced?.matches || !source.getBoundingClientRect().width) {
    navigate()
    return
  }

  const root = document.documentElement
  const originalStyles = new Map<HTMLElement, Map<string, { value: string; priority: string }>>()
  const animations: Animation[] = []
  let surface: HTMLDivElement | null = null
  let target: HTMLElement | null = null
  let frame = 0
  let timer = 0
  let observer: MutationObserver | undefined
  let settled = false
  let committed = false
  const initialScroll = workspace.scrollTop
  const initialWindowScroll = window.scrollY
  const setStyle = (el: HTMLElement, property: string, value: string) => {
    let properties = originalStyles.get(el)
    if (!properties) originalStyles.set(el, properties = new Map())
    if (!properties.has(property)) properties.set(property, { value: el.style.getPropertyValue(property), priority: el.style.getPropertyPriority(property) })
    el.style.setProperty(property, value)
  }
  const opacity = (elements: HTMLElement[], value: number) => {
    for (const el of elements) setStyle(el, 'opacity', String(value))
  }
  // Neighbor cards can emerge while the one glass body contracts, but
  // never draw their own rim THROUGH its translucent interior.
  const revealNeighbors = (elements: HTMLElement[], value: number, moving: Box, arrival: Box) => {
    opacity(elements, value)
    for (const el of elements) {
      if (!el.matches('[data-workspace-tile]')) continue
      const r = el.getBoundingClientRect()
      const overlapX = Math.min(r.right, moving.x + moving.width) - Math.max(r.left, moving.x)
      const overlapY = Math.min(r.bottom, moving.y + moving.height) - Math.max(r.top, moving.y)
      if (overlapX <= 0 || overlapY <= 0) { setStyle(el, 'clip-path', 'none'); continue }
      const dx = (r.x + r.width / 2) - (arrival.x + arrival.width / 2)
      const dy = (r.y + r.height / 2) - (arrival.y + arrival.height / 2)
      const bleed = -30
      let top = bleed, right = bleed, bottom = bleed, left = bleed
      if (Math.abs(dx) >= Math.abs(dy)) {
        if (dx > 0) left = Math.min(r.width, Math.max(0, moving.x + moving.width - r.left + 1))
        else right = Math.min(r.width, Math.max(0, r.right - moving.x + 1))
      } else {
        if (dy > 0) top = Math.min(r.height, Math.max(0, moving.y + moving.height - r.top + 1))
        else bottom = Math.min(r.height, Math.max(0, r.bottom - moving.y + 1))
      }
      setStyle(el, 'clip-path', `inset(${top}px ${right}px ${bottom}px ${left}px)`)
    }
  }
  const commit = () => {
    if (committed) return
    committed = true
    flushSync(navigate)
  }
  const interrupt = () => flight.cancel()
  const skip = () => flight.cancel(true)
  const outsideClick = (event: PointerEvent) => { if (event.target instanceof Node && !workspace.contains(event.target)) interrupt() }
  const flight: Flight = {
    cancel(completeNavigation = false) {
      if (settled) return
      settled = true
      window.cancelAnimationFrame(frame)
      window.clearTimeout(timer)
      observer?.disconnect()
      for (const animation of animations) animation.cancel()
      surface?.remove()
      if (target) delete target.dataset.workspaceMotionTarget
      for (const [el, properties] of originalStyles) {
        for (const [property, { value, priority }] of properties) {
          if (value) el.style.setProperty(property, value, priority)
          else el.style.removeProperty(property)
        }
        if (!el.getAttribute('style')) el.removeAttribute('style')
      }
      delete root.dataset.workspaceMorph
      delete root.dataset.workspaceDirection
      delete root.dataset.workspacePhase
      window.removeEventListener('popstate', interrupt)
      window.removeEventListener('resize', skip)
      window.removeEventListener('keydown', skip, true)
      window.removeEventListener('pointerdown', outsideClick, true)
      reduced?.removeEventListener?.('change', skip)
      if (running === flight) running = null
      if (completeNavigation) commit()
    },
  }
  running = flight
  root.dataset.workspaceMorph = section
  root.dataset.workspaceDirection = opening ? 'open' : 'close'
  root.dataset.workspacePhase = 'depart'
  window.addEventListener('popstate', interrupt)
  window.addEventListener('resize', skip)
  window.addEventListener('keydown', skip, true)
  window.addEventListener('pointerdown', outsideClick, true)
  reduced?.addEventListener?.('change', skip)
  const oldInk = selectedInk(source)
  const oldNeighbors = otherInk(workspace, source)
  const started = performance.now()

  function depart(now: number) {
    if (settled) return
    if (!source?.isConnected || !workspace?.isConnected) { interrupt(); return }
    const p = clamp((now - started) / departure)
    opacity(oldInk, 1 - range(p, 0, 1))
    opacity(oldNeighbors, 1 - range(p, .06, 1))
    if (p < 1) { frame = requestAnimationFrame(depart); return }
    try { exchange() } catch { skip() }
  }

  function exchange() {
    if (!source || !workspace || !source.isConnected) { interrupt(); return }
    const from = readSurface(source)
    surface = document.createElement('div')
    surface.className = 'workspace-motion-surface'
    surface.setAttribute('aria-hidden', 'true')
    surface.inert = true
    Object.assign(surface.style, {
      background: from.background, border: from.border, borderRadius: from.radius,
      boxShadow: from.shadow, backdropFilter: from.backdrop, webkitBackdropFilter: from.backdrop,
    })
    place(surface, from.box, workspace)
    // Its own two optical planes are copied from computed styles, not cloned
    // file nodes or browser images. They are still painted inside one rim.
    const optics = [document.createElement('div'), document.createElement('div')]
    for (const [index, optic] of optics.entries()) {
      optic.className = 'workspace-motion-optic'
      const s = from.optics[index]
      if (s) Object.assign(optic.style, { inset: s.inset, background: s.background, transform: s.transform, opacity: String(s.opacity) })
      else optic.style.opacity = '0'
      surface.append(optic)
    }
    const light = document.createElement('div')
    light.className = 'workspace-motion-light'
    surface.append(light)
    workspace.append(surface)
    root.dataset.workspacePhase = 'mount'
    commit()
    // Keep the entire destination in normal document flow. The provider may
    // schedule its route commit; wait for its mount, never for network data.
    function mounted() {
      if (settled || !workspace?.isConnected || !surface) { interrupt(); return }
      const el = document.querySelector<HTMLElement>(targetSelector)
      if (!el) return
      observer?.disconnect()
      clearTimeout(timer)
      target = el
      // If the previous panel had been scrolled, the new section must still
      // start at its top. The overlay's source geometry stays in screen space.
      if (initialScroll > 0) workspace.scrollTop = 0
      if (initialWindowScroll > 0 && window.scrollY !== 0) window.scrollTo(0, 0)
      const to = readSurface(el)
      const nextInk = selectedInk(el)
      const nextNeighbors = otherInk(workspace, el)
      setStyle(el, 'transform', to.transform)
      el.dataset.workspaceMotionTarget = 'true'
      opacity(nextInk, 0)
      opacity(nextNeighbors, 0)
      root.dataset.workspacePhase = 'arrive'
      // The exact rest rim on each end; a pronounced internal specular
      // highlight and asymmetric corners at the midpoint. No extra border.
      const middleShadow = 'inset 1px 1px 4px rgb(246 255 215 / 88%),inset -1px -1px 12px rgb(208 234 155 / 38%),0 12px 30px rgb(0 0 0 / 28%),0 0 30px rgb(185 231 110 / 26%)'
      const radius = Math.min(46, Math.min(from.box.height, to.box.height) * .22)
      const shellAnimation = pauseAnimation(surface, [
        { offset: 0, borderColor: from.borderColor, borderRadius: from.radius, boxShadow: from.shadow, backdropFilter: from.backdrop },
        { offset: .24, borderColor: 'rgb(226 251 180 / 78%)', borderRadius: `${radius}px 22px ${radius + 7}px 25px`, boxShadow: middleShadow, backdropFilter: 'blur(15px) saturate(130%)' },
        { offset: .55, borderColor: 'rgb(246 255 211 / 92%)', borderRadius: `26px ${radius + 4}px 29px ${radius}px`, boxShadow: middleShadow, backdropFilter: 'blur(15px) saturate(130%)' },
        { offset: 1, borderColor: to.borderColor, borderRadius: to.radius, boxShadow: to.shadow, backdropFilter: to.backdrop },
      ])
      animations.push(shellAnimation)
      const tile = opening ? from : to
      for (const [index, optic] of optics.entries()) {
        const s = tile.optics[index]
        if (!s) continue
        Object.assign(optic.style, { inset: s.inset, background: s.background, transform: s.transform, opacity: String(opening ? s.opacity : 0) })
      }
      let tracked = to.box
      let previous = performance.now()
      const start = previous
      function animate(now: number) {
        if (settled || !surface || !target?.isConnected || !workspace?.isConnected) { interrupt(); return }
        const t = clamp((now - start) / duration)
        const motion = workspaceMotionFrame(t, opening)
        const bounds = target.getBoundingClientRect()
        // Async file metadata can increase the actual panel height. Follow
        // live layout with a short damping interval, instead of snapping.
        const actual = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
        tracked = mixBox(tracked, actual, 1 - Math.exp(-Math.max(0, now - previous) / 55))
        previous = now
        const box = mixBox(from.box, t === 1 ? actual : tracked, motion.geometry)
        place(surface, box, workspace)
        shellAnimation.currentTime = t * duration
        light.style.opacity = String(motion.light)
        light.style.backgroundPosition = `${lerp(opening ? 105 : -25, opening ? -25 : 105, motion.geometry)}% 50%`
        for (const [index, optic] of optics.entries()) {
          const s = tile.optics[index]
          if (s) optic.style.opacity = String(s.opacity * (opening ? 1 - motion.geometry : motion.geometry))
        }
        // Only reveal ink lying inside the moving contour. Its own pixels
        // and layout are unchanged; nothing is enlarged or distorted.
        const radiusNow = parseFloat(getComputedStyle(surface).borderTopLeftRadius) || 0
        setStyle(target, 'clip-path', `inset(${Math.max(0, box.y - actual.y)}px ${Math.max(0, actual.x + actual.width - box.x - box.width)}px ${Math.max(0, actual.y + actual.height - box.y - box.height)}px ${Math.max(0, box.x - actual.x)}px round ${radiusNow}px)`)
        opacity(nextInk, motion.ink)
        revealNeighbors(nextNeighbors, motion.siblings, box, actual)
        if (t < 1) frame = requestAnimationFrame(animate)
        else flight.cancel()
      }
      frame = requestAnimationFrame(animate)
    }
    // MutationObserver callback is guarded too, including a rejected/absent
    // route. No temporary styles survive if the user leaves this workspace.
    const safeMount = () => { try { mounted() } catch { skip() } }
    observer = new MutationObserver(safeMount)
    observer.observe(workspace, { childList: true, subtree: true })
    timer = window.setTimeout(skip, 500)
    safeMount()
  }

  frame = requestAnimationFrame(depart)
}

if (import.meta.hot) import.meta.hot.dispose(() => running?.cancel())
