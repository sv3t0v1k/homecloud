import { useEffect, useRef, useState, type ComponentProps, type FormEvent } from 'react'
import { Ellipsis, EyeOff, ShieldCheck } from 'lucide-react'
import { useParams, useSearchParams } from 'react-router-dom'
import { PublicShareCover } from './PublicShareCover'
import './PublicShareCover.css'
import { PublicUploadPanel } from './PublicUploadPanel'
import { Icon } from '../ui/Icon'
import { HolidayDecorAuto, HolidayGarlandFrame, HolidayLogoDecor } from '../holidays/HolidayDecor'
import { useHolidayTheme } from '../holidays/useHolidayTheme'
import { formatBytes } from '../ui/formatBytes'
import { fileTypeLabel } from '../files/directorySort'
import { ApiError } from '../api/errors'
import { downloadPublicShare, getPublicShare, getSharedChildren, verifyPublicShare, type PublicShare, type SharedChildren } from './publicShareApi'

export function PublicSharePage() {
  const { token = '' } = useParams()
  return <PublicShareContent key={token} token={token} />
}

function PublicShareContent({ token }: { token: string }) {
  const [searchParams, setSearchParams] = useSearchParams()
  const redirectedError = browserDownloadError(searchParams.get('downloadError'))
  const [share, setShare] = useState<PublicShare | null>(null)
  const [password, setPassword] = useState('')
  const [passwordVisible, setPasswordVisible] = useState(false)
  const [fileView, setFileView] = useState<'list' | 'grid'>('list')
  const [verifiedPassword, setVerifiedPassword] = useState<string | null>(null)
  const [children, setChildren] = useState<SharedChildren | null>(null)
  const [trail, setTrail] = useState<{ id: number; name: string }[]>([])
  const [offset, setOffset] = useState(0)
  const [loading, setLoading] = useState(true)
  const [verifying, setVerifying] = useState(false)
  const [downloadTarget, setDownloadTarget] = useState<'root' | number | null>(null)
  const [downloadFailure, setDownloadFailure] = useState<{ target: 'root' | number; message: string } | null>(null)
  const [verifyError, setVerifyError] = useState('')
  const [listingError, setListingError] = useState('')
  const [listingBusy, setListingBusy] = useState(false)
  const titleRef = useRef<HTMLHeadingElement>(null)
  const pathRef = useRef<HTMLElement>(null)
  const focusFolder = useRef(false)
  const focusAfterUnlock = useRef(false)
  const busy = verifying || downloadTarget !== null
  const lock = useRef(false)
  const requestEpoch = useRef(0)
  const mutationController = useRef<AbortController | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [listingRevision, setListingRevision] = useState(0)
  const [retry, setRetry] = useState(0)
  const refreshTimer = useRef<ReturnType<typeof setTimeout>>()
  function refreshListing() {
    clearTimeout(refreshTimer.current)
    refreshTimer.current = setTimeout(() => setListingRevision((value) => value + 1), 1500)
  }
  useEffect(() => () => clearTimeout(refreshTimer.current), [])
  const parentId = trail[trail.length - 1]?.id

  useEffect(() => {
    const controller = new AbortController()
    requestEpoch.current += 1
    mutationController.current?.abort(); lock.current = false; setVerifying(false); setDownloadTarget(null); setDownloadFailure(null); setVerifyError(''); setChildren(null)
    setShare(null); setVerifiedPassword(null); setPassword(''); setPasswordVisible(false); setTrail([]); setOffset(0); setLoading(true); setError(null)
    getPublicShare(token, controller.signal).then((data) => {
      if (controller.signal.aborted) return
      setShare(data.requiresPassword ? { ...data, resource: undefined, presentation: undefined } : data)
      if (!data.requiresPassword) setVerifiedPassword('')
    }).catch((cause: unknown) => { if (!controller.signal.aborted) setError(publicError(cause)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => { controller.abort(); mutationController.current?.abort(); requestEpoch.current += 1 }
  }, [token, retry])

  useEffect(() => {
    if (!share?.isFolder || verifiedPassword === null) return
    const controller = new AbortController()
    setListingBusy(true); setListingError(''); setChildren(null)
    getSharedChildren(token, verifiedPassword, parentId, offset, controller.signal)
      .then((data) => { if (!controller.signal.aborted) setChildren(data) })
      .catch((cause: unknown) => { if (!controller.signal.aborted) setListingError(publicError(cause)) })
      .finally(() => { if (!controller.signal.aborted) setListingBusy(false) })
    return () => controller.abort()
  }, [share, token, verifiedPassword, parentId, offset, listingRevision])

  useEffect(() => {
    if (verifiedPassword !== null && focusAfterUnlock.current) {
      focusAfterUnlock.current = false
      titleRef.current?.focus()
    }
  }, [verifiedPassword])

  useEffect(() => {
    if (focusFolder.current) {
      focusFolder.current = false
      const target = pathRef.current ?? titleRef.current
      target?.focus()
    }
  }, [parentId, offset])

  function changePage(next: number) {
    focusFolder.current = true
    setOffset(next)
  }

  function clearRedirectError() {
    if (!searchParams.has('downloadError')) return
    const next = new URLSearchParams(searchParams)
    next.delete('downloadError')
    setSearchParams(next, { replace: true })
  }

  async function verify(event: FormEvent) {
    event.preventDefault()
    if (lock.current) return
    clearRedirectError()
    lock.current = true; setVerifying(true); setVerifyError('')
    const epoch = requestEpoch.current
    const controller = new AbortController(); mutationController.current = controller
    try {
      const result = await verifyPublicShare(token, password, controller.signal)
      if (epoch !== requestEpoch.current) return
      if (!result.success) { setVerifyError('Неверный пароль. Попробуйте ещё раз.'); return }
      setShare((current) => current ? { ...current, resource: result.resource, presentation: result.presentation } : current)
      focusAfterUnlock.current = true
      setVerifiedPassword(password); setPassword('')
    } catch (cause) { if (epoch === requestEpoch.current) setVerifyError(publicError(cause)) }
    finally { if (epoch === requestEpoch.current) { lock.current = false; setVerifying(false); mutationController.current = null } }
  }
  async function download(fileId?: number, name?: string) {
    if (lock.current || verifiedPassword === null) return
    clearRedirectError()
    const target = fileId ?? 'root'
    lock.current = true; setDownloadTarget(target); setDownloadFailure(null)
    const epoch = requestEpoch.current
    const controller = new AbortController(); mutationController.current = controller
    try { await downloadPublicShare(token, verifiedPassword, fileId, name, controller.signal) }
    catch (cause) { if (epoch === requestEpoch.current) setDownloadFailure({ target, message: publicError(cause) }) }
    finally { if (epoch === requestEpoch.current) { lock.current = false; setDownloadTarget(null); mutationController.current = null } }
  }
  function changeFolder(next: typeof trail) {
    if (next.length === trail.length && next[next.length - 1]?.id === parentId && offset === 0) return
    setChildren(null)
    setListingBusy(true)
    setListingError('')
    setDownloadFailure(null)
    setTrail(next)
    setOffset(0)
    focusFolder.current = true
  }

  const authorized = share !== null && verifiedPassword !== null
  const protectedResource = share?.requiresPassword && !authorized
  const rootName = authorized ? share.resource?.name ?? 'Общая папка' : 'Общая папка'
  const folderPath = [rootName, ...trail.map((entry) => entry.name)].join(' / ')
  const holiday = useHolidayTheme()
  const title = protectedResource ? 'Доступ защищён паролем'
    : authorized ? share.resource?.name || (share.isFolder ? 'Общая папка' : 'Файл по ссылке')
    : loading ? 'Открываем ссылку…' : 'Ссылка недоступна'
  const busyRoot = downloadTarget === 'root'
  const showcase = authorized && share.isFolder ? share.presentation?.showcase : undefined
  const featuredFile = showcase?.featuredFile

  return <main className="public-share-screen">
    <HolidayDecorAuto />
    <div className="public-share-shell">
      <PublicShareCover
        title={title} titleRef={titleRef}
        kicker={protectedResource ? 'Защищённая ссылка' : showcase ? 'Витрина проекта' : authorized && share.isFolder ? 'Общая папка' : 'Общий доступ'}
        kind={protectedResource ? 'lock' : authorized ? (share.isFolder ? 'folder' : 'file') : 'link'}
        authorized={authorized} locked={protectedResource}
        presentation={authorized ? share.presentation : undefined}
        expiresAt={authorized ? share.expiresAt : undefined}
        brandDecoration={holiday && holiday.id !== 'new-year' ? <HolidayLogoDecor theme={holiday} /> : null}
      />
      <section className="public-share-cover-card" aria-labelledby="share-title" aria-busy={loading}>
        {holiday?.id === 'new-year' ? <HolidayGarlandFrame sides={[8, 4, 8, 4]} /> : null}
        {loading ? <p className="muted" role="status">Загружаем…</p> : null}
        {error ? <p className="alert alert--danger" role="alert">{error}</p> : null}
        {redirectedError ? <p className="alert alert--danger" role="alert">{redirectedError}</p> : null}
        {!share && !loading ? <button className="button button--ghost public-share-retry" type="button" onClick={() => { clearRedirectError(); setRetry((value) => value + 1) }}>
          <Icon name="refresh" />Повторить
        </button> : null}
        {protectedResource ? <form className="public-share-unlock" onSubmit={(event) => void verify(event)}>
          <div className="public-share-feature-icon"><Icon name="lock" width={33} height={33} /></div>
          <div className="public-share-panel-copy">
            <h2>Введите пароль</h2>
            <p className="muted">Используйте пароль, который передал владелец ссылки.</p>
          </div>
          <div>
            <label htmlFor="public-share-password" className="field">Пароль ссылки</label>
            <div className="public-share-password-field">
              <input id="public-share-password" type={passwordVisible ? 'text' : 'password'} autoComplete="current-password"
                aria-invalid={verifyError ? true : undefined} aria-describedby={verifyError ? 'verify-error' : undefined}
                required maxLength={1024} disabled={busy} value={password} onChange={(event) => setPassword(event.target.value)} />
              <button className="public-share-util" type="button" disabled={busy}
                aria-label={passwordVisible ? 'Скрыть пароль' : 'Показать пароль'} onClick={() => setPasswordVisible((value) => !value)}>
                {passwordVisible ? <EyeOff size={20} aria-hidden="true" /> : <Icon name="preview" />}
              </button>
            </div>
            {verifyError ? <p id="verify-error" className="alert alert--danger" role="alert">{verifyError}</p> : null}
          </div>
          <button className="button button--primary public-share-primary" type="submit" disabled={busy}>{verifying ? 'Проверяем…' : 'Открыть доступ'}</button>
        </form> : null}
        {share && verifiedPassword !== null ? <>
          {share.isFolder ? null : <div className="public-share-panel-copy">
            <div className="public-share-feature-icon"><Icon name={fileAppearance(share.resource?.name ?? '').icon} width={34} height={34} /></div>
            <h2>{share.resource?.mimeType ? fileTypeLabel(share.resource.mimeType) : 'Файл'}</h2>
            {share.resource ? <p className="muted public-share-size">{share.resource.size !== null ? formatBytes(share.resource.size) : 'Размер не указан'}</p> : null}
          </div>}
          {showcase ? <div className="public-share-showcase">
            {showcase.intro ? <p>{showcase.intro}</p> : null}
            {featuredFile ? <>
              <button className="button button--primary public-share-primary" type="button" disabled={busy}
                onClick={() => void download(featuredFile.id, featuredFile.name)}>
                <Icon name="download" />
                {downloadTarget === featuredFile.id ? 'Готовим скачивание…' : `Скачать главное: ${featuredFile.name}`}
              </button>
              {downloadFailure?.target === featuredFile.id ? <p className="alert alert--danger" role="alert">{downloadFailure.message}</p> : null}
            </> : null}
          </div> : null}
          <div className={share.isFolder ? 'public-share-download public-share-download-folder' : 'public-share-download'}>
            <button className={featuredFile ? "button button--ghost public-share-secondary" : "button button--primary public-share-primary"} type="button" disabled={busy}
              aria-label={share.isFolder && !busyRoot ? 'Скачать всю общую папку ZIP' : undefined}
              onClick={() => void download()}>
              <Icon name="download" />
              {busyRoot ? 'Готовим скачивание…' : share.isFolder ? <>Скачать всю папку <span className="public-share-zip" aria-hidden="true">ZIP</span></> : 'Скачать файл'}
            </button>
            {downloadFailure?.target === 'root' ? <p className="alert alert--danger" role="alert">{downloadFailure.message}</p> : null}
            <p className="public-share-browser-note">Файлы и архивы сохраняет браузер. Состояние смотрите в его загрузках.</p>
          </div>
          {share.isFolder ? <>
            <div className="public-share-contents" aria-busy={listingBusy}>
              <div className="public-share-folder-heading">
                <h2>{showcase ? 'Материалы проекта' : 'Содержимое'}</h2>
                <div className="public-share-view-options" role="group" aria-label="Вид папки">
                  <button type="button" className="public-share-util" aria-label="Список" title="Список" aria-pressed={fileView === 'list'} onClick={() => setFileView('list')}><Icon name="list" /></button>
                  <button type="button" className="public-share-util" aria-label="Плитка" title="Плитка" aria-pressed={fileView === 'grid'} onClick={() => setFileView('grid')}><Icon name="grid" /></button>
                </div>
              </div>
              {trail.length > 0 ? <nav aria-label="Путь общей папки" aria-describedby="public-current-folder" className="public-share-navigation public-share-breadcrumbs" tabIndex={-1} ref={pathRef}>
                <button className="button button--ghost" type="button" disabled={busy} onClick={() => changeFolder([])}>{rootName}</button>
                {trail.map((entry, index) => index === trail.length - 1
                  ? <span className="public-current-folder" id="public-current-folder" aria-current="location" key={entry.id}><Icon name="chevron" width={15} height={15} />{entry.name}</span>
                  : <button className="button button--ghost" key={entry.id} type="button" disabled={busy} onClick={() => changeFolder(trail.slice(0, index + 1))}>
                      <Icon name="chevron" width={15} height={15} />{entry.name}
                    </button>)}
              </nav> : null}
              {listingBusy ? <p className="muted" role="status">Загружаем содержимое папки…</p> : null}
              {listingError ? <div className="alert alert--danger"><p role="alert">{listingError}</p><button className="button button--ghost" type="button" onClick={() => setListingRevision((value) => value + 1)}>Повторить загрузку</button></div> : null}
              {children?.items.length === 0 ? <p className="muted public-share-empty">Папка пуста.</p> : null}
              {children?.items.length ? <ul className="public-share-file-list" data-layout={fileView}>{children.items.map((item) => {
                const folder = item.kind === 'folder'
                const appearance = folder ? { icon: 'folder' as const, type: 'folder' } : fileAppearance(item.name)
                const pending = downloadTarget === item.id
                return <li key={item.kind + '-' + item.id} className="public-share-file-row">
                  <span className="public-share-file-icon" data-type={appearance.type}><Icon name={appearance.icon} width={23} height={23} /></span>
                  <div className="public-share-file-copy"><span title={item.name}>{item.name}</span><small>{folder ? 'Папка' : item.size === null ? 'Размер не указан' : formatBytes(item.size)}</small></div>
                  {folder ? <button className="public-share-util public-share-file-action" aria-label={'Открыть ' + item.name} title={'Открыть ' + item.name} type="button" disabled={busy || listingBusy}
                    onClick={() => changeFolder([...trail, { id: item.id, name: item.name }])}><Icon name="chevron" /></button>
                    : <button className="public-share-util public-share-file-action" aria-label={(pending ? 'Готовим скачивание ' : 'Скачать ') + item.name} title={(pending ? 'Готовим скачивание ' : 'Скачать ') + item.name} type="button" disabled={busy}
                        onClick={() => void download(item.id, item.name)}>{pending ? <Ellipsis size={20} aria-hidden="true" /> : <Icon name="download" />}</button>}
                  {downloadFailure?.target === item.id && featuredFile?.id !== item.id ? <p className="alert alert--danger public-share-row-error" role="alert">{downloadFailure.message}</p> : null}
                </li>
              })}</ul> : null}
              {children && (offset > 0 || children.hasMore) ? <nav aria-label="Страницы общей папки" className="public-share-navigation public-share-pagination">
                <button className="button button--ghost" type="button" disabled={busy || listingBusy || offset === 0} onClick={() => changePage(Math.max(0, offset - 50))}>Предыдущая страница</button>
                <button className="button button--ghost" type="button" disabled={busy || listingBusy || !children.hasMore} onClick={() => changePage(offset + 50)}>Следующая страница</button>
              </nav> : null}
            </div>
            <div className="public-share-cover-upload">
              <PublicUploadPanel token={token} password={verifiedPassword} parentId={children?.parentId} targetName={folderPath} onCommit={refreshListing} />
            </div>
          </> : null}
        </> : null}
      </section>
    </div>
    <footer className="public-share-cover-footer"><ShieldCheck size={17} aria-hidden="true" strokeWidth={1.6} />Безопасный доступ через HomeCloud</footer>
  </main>
}

function fileAppearance(name: string): { icon: ComponentProps<typeof Icon>['name']; type: string } {
  if (/\.(jpe?g|png|gif|webp|tiff?|heic|avif)$/i.test(name)) return { icon: 'image', type: 'image' }
  if (/\.pdf$/i.test(name)) return { icon: 'text', type: 'pdf' }
  if (/\.(wav|mp3|m4a|aac|ogg|flac)$/i.test(name)) return { icon: 'file', type: 'audio' }
  if (/\.(txt|md|log|csv)$/i.test(name)) return { icon: 'text', type: 'text' }
  return { icon: 'file', type: 'file' }
}


function publicError(cause: unknown): string {
  if (cause instanceof ApiError) {
    if (cause.status === 404 || cause.status === 410) return 'Ссылка недоступна: доступ закрыт или срок действия истёк.'
    if (cause.status === 401 || cause.status === 403) return 'Пароль неверен или доступ по ссылке ограничен.'
    if (cause.status === 429) return 'Слишком много попыток. Попробуйте позже.'
    if (cause.status === 400) return 'Скачивание недоступно. Проверьте пароль и ограничения ссылки.'
  }
  return 'Не удалось выполнить действие. Проверьте соединение и попробуйте ещё раз.'
}

function browserDownloadError(code: string | null): string | null {
  switch (code) {
    case 'unavailable': return 'Ссылка недоступна: срок действия истёк, доступ закрыт или лимит скачиваний исчерпан.'
    case 'forbidden': return 'Пароль неверен или доступ по ссылке ограничен.'
    case 'invalid': return 'Скачивание недоступно. Проверьте пароль и ограничения ссылки.'
    case 'busy': return 'Слишком много попыток. Попробуйте позже.'
    case 'failed': return 'Не удалось начать скачивание. Попробуйте позже.'
    default: return null
  }
}
