const listeners = new Set<() => void>()
let pending: ReturnType<typeof setTimeout> | undefined

// Batch receipts from the same operation. Observers always reload the current owner's DTO.
export function notifyStorageChanged() {
  if (!listeners.size) return
  clearTimeout(pending)
  pending = setTimeout(() => {
    pending = undefined
    for (const listener of listeners) listener()
  }, 400)
}

export function observeStorageChanges(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) clearTimeout(pending)
  }
}
