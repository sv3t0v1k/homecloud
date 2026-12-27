import { apiRequest } from '../api/client'
import { formatBytes } from '../ui/formatBytes'
import { ApiError } from '../api/errors'
import type { SearchFilters, SearchLocation, SearchPage, SearchType } from './searchTypes'

export const SEARCH_PAGE_SIZE = 20
export const SEARCH_MAX_OFFSET = 10000

export function normalizeSearchQuery(value: string): string | null {
  const query = value.trim()
  if (query.length < 2 || query.length > 100 || [...query].some((character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127
  })) return null
  return query
}

export const SEARCH_TYPES: Record<SearchType, string> = {
  document: 'Документы', image: 'Изображения', video: 'Видео', audio: 'Аудио',
  archive: 'Архивы', code: 'Код', cad: '3D и CAD', folder: 'Папки',
}
const filterKeys = ['type', 'ext', 'minBytes', 'maxBytes', 'modifiedFrom', 'modifiedBefore'] as const
const allKeys = ['q', 'offset', 'limit', ...filterKeys]

export function filterCount(filters?: SearchFilters): number {
  return Number(!!filters?.type) + Number(!!filters?.ext) +
    Number(filters?.minBytes !== undefined || filters?.maxBytes !== undefined) +
    Number(!!filters?.modifiedFrom || !!filters?.modifiedBefore)
}

export function filterSummary(filters?: SearchFilters): string[] {
  if (!filters) return []
  const labels: string[] = []
  if (filters.type) labels.push(SEARCH_TYPES[filters.type])
  if (filters.ext) labels.push('.' + filters.ext)
  if (filters.minBytes === '1073741825' && !filters.maxBytes) labels.push('Более 1 ГБ')
  else if (filters.minBytes !== undefined || filters.maxBytes !== undefined) labels.push([
    filters.minBytes !== undefined ? 'от ' + formatBytes(filters.minBytes) : '',
    filters.maxBytes !== undefined ? 'до ' + formatBytes(filters.maxBytes) : '',
  ].filter(Boolean).join(' '))
  if (filters.modifiedFrom || filters.modifiedBefore) labels.push([
    filters.modifiedFrom ? 'с ' + new Date(filters.modifiedFrom).toLocaleString('ru-RU') : '',
    filters.modifiedBefore ? 'до ' + new Date(filters.modifiedBefore).toLocaleString('ru-RU') : '',
  ].filter(Boolean).join(' '))
  return labels
}

export function normalizeSearchFilters(raw: SearchFilters | undefined): SearchFilters | null {
  const clean: SearchFilters = {}
  if (!raw) return clean
  if (Object.keys(raw).some(key => !filterKeys.includes(key as typeof filterKeys[number]))) return null
  for (const key of filterKeys) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== 'string') return null
    if (key === 'type') {
      if (!Object.prototype.hasOwnProperty.call(SEARCH_TYPES, value)) return null
      clean.type = value as SearchType
    } else if (key === 'ext') {
      if (!/^[a-z0-9]{1,16}$/.test(value)) return null
      clean.ext = value
    } else if (key === 'minBytes' || key === 'maxBytes') {
      if (!/^(0|[1-9]\d{0,18})$/.test(value) || BigInt(value) > 9223372036854775807n) return null
      clean[key] = value
    } else {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
          value.startsWith('0000') || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) return null
      clean[key] = value
    }
  }
  if ((clean.minBytes !== undefined && clean.maxBytes !== undefined && BigInt(clean.minBytes) > BigInt(clean.maxBytes)) ||
      (clean.modifiedFrom !== undefined && clean.modifiedBefore !== undefined && clean.modifiedFrom >= clean.modifiedBefore) ||
      (clean.type === 'folder' && (clean.ext !== undefined || clean.minBytes !== undefined || clean.maxBytes !== undefined))) return null
  return clean
}

export function hasSearchFilters(filters?: SearchFilters): boolean {
  return !!filters && Object.keys(filters).length > 0
}

export function activeSearch(query: string | null, filters?: SearchFilters): boolean {
  const validFilters = normalizeSearchFilters(filters)
  return validFilters !== null && (query === null ? hasSearchFilters(validFilters) : normalizeSearchQuery(query) !== null)
}

export function searchLocationKey({ query, offset, filters }: SearchLocation): string {
  const normalized = normalizeSearchFilters(filters)
  return JSON.stringify(hasSearchFilters(normalized ?? undefined) ? [query, offset, normalized] : [query, offset])
}

export function searchParams({ query, offset, filters }: SearchLocation): URLSearchParams {
  const params = new URLSearchParams()
  if (query !== null) params.set('q', query)
  for (const [key, value] of Object.entries(normalizeSearchFilters(filters) ?? {})) params.set(key, value)
  if (offset) params.set('offset', String(offset))
  return params
}

export function parseSearchLocation(params: URLSearchParams): SearchLocation & { error: string | null } {
  const invalid = { query: null, offset: 0, error: 'Некорректный адрес поиска. Введите название заново.' }
  if ([...params.keys()].some(key => !allKeys.includes(key)) || allKeys.some(key => params.getAll(key).length > 1)) return invalid
  if (params.size === 0) return { query: null, offset: 0, error: null }
  const rawQuery = params.get('q')
  const query = rawQuery === null ? null : normalizeSearchQuery(rawQuery)
  if (rawQuery !== null && query === null) return invalid
  const filters = normalizeSearchFilters(Object.fromEntries(filterKeys.flatMap(key => params.has(key) ? [[key, params.get(key)]] : [])))
  const rawOffset = params.get('offset') ?? '0'
  const offset = Number(rawOffset)
  if (filters === null || !activeSearch(query, filters) || !/^(0|[1-9]\d*)$/.test(rawOffset) || !Number.isSafeInteger(offset) ||
      offset > SEARCH_MAX_OFFSET || (params.has('limit') && params.get('limit') !== String(SEARCH_PAGE_SIZE))) return invalid
  return { query, offset, ...(hasSearchFilters(filters) ? { filters } : {}), error: null }
}

export function searchFiles(query: string | null, offset = 0, signal?: AbortSignal, filters?: SearchFilters) {
  const normalized = query === null ? null : normalizeSearchQuery(query)
  const clean = normalizeSearchFilters(filters)
  if (clean === null || (query !== null && normalized === null) || !activeSearch(normalized, clean) || !Number.isSafeInteger(offset) || offset < 0 || offset > SEARCH_MAX_OFFSET) {
    return Promise.reject(new ApiError('Некорректные параметры поиска.', 'validation', 400))
  }
  return apiRequest<SearchPage>({
    method: 'GET', url: '/files/search', params: { ...(normalized === null ? {} : { q: normalized }), ...clean, limit: SEARCH_PAGE_SIZE, offset }, signal,
  })
}

export function searchRetryAfter(value: string | undefined, now = Date.now()): number {
  if (value !== undefined && /^\d+$/.test(value)) {
    const seconds = Number(value)
    if (Number.isSafeInteger(seconds) && seconds <= 86400) return now + seconds * 1000
  }
  if (value !== undefined && !/^\d+$/.test(value)) {
    const date = Date.parse(value)
    if (Number.isFinite(date) && date > now && date - now <= 86400000) return date
  }
  return now + 60000
}
