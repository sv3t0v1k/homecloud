// Evaluate the live query, not user-agent strings. Reuse it across file rows.
const query = '(any-pointer: coarse) and (max-width: 700px), (any-pointer: coarse) and (max-width: 950px) and (max-height: 500px)'
let owner: typeof window.matchMedia | undefined
let viewport: MediaQueryList | undefined

export function touchObjectActions() {
  if (typeof window.matchMedia !== 'function') return false
  if (owner !== window.matchMedia) {
    owner = window.matchMedia
    viewport = window.matchMedia(query)
  }
  return Boolean(viewport?.matches)
}
