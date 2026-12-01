import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'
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
    setShare(null); setVerifiedPassword(null); setPassword(''); setTrail([]); setOffset(0); setLoading(true); setError(null)
    getPublicShare(token, controller.signal).then((data) => {
      if (controller.signal.aborted) return
      setShare(data)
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
      setShare((current) => current ? { ...current, ...(result.resource ? { resource: result.resource } : {}) } : current)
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

  const rootName = share?.resource?.name ?? 'Общая папка'
  const folderPath = [rootName, ...trail.map((entry) => entry.name)].join(' / ')

  const protectedResource = share?.requiresPassword && verifiedPassword === null
  const expiration = share?.expiresAt ? new Date(share.expiresAt) : null
  const holiday = useHolidayTheme()
  const title = protectedResource ? 'Доступ защищён паролем' : share?.resource?.name || (share?.isFolder ? 'Общая папка' : !share && !loading ? 'Ссылка недоступна' : 'Файл по ссылке')
  return <main className="public-share-page">
    <HolidayDecorAuto />
    <div className="public-share-layout">
      <header className="public-share-brand"><span className="holiday-mark"><Icon name="cloud" width="28" height="28" />{holiday && holiday.id !== 'new-year' ? <HolidayLogoDecor theme={holiday} /> : null}</span><span>HomeCloud</span></header>
      <section className="public-share-card" aria-labelledby="share-title" aria-busy={loading}>
        {holiday?.id === 'new-year' ? <HolidayGarlandFrame sides={[8, 4, 8, 4]} /> : null}
        <div className="public-share-symbol"><Icon name={protectedResource ? 'lock' : share?.isFolder ? 'folder' : 'file'} width="32" height="32" /></div>
        <p className="public-share-kicker">{protectedResource ? 'Защищённая ссылка' : share?.isFolder ? 'Общая папка' : 'Общий доступ'}</p>
        <h1 ref={titleRef} tabIndex={-1} id="share-title" className="public-share-title" title={title}>{title}</h1>
        {share?.resource && !protectedResource && !share.isFolder ? <p className="public-share-metadata">{share.resource.size !== null ? formatBytes(share.resource.size) : 'Размер не указан'}{share.resource.mimeType ? <> · <span>{fileTypeLabel(share.resource.mimeType)}</span></> : null}</p> : null}
        {verifiedPassword !== null && expiration && Number.isFinite(expiration.getTime()) ? <p className="public-share-metadata">Доступ до <time dateTime={expiration.toISOString()}>{expiration.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}</time></p> : null}
        {loading ? <p className="muted" role="status">Загружаем…</p> : null}
        {error ? <p className="alert alert--danger" role="alert">{error}</p> : null}
        {redirectedError ? <p className="alert alert--danger" role="alert">{redirectedError}</p> : null}
        {!share && !loading ? <button className="button button--ghost" type="button" onClick={() => { clearRedirectError(); setRetry((value) => value + 1) }}>Повторить</button> : null}
        {protectedResource ? <form className="public-share-password" onSubmit={(event) => void verify(event)}>
          <p className="muted">Введите пароль, который передал владелец ссылки.</p>
          <label className="field">Пароль ссылки<input className="input" type="password" autoComplete="current-password" aria-invalid={verifyError ? true : undefined} aria-describedby={verifyError ? 'verify-error' : undefined} required maxLength={1024} disabled={busy} value={password} onChange={(event) => setPassword(event.target.value)} /></label>
          {verifyError ? <p id="verify-error" className="alert alert--danger" role="alert">{verifyError}</p> : null}
          <button className="button button--primary" type="submit" disabled={busy}>{verifying ? 'Проверяем…' : 'Открыть доступ'}</button>
        </form> : null}
        {share && verifiedPassword !== null ? <>
          {share.isFolder && trail.length > 0 ? <nav aria-label="Путь общей папки" aria-describedby="public-current-folder" className="public-share-navigation" tabIndex={-1} ref={pathRef}>
            <button className="button button--ghost" type="button" disabled={busy} onClick={() => changeFolder([])}>{rootName}</button>
            {trail.map((entry, index) => index === trail.length - 1
              ? <span className="public-current-folder" id="public-current-folder" aria-current="location" key={entry.id}>{entry.name}</span>
              : <button className="button button--ghost" key={entry.id} type="button" disabled={busy} onClick={() => changeFolder(trail.slice(0, index + 1))}>{entry.name}</button>)}
          </nav> : null}
          <div className="public-share-actions"><button className="button button--primary" type="button" disabled={busy} onClick={() => void download()}><Icon name="download" />{downloadTarget === 'root' ? 'Готовим скачивание…' : share.isFolder ? 'Скачать всю общую папку ZIP' : 'Скачать файл'}</button></div>
          {downloadFailure?.target === 'root' ? <p className="alert alert--danger" role="alert">{downloadFailure.message}</p> : null}
          <p className="public-share-limit">{'Файлы и архивы сохраняет браузер. Состояние смотрите в его загрузках.'}</p>
          {share.isFolder ? <PublicUploadPanel token={token} password={verifiedPassword} parentId={children?.parentId}
            targetName={folderPath} onCommit={refreshListing} /> : null}
          {share.isFolder ? <div className="public-share-folder">
            {listingBusy ? <p className="muted" role="status">Загружаем содержимое папки…</p> : null}
            {listingError ? <div className="alert alert--danger"><p role="alert">{listingError}</p><button className="button button--ghost" type="button" onClick={() => setListingRevision((value) => value + 1)}>Повторить загрузку</button></div> : null}
            {children?.items.length === 0 ? <p className="muted">Папка пуста.</p> : null}
            <ul className="public-share-items">{children?.items.map((item) => <li key={`${item.kind}-${item.id}`} className="public-share-item">
              <Icon name={item.kind === 'folder' ? 'folder' : 'file'} />
              <div className="public-share-item-copy"><span title={item.name}>{item.name}</span><small>{item.kind === 'folder' ? 'Папка' : item.size === null ? 'Размер не указан' : formatBytes(item.size)}</small></div>
              {item.kind === 'folder' ? <button className="button button--ghost" aria-label={`Открыть ${item.name}`} type="button" disabled={busy || listingBusy} onClick={() => changeFolder([...trail, { id: item.id, name: item.name }])}>Открыть</button>
                : <button className="button button--ghost" aria-label={`${downloadTarget === item.id ? 'Готовим скачивание' : 'Скачать'} ${item.name}`} type="button" disabled={busy} onClick={() => void download(item.id, item.name)}>{downloadTarget === item.id ? 'Готовим скачивание…' : 'Скачать'}</button>}
              {downloadFailure?.target === item.id ? <p className="alert alert--danger" role="alert">{downloadFailure.message}</p> : null}
            </li>)}</ul>
            {children ? <nav aria-label="Страницы общей папки" className="public-share-navigation">
              <button className="button button--ghost" type="button" disabled={busy || listingBusy || offset === 0} onClick={() => changePage(Math.max(0, offset - 50))}>Предыдущая страница</button>
              <button className="button button--ghost" type="button" disabled={busy || listingBusy || !children.hasMore} onClick={() => changePage(offset + 50)}>Следующая страница</button>
            </nav> : null}
          </div> : null}
        </> : null}
      </section>
      <footer className="public-share-footer">Безопасный доступ через HomeCloud</footer>
    </div>
  </main>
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
