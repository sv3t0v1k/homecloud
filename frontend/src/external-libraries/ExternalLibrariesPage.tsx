import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { apiRequest } from '../api/client'
import { getAdminUsers, type AdminUser } from '../account/api'
import { useSession } from '../auth/SessionContext'
import { LibraryDirectory, LibraryMount, type Library } from './LibraryDirectory'
import { NasEnrollment } from './NasEnrollment'
import { NfsAppendRecoveryShelf } from './NfsAppendRecoveryShelf'
import './external-libraries.css'
import './library-admin.css'

const endpoint = '/external-libraries'
type AdminPanel = {
  sources: { key: string; available: boolean; registered: boolean; readOnly?: boolean; appendOnly?: boolean }[]
  libraries: { id: string; name: string; indexed: boolean; scanning: boolean; readOnly?: boolean; appendOnly?: boolean }[]
}
type Folder = {
  id: string; path: string[]; identity: string; replaced: boolean;
  readMode: 'closed' | 'all' | 'users' | null; readUsers: number[] | null;
  uploadUsers: number[] | null; publishUsers: number[] | null; appendTarget?: boolean
}

const listError = 'Не удалось получить список библиотек.'

function nfsMode({ readOnly, appendOnly }: { readOnly?: boolean; appendOnly?: boolean }) {
  if (!readOnly) return null
  return appendOnly === true ? 'NFS, добавление новых файлов по правам' : 'NFS, только чтение'
}

function useLibraryList() {
  const [libraries, setLibraries] = useState<Library[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void apiRequest<Library[]>({ url: endpoint, signal: controller.signal }).then(
      (value) => {
        if (controller.signal.aborted) return
        if (Array.isArray(value)) setLibraries(value)
        else setFailed(true)
      },
      () => { if (!controller.signal.aborted) setFailed(true) },
    )
    return () => controller.abort()
  }, [revision])
  return {
    libraries, failed,
    retry() { setLibraries(null); setFailed(false); setRevision(value => value + 1) },
  }
}

export function LibraryShelf() {
  const { user } = useSession()
  return user ? <LibraryShelfContent key={user.id} ownerId={String(user.id)} /> : null
}

function LibraryShelfContent({ownerId}:{ownerId:string}) {
  const { libraries, failed, retry } = useLibraryList()
  return <>
    <NfsAppendRecoveryShelf ownerId={ownerId}/>
    {failed ? <p className="inline-alert external-library-shelf-error">
      {listError} <button type="button" className="text-link" onClick={retry}>Повторить загрузку библиотек</button>
    </p> : null}
    {libraries?.length ? <section className="external-library-shelf" aria-labelledby="external-library-shelf-title">
      <h3 id="external-library-shelf-title">Внешние библиотеки</h3>
      <ul className="external-library-shelf__rows">
        {libraries.map(library => <LibraryMount key={library.id} library={library} />)}
      </ul>
    </section>:null}
  </>
}

export function ExternalLibrariesPage({ libraryId }: { libraryId: string }) {
  const { libraries, failed, retry } = useLibraryList()
  const library = libraries?.find(item => item.id === libraryId)
  if (library?.available) return <LibraryDirectory key={library.id} library={library} />
  return <section className="files-page library-directory">
    <nav className="breadcrumbs" aria-label="Путь к библиотеке"><Link className="text-link" to="/files">Мои файлы</Link></nav>
    <header className="files-page-header"><div className="page-heading"><h2>{library?.name ?? 'Внешняя библиотека'}</h2></div></header>
    {failed ? <p className="inline-alert" role="alert">{listError} <button className="text-link" type="button" onClick={retry}>Повторить</button></p> : null}
    {!libraries && !failed ? <p role="status">Загружаем библиотеку…</p> : null}
    {libraries && !library ? <p role="alert">Библиотека недоступна или у вас нет доступа.</p> : null}
    {library && !library.available ? <p role="status">Диск недоступен. <button className="text-link" type="button" onClick={retry}>Проверить снова</button></p> : null}
  </section>
}

export function AdminLibraries({ onMutationBusyChange, onUpdate }: { onMutationBusyChange(value: boolean): void; onUpdate?(): void }) {
  const sectionId = useId()
  const [panel, setPanel] = useState<AdminPanel | null>(null)
  const [key, setKey] = useState('')
  const [name, setName] = useState('')
  const [id, setId] = useState('')
  const [folders, setFolders] = useState<Folder[]>([])
  const [folderOffset, setFolderOffset] = useState(0)
  const [folderNext, setFolderNext] = useState<number | null>(null)
  const [folder, setFolder] = useState<Folder | null>(null)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [libraryBusy, setBusy] = useState(false)
  const [nasSending, setNasSending] = useState(false)
  const busy = libraryBusy || nasSending
  const canEnroll = !busy && Boolean(key && name.trim())
  const preferredSource = useRef<string | null>(null)
  const onNasSending = useCallback((value:boolean) => {
    setNasSending(value); onMutationBusyChange(value)
  }, [onMutationBusyChange])
  const onNasConnected = useCallback((sourceKey:string) => {
    preferredSource.current=sourceKey; setRevision(n => n + 1)
  }, [])
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void apiRequest<AdminPanel>({ url: endpoint + '/admin', signal: controller.signal }).then(
      (result) => {
        if (controller.signal.aborted) return
        setPanel(result)
        const candidate = preferredSource.current
        if (candidate && result.sources.some(s => s.key === candidate && s.available && !s.registered)) {
          setKey(previous => previous || candidate)
          preferredSource.current=null
        }
      },
      () => { if (!controller.signal.aborted) setError('Настройки библиотек недоступны.') },
    )
    return () => controller.abort()
  }, [revision])

  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
    void apiRequest<{ entries: Folder[]; nextOffset: number | null }>({
      url: `${endpoint}/admin/${id}/folders`, params: { offset: folderOffset }, signal: controller.signal,
    }).then((result) => {
      if (!controller.signal.aborted) { setFolders(result.entries); setFolderNext(result.nextOffset) }
    }, () => { if (!controller.signal.aborted) setError('Не удалось открыть список папок.') })
    return () => controller.abort()
  }, [id, folderOffset, revision])

  async function perform(task: () => Promise<unknown>, completed: string) {
    if (busy) return
    setBusy(true); onMutationBusyChange(true); setError(''); setStatus('')
    try { await task(); setStatus(completed); setRevision((n) => n + 1); onUpdate?.() }
    catch { setError('Действие не выполнено. Обновите список и проверьте состояние диска.') }
    finally { setBusy(false); onMutationBusyChange(false) }
  }
  function enroll(event: FormEvent) {
    event.preventDefault()
    if (!canEnroll) return
    void perform(async () => {
      await apiRequest({ method: 'POST', url: endpoint + '/admin', data: { name, sourceKey: key } })
      setName(''); setKey('')
    }, 'Библиотека подключена. Запустите индексацию.')
  }

  return <section className="external-libraries__admin library-admin" aria-labelledby={`${sectionId}-title`}>
    <h2 id={`${sectionId}-title`}>Настройки библиотек</h2>
    <NasEnrollment blocked={libraryBusy} onSending={onNasSending} onConnected={onNasConnected}/>
    {error ? <p role="alert" className="inline-alert">{error}</p> : null}
    {status ? <p role="status">{status}</p> : null}
    {!panel && !error ? <p className="muted" role="status">Загружаем настройки библиотек…</p> : null}
    {panel ? <section className="library-admin__surface" aria-labelledby={`${sectionId}-enroll`}>
      <h3 id={`${sectionId}-enroll`}>Подключение библиотеки</h3>
      {panel.sources.length === 0 ? <p className="muted">Нет дисков, подготовленных оператором сервера.</p> :
        <form className="external-libraries__form library-admin__enroll" onSubmit={enroll}>
          <label className="field">
            Источник
            <select className="input" value={key} onChange={(event) => setKey(event.currentTarget.value)}>
              <option value="">Выбрать источник</option>
              {panel.sources.map((source) => {
                const mode = nfsMode(source)
                return <option key={source.key} value={source.key} disabled={!source.available || source.registered}>{source.key}{mode ? ` · ${mode}` : ''}</option>
              })}
            </select>
          </label>
          <label className="field">
            Название
            <input className="input" value={name} onChange={(event) => setName(event.currentTarget.value)} maxLength={120} required />
          </label>
          <button className="button button--primary library-admin__connect" disabled={!canEnroll} type="submit">Подключить</button>
        </form>}
    </section> : null}
    {panel ? <section className="library-admin__connected" aria-labelledby={`${sectionId}-connected`}>
      <h3 id={`${sectionId}-connected`}>Подключённые библиотеки</h3>
      {panel.libraries.length === 0 ? <p className="muted">Пока нет подключённых библиотек.</p> : null}
      {panel.libraries.map((library) => {
        const cardId = `${sectionId}-${library.id}`
        const selected = id === library.id
        const indexHint = library.scanning ? 'Идёт индексация…' : !library.indexed ? 'Чтобы настроить права, сначала проиндексируйте библиотеку.' : null
        return <article key={library.id} className="external-libraries__admin-row library-admin__card" aria-labelledby={`${cardId}-name`}>
          <header className="library-admin__card-header">
            <h4 id={`${cardId}-name`}>{library.name}</h4>
            <span className="library-admin__mode">{nfsMode(library) ?? 'Доступ по правам'}</span>
          </header>
          <div className="library-admin__actions">
            <button className="button button--ghost" disabled={busy || library.scanning} type="button" onClick={() => void perform(
              () => apiRequest({ method: 'POST', url: `${endpoint}/admin/${library.id}/scan` }), 'Индекс обновлён.',
            )}>{library.indexed ? 'Обновить индекс' : 'Индексировать'}</button>
            <button className="button button--ghost" disabled={!library.indexed || busy} type="button"
              aria-expanded={selected} aria-controls={selected ? `${cardId}-policy` : undefined}
              aria-describedby={indexHint && !library.indexed ? `${cardId}-index` : undefined}
              onClick={() => { setId(library.id); setFolderOffset(0); setFolders([]); setFolder(null) }}>Права по папкам</button>
          </div>
          {indexHint ? <p id={`${cardId}-index`} className="library-admin__hint">{indexHint}</p> : null}
          {selected ? <div id={`${cardId}-policy`} className="library-admin__folder">
            <label className="field">
              Папка для настройки
              <select className="input" value={folder?.id ?? ''} disabled={busy} onChange={(event) => setFolder(folders.find((item) => item.id === event.currentTarget.value) ?? null)}>
                <option value="">Выбрать папку</option>
                {folders.map((item) => <option key={item.id} value={item.id}>{item.path.join(' / ') || 'Корень библиотеки'}{item.replaced ? ' (заменена)' : ''}</option>)}
              </select>
            </label>
            {folderOffset > 0 || folderNext !== null ? <div className="library-admin__actions">
              {folderOffset > 0 ? <button className="button button--ghost" type="button" onClick={() => { setFolder(null); setFolderOffset(Math.max(0, folderOffset - 100)) }}>Предыдущие папки</button> : null}
              {folderNext !== null ? <button className="button button--ghost" type="button" onClick={() => { setFolder(null); setFolderOffset(folderNext) }}>Следующие папки</button> : null}
            </div> : null}
            {folder ? <FolderPolicy key={folder.id + folder.identity} folder={folder} busy={busy} readOnly={library.readOnly === true} save={(data) => void perform(
              () => apiRequest({ method: 'PUT', url: `${endpoint}/admin/${library.id}/folders/${folder.id}/policy`, data }), 'Права сохранены.',
            )} /> : null}
          </div> : null}
        </article>
      })}
    </section> : null}
  </section>
}

function FolderPolicy({ folder, busy, readOnly, save }: {
  folder: Folder; busy: boolean; readOnly: boolean;
  save(data: { expectedIdentity: string; readMode: Folder['readMode']; readUsers: number[] | null; uploadUsers: number[] | null; publishUsers: number[] | null }): void
}) {
  const [users, setUsers] = useState<AdminUser[]>([])
  const [readMode, setReadMode] = useState<NonNullable<Folder['readMode']> | ''>(folder.readMode ?? '')
  const [readUsers, setReadUsers] = useState(folder.readUsers ?? [])
  const [uploadUsers, setUploadUsers] = useState(folder.uploadUsers)
  const [publishUsers, setPublishUsers] = useState(folder.publishUsers)
  const [confirmed, setConfirmed] = useState(false)
  const [loadError, setLoadError] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      const all: AdminUser[] = []
      for (let page = 1; page <= 20; page++) {
        const result = await getAdminUsers(page, 50, '', controller.signal)
        all.push(...result.items)
        if (all.length >= result.total || result.items.length === 0) break
      }
      if (!controller.signal.aborted) setUsers(all.filter((item) => item.isActive))
    }
    void load().catch(() => { if (!controller.signal.aborted) setLoadError(true) })
    return () => controller.abort()
  }, [])
  const selectUsers = (value: number[], change: (ids: number[]) => void, label: string) => <label className="field">{label}<select className="input" multiple size={5}
    value={value.map(String)} onChange={(event) => change(Array.from(event.currentTarget.selectedOptions, (option) => Number(option.value)))}>
    {users.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.email}</option>)}
    {value.filter((userId) => !users.some((item) => item.id === userId)).map((userId) => <option key={userId} value={userId}>Пользователь №{userId}</option>)}
  </select></label>
  return <form className="external-libraries__policy" onSubmit={(event) => {
    event.preventDefault()
    if (folder.replaced && !confirmed) return
    save({ expectedIdentity: folder.identity, readMode: readMode || null, readUsers: readMode === 'users' ? readUsers : null, uploadUsers: readOnly ? (folder.appendTarget === true ? uploadUsers : null) : uploadUsers, publishUsers: readOnly ? null : publishUsers })
  }}>
    {loadError ? <p role="alert">Список пользователей не удалось загрузить.</p> : null}
    {folder.replaced ? <label className="library-admin__confirmation"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.currentTarget.checked)} /> Применить настройки к новой папке</label> : null}
    <label className="field">Чтение<select className="input" value={readMode} onChange={(event) => setReadMode(event.currentTarget.value as typeof readMode)}>
      <option value="">Наследовать</option><option value="closed">Запретить</option><option value="all">Всем вошедшим</option><option value="users">Выбранным пользователям</option>
    </select></label>
    {readMode === 'users' ? selectUsers(readUsers, setReadUsers, 'Кто может читать') : null}
    {readOnly ? (folder.appendTarget === true ? <>
      <p className="muted">Разрешить добавление новых файлов только в эту папку. Замена файлов и гостевые ссылки отключены.</p>
      {selectUsers(uploadUsers ?? [], setUploadUsers, 'Кто может добавлять файлы')}
      {uploadUsers && uploadUsers.length > 0 ? <button type="button" className="button button--ghost" disabled={busy} onClick={() => setUploadUsers([])}>Отключить добавление</button> : null}
    </> : <p className="muted">NFS доступна только для чтения. Загрузка и гостевые ссылки отключены.</p>) : <>
    <label className="field">Загрузка<select className="input" value={uploadUsers === null ? 'inherit' : 'explicit'} onChange={(event) => setUploadUsers(event.currentTarget.value === 'inherit' ? null : [])}>
      <option value="inherit">Наследовать</option><option value="explicit">Свой список (пустой запрещает)</option>
    </select></label>
    {uploadUsers !== null ? selectUsers(uploadUsers, setUploadUsers, 'Кто может загружать') : null}
    <label className="field">Публикация<select className="input" value={publishUsers === null ? 'inherit' : 'explicit'} onChange={(event) => setPublishUsers(event.currentTarget.value === 'inherit' ? null : [])}>
      <option value="inherit">Наследовать</option><option value="explicit">Свой список (пустой запрещает)</option>
    </select></label>
    {publishUsers !== null ? selectUsers(publishUsers, setPublishUsers, 'Кто может публиковать') : null}
    </>}
    <button className="button button--primary" disabled={busy || loadError || (folder.replaced && !confirmed)} type="submit">Сохранить права</button>
  </form>
}
