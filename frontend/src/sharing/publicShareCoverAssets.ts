import type { ShareCoverPreset } from './api'
import bay from './covers/bay.webp'
import nightCity from './covers/night-city.webp'
import graphite from './covers/graphite.webp'

/** Оригинальные обложки HomeCloud. Ничего не загружается со сторонних сайтов. */
export const publicShareCoverAssets: Readonly<Record<ShareCoverPreset, string>> = {
  bay,
  'night-city': nightCity,
  graphite,
}

export function asShareCoverPreset(value: unknown): ShareCoverPreset {
  return value === 'night-city' || value === 'graphite' ? value : 'bay'
}

// Сервер уже нормализует обложку в PNG. Защита в глубину: даже неверный ответ API
// не должен устанавливать внешний URL, SVG, blob URL или безграничную data URI.
export function normalizedCoverImage(value: unknown): string | undefined {
  const prefix = 'data:image/png;base64,'
  const maxDecodedLength = 1024 * 1024
  const maxEncodedLength = 4 * Math.ceil(maxDecodedLength / 3)
  if (typeof value !== 'string' || value.length > prefix.length + maxEncodedLength || !value.startsWith(prefix)) return
  const body = value.slice(prefix.length)
  if (body.length < 16 || body.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return
  const padding = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0
  if (body.length / 4 * 3 - padding > maxDecodedLength) return
  if (body.startsWith('iVBORw0KGgo')) return value
}
