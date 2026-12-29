import {
  cleanup,
  fireEvent,
  render,
} from '@testing-library/react'

import { StrictMode } from 'react'

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import { MediaViewer } from './MediaViewer'
import type { ViewerSession } from './viewerSession'

const ID = '00000000-0000-4000-8000-000000000001'
const NEXT_ID = '00000000-0000-4000-8000-000000000002'

function fixture(
  mimeType = 'video/mp4',
  sessionId = ID,
): ViewerSession {
  return {
    sessionId,
    contentUrl: new URL(
      `/api/v1/viewer/42/${sessionId}/content`,
      window.location.origin,
    ).href,
    mimeType,
    name: 'qualification-media',
    size: 5 * 1024 ** 3,
    expiresInSeconds: 900,
    close: vi.fn(async () => undefined),
  }
}

function mediaElement(container: HTMLElement) {
  const element =
    container.querySelector<HTMLMediaElement>('video, audio')

  if (!element) {
    throw new Error('Media element missing')
  }

  return element
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause')
    .mockImplementation(() => undefined)

  vi.spyOn(HTMLMediaElement.prototype, 'load')
    .mockImplementation(() => undefined)

  vi.spyOn(HTMLMediaElement.prototype, 'play')
    .mockResolvedValue(undefined)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Native media viewer', () => {
  it('uses the exact private grant-bound native media URI and rejects another file scope', () => {
    const grantId='c0d0e0f0-1234-4abc-8def-123456789abc'
    const contentUrl=new URL(`/api/v1/uploads/session/hc-private-v1-${grantId}.42.${ID}/complete`,window.location.origin).href
    const scoped={...fixture(),contentUrl,privateGrantId:grantId,privateFileId:42,previewKind:'native' as const}
    const view=render(<MediaViewer session={scoped} signal={new AbortController().signal} onError={vi.fn()}/>)
    expect(mediaElement(view.container).src).toBe(contentUrl)
    view.unmount()
    const onError=vi.fn();render(<MediaViewer session={{...scoped,privateFileId:43}} signal={new AbortController().signal} onError={onError}/>)
    expect(onError).toHaveBeenCalled()
  })

  it.each([
    ['video/mp4', 'VIDEO'],
    ['video/webm', 'VIDEO'],
    ['audio/mpeg', 'AUDIO'],
    ['audio/ogg', 'AUDIO'],
    ['audio/flac', 'AUDIO'],
  ])('uses the native %s renderer without downloading a Blob', (mime, tag) => {
    const session = fixture(mime)
    const controller = new AbortController()

    const view = render(
      <MediaViewer
        session={session}
        signal={controller.signal}
        onError={vi.fn()}
      />,
    )

    const media = mediaElement(view.container)

    expect(media.tagName).toBe(tag)
    expect(media.src).toBe(session.contentUrl)
    expect(media.controls).toBe(true)
    expect(media.preload).toBe('metadata')
    expect(media.autoplay).toBe(false)
    expect(media.hasAttribute('disableremoteplayback'))
      .toBe(true)

    expect(media.getAttribute('x-webkit-airplay'))
      .toBe('deny')

    expect(media.src).not.toContain('blob:')
    expect(media.src).not.toContain('?')

    expect(view.container.querySelector('iframe'))
      .toBeNull()

    expect(HTMLMediaElement.prototype.play)
      .not.toHaveBeenCalled()

    if (tag === 'VIDEO') {
      expect(media.hasAttribute('disablepictureinpicture'))
        .toBe(true)

      expect((media as HTMLVideoElement).playsInline)
        .toBe(true)
    }
  })

  it('detaches the resource immediately on session abort', () => {
    const session = fixture()
    const controller = new AbortController()
    const onError = vi.fn()

    const view = render(
      <MediaViewer
        session={session}
        signal={controller.signal}
        onError={onError}
      />,
    )

    const media = mediaElement(view.container)

    const pause = vi.mocked(HTMLMediaElement.prototype.pause)
    const load = vi.mocked(HTMLMediaElement.prototype.load)

    pause.mockClear()
    load.mockClear()

    controller.abort()

    expect(media.hasAttribute('src')).toBe(false)
    expect(pause).toHaveBeenCalledOnce()
    expect(load).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()

    // Errors caused by native resource teardown are ignored.
    fireEvent.error(media)

    view.unmount()

    expect(onError).not.toHaveBeenCalled()
    expect(pause).toHaveBeenCalledOnce()
    expect(load).toHaveBeenCalledOnce()
  })

  it('never attaches a source for an already aborted session', () => {
    const controller = new AbortController()
    const onError = vi.fn()

    controller.abort()

    const view = render(
      <MediaViewer
        session={fixture()}
        signal={controller.signal}
        onError={onError}
      />,
    )

    expect(mediaElement(view.container).hasAttribute('src'))
      .toBe(false)

    expect(HTMLMediaElement.prototype.load)
      .not.toHaveBeenCalled()

    expect(onError).not.toHaveBeenCalled()
  })

  it.each([
    'foreign-origin',
    'query',
    'wrong-session',
    'wrong-endpoint',
    'blob',
    'empty',
    'unsupported-mime',
  ])('rejects invalid media metadata before source assignment: %s', invalid => {
    const base = fixture()

    const patch: Partial<ViewerSession> =
      invalid === 'foreign-origin'
        ? { contentUrl: 'https://external.invalid/file.mp4' }
        : invalid === 'query'
          ? { contentUrl: `${base.contentUrl}?token=unexpected` }
          : invalid === 'wrong-session'
            ? { sessionId: NEXT_ID }
            : invalid === 'wrong-endpoint'
              ? { contentUrl: new URL('/api/v1/files/42/download', location.origin).href }
              : invalid === 'blob'
                ? { contentUrl: `blob:${location.origin}/fixture` }
                : invalid === 'empty'
                  ? { size: 0 }
                  : { mimeType: 'text/html' }

    const onError = vi.fn()

    const view = render(
      <MediaViewer
        session={{ ...base, ...patch }}
        signal={new AbortController().signal}
        onError={onError}
      />,
    )

    expect(view.container.querySelector('video[src], audio[src]'))
      .toBeNull()

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: 'MediaViewerError',
        reason: 'invalid-source',
      }),
    )

    expect(HTMLMediaElement.prototype.load)
      .not.toHaveBeenCalled()
  })

  it.each([
    [2, 'network'],
    [3, 'decode'],
    [4, 'unsupported'],
  ])('detaches failed media and reports error once: %s', (code, reason) => {
    const controller = new AbortController()
    const onError = vi.fn()

    const view = render(
      <MediaViewer
        session={fixture()}
        signal={controller.signal}
        onError={onError}
      />,
    )

    const media = mediaElement(view.container)

    Object.defineProperty(media, 'error', {
      configurable: true,
      value: { code },
    })

    fireEvent.error(media)
    fireEvent.error(media)

    expect(media.hasAttribute('src')).toBe(false)

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: 'MediaViewerError',
        reason,
      }),
    )
  })

  it('stops the old element before switching to a new session', () => {
    const first = fixture()
    const second = fixture('video/webm', NEXT_ID)
    const controller = new AbortController()
    const nextController = new AbortController()
    const onError = vi.fn()

    const view = render(
      <MediaViewer
        session={first}
        signal={controller.signal}
        onError={onError}
      />,
    )

    const previous = mediaElement(view.container)

    view.rerender(
      <MediaViewer
        session={second}
        signal={nextController.signal}
        onError={onError}
      />,
    )

    const current = mediaElement(view.container)

    expect(previous.isConnected).toBe(false)
    expect(previous.hasAttribute('src')).toBe(false)

    expect(current).not.toBe(previous)
    expect(current.src).toBe(second.contentUrl)

    controller.abort()
    fireEvent.error(previous)

    expect(current.src).toBe(second.contentUrl)
    expect(onError).not.toHaveBeenCalled()
  })

  it('does not reload media when only the error callback changes', () => {
    const session = fixture()
    const controller = new AbortController()
    const previousError = vi.fn()
    const nextError = vi.fn()

    const view = render(
      <MediaViewer
        session={session}
        signal={controller.signal}
        onError={previousError}
      />,
    )

    const media = mediaElement(view.container)

    vi.mocked(HTMLMediaElement.prototype.load).mockClear()

    view.rerender(
      <MediaViewer
        session={session}
        signal={controller.signal}
        onError={nextError}
      />,
    )

    expect(mediaElement(view.container)).toBe(media)

    expect(HTMLMediaElement.prototype.load)
      .not.toHaveBeenCalled()

    fireEvent.error(media)

    expect(previousError).not.toHaveBeenCalled()
    expect(nextError).toHaveBeenCalledOnce()
  })

  it('supports StrictMode replay without revoking the caller-owned capability', () => {
    const session = fixture()
    const controller = new AbortController()
    const onError = vi.fn()

    const view = render(
      <StrictMode>
        <MediaViewer
          session={session}
          signal={controller.signal}
          onError={onError}
        />
      </StrictMode>,
    )

    const media = mediaElement(view.container)

    expect(media.src).toBe(session.contentUrl)
    expect(session.close).not.toHaveBeenCalled()

    view.unmount()

    expect(media.hasAttribute('src')).toBe(false)
    expect(session.close).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })
})
