import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios'

import { apiClient } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { pngBytes } from './previewFixtures.test-support'
import { fetchFileThumbnail } from './thumbnailApi'
import * as viewer from './viewerSession'

function response(
  config: InternalAxiosRequestConfig,
  data: unknown,
): AxiosResponse {
  return {
    config,
    data,
    status: 200,
    statusText: 'OK',
    headers: new AxiosHeaders(),
  }
}

afterEach(() => {
  apiClient.defaults.adapter = undefined
  tokenStorage.clear()
  vi.restoreAllMocks()
})

describe('thumbnail API', () => {
  it('uses authenticated binary response without URL tokens', async () => {
    tokenStorage.set({
      accessToken: 'owner-secret',
      refreshToken: 'refresh-secret',
    })

    let request: InternalAxiosRequestConfig | undefined

    apiClient.defaults.adapter = async (config) => {
      request = config
      return response(
        config,
        new Blob([new Uint8Array(pngBytes())], { type: 'image/png' }),
      )
    }

    const blob = await fetchFileThumbnail(42)

    expect(blob.type).toBe('image/png')
    expect(request?.url).toBe('/previews/42/thumbnail')
    expect(request?.method).toBe('get')
    expect(request?.responseType).toBe('blob')
    expect(request?.headers.Authorization).toBe(
      'Bearer owner-secret',
    )
    expect(request?.url).not.toContain('secret')
  })

  it('only attempts the scoped viewer for the exact authorized large-video signal', async () => {
    const open = vi.spyOn(viewer, 'openViewerSession').mockRejectedValue(new Error('viewer unavailable'))
    const status = (config: InternalAxiosRequestConfig, code: string, value: number) => new AxiosError('request failed', '', config, undefined, {
      ...response(config, new Blob([JSON.stringify({code})], {type:'application/json'})), status:value,
    })
    apiClient.defaults.adapter = async config => { throw status(config, 'VIDEO_THUMBNAIL_RANGE_REQUIRED', 400) }
    await expect(fetchFileThumbnail(42)).rejects.toThrow('viewer unavailable')
    expect(open).toHaveBeenCalledTimes(1)
    await expect(fetchFileThumbnail(42, undefined, () => false)).rejects.toThrow('request failed')
    expect(open).toHaveBeenCalledTimes(1)
    apiClient.defaults.adapter = async config => { throw status(config, 'OTHER_FAILURE', 400) }
    await expect(fetchFileThumbnail(42)).rejects.toThrow('request failed')
    expect(open).toHaveBeenCalledTimes(1)
    apiClient.defaults.adapter = async config => { throw status(config, 'VIDEO_THUMBNAIL_RANGE_REQUIRED', 403) }
    await expect(fetchFileThumbnail(42)).rejects.toThrow('request failed')
    expect(open).toHaveBeenCalledTimes(1)
  })

  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid file ID %s',
    async (id) => {
      await expect(fetchFileThumbnail(id)).rejects.toThrow(
        RangeError,
      )
    },
  )

  it('rejects invalid and oversized binary responses', async () => {
    for (const body of [
      { success: true, data: 'unexpected JSON' },
      new Blob([], { type: 'image/png' }),
      new Blob(['not a PNG'], { type: 'image/png' }),
      new Blob([new Uint8Array(pngBytes().map((byte, index) => index === 18 ? 3 : byte))], { type: 'image/png' }),
      new Blob(['wrong type'], { type: 'text/html' }),
      new Blob(
        [new Uint8Array(1024 * 1024 + 1)],
        { type: 'image/png' },
      ),
    ]) {
      apiClient.defaults.adapter = async (config) =>
        response(config, body)

      await expect(fetchFileThumbnail(7)).rejects.toThrow(
        'Invalid thumbnail response',
      )
    }
  })

  it.each(['abort', 'owner'])('rejects a response when %s changes during asynchronous PNG validation', async (change) => {
    const controller = new AbortController()
    const png = new Blob([new Uint8Array(pngBytes())], { type: 'image/png' })
    let release!: (value: ArrayBuffer) => void
    const read = vi.fn(() => new Promise<ArrayBuffer>(resolve => { release = resolve }))
    Object.defineProperty(png, 'arrayBuffer', { value: read })
    apiClient.defaults.adapter = async config => response(config, png)
    const pending = fetchFileThumbnail(42, controller.signal)
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
    if (change === 'abort') controller.abort()
    else tokenStorage.clear()
    release(new Uint8Array(pngBytes()).buffer)
    await expect(pending).rejects.toThrow('old session')
  })

  it('rejects a response after the authenticated owner changes', async () => {
    tokenStorage.set({
      accessToken: 'first-owner',
      refreshToken: 'first-refresh',
    })

    let finish!: () => void
    let started!: () => void

    const startedPromise = new Promise<void>((resolve) => {
      started = resolve
    })

    apiClient.defaults.adapter = async (config) => {
      started()
      return await new Promise<AxiosResponse>((resolve) => {
        finish = () => resolve(
          response(
            config,
            new Blob(['private-png'], { type: 'image/png' }),
          ),
        )
      })
    }

    const pending = fetchFileThumbnail(42)
    await startedPromise

    tokenStorage.clear()
    tokenStorage.set({
      accessToken: 'second-owner',
      refreshToken: 'second-refresh',
    })

    finish()

    await expect(pending).rejects.toThrow('old session')
  })
})
