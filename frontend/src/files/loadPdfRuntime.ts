// A tab kept open across a deployment can reference a removed Vite chunk.
// Never mistake that failure for a corrupt file, permission denial or size limit.
export const PREVIEW_BUILD_CHANGED_MESSAGE = 'HomeCloud обновился. Обновите страницу для продолжения просмотра. Если идут загрузки, сначала дождитесь их завершения.'

export class PreviewBuildChangedError extends Error {
  constructor() { super(PREVIEW_BUILD_CHANGED_MESSAGE); this.name = 'PreviewBuildChangedError' }
}

function entryPath(doc: Document): string | undefined {
  const paths = Array.from(doc.querySelectorAll('script[type="module"][src]'))
    .map(script => script.getAttribute('src') ?? '')
    .filter(src => /^\/assets\/index-[a-zA-Z0-9_-]+\.js$/.test(src))
  return paths.length === 1 ? paths[0] : undefined
}

async function buildChanged(signal: AbortSignal): Promise<boolean> {
  const loaded = entryPath(document)
  if (!loaded || signal.aborted) return false
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.addEventListener('abort', abort, { once: true })
  const timeout = setTimeout(abort, 4000)
  try {
    const response = await fetch('/index.html', { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: controller.signal })
    if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) return false
    const html = await response.text()
    if (signal.aborted || controller.signal.aborted) return false
    const active = entryPath(new DOMParser().parseFromString(html, 'text/html'))
    return active !== undefined && active !== loaded
  } catch { return false }
  finally { clearTimeout(timeout); signal.removeEventListener('abort', abort) }
}

export async function loadPdfRuntime(signal: AbortSignal) {
  try { return await import('./pdfRuntime') }
  catch (error) {
    if (await buildChanged(signal)) throw new PreviewBuildChangedError()
    throw error
  }
}
