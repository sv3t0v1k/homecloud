import { PERSONAL_PATH, HUB_PATH } from '../workspace/workspacePaths'
import { supportsThumbnail } from './previewPng'
import { canPreviewOwnedFile } from './previewCapability'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { ApiError } from '../api/errors'
import { Icon } from '../ui/Icon'
import { SlidersHorizontal } from 'lucide-react'
import { SearchFilterPanel } from './SearchFilterPanel'
import { ActionMenu } from '../ui/ActionMenu'
import { formatBytes } from '../ui/formatBytes'
import { PreviewModal } from './PreviewModal'
import { FileThumbnail } from './FileThumbnail'
import { FileFormatIcon } from './FileFormatIcon'
import {
  ShareDialog,
  type ShareDialogTarget,
} from '../sharing/ShareDialog'
import { downloadOriginalFile } from './download'
import { searchOrigin } from './searchNavigation'
import { resolveSearchPath, type PathCache, type SearchCrumb } from './searchPath'
import { activeSearch, filterCount, filterSummary, hasSearchFilters, normalizeSearchQuery, parseSearchLocation, searchLocationKey, searchParams, SEARCH_PAGE_SIZE, searchRetryAfter } from './searchApi'
import { useGlobalSearch, useSpotlightSession } from './useGlobalSearch'
import type { SearchFile, SearchFilters, SearchFolder, SearchLocation } from './searchTypes'
import './global-search.css'

type Result = { kind: 'file'; item: SearchFile } | { kind: 'folder'; item: SearchFolder }
type PathState = { result: Result; status: 'loading' | 'ready' | 'error'; crumbs: SearchCrumb[]; error?: ApiError; retryAt?: number }

export function GlobalSearchPage(
  { onClose }: { onClose?: () => void } = {},
) {
  const spotlight = useSpotlightSession()

  return <SearchPageContent
    key={`${spotlight.ownerId}:${spotlight.generation}`}
    onClose={onClose}
    spotlight={spotlight}
  />
}

function SearchPageContent({
  onClose,
  spotlight,
}: {
  onClose?: () => void
  spotlight: ReturnType<typeof useSpotlightSession>
}) {
  const inline = Boolean(onClose)

  const [inlineLocation, updateInlineLocation] = useState<SearchLocation>(() => inline
    ? spotlight.getSpotlightLocation()
    : { query: null, offset: 0 },
  )

  const inlineRestored = useRef(false)
  const spotlightSurface = useRef<HTMLElement>(null)

  const setInlineLocation = useCallback((
    next: SearchLocation,
  ) => {
    inlineRestored.current = false
    spotlight.setSpotlightLocation(next)
    updateInlineLocation(next)
  }, [spotlight])
  const location = useLocation()
  const navigate = useNavigate()
  const parsed = inline
    ? { ...inlineLocation, error: null }
    : parseSearchLocation(new URLSearchParams(location.search))
  const committed = parsed.query
  const filterStateKey = JSON.stringify(parsed.filters ?? {})
  const filters = useMemo(() => JSON.parse(filterStateKey) as SearchFilters, [filterStateKey])
  const active = !parsed.error && activeSearch(committed, filters)
  const [filterOpen, setFilterOpen] = useState(false)
  const filterButton = useRef<HTMLButtonElement>(null)
  const focusSearch = !inline && Boolean(location.state && (location.state as { focusSearch?: boolean }).focusSearch)
  const [draft, setDraft] = useState(committed ?? '')
  const draftOnClose = useRef(draft)

  useEffect(() => {
    if (!inline) return

    return () => {
      if (!draftOnClose.current.trim() && !hasSearchFilters(spotlight.getSpotlightLocation().filters)) {
        spotlight.setSpotlightLocation({
          query: null,
          offset: 0,
        })
      }
    }
  }, [inline, spotlight])
  const [validation, setValidation] = useState<string | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const spotlightContent = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const resultHeading = useRef<HTMLHeadingElement>(null)
  const { status, data, error, retry, cooldownUntil } = useGlobalSearch(parsed.error ? null : committed, parsed.offset, inline, parsed.error ? undefined : filters)
  const [now, setNow] = useState(Date.now())
  const [preview, setPreview] = useState<SearchFile | null>(null)
  const [share, setShare] = useState<ShareDialogTarget | null>(null)
  const [path, setPath] = useState<PathState | null>(null)
  const [pathRevision, setPathRevision] = useState(0)
  const pathCache = useRef<PathCache>(new Map())
  const [downloadId, setDownloadId] = useState<number | null>(null)
  const downloadBusy = useRef(false)
  const [actionNotice, setActionNotice] = useState<string | null>(null)
  const alive = useRef(true)
  const scrollRestored = useRef(false)
  const returnTo = searchOrigin(location.pathname, location.state)
  const busy = status === 'loading'
  const normalizedDraft = normalizeSearchQuery(draft)
  const awaitingQuery = inline && (
    normalizedDraft !== committed ||
    (normalizedDraft === null && draft.trim().length > 0)
  )
  const resultsDisabled = busy ||
    status === 'error' || awaitingQuery
  const remaining = Math.max(0, Math.ceil((cooldownUntil - now) / 1000))
  const count = data ? data.files.length + data.folders.length : 0

  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])

  // Animate the real content height without scaling the
  // search input, results or fixed-position action menus.
  useLayoutEffect(() => {
    if (!inline) return

    const content = spotlightContent.current
    const section = content?.parentElement

    if (!content || !section ||
        typeof ResizeObserver === 'undefined') return

    function updateHeight() {
      if (!content || !section) return

      const style = window.getComputedStyle(section)

      const padding =
        (parseFloat(style.paddingTop) || 0) +
        (parseFloat(style.paddingBottom) || 0)

      const naturalHeight =
        content.getBoundingClientRect().height + padding

      const margin = window.innerWidth <= 740 ? 16 : 24

      const available = Math.max(
        0, window.innerHeight - margin,
      )

      const height = Math.ceil(
        Math.min(naturalHeight, available),
      )

      const value = `${height}px`

      if (
        section.style.getPropertyValue(
          '--spotlight-height',
        ) !== value
      ) {
        section.style.setProperty(
          '--spotlight-height', value,
        )
      }
    }

    updateHeight()

    const observer = new ResizeObserver(updateHeight)
    observer.observe(content)

    window.addEventListener('resize', updateHeight)

    return () => {
      observer.disconnect()
      window.removeEventListener('resize', updateHeight)
      section.style.removeProperty('--spotlight-height')
    }
  }, [inline])
  useEffect(() => {
    if (!inline) setDraft(committed ?? '')
    setValidation(null); setPath(null); setPreview(null); setShare(null); setActionNotice(null)
    scrollRestored.current = false
    if (!inline) {
      if (focusSearch) input.current?.focus({ preventScroll: true })
      else heading.current?.focus({ preventScroll: true })
    }
  }, [committed, parsed.offset, filterStateKey, focusSearch, inline])

  useEffect(() => {
    if (inline && !inlineRestored.current) {
      input.current?.focus({ preventScroll: true })
    }
  }, [inline])

  // Live search with a pause after typing. Existing server
  // cooldown and request cancellation remain authoritative. A filter
  // draft pauses live typing so Apply commits one combined request.
  useEffect(() => {
    if (!inline || filterOpen) return

    const query = normalizeSearchQuery(draft)

    if (!query && (draft.trim() || !hasSearchFilters(filters))) {
      // Empty without filters returns to idle. Invalid names never search.
      if (!draft.trim() && committed !== null) {
        inlineRestored.current = false
        updateInlineLocation({ query: null, offset: 0 })
      }
      return
    }

    if (query === committed) return

    // Keep the latest draft pending during Retry-After.
    // Changing the draft or closing Spotlight cancels
    // the previous timer.
    function commitWhenAllowed() {
      const wait = cooldownUntil - Date.now()

      if (wait > 0) {
        timer = window.setTimeout(commitWhenAllowed, wait)
        return
      }

      setInlineLocation({ query, offset: 0, filters })
    }

    let timer = window.setTimeout(
      commitWhenAllowed,
      Math.max(500, cooldownUntil - Date.now()),
    )

    return () => window.clearTimeout(timer)
  }, [inline, filterOpen, draft, committed, filters, cooldownUntil, setInlineLocation])
  useEffect(() => {
    const deadline = Math.max(cooldownUntil, path?.retryAt ?? 0)
    const current = Date.now()

    setNow(current)

    if (deadline <= current) return

    const timer = window.setInterval(() => {
      const current = Date.now()
      setNow(current)

      if (current >= deadline) {
        window.clearInterval(timer)
      }
    }, 1000)

    return () => window.clearInterval(timer)
  }, [cooldownUntil, path?.retryAt])
  useEffect(() => {
    if (inline || status !== 'ready' || scrollRestored.current) return
    scrollRestored.current = true
    const value = location.state as { searchScroll?: unknown; focusResult?: unknown; focusResults?: unknown; scrollResults?: unknown } | null
    if (typeof value?.searchScroll === 'number' && Number.isFinite(value.searchScroll) && value.searchScroll >= 0) {
      window.scrollTo?.({ top: value.searchScroll })
      if (typeof value.focusResult === 'string' && /^(file|folder):[1-9]\d*$/.test(value.focusResult)) {
        document.querySelector<HTMLButtonElement>(`[data-search-key="${value.focusResult}"] .search-result-name`)?.focus({ preventScroll: true })
      }
    } else if (value?.focusResults === true) {
      resultHeading.current?.focus({ preventScroll: true })
      if (value.scrollResults === true) resultHeading.current?.scrollIntoView?.({ block: 'start' })
    }
  }, [status, location.state, inline])

  useEffect(() => {
    if (
      !inline ||
      !active ||
      awaitingQuery ||
      status !== 'ready' ||
      inlineRestored.current
    ) return

    const surface = spotlightSurface.current
    if (!surface) return

    const currentPage = spotlight.snapshot(searchLocationKey(inlineLocation))

    // Do not consume the saved position on a stale render.
    // Wait for the actual result of the active acquisition.
    if (
      currentPage.status !== 'ready' ||
      currentPage.data !== data
    ) return

    const saved = spotlight.getSpotlightPosition()

    inlineRestored.current = true

    const result = saved.focusResult &&
      /^(file|folder):[1-9][0-9]*$/.test(saved.focusResult)
      ? surface.querySelector<HTMLButtonElement>(
        `[data-search-key="${saved.focusResult}"] .search-result-name:not(:disabled)`,
      )
      : null

    if (saved.focusResult && !result) {
      // The previous result no longer exists on this page.
      // Keep the query and page, but restore a safe position.
      spotlight.saveSpotlightPosition(inlineLocation, {
        scrollTop: 0,
        focusResult: null,
      })

      surface.scrollTop = 0
      input.current?.focus({ preventScroll: true })
      return
    }

    surface.scrollTop = saved.scrollTop
    result?.focus({ preventScroll: true })
  }, [inline, active, awaitingQuery, status, data, inlineLocation, spotlight])

  const pathResult = path?.result
  useEffect(() => {
    if (!pathResult) return
    const controller = new AbortController()
    setPath({ result: pathResult, status: 'loading', crumbs: [] })
    resolveSearchPath(pathResult.item.parentId, pathCache.current, controller.signal).then(crumbs => {
      if (!controller.signal.aborted) setPath({ result: pathResult, status: 'ready', crumbs })
    }).catch(cause => {
      if (!controller.signal.aborted) setPath({ result: pathResult, status: 'error', crumbs: [], error: cause instanceof ApiError ? cause : new ApiError('Path unavailable', 'unknown'), retryAt: cause instanceof ApiError && cause.status === 429 ? searchRetryAfter(cause.retryAfter) : undefined })
    })
    return () => controller.abort()
  }, [pathResult, pathRevision])

  function validateDraft(candidate: SearchFilters): boolean {
    if ((!normalizedDraft && !!draft.trim()) || (!normalizedDraft && !hasSearchFilters(candidate))) {
      setValidation(draft.trim().length < 2 ? 'Введите не меньше двух символов.' : 'Название должно содержать не больше 100 символов без управляющих знаков.')
      input.current?.focus()
      return false
    }
    setValidation(null)
    return true
  }

  function commitLocation(next: SearchLocation) {
    if (inline) setInlineLocation(next)
    else {
      const url = searchParams(next).toString()
      navigate(`/files/search${url ? '?' + url : ''}`, { state: { returnTo, focusResults: true } })
    }
  }

  function applyFilters(candidate: SearchFilters): boolean {
    if (draft.trim() && !validateDraft(candidate)) return false
    setValidation(null)
    const next = { query: normalizedDraft, offset: 0, filters: candidate }
    if (searchLocationKey(next) !== searchLocationKey(parsed) || parsed.error) commitLocation(next)
    return true
  }

  function closeFilters() {
    setFilterOpen(false)
    filterButton.current?.focus({ preventScroll: true })
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!validateDraft(filters)) return
    if (remaining || busy) return
    const next = { query: normalizedDraft, offset: 0, filters }
    if (searchLocationKey(next) === searchLocationKey(parsed) && !parsed.error) { retry(); return }
    commitLocation(next)
  }

  function retrySearch() {
    if (error?.status === 400) {
      input.current?.focus()
      return
    }

    if (Date.now() < cooldownUntil || busy) return

    if (inline) {
      if (!validateDraft(filters)) return
      if (normalizedDraft !== committed) {
        setInlineLocation({ query: normalizedDraft, offset: 0, filters })
        return
      }
    }

    retry()
  }

  function navigateFromResult(result: Result, destination: string, extra: Record<string, unknown> = {}) {
    if (inline) {
      spotlight.saveSpotlightPosition(inlineLocation, {
        scrollTop: spotlightSurface.current?.scrollTop ?? 0,
        focusResult: `${result.kind}:${result.item.id}`,
      })

      navigate(destination, { state: extra })
      return
    }
    const current = `${location.pathname}${location.search}`
    navigate(current, { replace: true, state: { returnTo, searchScroll: window.scrollY, focusResult: `${result.kind}:${result.item.id}` } })
    navigate(destination, { state: { ...extra, searchReturn: current } })
  }
  function openResult(result: Result) {
    if (result.kind === 'folder') navigateFromResult(result, `/files/folders/${result.item.id}`)
    else if (canPreviewOwnedFile(result.item)) setPreview(result.item)
    else showInFolder(result)
  }
  function showInFolder(result: Result, crumbs?: SearchCrumb[]) {
    navigateFromResult(result, result.item.parentId === null ? PERSONAL_PATH : `/files/folders/${result.item.parentId}`, {
      target: { kind: result.kind, id: result.item.id }, ...(crumbs ? { crumbs } : {}),
    })
  }
  function changePage(offset: number) {
    if (!active || busy || remaining || awaitingQuery) return
    if (inline) {
      setInlineLocation({ query: committed, offset, filters })
      resultHeading.current?.focus({ preventScroll: true })
      return
    }
    navigate(`/files/search?${searchParams({ query: committed, offset, filters })}`, { state: { returnTo, focusResults: true, scrollResults: true } })
    resultHeading.current?.focus({ preventScroll: true })
  }
  async function download(file: SearchFile) {
    if (downloadBusy.current) return
    downloadBusy.current = true; setDownloadId(file.id); setActionNotice(null)
    try {
      await downloadOriginalFile(file)
      if (alive.current) setActionNotice('Скачивание передано браузеру. Состояние смотрите в его загрузках.')
    } catch (cause) {
      if (alive.current) setActionNotice(cause instanceof ApiError && cause.status === 404 ? 'Этот файл больше недоступен. Обновите результаты.' : 'Не удалось подготовить скачивание. Повторите попытку.')
    } finally { downloadBusy.current = false; if (alive.current) setDownloadId(null) }
  }

  function closePath() {
    if (path) document.querySelector<HTMLButtonElement>(`[data-search-key="${path.result.kind}:${path.result.item.id}"] .search-result-path`)?.focus()
    setPath(null)
  }

  function locationPanel() {
    return path && !busy ? <div className="search-location-panel" id="search-result-location" aria-label={`Расположение: ${path.result.item.name}`} role="region"><div className="search-location-header"><h3>Расположение</h3><button className="icon-button" aria-label="Закрыть расположение" type="button" onClick={closePath}><Icon name="close" /></button></div><p className="search-location-name">{path.result.item.name}</p>{path.status === 'loading' ? <p role="status">Загружаем путь…</p> : path.status === 'error' ? <><p role="alert">{path.error?.status === 429 ? 'Загрузка пути ограничена. Повторите позже.' : 'Расположение изменилось или недоступно. Обновите результаты.'}</p><button className="button button--ghost" type="button" disabled={(path.retryAt ?? 0) > now} onClick={() => setPathRevision(value => value + 1)}>Повторить загрузку пути</button></> : <><nav aria-label="Путь к найденному объекту"><ol className="search-path"><li><Link to={PERSONAL_PATH}>Мои файлы</Link></li>{path.crumbs.map(crumb => <li key={crumb.id}><span aria-hidden="true">/</span><Link to={`/files/folders/${crumb.id}`}>{crumb.name}</Link></li>)}<li><span aria-hidden="true">/</span><span>{path.result.item.name}</span></li></ol></nav><button className="button button--ghost" type="button" onClick={() => showInFolder(path.result, path.crumbs)}>Показать в папке<Icon name="chevron" /></button></>}</div> : null
  }

  function rows(results: Result[], label: string) {
    if (!results.length) return null
    return <section className="search-result-group" aria-label={label}><h3>{label}</h3><ul className="search-result-list">{results.map(result => <li key={`${result.kind}:${result.item.id}`} data-search-key={`${result.kind}:${result.item.id}`} className="search-result-row">
      {result.kind === 'file' &&
        supportsThumbnail(result.item.mimeType) ? (
          <FileThumbnail
            key={`${result.item.id}:${result.item.updatedAt}`}
            fileId={result.item.id}
            name={result.item.name}
            mimeType={result.item.mimeType}
          />
        ) : (
          <FileFormatIcon name={result.item.name} isFolder={result.kind === 'folder'} mimeType={result.kind === 'file' ? result.item.mimeType : undefined} />
        )}
      <div className="search-result-copy"><button className="search-result-name" aria-label={result.item.name} disabled={resultsDisabled} onClick={() => openResult(result)} type="button"><HighlightedName name={result.item.name} query={committed ?? ''} /></button><div className="search-result-meta">{result.kind === 'folder' ? 'Папка' : `${fileType(result.item.mimeType)} · ${formatBytes(result.item.size)}`}<span aria-hidden="true"> · </span><time dateTime={result.item.updatedAt}>{formatDate(result.item.updatedAt)}</time></div></div>
      <button className="button button--ghost search-result-path" disabled={resultsDisabled} onClick={() => setPath(current => current?.result.kind === result.kind && current.result.item.id === result.item.id ? null : { result, status: 'loading', crumbs: [] })} aria-expanded={path?.result.kind === result.kind && path.result.item.id === result.item.id} aria-controls="search-result-location" aria-label={`Путь: ${result.item.name}`} type="button"><Icon name="folder" /><span>{result.item.parentId === null ? 'Мои файлы' : 'Расположение'}</span></button>
      <ActionMenu objectName={inline ? undefined : result.item.name} label={`Действия: ${result.item.name}`} disabled={resultsDisabled} items={[
        ...(result.kind === 'folder' || canPreviewOwnedFile(result.item) ? [{ label: result.kind === 'folder' ? 'Открыть папку' : 'Предпросмотр', icon: result.kind === 'folder' ? 'folder' as const : 'file' as const, onSelect: () => openResult(result) }] : []),
        { label: 'Показать в папке', icon: 'move', onSelect: () => showInFolder(result) },
        ...(result.kind === 'file' ? [{ label: downloadId === result.item.id ? 'Подготавливаем…' : 'Скачать', icon: 'download' as const, disabled: downloadId !== null, onSelect: () => void download(result.item) }] : []),
        { label: 'Поделиться', icon: 'link', onSelect: () => setShare({
          fileId: result.kind === 'folder'
            ? result.item.shareFileId
            : result.item.id,
          name: result.item.name,
          isFolder: result.kind === 'folder',
          ...(result.kind === 'file' ? {
            mimeType: result.item.mimeType,
            updatedAt: result.item.updatedAt,
          } : { folderId: result.item.id }),
        }) },
      ]} />
      {path?.result.kind === result.kind && path.result.item.id === result.item.id ? locationPanel() : null}
    </li>)}</ul></section>
  }

  return <section
    ref={inline ? spotlightSurface : undefined}
    onScroll={inline ? event => {
      if (
        !inlineRestored.current ||
        status !== 'ready' ||
        awaitingQuery
      ) return

      spotlight.saveSpotlightPosition(inlineLocation, {
        scrollTop: event.currentTarget.scrollTop,
      })
    } : undefined}
    onFocusCapture={inline ? event => {
      if (
        !inlineRestored.current ||
        status !== 'ready' ||
        awaitingQuery ||
        !(event.target instanceof HTMLElement) ||
        !event.target.matches('.search-result-name')
      ) return

      const key = event.target.closest(
        '[data-search-key]',
      )?.getAttribute('data-search-key')

      if (key) {
        spotlight.saveSpotlightPosition(inlineLocation, {
          focusResult: key,
        })
      }
    } : undefined}
    className={`global-search-page${inline ? ' spotlight-search' : ''}`}
    aria-labelledby="global-search-title"
    data-spotlight-idle={inline && !active && !awaitingQuery ? 'true' : undefined}
    onKeyDown={event => {
      if (event.key === 'Escape' && filterOpen && !event.defaultPrevented && !document.querySelector('[aria-modal="true"]')) {
        event.preventDefault()
        closeFilters()
        return
      }
      if (!inline || event.defaultPrevented ||
          document.querySelector('[aria-modal="true"]')) return

      if (event.key !== 'ArrowDown' &&
          event.key !== 'ArrowUp') return

      const target = event.target
      if (!(target instanceof HTMLElement)) return

      const buttons = Array.from(
        event.currentTarget.querySelectorAll<HTMLButtonElement>(
          '.search-result-name:not(:disabled)'
        )
      )

      if (!buttons.length) return

      if (target === input.current && event.key === 'ArrowDown') {
        event.preventDefault()
        buttons[0]?.focus()
        return
      }

      const index = buttons.indexOf(target as HTMLButtonElement)
      if (index < 0) return

      event.preventDefault()
      const next = index + (event.key === 'ArrowDown' ? 1 : -1)

      if (next < 0) input.current?.focus()
      else buttons[Math.min(next, buttons.length - 1)]?.focus()
    }}
  >
    <div className="spotlight-content" ref={spotlightContent}>
    {inline ? <div className="spotlight-topline">
      <h1 id="global-search-title">Поиск во всём облаке</h1>
      <button
        className="icon-button"
        aria-label="Закрыть поиск"
        onClick={onClose}
        type="button"
      ><Icon name="close" /></button>
    </div> : <>
    <Link className="search-back text-link" to={returnTo}><Icon name="arrow-left" />{returnTo === PERSONAL_PATH ? 'К моим файлам' : returnTo === HUB_PATH ? 'К хранилищу' : 'К исходной папке'}</Link>
    <header className="search-page-heading"><div><span className="search-eyebrow">Ваше облако</span><h1 id="global-search-title" ref={heading} tabIndex={-1}>Поиск</h1><p>Во всех моих файлах и папках</p></div><span className="search-scope"><Icon name="lock" />Только ваше пространство</span></header>
    </>}
    <form className="search-form" role="search" aria-label="Глобальный поиск" onSubmit={submit}>
      <label htmlFor="global-search-query">Название файла или папки</label>
      <div className="search-input-row"><div className="search-input-wrap"><Icon name="search" /><input autoComplete="off" spellCheck={inline ? false : undefined} enterKeyHint={inline ? "search" : undefined} className="search-input" id="global-search-query" ref={input} type="search" maxLength={100} placeholder="Что нужно найти?" value={draft} onChange={event => {
        const value = event.target.value
        draftOnClose.current = value
        setDraft(value)
        setValidation(null)
      }} onKeyDown={event => { if (!inline && event.key === 'Escape') { setDraft(''); setValidation(null) } }} aria-invalid={Boolean(validation || parsed.error) || undefined} aria-describedby="global-search-help" /></div><button ref={filterButton} type="button" className="button button--ghost search-filter-toggle" aria-label="Фильтры" aria-expanded={filterOpen} aria-controls={filterOpen ? 'search-filter-panel' : undefined} onClick={() => setFilterOpen(value => !value)}><SlidersHorizontal aria-hidden="true" size={18} /><span className="search-filter-label">Фильтры</span>{filterCount(filters) ? <span className="search-filter-count" aria-label={`Активные фильтры: ${filterCount(filters)}`}>{filterCount(filters)}</span> : null}</button>{!inline ? <button className="button button--primary search-submit" disabled={busy || remaining > 0} type="submit">{busy ? 'Ищем…' : 'Найти'}<Icon name="chevron" /></button> : null}</div>
      {filterOpen ? <SearchFilterPanel key={filterStateKey} applied={filters} disabled={remaining > 0} onApply={applyFilters} onClose={closeFilters} /> : null}
      {hasSearchFilters(filters) ? <div className="search-filter-summary" aria-label="Применённые фильтры">{filterSummary(filters).map((label, index) => <span className="search-filter-chip" key={index}>{label}</span>)}<button type="button" className="button button--ghost search-filter-clear" onClick={() => applyFilters({})}>Сбросить фильтры</button></div> : null}
      <p className={validation || parsed.error
      ? 'search-help is-error'
      : inline ? 'search-help sr-only' : 'search-help'} id="global-search-help" role={validation || parsed.error ? 'alert' : undefined}>{validation || parsed.error || (inline ? 'От 2 символов или выберите фильтры · Enter для поиска' : 'От 2 до 100 символов или фильтры без названия. Нажмите Enter, чтобы начать поиск.')}</p>
    </form>
    {actionNotice ? <p className="search-notice" role="status">{actionNotice}</p> : null}
    {error && (!awaitingQuery || error.status === 429) ? <div className="search-error" role="alert"><Icon name="search" /><div><h2>{searchErrorTitle(error)}</h2><p>{error.status === 429 ? <><span>Запрос сохранён. </span><span aria-hidden="true">{remaining > 0 ? `Повторить через ${remaining} с.` : 'Можно повторить поиск.'}</span><span className="sr-only">{remaining > 0 ? 'Дождитесь окончания ограничения.' : 'Можно повторить поиск.'}</span></> : searchErrorDetail(error)}</p><button className="button button--ghost" type="button" onClick={retrySearch} disabled={remaining > 0}>{error.status === 400 ? 'Изменить запрос' : 'Повторить'}</button></div></div> : null}
    <div className="search-results" aria-busy={busy} style={busy && data && !inline ? { minHeight: Math.max(300, count * 82) } : undefined}>
      <div className="search-results-heading"><h2 ref={resultHeading} tabIndex={-1}>{committed ? <>Результаты для «{committed}»</> : active ? 'Результаты по фильтрам' : 'Найдите нужное в своём облаке'}</h2>{data && count > 0 && !awaitingQuery ? <span className="mono">{parsed.offset + 1}–{parsed.offset + count}</span> : null}</div>
      <p className="sr-only" role="status">{busy ? 'Поиск выполняется' : status === 'ready' ? count ? `На странице результатов: ${count}` : 'Совпадений не найдено' : ''}</p>
      {busy ? <div className="search-skeleton" aria-hidden="true">{[0, 1, 2, 3].map(n => <div className="skeleton-row" key={n}><span className="skeleton-icon" /><span className="skeleton-line" /><span className="skeleton-line skeleton-short" /></div>)}</div> : null}
      {awaitingQuery && !busy ? (
        <p className="search-help" role="status">
          {normalizedDraft
            ? 'Уточняем запрос…'
            : 'Введите от 2 до 100 символов.'}
        </p>
      ) : null}
      {!busy && !awaitingQuery && !active && !parsed.error ? <div className="search-empty"><Icon name="search" />{inline ? <p>Введите название или выберите фильтры</p> : <><h3>Файл рядом. Нужно вспомнить название.</h3><p>Ищите среди файлов и папок на любой глубине.<br />Результаты появятся после отправки запроса.</p></>}</div> : null}
      {!busy && !awaitingQuery && status === 'ready' && !count ? <div className="search-empty"><Icon name="search" /><h3>Ничего не найдено</h3><p>Попробуйте часть названия, другое написание или измените фильтры.<br />Поиск учитывает метаданные, а не содержимое файла.</p></div> : null}
      {data && !busy && !awaitingQuery ? <>{status === 'error' ? <p className="search-help">Показаны предыдущие результаты. Обновите поиск перед открытием объекта.</p> : null}{rows(data.folders.map(item => ({ kind: 'folder', item })), 'Папки')}{rows(data.files.map(item => ({ kind: 'file', item })), 'Файлы')}</> : null}
    </div>

    {data && !busy && !awaitingQuery && count && (!inline || parsed.offset > 0 || data.hasMore) ? <footer className="search-pagination"><span className="search-pagination-note">Папки идут первыми · по названию</span><nav aria-label="Страницы поиска"><button className="button button--ghost" disabled={parsed.offset === 0 || remaining > 0} onClick={() => changePage(Math.max(0, parsed.offset - SEARCH_PAGE_SIZE))} type="button"><Icon name="arrow-left" />Назад</button><button className="button button--ghost" disabled={!data.hasMore || parsed.offset + SEARCH_PAGE_SIZE > 10000 || remaining > 0} onClick={() => changePage(parsed.offset + SEARCH_PAGE_SIZE)} type="button">Дальше<Icon name="chevron" /></button></nav>{data.hasMore && parsed.offset + SEARCH_PAGE_SIZE > 10000 ? <p>{hasSearchFilters(filters) ? 'Слишком много совпадений. Уточните фильтры или название.' : 'Слишком много совпадений. Уточните название.'}</p> : null}</footer> : null}
    </div>
    {preview ? <PreviewModal
      file={preview}
      latestFiles={data?.files}
      onClose={() => setPreview(null)}
    /> : null}
    {share ? <ShareDialog target={share} onClose={() => setShare(null)} /> : null}
  </section>
}

function HighlightedName({ name, query }: { name: string; query: string }) {
  const index = name.toLocaleLowerCase().indexOf(query.toLocaleLowerCase())
  return index < 0 || !query ? name : <>{name.slice(0, index)}<mark>{name.slice(index, index + query.length)}</mark>{name.slice(index + query.length)}</>
}
function fileType(mimeType: string | null) { return mimeType?.startsWith('image/') ? 'Изображение' : mimeType?.startsWith('text/') ? 'Текст' : mimeType === 'application/pdf' ? 'PDF' : 'Файл' }
function formatDate(date: string) { const value = new Date(date); return Number.isNaN(value.getTime()) ? 'Дата неизвестна' : value.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' }) }
function searchErrorTitle(error: ApiError) { return error.status === 429 ? 'Поиск временно ограничен' : error.status === 400 ? 'Проверьте поисковый запрос' : error.status === 401 ? 'Сеанс завершён' : error.kind === 'network' ? 'Нет связи с сервером' : 'Поиск сейчас недоступен' }
function searchErrorDetail(error: ApiError) { return error.status === 400 ? 'Измените название или параметры страницы и повторите поиск.' : error.status === 401 ? 'Войдите в аккаунт снова.' : error.kind === 'network' ? 'Проверьте подключение. Запрос сохранён, его можно повторить.' : 'Сервер не смог выполнить поиск. Повторите немного позже.' }
