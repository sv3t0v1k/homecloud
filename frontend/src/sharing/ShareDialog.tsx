import { getFolderContents } from '../files/api'
import { supportsThumbnail } from '../files/previewPng'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'

import { tokenStorage } from '../auth/tokenStorage'
import { PrivateAccessPanel } from '../private-sharing/PrivateAccessPanel'
import '../private-sharing/private-sharing.css'
import { ApiError } from '../api/errors'
import { Icon } from '../ui/Icon'
import { LiquidCloseButton } from '../ui/LiquidCloseButton'
import { QrCodeImage } from '../ui/QrCodeImage'
import { FileThumbnail } from '../files/FileThumbnail'
import { FileFormatIcon } from '../files/FileFormatIcon'
import { useDialogFocus } from '../accessibility/useDialogFocus'
import { createShare, listShares, publicShareUrl, revokeShare, type OwnerShare, type ShareTarget } from './api'
import { prepareShareCover, SHARE_COVER_ACCEPT, ShareCoverImageError } from './shareCoverImage'

export type ShareDialogTarget = ShareTarget & {
  mimeType?: string | null
  updatedAt?: string
}

const SHOWCASE_INTRO_MAX = 280

type CoverDraft = { kind: 'idle' | 'encoding' } | { kind: 'ready'; image: string } | { kind: 'failed'; message: string }

export function ShareDialog(props: { target: ShareDialogTarget; onClose(): void }) {
  const initial = useRef(tokenStorage.getOwnerGeneration()).current
  const generation = useSyncExternalStore(tokenStorage.onOwnerChange,tokenStorage.getOwnerGeneration)
  return generation===initial ? <ShareDialogContent key={props.target.fileId} {...props}/> : <p role="alert" className="sr-only">Сеанс завершён. Войдите снова.</p>
}

function ShareDialogContent({ target, onClose }: {
  target: ShareDialogTarget
  onClose(): void
}) {
  const [tab,setTab]=useState<'public'|'private'>('public')
  const [privateVisited,setPrivateVisited]=useState(false)
  function selectTab(mode:'public'|'private'){if(mode==='private')setPrivateVisited(true);setTab(mode)}
  const [shares, setShares] = useState<OwnerShare[]>([])
  const [createdId, setCreatedId] = useState<number | null>(null)
  const copyRef = useRef<HTMLButtonElement>(null)
  const [listStatus, setListStatus] = useState<'loading' | 'ready' | { error: string }>('loading')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [allowUpload, setAllowUpload] = useState(false)
  const [mode, setMode] = useState<'list' | 'showcase'>('list')
  const [showcaseIntro, setShowcaseIntro] = useState('')
  const [featuredId, setFeaturedId] = useState('')
  const [fileChoices, setFileChoices] = useState<{ id: number; name: string }[]>([])
  const [choicesStatus, setChoicesStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [password, setPassword] = useState('')
  const [expiresInDays, setExpiresInDays] = useState('7')
  const [maxDownloads, setMaxDownloads] = useState('')
  const [qrShareId, setQrShareId] = useState<number | null>(null)
  const [cover, setCover] = useState<CoverDraft>({ kind: 'idle' })
  const coverJob = useRef<AbortController | null>(null)
  const mutationLock = useRef(false)
  const listRequest = useRef<AbortController | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useDialogFocus(onClose, closeButtonRef)

  const refresh = useCallback(async () => {
    listRequest.current?.abort()
    const controller = new AbortController()
    listRequest.current = controller
    setListStatus('loading')
    try {
      const all = await listShares(controller.signal)
      if (controller.signal.aborted) return
      setShares(all.filter((share) => share.fileId === target.fileId))
      setListStatus('ready')
    } catch (cause) {
      if (controller.signal.aborted) return
      const detail = cause instanceof ApiError && cause.kind === 'authentication' ? ` ${shareErrorMessage(cause)}` : ''
      setListStatus({ error: `Не удалось загрузить список ссылок.${detail}` })
    }
  }, [target.fileId])

  useEffect(() => {
    void refresh()
    return () => {
      listRequest.current?.abort()
      listRequest.current = null
    }
  }, [refresh])

  useEffect(() => {
    if (busy) closeButtonRef.current?.focus()
  }, [busy, dialogRef])

  useEffect(() => { if (createdId !== null) copyRef.current?.focus() }, [createdId])

  useEffect(() => {
    setCover({ kind: 'idle' })
    setMode('list')
    setShowcaseIntro('')
    setFeaturedId('')
    return () => { coverJob.current?.abort(); coverJob.current = null }
  }, [target.fileId])

  const folderId = target.isFolder ? target.folderId : undefined
  useEffect(() => {
    if (mode !== 'showcase' || folderId === undefined) return
    const controller = new AbortController()
    setChoicesStatus('loading')
    getFolderContents(folderId, controller.signal).then(({ files }) => {
      if (controller.signal.aborted) return
      setFileChoices(files)
      setChoicesStatus('ready')
    }).catch(() => {
      if (!controller.signal.aborted) setChoicesStatus('failed')
    })
    return () => controller.abort()
  }, [mode, folderId])

  async function selectCover(file: File) {
    if (mutationLock.current) return
    coverJob.current?.abort()
    const controller = new AbortController()
    coverJob.current = controller
    setCover({ kind: 'encoding' })
    try {
      const image = await prepareShareCover(file, controller.signal)
      if (!controller.signal.aborted) setCover({ kind: 'ready', image })
    } catch (cause) {
      if (!controller.signal.aborted) setCover({
        kind: 'failed',
        message: cause instanceof ShareCoverImageError ? cause.message : 'Не удалось подготовить обложку. Попробуйте другое фото.',
      })
    } finally {
      if (coverJob.current === controller) coverJob.current = null
    }
  }

  function removeCover() {
    if (mutationLock.current) return
    coverJob.current?.abort()
    coverJob.current = null
    setCover({ kind: 'idle' })
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (mutationLock.current || coverJob.current || cover.kind === 'encoding' || cover.kind === 'failed') return
    const expiry = Number(expiresInDays)
    const limit = maxDownloads === '' ? undefined : Number(maxDownloads)
    if (!Number.isInteger(expiry) || expiry < 1 || expiry > 36500) {
      setError('Укажите целое число дней от 1 до 36500.')
      return
    }
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
      setError('Лимит скачиваний должен быть положительным целым числом.')
      return
    }
    mutationLock.current = true
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const created = await createShare({
        fileId: target.fileId,
        isFolder: target.isFolder,
        ...(target.isFolder ? { allowUpload } : {}),
        expiresInDays: expiry,
        ...(password ? { password } : {}),
        ...(limit === undefined ? {} : { maxDownloads: limit }),
        ...(cover.kind === 'ready' ? { coverImage: cover.image } : {}),
        ...(target.isFolder && mode === 'showcase' ? {
          showcase: true,
          ...(showcaseIntro.trim() ? { showcaseIntro: showcaseIntro.trim() } : {}),
          ...(featuredId && choicesStatus === 'ready' && fileChoices.some(({ id }) => String(id) === featuredId)
            ? { showcaseFeaturedFileId: Number(featuredId) } : {}),
        } : {}),
      })
      setShares((current) => [created, ...current.filter((share) => share.id !== created.id)])
      setCreatedId(created.id)
      setPassword('')
      setAllowUpload(false)
      setMode('list')
      setShowcaseIntro('')
      setFeaturedId('')
      setCover({ kind: 'idle' })
      setNotice('Ссылка создана.')
      if (listRequest.current) void refresh()
    } catch (cause) {
      setPassword('')
      setError(shareErrorMessage(cause))
    } finally {
      mutationLock.current = false
      setBusy(false)
    }
  }

  async function copy(share: OwnerShare) {
    setError(null)
    try {
      await navigator.clipboard.writeText(publicShareUrl(share.token))
      setNotice('Ссылка скопирована.')
    } catch {
      setError('Не удалось скопировать ссылку. Скопируйте её из поля вручную.')
    }
  }

  function open(share: OwnerShare) {
    window.open(publicShareUrl(share.token), '_blank', 'noopener,noreferrer')
  }

  async function revoke(share: OwnerShare) {
    if (mutationLock.current) return
    mutationLock.current = true
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await revokeShare(share.id)
      setShares((current) => current.map((item) => item.id === share.id ? { ...item, isActive: false } : item))
      if (share.id === createdId) setCreatedId(null)
      setNotice('Доступ по ссылке закрыт.')
      if (listRequest.current) void refresh()
    } catch (cause) {
      setError(shareErrorMessage(cause))
    } finally {
      mutationLock.current = false
      setBusy(false)
    }
  }

  const image = !target.isFolder &&
    target.mimeType?.startsWith('image/')

  const hasThumbnail = !target.isFolder &&
    supportsThumbnail(target.mimeType)

  const targetType = target.isFolder
    ? 'Папка'
    : image
      ? 'Изображение'
      : target.mimeType?.startsWith('text/')
        ? 'Текстовый документ'
        : target.mimeType === 'application/pdf'
          ? 'Документ PDF'
          : target.mimeType?.startsWith('video/')
            ? 'Видео'
            : target.mimeType?.startsWith('audio/')
              ? 'Аудио'
              : 'Файл'

  const created = shares.find((share) => share.id === createdId && share.isActive)
  const otherShares = shares.filter((share) => share !== created)

  function shareCard(share: OwnerShare, featured: boolean) {
    const url = publicShareUrl(share.token)
    return <li className="share-card" key={share.id}>
      <p className="share-status">{shareStatus(share)}</p><p className="muted">{share.allowUpload ? 'Загрузка разрешена' : 'Только просмотр и скачивание'}</p>
      <input aria-label={`Публичная ссылка: ${target.name}`} className="input mono" readOnly value={url} />
      <p className="muted mono">Скачиваний: {String(share.downloadCount)}{share.maxDownloads === null ? '' : ` из ${String(share.maxDownloads)}`}</p>
      <div className="share-actions"><button ref={featured ? copyRef : undefined} className={featured ? 'button button--primary' : 'button button--ghost'} onClick={() => void copy(share)} type="button">Копировать ссылку</button><button aria-expanded={qrShareId === share.id} className="button button--ghost" onClick={() => setQrShareId((current) => (current === share.id ? null : share.id))} type="button"><Icon name="qr" />QR-код</button><button className="button button--ghost" onClick={() => open(share)} type="button">Открыть</button><button className="button button--danger" disabled={busy || !share.isActive} onClick={() => void revoke(share)} type="button">Закрыть доступ</button></div>
      {qrShareId === share.id ? (
        <div className="share-qr">
          <QrCodeImage label={`QR-код со ссылкой: ${target.name}`} value={url} />
          <p className="muted">Наведите камеру телефона, чтобы открыть ссылку.</p>
        </div>
      ) : null}
    </li>
  }

  return (
    <div aria-labelledby="share-title share-target-name" aria-modal="true" className="dialog-overlay liquid-settings-overlay" ref={dialogRef} role="dialog" tabIndex={-1}>
      <div className="dialog-surface share-dialog liquid-settings-dialog">
        <header className="dialog-header">
          <h3 id="share-title">Поделиться</h3>
          <LiquidCloseButton
            aria-label="Закрыть общий доступ"
            onClick={onClose}
            ref={closeButtonRef}
          />
        </header>
        <div className="dialog-body">
          <div className="share-target-card">
            {hasThumbnail ? (
              <FileThumbnail
                key={`${target.fileId}:${target.updatedAt ?? ''}`}
                fileId={target.fileId}
                name={target.name}
                mimeType={target.mimeType}
              />
            ) : (
              <FileFormatIcon name={target.name} mimeType={target.mimeType} isFolder={target.isFolder} className={`share-target-icon${target.isFolder ? ' is-folder' : ''}`} />
            )}

            <div className="share-target-details">
              <strong
                id="share-target-name"
                className="share-target-name"
                title={target.name}
              >
                {target.name}
              </strong>
              <span className="share-target-type">
                {targetType}
              </span>
            </div>
          </div>

          <div className="private-share-tabs" role="tablist" aria-label="Тип доступа">
            {(['private','public'] as const).map(mode=><button key={mode} type="button" role="tab" id={`share-tab-${mode}`} aria-controls={`share-panel-${mode}`} aria-selected={tab===mode} tabIndex={tab===mode?0:-1} disabled={busy} onClick={()=>selectTab(mode)} onKeyDown={event=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(event.key)){event.preventDefault();const next=event.key==='Home'?'private':event.key==='End'?'public':mode==='public'?'private':'public';selectTab(next);document.getElementById(`share-tab-${next}`)?.focus()}}}>{mode==='private'?'Личный доступ':'Публичная ссылка'}</button>)}
          </div>
          {privateVisited&&<div role="tabpanel" hidden={tab!=='private'} id="share-panel-private" aria-labelledby="share-tab-private"><PrivateAccessPanel fileId={target.fileId}/></div>}
          <div className="private-share-public-panel" role="tabpanel" hidden={tab!=='public'} id="share-panel-public" aria-labelledby="share-tab-public">
          {created ? <section className="share-links" aria-label="Новая ссылка">
            <h4>Новая ссылка</h4>
            <ul className="share-list">{shareCard(created, true)}</ul>
          </section> : null}
          <p className="share-policy-description">
            Настройте срок действия ссылки и ограничения скачивания.
          </p>

          <form className="share-form" onSubmit={(event) => void submit(event)}>
            <label className="field">Срок действия, дней<input className="input mono" max={36500} min={1} onChange={(event) => setExpiresInDays(event.target.value)} required type="number" value={expiresInDays} /></label>
            <label className="field">Лимит скачиваний (необязательно)<input className="input mono" min={1} onChange={(event) => setMaxDownloads(event.target.value)} placeholder="Без ограничений" type="number" value={maxDownloads} /></label>
            <label className="field">Пароль (необязательно)<input autoComplete="new-password" className="input" maxLength={1024} onChange={(event) => setPassword(event.target.value)} type="password" value={password} /></label>
            {target.isFolder ? <label className="field"><span><input type="checkbox" checked={allowUpload} disabled={busy} onChange={(event) => setAllowUpload(event.target.checked)} /> Разрешить загрузку</span><small>Все обладатели ссылки смогут создавать папки и загружать файлы за счёт вашей квоты. Для изменения прав отзовите ссылку и создайте новую.</small></label> : null}
            {target.isFolder ? <label className="field">Оформление ссылки
              <select className="input" disabled={busy} value={mode} onChange={(event) => {
                setFeaturedId('')
                setMode(event.target.value === 'showcase' ? 'showcase' : 'list')
              }}>
                <option value="list">Список файлов</option>
                <option value="showcase">Витрина проекта</option>
              </select>
            </label> : null}
            {target.isFolder && mode === 'showcase' ? <>
              <label className="field">Вступление (необязательно)
                <textarea className="input" rows={3} disabled={busy} maxLength={SHOWCASE_INTRO_MAX}
                  value={showcaseIntro} onChange={(event) => setShowcaseIntro(event.target.value)} />
              </label>
              {folderId !== undefined ? <>
                <label className="field">Главный файл (необязательно)
                  <select className="input" disabled={busy || choicesStatus !== 'ready'}
                    value={featuredId} onChange={(event) => setFeaturedId(event.target.value)}>
                    <option value="">Не выбирать</option>
                    {fileChoices.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
                  </select>
                </label>
                {choicesStatus === 'loading' ? <p role="status">Загружаем файлы папки…</p> : null}
                {choicesStatus === 'failed' ? <p role="status">Не удалось загрузить список. Витрину можно создать без главного файла.</p> : null}
              </> : null}
            </> : null}
            <div className="field" style={{ gridColumn: '1 / -1' }}>
              <label className="field">Своя обложка (необязательно)
                <input type="file" className="input" accept={SHARE_COVER_ACCEPT} disabled={busy}
                  aria-invalid={cover.kind === 'failed' || undefined}
                  aria-describedby={cover.kind === 'failed' ? 'share-cover-hint share-cover-error' : 'share-cover-hint'}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0]
                    event.currentTarget.value = ''
                    if (file) void selectCover(file)
                  }} />
              </label>
              <small id="share-cover-hint">JPG, PNG или WebP до 20 МБ. Без фото используется системная обложка.</small>
              {cover.kind === 'encoding' ? <p role="status">Подготавливаем обложку…</p> : null}
              {cover.kind === 'ready' ? <img src={cover.image} alt="Предпросмотр обложки" style={{ display: 'block', maxWidth: '100%', maxHeight: 160, borderRadius: 'var(--radius-sm)' }} /> : null}
              {cover.kind === 'failed' ? <p className="alert alert--danger" id="share-cover-error" role="alert">{cover.message}</p> : null}
              {cover.kind !== 'idle' ? <button className="button button--ghost" disabled={busy} onClick={removeCover} type="button" style={{ justifySelf: 'start' }}>Убрать обложку</button> : null}
            </div>
            <button className={`button ${created ? 'button--ghost' : 'button--primary'} share-create`} disabled={busy || cover.kind === 'encoding' || cover.kind === 'failed'} type="submit">{busy ? 'Сохраняем…' : 'Создать ссылку'}</button>
          </form>
          {error ? <p className="alert alert--danger" role="alert">{error}</p> : null}
          {notice ? <p className="alert alert--success" role="status">{notice}</p> : null}
          <section aria-labelledby="current-shares" className="share-links">
            <div className="section-heading"><h4 id="current-shares">{created ? 'Другие ссылки' : 'Ссылки на этот объект'}</h4>{listStatus === 'ready' ? <span className="muted mono">{otherShares.length}</span> : null}</div>
            {listStatus === 'loading' ? <p className="loading-state" role="status">Загружаем ссылки…</p> : null}
            {typeof listStatus === 'object' ? (
              <div className="alert alert--danger">
                <p role="alert">{listStatus.error}</p>
                <button className="button button--ghost" onClick={() => void refresh()} type="button">Повторить загрузку ссылок</button>
              </div>
            ) : null}
            {listStatus === 'ready' && shares.length === 0 ? <p className="empty-state">Для этого объекта пока нет ссылок.</p> : null}
            <ul className="share-list">
              {otherShares.map((share) => shareCard(share, false))}
            </ul>
          </section>
          </div>
        </div>
      </div>
    </div>
  )
}

function shareStatus(share: OwnerShare): string {
  if (!share.isActive) return 'Доступ закрыт'
  if (share.expiresAt && new Date(share.expiresAt).getTime() <= Date.now()) return 'Срок действия истёк'
  if (share.maxDownloads !== null && Number(share.downloadCount) >= Number(share.maxDownloads)) return 'Лимит скачиваний исчерпан'
  return share.expiresAt ? `Действует до ${new Date(share.expiresAt).toLocaleDateString('ru-RU')}` : 'Без срока действия'
}

function shareErrorMessage(cause: unknown): string {
  if (!(cause instanceof ApiError)) return 'Не удалось обновить доступ. Попробуйте ещё раз.'
  const message = cause.message.toLowerCase()
  if (cause.code === 'SHARE_COVER_UNAVAILABLE' || cause.code === 'INVALID_SHARE_COVER' ||
      message === 'share cover could not be processed' || message === 'invalid share cover image') {
    return 'Не удалось обработать обложку. Попробуйте другое фото или создайте ссылку без обложки.'
  }
  if (cause.kind === 'authentication') return 'Сеанс завершён. Войдите снова.'
  if (cause.kind === 'authorization') return 'У вас нет разрешения открыть доступ к этому объекту.'
  if (cause.status === 404) return 'Объект или ссылка больше недоступны.'
  if (message === 'showcase file is unavailable') return 'Выбранный файл больше недоступен для этой витрины. Выберите другой или создайте ссылку без главного файла.'
  if (message.includes('maximum shareable size')) return 'Размер файла превышает лимит для общего доступа.'
  if (message.includes('type') && message.includes('sharing')) return 'Для этого типа файлов общий доступ недоступен.'
  if (cause.kind === 'validation') return 'Проверьте параметры доступа и попробуйте ещё раз.'
  if (cause.kind === 'network') return 'Сервер недоступен. Проверьте соединение и попробуйте ещё раз.'
  return 'Не удалось обновить доступ. Попробуйте ещё раз.'
}
