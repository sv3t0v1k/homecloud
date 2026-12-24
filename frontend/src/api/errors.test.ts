import { AxiosError, AxiosHeaders } from 'axios'
import { describe, expect, it } from 'vitest'

import { isUploadMaintenanceError, normalizeApiError } from './errors'

describe('normalizeApiError', () => {
  it('classifies backend validation errors', () => {
    const error = axiosError(400, { statusCode: 400, message: 'Invalid request' })

    expect(normalizeApiError(error)).toEqual(
      expect.objectContaining({
        kind: 'validation',
        status: 400,
        message: 'Invalid request',
      }),
    )
  })

  it('retains stable backend operation codes', () => {
    const error = axiosError(409, { statusCode: 409, code: 'LAST_ACTIVE_ADMIN', message: 'private detail' })

    expect(normalizeApiError(error)).toMatchObject({
      kind: 'unknown', status: 409, code: 'LAST_ACTIVE_ADMIN',
    })
  })

  it('classifies the short rate-limit response and keeps Retry-After', () => {
    const error = axiosError(429, { statusCode: 429, message: 'Too many requests' }, '30')

    expect(normalizeApiError(error)).toEqual(
      expect.objectContaining({
        kind: 'rate-limit',
        status: 429,
        retryAfter: '30',
      }),
    )
  })

  it('keeps Retry-After from case-insensitive plain response headers', () => {
    const error = axiosError(429, { statusCode: 429, message: 'Too many requests' })
    error.response!.headers = { 'rEtRy-AfTeR': 'Wed, 01 Jan 2025 00:00:02 GMT' }
    expect(normalizeApiError(error)).toMatchObject({
      kind: 'rate-limit', retryAfter: 'Wed, 01 Jan 2025 00:00:02 GMT',
    })
  })

  it.each([
    ['SSD finalization is busy', 'busy'],
    ['SSD workspace unavailable or busy', 'busy'],
    ['Insufficient SSD or HDD capacity', 'storage-capacity'],
    ['Finalization outcome unavailable', 'server'],
  ])('classifies 503 %s and retains Retry-After', (message, kind) => {
    expect(normalizeApiError(axiosError(503, { statusCode: 503, message }, '2')))
      .toMatchObject({ kind, status: 503, retryAfter: '2' })
  })

  it('treats the independent edge 503 as a resumable maintenance admission pause', () => {
    const error = normalizeApiError(axiosError(503, { code: 'SITE_MAINTENANCE', message: 'Service temporarily unavailable' }, '60'))
    expect(error.retryAfter).toBe('60')
    expect(isUploadMaintenanceError(error)).toBe(true)
    expect(isUploadMaintenanceError(normalizeApiError(axiosError(503, { code: 'OTHER_UNCERTAIN', message: 'Unavailable' }, '60')))).toBe(false)
  })

  it('classifies requests without a response as network failures', () => {
    expect(normalizeApiError(new AxiosError('offline'))).toEqual(
      expect.objectContaining({ kind: 'network' }),
    )
  })
})

function axiosError(status: number, data: unknown, retryAfter?: string) {
  const headers = new AxiosHeaders()
  if (retryAfter) headers.set('Retry-After', retryAfter)

  return new AxiosError('request failed', undefined, undefined, undefined, {
    status,
    statusText: 'Error',
    headers,
    config: { headers: new AxiosHeaders() },
    data,
  })
}
