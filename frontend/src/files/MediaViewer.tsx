import {
  useCallback,
  useLayoutEffect,
  useRef,
} from 'react'

import {
  viewerMediaKind,
  isViewerContentPath,
  type ViewerSession,
} from './viewerSession'

import './MediaViewer.css'

type MediaFailure =
  | 'invalid-source'
  | 'aborted'
  | 'network'
  | 'decode'
  | 'unsupported'
  | 'unknown'

export class MediaViewerError extends Error {
  constructor(readonly reason: MediaFailure) {
    super(`Media playback failed: ${reason}`)
    this.name = 'MediaViewerError'
  }
}

interface MediaViewerProps {
  session: ViewerSession
  signal: AbortSignal
  onError: (error: MediaViewerError) => void
}

function validatedSource(
  contentUrl: string,
  sessionId: string,
  size: number,
  privateGrantId?:string,
  privateFileId?:number,
): string | null {
  try {
    const url = new URL(contentUrl)

    if (
      url.origin !== window.location.origin ||
      url.href !== contentUrl ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !isViewerContentPath(url.pathname,sessionId,privateGrantId,privateFileId) ||
      !Number.isSafeInteger(size) ||
      size <= 0
    ) {
      return null
    }

    return url.href
  } catch {
    return null
  }
}

function failureReason(code: number | undefined): MediaFailure {
  switch (code) {
    case 1:
      return 'aborted'
    case 2:
      return 'network'
    case 3:
      return 'decode'
    case 4:
      return 'unsupported'
    default:
      return 'unknown'
  }
}

/**
 * The caller owns the Viewer Session and its capability.
 *
 * This component owns only the native media element and
 * synchronously disconnects it when the session is aborted.
 * Cleanup must not revoke the caller-owned capability during
 * React StrictMode effect replay.
 */
export function MediaViewer({
  session,
  signal,
  onError,
}: MediaViewerProps) {
  const {
    contentUrl,
    sessionId,
    mimeType,
    size,
    name,
    privateGrantId,
    privateFileId,
  } = session

  const kind = viewerMediaKind(mimeType)

  const mediaRef = useRef<HTMLMediaElement | null>(null)
  const errorRef = useRef(onError)

  useLayoutEffect(() => {
    errorRef.current = onError
  }, [onError])

  const bindMedia = useCallback(
    (element: HTMLMediaElement | null) => {
      mediaRef.current = element
    },
    [],
  )

  useLayoutEffect(() => {
    if (signal.aborted) return

    const media = mediaRef.current

    const source = validatedSource(
      contentUrl,
      sessionId,
      size,
      privateGrantId,
      privateFileId,
    )

    if (!media || !kind || !source) {
      errorRef.current(new MediaViewerError('invalid-source'))
      return
    }

    let stopped = false

    function stop() {
      if (stopped) return

      stopped = true

      signal.removeEventListener('abort', stop)
      media!.removeEventListener('error', handleError)

      try {
        media!.pause()
      } catch {
        // Source removal is still required if pause fails.
      }

      media!.removeAttribute('src')

      try {
        // Reset the resource selection algorithm, pending
        // downloads, playback state and decoded media buffers.
        media!.load()
      } catch {
        // The source is already detached.
      }
    }

    function fail(reason: MediaFailure) {
      if (stopped || signal.aborted) return

      stop()

      errorRef.current(new MediaViewerError(reason))
    }

    function handleError() {
      fail(failureReason(media!.error?.code))
    }

    signal.addEventListener('abort', stop, { once: true })

    media.addEventListener('error', handleError)

    // Browser hints. They are not a DRM boundary.
    media.setAttribute('disableremoteplayback', '')
    media.setAttribute('x-webkit-airplay', 'deny')

    if (kind === 'video') {
      media.setAttribute('disablepictureinpicture', '')
    }

    try {
      media.src = source
      media.load()
    } catch {
      fail('unknown')
    }

    return stop
  }, [
    contentUrl,
    sessionId,
    kind,
    size,
    signal,
    privateGrantId,
    privateFileId,
  ])

  if (!kind) return null

  return (
    <div
      className="media-viewer"
      data-media-kind={kind}
    >
      {kind === 'video' ? (
        <video
          key={sessionId}
          ref={bindMedia}
          className="media-viewer-video"
          aria-label={`Видео: ${name}`}
          controls
          controlsList="nodownload noremoteplayback"
          preload="metadata"
          playsInline
        />
      ) : (
        <audio
          key={sessionId}
          ref={bindMedia}
          className="media-viewer-audio"
          aria-label={`Аудио: ${name}`}
          controls
          controlsList="nodownload noremoteplayback"
          preload="metadata"
        />
      )}
    </div>
  )
}
