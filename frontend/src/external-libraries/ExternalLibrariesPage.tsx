import { useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { apiRequest } from '../api/client'
import { getAdminUsers, type AdminUser } from '../account/api'
import { useSession } from '../auth/SessionContext'
import { nativeDownloadUrl } from '../files/download'
import { LibraryUpload } from './LibraryUpload'
import { LibraryLinks } from './LibraryLinks'
import { Icon } from '../ui/Icon'
import { formatBytes } from '../ui/formatBytes'
import './external-libraries.css'

const endpoint = '/external-libraries'
type Library = { id: string; name: string; available: boolean }
type Node = { id: string; name: string; kind: 'folder' | 'file'; bytes: string | null }
type Directory = { name: string; entries: Node[]; nextOffset: number | null; canUpload: boolean; canPublish: boolean }
type AdminPanel = {
  sources: { key: string; available: boolean; registered: boolean }[]
  libraries: { id: string; name: string; indexed: boolean; scanning: boolean }[]
}
type Folder = {
  id: string; path: string[]; identity: string; replaced: boolean;
  readMode: 'closed' | 'all' | 'users' | null; readUsers: number[] | null;
  uploadUsers: number[] | null; publishUsers: number[] | null
}

const listError = 'Не удалось получить список библиотек.'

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
  return user ? <LibraryShelfContent key={user.id} /> : null
}

function LibraryShelfContent() {
  const { libraries, failed, retry } = useLibraryList()
  if (failed) return <p className="inline-alert external-library-shelf-error">
    {listError} <button type="button" className="text-link" onClick={retry}>Повторить загрузку библиотек</button>
  </p>
  if (!libraries?.length) return null
  return <section className="external-library-shelf" aria-labelledby="external-library-shelf-title">
    <h3 id="external-library-shelf-title">Внешние библиотеки</h3>
    <ul className="external-library-shelf__rows">
      {libraries.map(library => <li key={library.id}>
        {library.available
          ? <Link className="external-libraries__row" draggable={false} to={`/files/libraries/${encodeURIComponent(library.id)}`}>
            <Icon name="folder" /><span>{library.name}</span>
          </Link>
          : <div className="external-libraries__row external-libraries__row--offline">
            <Icon name="folder" /><span>{library.name}</span><small>Диск недоступен</small>
          </div>}
      </li>)}
    </ul>
  </section>
}

export function ExternalLibrariesPage({ libraryId }: { libraryId: string }) {
  const { libraries, failed, retry } = useLibraryList()
  const library = libraries?.find(item => item.id === libraryId)
  return <section className="external-libraries">
    <nav aria-label="Путь к библиотеке"><Link className="text-link" to="/files">Мои файлы</Link></nav>
    <header className="external-libraries__head">
      <div>
        <p className="external-libraries__eyebrow">Внешняя библиотека</p>
        <h1>{library?.name ?? 'Внешняя библиотека'}</h1>
      </div>
    </header>
    {failed ? <p className="inline-alert" role="alert">{listError} <button className="text-link" type="button" onClick={retry}>Повторить</button></p> : null}
    {!libraries && !failed ? <p role="status">Загружаем библиотеку…</p> : null}
    {libraries && !library ? <p role="alert">Библиотека недоступна или у вас нет доступа.</p> : null}
    {library && !library.available ? <p role="status">Диск недоступен. <button className="text-link" type="button" onClick={retry}>Проверить снова</button></p> : null}
    {library?.available ? <LibraryDirectory key={library.id} library={library} /> : null}
  </section>
}

function LibraryDirectory({ library }: { library: Library }) {
  const [trail, setTrail] = useState<Node[]>([])
  const [page, setPage] = useState<Directory | null>(null)
  const [offset, setOffset] = useState(0)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const parent = trail[trail.length - 1]?.id

  useEffect(() => {
    const controller = new AbortController()
    void apiRequest<Directory>({ url: `${endpoint}/${library.id}/entries`, params: { parent, offset }, signal: controller.signal }).then(
      (value) => { if (!controller.signal.aborted) setPage(value) },
      () => { if (!controller.signal.aborted) { setPage(null); setError('Папка недоступна. Проверьте подключение диска и права.') } },
    )
    return () => controller.abort()
  }, [library.id, parent, offset, refresh])

  const reset = () => { setOffset(0); setPage(null); setError('') }
  function openFolder(folder: Node) { reset(); setTrail((previous) => [...previous, folder]) }
  function goToDepth(depth: number) {
    if (depth === trail.length && offset === 0) return
    reset(); setTrail(trail.slice(0, depth))
  }
  async function download(node: Node) {
    setError('')
    try {
      const result = await apiRequest<{downloadPath: string}>({
        method: 'POST', url: `/external-library-downloads/${library.id}/${node.id}/prepare`, withCredentials: true,
      })
      if (!/^\/external-library-downloads\/[a-f0-9]{32}$/.test(result.downloadPath)) throw new Error('Invalid download path')
      const anchor = document.createElement('a')
      anchor.href = nativeDownloadUrl(result.downloadPath)
      anchor.rel = 'noreferrer'
      anchor.hidden = true
      document.body.append(anchor)
      try { anchor.click() } finally { anchor.remove() }
    } catch { setError('Не удалось начать скачивание. Возможно, файл или права изменились.') }
  }

  return <div className="external-libraries__list">
    {error ? <p role="alert" className="inline-alert">{error}</p> : null}
      <nav className="external-libraries__crumbs" aria-label="Путь библиотеки">
        <button className="button button--ghost" type="button" onClick={() => goToDepth(0)}>{library.name}</button>
        {trail.map((folder, i) => <button key={folder.id} className="button button--ghost" type="button" aria-current={i === trail.length - 1 ? 'page' : undefined} onClick={() => goToDepth(i + 1)}>{folder.name}</button>)}
      </nav>
      {!page && !error ? <p role="status">Загружаем папку…</p> : null}
      {parent && page?.canUpload ? <LibraryUpload key={parent} path={`${endpoint}/${library.id}/folders/${parent}/upload`}
        onUploaded={() => setRefresh((value)=>value+1)} /> : null}
      {parent && page?.canPublish ? <LibraryLinks key={parent} endpoint={`${endpoint}/${library.id}/folders/${parent}/links`} canUpload={page.canUpload} /> : null}
      {page?.entries.length === 0 ? <p>Здесь пока пусто.</p> : null}
      {page?.entries.map((node) => <button key={node.id} className="external-libraries__row" type="button" onClick={() => node.kind === 'folder' ? openFolder(node) : void download(node)}>
        <Icon name={node.kind === 'folder' ? 'folder' : 'file'} /><span>{node.name}</span>
        {node.kind === 'file' ? <small>{formatBytes(Number(node.bytes))}</small> : null}
      </button>)}
      <div className="external-libraries__actions">
        {offset > 0 ? <button className="button button--ghost" type="button" onClick={() => { setPage(null); setOffset(Math.max(0, offset - 100)) }}>Назад</button> : null}
        {page?.nextOffset != null ? <button className="button button--ghost" type="button" onClick={() => { setOffset(page.nextOffset!); setPage(null) }}>Дальше</button> : null}
      </div>
  </div>
}

export function AdminLibraries({ onMutationBusyChange, onUpdate }: { onMutationBusyChange(value: boolean): void; onUpdate?(): void }) {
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
  const [busy, setBusy] = useState(false)
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void apiRequest<AdminPanel>({ url: endpoint + '/admin', signal: controller.signal }).then(
      (result) => { if (!controller.signal.aborted) setPanel(result) },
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
    void perform(async () => {
      await apiRequest({ method: 'POST', url: endpoint + '/admin', data: { name, sourceKey: key } })
      setName(''); setKey('')
    }, 'Библиотека подключена. Запустите индексацию.')
  }

  return <div className="external-libraries__admin">
    <h2>Настройки библиотек</h2>
    {error ? <p role="alert" className="inline-alert">{error}</p> : null}
    {status ? <p role="status">{status}</p> : null}
    {panel?.sources.length === 0 ? <p>Нет дисков, подготовленных оператором сервера.</p> : null}
    {panel && panel.sources.length > 0 ? <form className="external-libraries__form" onSubmit={enroll}>
      <label>Диск<select value={key} onChange={(event) => setKey(event.currentTarget.value)}>
        <option value="">Выбрать диск</option>
        {panel.sources.map((source) => <option key={source.key} value={source.key} disabled={!source.available || source.registered}>{source.key}</option>)}
      </select></label>
      <label>Название<input value={name} onChange={(event) => setName(event.currentTarget.value)} maxLength={120} required /></label>
      <button className="button button--primary" disabled={busy || !key || !name.trim()} type="submit">Подключить</button>
    </form> : null}
    {panel?.libraries.map((library) => <div key={library.id} className="external-libraries__admin-row">
      <strong>{library.name}</strong>
      <button className="button button--ghost" disabled={busy || library.scanning} type="button" onClick={() => void perform(
        () => apiRequest({ method: 'POST', url: `${endpoint}/admin/${library.id}/scan` }), 'Индекс обновлён.',
      )}>{library.indexed ? 'Обновить индекс' : 'Индексировать'}</button>
      <button className="button button--ghost" disabled={!library.indexed || busy} type="button" onClick={() => { setId(library.id); setFolderOffset(0); setFolders([]); setFolder(null) }}>Права по папкам</button>
    </div>)}
    {id ? <>
      <label>Папка для настройки<select value={folder?.id ?? ''} disabled={busy} onChange={(event) => setFolder(folders.find((item) => item.id === event.currentTarget.value) ?? null)}>
        <option value="">Выбрать папку</option>
        {folders.map((item) => <option key={item.id} value={item.id}>{item.path.join(' / ') || 'Корень библиотеки'}{item.replaced ? ' (заменена)' : ''}</option>)}
      </select></label>
      {folderOffset > 0 ? <button className="button button--ghost" type="button" onClick={() => { setFolder(null); setFolderOffset(Math.max(0, folderOffset - 100)) }}>Предыдущие папки</button> : null}
      {folderNext !== null ? <button className="button button--ghost" type="button" onClick={() => { setFolder(null); setFolderOffset(folderNext) }}>Следующие папки</button> : null}
    </> : null}
    {folder ? <FolderPolicy key={folder.id + folder.identity} folder={folder} busy={busy} save={(data) => void perform(
      () => apiRequest({ method: 'PUT', url: `${endpoint}/admin/${id}/folders/${folder.id}/policy`, data }), 'Права сохранены.',
    )} /> : null}
  </div>
}

function FolderPolicy({ folder, busy, save }: {
  folder: Folder; busy: boolean;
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
  const selectUsers = (value: number[], change: (ids: number[]) => void, label: string) => <label>{label}<select multiple size={5}
    value={value.map(String)} onChange={(event) => change(Array.from(event.currentTarget.selectedOptions, (option) => Number(option.value)))}>
    {users.map((item) => <option key={item.id} value={item.id}>{item.name} · {item.email}</option>)}
    {value.filter((userId) => !users.some((item) => item.id === userId)).map((userId) => <option key={userId} value={userId}>Пользователь №{userId}</option>)}
  </select></label>
  return <form className="external-libraries__policy" onSubmit={(event) => {
    event.preventDefault()
    if (folder.replaced && !confirmed) return
    save({ expectedIdentity: folder.identity, readMode: readMode || null, readUsers: readMode === 'users' ? readUsers : null, uploadUsers, publishUsers })
  }}>
    {loadError ? <p role="alert">Список пользователей не удалось загрузить.</p> : null}
    {folder.replaced ? <label><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.currentTarget.checked)} /> Применить настройки к новой папке</label> : null}
    <label>Чтение<select value={readMode} onChange={(event) => setReadMode(event.currentTarget.value as typeof readMode)}>
      <option value="">Наследовать</option><option value="closed">Запретить</option><option value="all">Всем вошедшим</option><option value="users">Выбранным пользователям</option>
    </select></label>
    {readMode === 'users' ? selectUsers(readUsers, setReadUsers, 'Кто может читать') : null}
    <label>Загрузка<select value={uploadUsers === null ? 'inherit' : 'explicit'} onChange={(event) => setUploadUsers(event.currentTarget.value === 'inherit' ? null : [])}>
      <option value="inherit">Наследовать</option><option value="explicit">Свой список (пустой запрещает)</option>
    </select></label>
    {uploadUsers !== null ? selectUsers(uploadUsers, setUploadUsers, 'Кто может загружать') : null}
    <label>Публикация<select value={publishUsers === null ? 'inherit' : 'explicit'} onChange={(event) => setPublishUsers(event.currentTarget.value === 'inherit' ? null : [])}>
      <option value="inherit">Наследовать</option><option value="explicit">Свой список (пустой запрещает)</option>
    </select></label>
    {publishUsers !== null ? selectUsers(publishUsers, setPublishUsers, 'Кто может публиковать') : null}
    <button className="button button--primary" disabled={busy || loadError || (folder.replaced && !confirmed)} type="submit">Сохранить права</button>
  </form>
}
