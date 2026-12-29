import { HUB_PATH, PERSONAL_PATH } from '../workspace/workspacePaths'

function searchWorkspacePath(path: unknown): string | null {
  if (typeof path !== 'string') return null
  if (path === '/files' || path === '/files/') return PERSONAL_PATH // historical returnTo
  if (path === HUB_PATH || path === PERSONAL_PATH || /^\/files\/folders\/[1-9]\d*$/.test(path)) return path
  return null
}

export function searchOrigin(pathname: string, state: unknown): string {
  const current = searchWorkspacePath(pathname)
  if (current) return current
  const candidate = state && typeof state === 'object' && 'returnTo' in state ? state.returnTo : null
  return searchWorkspacePath(candidate) ?? PERSONAL_PATH
}

export function searchReturn(state: unknown): string | null {
  const candidate = state && typeof state === 'object' && 'searchReturn' in state ? state.searchReturn : null
  return typeof candidate === 'string' && /^\/files\/search(?:\?[^#]*)?$/.test(candidate) ? candidate : null
}

export function locatedTarget(state: unknown): { kind: 'file' | 'folder'; id: number } | null {
  const value = state && typeof state === 'object' && 'target' in state ? state.target : null
  if (!value || typeof value !== 'object' || !('kind' in value) || !('id' in value)) return null
  return (value.kind === 'file' || value.kind === 'folder') && typeof value.id === 'number' && Number.isSafeInteger(value.id) && value.id > 0 ? { kind: value.kind, id: value.id } : null
}
