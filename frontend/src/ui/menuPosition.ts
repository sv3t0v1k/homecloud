import type { CSSProperties } from 'react'

/** A collection popup can be transformed by its opening animation. Convert
 * viewport coordinates to its non-scrolling local layer, including scale. */
export function menuCoordinateSpace(host: HTMLElement | null) {
  const rect = host?.getBoundingClientRect()
  const scaleX = host?.offsetWidth && rect?.width ? rect.width / host.offsetWidth : 1
  const scaleY = host?.offsetHeight && rect?.height ? rect.height / host.offsetHeight : 1
  function style(left: number, top: number, maxWidth: number, maxHeight: number): CSSProperties {
    return {
      position: host ? 'absolute' : 'fixed', right: 'auto',
      left: (left - (rect?.left ?? 0)) / scaleX,
      top: (top - (rect?.top ?? 0)) / scaleY,
      maxWidth: maxWidth / scaleX, maxHeight: maxHeight / scaleY,
    }
  }
  return { scaleX, scaleY, style }
}
