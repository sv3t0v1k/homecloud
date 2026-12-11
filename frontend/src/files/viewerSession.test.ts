import type { InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { apiClient } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import {
  isViewerImageMime,
  isViewerMediaMime,
  openViewerSession,
  viewerMediaKind,
} from './viewerSession'

const SESSION = '00000000-0000-4000-8000-000000000001'
const ROOT = `/viewer/42/${SESSION}`

const metadata = {
  sessionId: SESSION,
  contentPath: `${ROOT}/content`,
  name: 'photo.jpg',
  size: 72 * 1024 ** 2,
  mimeType: 'image/jpeg',
  expiresInSeconds: 900,
}

function ok(
  config: InternalAxiosRequestConfig,
  data: unknown,
  status = 200,
) {
  return {
    config,
    status,
    statusText: 'OK',
    headers: {},
    data: { success: true, data },
  }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('Viewer session client', () => {
  const requests: InternalAxiosRequestConfig[] = []

  beforeEach(() => {
    requests.length = 0

    tokenStorage.set({
      accessToken: 'owner-access-secret',
      refreshToken: 'owner-refresh-secret',
    })

    apiClient.defaults.adapter = async config => {
      requests.push(config)
      return ok(config, config.method === 'post' ? metadata : undefined)
    }
  })

  afterEach(() => {
    tokenStorage.clear()
    apiClient.defaults.adapter = undefined
    vi.useRealTimers()
  })

  it('prepares metadata and returns a same-origin original URL', async () => {
    const session = await openViewerSession(42)
    try {
      expect(requests).toHaveLength(1)
      expect(requests[0].method).toBe('post')
      expect(requests[0].url).toBe('/viewer/42/prepare')
      expect(requests[0].withCredentials).toBe(true)
      expect(requests[0].headers.Authorization)
        .toBe('Bearer owner-access-secret')

      const url = new URL(session.contentUrl)

      expect(url.origin).toBe(window.location.origin)
      expect(url.pathname).toBe(`/api/v1${ROOT}/content`)
      expect(url.search).toBe('')
      expect(url.hash).toBe('')
      expect(session.contentUrl).not.toContain('secret')
      expect(session.mimeType).toBe('image/jpeg')
      expect(session.size).toBe(72 * 1024 ** 2)
    } finally {
      await session.close()
    }
  })

  it('releases a session exactly once without bearer credentials', async () => {
    const session = await openViewerSession(42)

    await Promise.all([
      session.close(),
      session.close(),
      session.close(),
    ])

    expect(requests).toHaveLength(2)
    expect(requests[1].method).toBe('delete')
    expect(new URL(requests[1].url!).pathname)
      .toBe(`/api/v1${ROOT}/session`)
    expect(requests[1].skipAuth).toBe(true)
    expect(requests[1].skipRefresh).toBe(true)
    expect(requests[1].withCredentials).toBe(true)
    expect(requests[1].headers.Authorization).toBeUndefined()
  })

  it('releases a capability returned after navigation cancellation', async () => {
    const started = deferred()
    const gate = deferred()
    const controller = new AbortController()

    apiClient.defaults.adapter = async config => {
      requests.push(config)

      if (config.method === 'post') {
        started.resolve()
        await gate.promise
        return ok(config, metadata)
      }

      return ok(config, undefined)
    }

    const opening = openViewerSession(42, controller.signal)
    const rejected = expect(opening).rejects.toMatchObject({
      name: 'AbortError',
    })

    await started.promise
    controller.abort()
    gate.resolve()
    await rejected

    expect(requests.map(request => request.method))
      .toEqual(['post', 'delete'])
  })

  it('does not use a new account credentials for late cleanup', async () => {
    const started = deferred()
    const gate = deferred()

    apiClient.defaults.adapter = async config => {
      requests.push(config)

      if (config.method === 'post') {
        started.resolve()
        await gate.promise
        return ok(config, metadata)
      }

      return ok(config, undefined)
    }

    const opening = openViewerSession(42)
    const rejected = expect(opening).rejects.toMatchObject({
      name: 'AbortError',
    })

    await started.promise

    tokenStorage.set({
      accessToken: 'new-owner-secret',
      refreshToken: 'new-refresh-secret',
    })

    gate.resolve()
    await rejected

    expect(requests).toHaveLength(2)
    expect(requests[1].method).toBe('delete')
    expect(requests[1].headers.Authorization).toBeUndefined()
  })

  it('releases a completed session when the owner changes', async () => {
    const session = await openViewerSession(42)
    tokenStorage.clear()
    await session.close()

    expect(requests.map(request => request.method))
      .toEqual(['post', 'delete'])
  })

  it('releases a completed session on abort', async () => {
    const controller = new AbortController()
    const session = await openViewerSession(42, controller.signal)

    controller.abort()
    await session.close()

    expect(requests.map(request => request.method))
      .toEqual(['post', 'delete'])
  })

  it('does not prepare an already cancelled request', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(openViewerSession(42, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' })

    expect(requests).toHaveLength(0)
  })

  it.each([
    { contentPath: 'https://external.invalid/file' },
    { contentPath: `${ROOT}/content?token=unexpected` },
    { contentPath: '/viewer/99/content' },
    { mimeType: 'image/svg+xml' },
    { mimeType: 'text/html' },
    { size: -1 },
    { size: Number.MAX_SAFE_INTEGER + 1 },
    { expiresInSeconds: 901 },
  ])('rejects invalid metadata and releases the grant: %j', async patch => {
    apiClient.defaults.adapter = async config => {
      requests.push(config)
      return ok(config, {
        ...metadata,
        ...patch,
      })
    }

    await expect(openViewerSession(42)).rejects.toThrow(TypeError)

    expect(requests.map(request => request.method))
      .toEqual(['post', 'delete'])
  })

  it.each([0, -1, 1.5, 2147483648])(
    'rejects an invalid file id: %s',
    async id => {
      await expect(openViewerSession(id)).rejects.toThrow(RangeError)
      expect(requests).toHaveLength(0)
    },
  )

  it('renews the same session using the current owner JWT', async () => {
    vi.useFakeTimers()

    const invalidated = vi.fn()

    apiClient.defaults.adapter = async config => {
      requests.push(config)

      const data = config.url === '/viewer/42/prepare'
        ? metadata
        : { expiresInSeconds: 900 }

      return ok(config, data)
    }

    const session = await openViewerSession(42, undefined, invalidated)

    try {
      await vi.advanceTimersByTimeAsync(299_999)
      expect(requests).toHaveLength(1)

      tokenStorage.setIfCurrent({
        accessToken: 'rotated-access',
        refreshToken: 'rotated-refresh',
      }, tokenStorage.getEpoch())

      await vi.advanceTimersByTimeAsync(1)

      expect(requests).toHaveLength(2)
      expect(requests[1].method).toBe('post')
      expect(requests[1].url).toBe(`${ROOT}/renew`)
      expect(requests[1].headers.Authorization).toBe('Bearer rotated-access')
      expect(requests[1].withCredentials).toBe(true)
      expect(requests[1].signal?.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(900_000)

      expect(requests).toHaveLength(5)
      expect(requests.slice(1).every(request => request.url === `${ROOT}/renew`)).toBe(true)
      expect(invalidated).not.toHaveBeenCalled()

      expect(new URL(session.contentUrl).pathname)
        .toBe(`/api/v1${ROOT}/content`)
    } finally {
      await session.close()
    }

    await vi.advanceTimersByTimeAsync(900_000)

    expect(requests).toHaveLength(6)
    expect(requests[5].method).toBe('delete')
    expect(requests[5].headers.Authorization).toBeUndefined()
  })

  it('invalidates and revokes a session when renewal fails', async () => {
    vi.useFakeTimers()

    const invalidated = vi.fn()

    apiClient.defaults.adapter = async config => {
      requests.push(config)

      if (config.url === `${ROOT}/renew`) {
        throw new Error('Renewal unavailable')
      }

      return ok(config, metadata)
    }

    const session = await openViewerSession(42, undefined, invalidated)

    try {
      await vi.advanceTimersByTimeAsync(300_000)

      expect(invalidated).toHaveBeenCalledOnce()
      expect(requests.map(request => request.method))
        .toEqual(['post', 'post', 'delete'])

      await vi.advanceTimersByTimeAsync(1_800_000)

      expect(invalidated).toHaveBeenCalledOnce()
      expect(requests).toHaveLength(3)
    } finally {
      await session.close()
    }
  })

  it.each([
    { expiresInSeconds: 0 },
    { expiresInSeconds: 901 },
    { expiresInSeconds: '900' },
    {},
  ])('fails closed on invalid renewal metadata: %j', async reply => {
    vi.useFakeTimers()

    const invalidated = vi.fn()

    apiClient.defaults.adapter = async config => {
      requests.push(config)
      return ok(config, config.url === `${ROOT}/renew` ? reply : metadata)
    }

    const session = await openViewerSession(42, undefined, invalidated)

    try {
      await vi.advanceTimersByTimeAsync(300_000)

      expect(invalidated).toHaveBeenCalledOnce()
      expect(requests.map(request => request.method))
        .toEqual(['post', 'post', 'delete'])
    } finally {
      await session.close()
    }
  })

  it('cancels an outstanding renewal on owner change', async () => {
    vi.useFakeTimers()

    const invalidated = vi.fn()
    const gate = deferred()

    apiClient.defaults.adapter = async config => {
      requests.push(config)

      if (config.url === `${ROOT}/renew`) {
        await gate.promise
        return ok(config, { expiresInSeconds: 900 })
      }

      return ok(config, metadata)
    }

    const session = await openViewerSession(42, undefined, invalidated)

    try {
      await vi.advanceTimersByTimeAsync(300_000)

      expect(requests).toHaveLength(2)

      tokenStorage.set({
        accessToken: 'new-owner',
        refreshToken: 'new-refresh',
      })

      expect(requests[1].signal?.aborted).toBe(true)

      gate.resolve()

      await session.close()
      await vi.advanceTimersByTimeAsync(900_000)

      expect(requests.map(request => request.method))
        .toEqual(['post', 'post', 'delete'])

      expect(requests[2].headers.Authorization).toBeUndefined()
      expect(invalidated).not.toHaveBeenCalled()
    } finally {
      gate.resolve()
      await session.close()
    }
  })

  it('does not allow a pending renewal to extend the old deadline', async () => {
    vi.useFakeTimers()

    const invalidated = vi.fn()
    const gate = deferred()

    apiClient.defaults.adapter = async config => {
      requests.push(config)

      if (config.url === `${ROOT}/renew`) {
        await gate.promise
        return ok(config, { expiresInSeconds: 900 })
      }

      return ok(config, metadata)
    }

    const session = await openViewerSession(42, undefined, invalidated)

    try {
      await vi.advanceTimersByTimeAsync(300_000)
      expect(requests).toHaveLength(2)

      await vi.advanceTimersByTimeAsync(600_000)

      expect(invalidated).toHaveBeenCalledOnce()
      expect(requests[1].signal?.aborted).toBe(true)

      gate.resolve()

      await session.close()
      await vi.advanceTimersByTimeAsync(900_000)

      expect(requests.map(request => request.method))
        .toEqual(['post', 'post', 'delete'])

      expect(invalidated).toHaveBeenCalledOnce()
    } finally {
      gate.resolve()
      await session.close()
    }
  })

  it('rejects an expired session when returning from suspension', async () => {
    vi.useFakeTimers()

    const invalidated = vi.fn()
    const session = await openViewerSession(42, undefined, invalidated)

    try {
      vi.setSystemTime(Date.now() + 901_000)

      document.dispatchEvent(new Event('visibilitychange'))

      await session.close()

      expect(invalidated).toHaveBeenCalledOnce()
      expect(requests.map(request => request.method))
        .toEqual(['post', 'delete'])
    } finally {
      await session.close()
    }
  })

  it('does not renew after explicit close', async () => {
    vi.useFakeTimers()

    const invalidated = vi.fn()
    const session = await openViewerSession(42, undefined, invalidated)

    await session.close()

    await vi.advanceTimersByTimeAsync(3_600_000)

    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('pageshow'))
    document.dispatchEvent(new Event('visibilitychange'))

    expect(requests.map(request => request.method))
      .toEqual(['post', 'delete'])

    expect(invalidated).not.toHaveBeenCalled()
  })

  const mediaCases: Array<[string, 'video' | 'audio']> = [
    ['video/mp4', 'video'],
    ['video/webm', 'video'],
    ['video/ogg', 'video'],
    ['audio/mp4', 'audio'],
    ['audio/webm', 'audio'],
    ['audio/ogg', 'audio'],
    ['audio/mpeg', 'audio'],
    ['audio/wav', 'audio'],
    ['audio/flac', 'audio'],
  ]

  it.each(mediaCases)(
    'accepts media grant %s with renderer %s',
    async (mimeType, kind) => {
      const size = 5 * 1024 ** 3

      apiClient.defaults.adapter = async config => {
        requests.push(config)
        return ok(config, { ...metadata, mimeType, size })
      }

      const session = await openViewerSession(42)

      try {
        expect(session.mimeType).toBe(mimeType)
        expect(session.size).toBe(size)
        expect(isViewerMediaMime(mimeType)).toBe(true)
        expect(viewerMediaKind(mimeType)).toBe(kind)
        expect(isViewerImageMime(mimeType)).toBe(false)
        expect(requests).toHaveLength(1)

        expect(new URL(session.contentUrl).pathname)
          .toBe(`/api/v1${ROOT}/content`)

        expect(new URL(session.contentUrl).origin)
          .toBe(window.location.origin)

        expect(session.contentUrl).not.toContain('secret')
      } finally {
        await session.close()
      }

      expect(requests.map(request => request.method))
        .toEqual(['post', 'delete'])

      expect(requests[1].headers.Authorization)
        .toBeUndefined()
    },
  )

  it.each([
    'video/quicktime',
    'video/x-matroska',
    'video/x-msvideo',
    'audio/x-unknown',
    'video/mp4; charset=utf-8',
    'audio/ogg; codecs=opus',
    'VIDEO/MP4',
    'application/octet-stream',
    'application/pdf',
    'text/html',
    'image/svg+xml',
    null,
  ])('does not classify a noncanonical media MIME: %s', mime => {
    expect(isViewerMediaMime(mime)).toBe(false)
    expect(viewerMediaKind(mime)).toBeNull()
  })

  it.each([
    'video/quicktime',
    'video/x-matroska',
    'audio/x-unknown',
    'video/mp4; charset=utf-8',
    'audio/ogg; codecs=opus',
  ])('revokes an unsupported media grant: %s', async mimeType => {
    apiClient.defaults.adapter = async config => {
      requests.push(config)
      return ok(config, { ...metadata, mimeType })
    }

    await expect(openViewerSession(42))
      .rejects.toThrow(TypeError)

    expect(requests.map(request => request.method))
      .toEqual(['post', 'delete'])

    expect(requests[1].headers.Authorization)
      .toBeUndefined()
  })

  it('rejects and releases an empty media grant', async () => {
    apiClient.defaults.adapter = async config => {
      requests.push(config)

      return ok(config, {
        ...metadata,
        mimeType: 'video/mp4',
        size: 0,
      })
    }

    await expect(openViewerSession(42))
      .rejects.toThrow(TypeError)

    expect(requests.map(request => request.method))
      .toEqual(['post', 'delete'])
  })

  it('allows only the currently supported original image formats', () => {
    for (const mime of [
      'image/jpeg',
      'image/png',
      'image/gif',
      'image/webp',
    ]) {
      expect(isViewerImageMime(mime)).toBe(true)
    }

    for (const mime of [
      'image/svg+xml',
      'image/tiff',
      'image/heic',
      'text/html',
      'application/pdf',
      null,
    ]) {
      expect(isViewerImageMime(mime)).toBe(false)
    }
  })
})
