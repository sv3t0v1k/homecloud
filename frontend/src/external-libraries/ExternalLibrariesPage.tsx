import { Icon } from '../ui/Icon'
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { ChevronDown, ChevronRight, Folder as FolderIcon, HardDrive, Plus, Search, RefreshCw, ShieldCheck } from 'lucide-react'
import { ApiError } from '../api/errors'
import { Link, useOutletContext } from 'react-router-dom'
import { WorkspaceDirectoryToolbar, WorkspaceEmptyState, WorkspaceNameFilter, WorkspacePageHeader, WorkspaceRefreshButton } from '../workspace/WorkspaceSectionChrome'
import { apiRequest } from '../api/client'
import { getAdminUsers, type AdminUser } from '../account/api'
import { useSession } from '../auth/SessionContext'
import { LibraryDirectory, LibraryMount, type Library } from './LibraryDirectory'
import { NasEnrollment } from './NasEnrollment'
import { managementUuid, managementRevision, readyManagement, type ManagementCapability } from './libraryManagement'
import { LibraryManagementRecovery } from './LibraryManagementRecovery'
import { NfsAppendRecoveryShelf } from './NfsAppendRecoveryShelf'
import './external-libraries.css'
import './library-admin.css'

const endpoint = '/external-libraries'
type AdminPanel = {
  sources: { key: string; available: boolean; registered: boolean; readOnly?: boolean; appendOnly?: boolean }[]
  libraries: AdminLibrary[]
}
type AdminLibrary = ManagementCapability & { managementPending?:boolean; managementOperationId?:string|null; id: string; name: string; indexed: boolean; scanning: boolean; readOnly?: boolean; appendOnly?: boolean; enabled: boolean; available: boolean; revision: string }
type Folder = {
  id: string; path: string[]; identity: string; replaced: boolean;
  readMode: 'closed' | 'all' | 'users' | null; readUsers: number[] | null;
  uploadUsers: number[] | null; publishUsers: number[] | null; manageUsers?:number[]|null; appendTarget?: boolean; hasChildren?: boolean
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

export function LibraryShelf({showEmpty=false}:{showEmpty?:boolean}={}) {
  const { user } = useSession()
  return user ? <LibraryShelfContent key={user.id} ownerId={String(user.id)} showEmpty={showEmpty}/> : null
}

function LibraryShelfContent({ownerId,showEmpty}:{ownerId:string;showEmpty:boolean}) {
  const { libraries, failed, retry } = useLibraryList()
  return <>
    <NfsAppendRecoveryShelf ownerId={ownerId}/>
    <LibraryManagementRecovery ownerId={ownerId} onSettled={retry}/>
    {failed ? <p className="inline-alert external-library-shelf-error">
      {listError} <button type="button" className="text-link" onClick={retry}>Повторить загрузку библиотек</button>
    </p> : null}
    {showEmpty && !libraries && !failed ? <p role="status">Загружаем библиотеки…</p> : null}
    {showEmpty && libraries?.length === 0 ? <div className="empty-state"><Icon name="server"/><h3>Нет доступных библиотек</h3><p>Здесь появятся подключённые хранилища, к которым у вас есть доступ.</p></div> : null}
    {libraries?.length ? <section className="external-library-shelf" aria-labelledby="external-library-shelf-title">
      <h3 id="external-library-shelf-title" className={showEmpty ? 'sr-only' : undefined}>Библиотеки</h3>
      <ul className="external-library-shelf__rows">
        {libraries.map(library => <LibraryMount key={library.id} library={library} />)}
      </ul>
    </section>:null}
  </>
}

/** Dedicated hub section. The old inline shelf remains compact on the
 * legacy root. This overview shows exactly the same authorized sources, with
 * an ordinary local name filter and the existing explicit retry. */
export function LibrariesOverviewPage() {
  const {user}=useSession()
  return user ? <LibrariesOverviewContent key={user.id} ownerId={String(user.id)}/> : null
}
function LibrariesOverviewContent({ownerId}:{ownerId:string}) {
  const {libraries,failed,retry}=useLibraryList()
  const [query,setQuery]=useState('')
  const filter=query.trim().toLocaleLowerCase('ru')
  const visible=(libraries??[]).filter(library=>library.name.toLocaleLowerCase('ru').includes(filter))
  const busy=libraries===null&&!failed
  const summary=libraries?`Библиотек: ${libraries.length}${filter?` · По фильтру: ${visible.length}`:''}`:busy?'Загружаем библиотеки…':'Список недоступен'
  return <section className="files-page workspace-section-page workspace-libraries-overview" aria-labelledby="libraries-overview-heading">
    <WorkspacePageHeader id="libraries-overview-heading" title="Библиотеки" description="Подключённые внешние хранилища"/>
    <WorkspaceDirectoryToolbar summary={summary} secondary>
      <WorkspaceNameFilter value={query} onChange={setQuery} maxLength={200}/>
      <WorkspaceRefreshButton busy={busy} onRefresh={retry}/>
    </WorkspaceDirectoryToolbar>
    <div className="workspace-section-body">
      <NfsAppendRecoveryShelf ownerId={ownerId}/>
      <LibraryManagementRecovery ownerId={ownerId} onSettled={retry}/>
      {failed?<p className="inline-alert external-library-shelf-error" role="alert">{listError} <button type="button" className="text-link" onClick={retry}>Повторить загрузку библиотек</button></p>:null}
      {busy?<p role="status">Загружаем библиотеки…</p>:null}
      {libraries?.length===0?<WorkspaceEmptyState icon="server" title="Нет доступных библиотек" description="Здесь появятся подключённые хранилища, к которым у вас есть доступ."/>:null}
      {libraries&&libraries.length>0&&visible.length===0?<WorkspaceEmptyState status icon="search" title="По фильтру ничего не найдено" description="Попробуйте изменить имя библиотеки." action={<button type="button" className="text-link" onClick={()=>setQuery('')}>Сбросить фильтр</button>}/>:null}
      {visible.length>0?<ul className="workspace-library-grid" aria-label="Подключённые библиотеки">{visible.map(library=><LibraryMount key={library.id} library={library}/>)}</ul>:null}
    </div>
  </section>
}

export function ExternalLibrariesPage({ libraryId }: { libraryId: string }) {
  const {user}=useSession()
  const workspaceMode=Boolean(useOutletContext<{hubMode?:boolean}|null>()?.hubMode)
  const { libraries, failed, retry } = useLibraryList()
  const library = libraries?.find(item => item.id === libraryId)
  if (library?.available&&user) return <LibraryDirectory key={library.id} library={library} ownerId={String(user.id)} />
  return <section className="files-page library-directory workspace-section-page">
    <nav className="breadcrumbs" aria-label="Путь к библиотеке"><Link className="text-link" to={workspaceMode?'/files/libraries':'/files'}>{workspaceMode?'Библиотеки':'Мои файлы'}</Link></nav>
    <WorkspacePageHeader id="library-unavailable-heading" title={library?.name ?? 'Внешняя библиотека'} description="Внешнее хранилище"/>
    {user&&(libraries!==null||failed)&&<LibraryManagementRecovery ownerId={String(user.id)} libraryId={libraryId} onSettled={retry}/>}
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
  const [connectOpen, setConnectOpen] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [libraryBusy, setBusy] = useState(false)
  const [nasSending, setNasSending] = useState(false)
  const [refreshing, setRefreshing] = useState(true)
  const [confirm, setConfirm] = useState<AdminLibrary | null>(null)
  const [manageConfirm,setManageConfirm]=useState<AdminLibrary|null>(null)
  const busy = libraryBusy || nasSending || refreshing
  const canEnroll = !busy && Boolean(key && name.trim()) && panel?.sources.some(source => source.key === key && source.available && !source.registered)
  const preferredSource = useRef<string | null>(null)
  const mutation = useRef(false)
  const recoveryRefresh=useRef<string|null>(null)
  const onNasSending = useCallback((value:boolean) => {
    setNasSending(value); onMutationBusyChange(value)
  }, [onMutationBusyChange])
  const onNasConnected = useCallback((sourceKey:string) => {
    preferredSource.current=sourceKey; setRefreshing(true); setRevision(n => n + 1)
  }, [])
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    void apiRequest<AdminPanel>({ url: endpoint + '/admin', signal: controller.signal }).then(
      (result) => {
        if (controller.signal.aborted) return
        if (!result || !Array.isArray(result.sources) || !Array.isArray(result.libraries)) {setPanel(null);setRefreshing(false);setError('Настройки библиотек недоступны.');return}
        setPanel(result); setRefreshing(false)
        if(recoveryRefresh.current){
          const recovered=result.libraries.find(library=>library.id===recoveryRefresh.current)
          recoveryRefresh.current=null
          if(recovered?.managementPending===false){
            setStatus(recovered.enabled===true&&recovered.available===true?'Доступность библиотеки восстановлена.':'Проверка завершена. Библиотека пока недоступна.')
          }else setStatus('Операция ещё проверяется. Действие не отправлено повторно.')
        }
        setId(previous=>result.libraries.some(library=>library.id===previous)?previous:result.libraries[0]?.id??'')
        const candidate = preferredSource.current
        if (candidate && result.sources.some(s => s.key === candidate && s.available && !s.registered)) {
          setKey(previous => previous || candidate)
          preferredSource.current=null
        }
      },
      () => { if (!controller.signal.aborted) { setPanel(null); setRefreshing(false); setError('Настройки библиотек недоступны.') } },
    )
    return () => controller.abort()
  }, [revision])

  function reload() { setRefreshing(true); setRevision(n => n + 1) }

  async function perform(task: () => Promise<unknown>, completed: string, refreshOnError = false) {
    if (busy || mutation.current) return
    mutation.current = true
    setBusy(true); onMutationBusyChange(true); setError(''); setStatus('')
    try { await task(); setStatus(completed); reload(); onUpdate?.() }
    catch (e) {
      setError(e instanceof ApiError && e.code === 'LIBRARY_BUSY'
        ? 'Сначала завершите или отмените незавершённые загрузки в библиотеку.'
        : e instanceof ApiError && e.code === 'LIBRARY_CHANGED'
          ? 'Настройки библиотеки изменились. Сверяем актуальное состояние; повторите действие после обновления.'
          : 'Действие не выполнено. Обновите список и проверьте состояние диска.')
      if (refreshOnError) reload()
    }
    finally { mutation.current = false; setBusy(false); onMutationBusyChange(false) }
  }
  function enroll(event: FormEvent) {
    event.preventDefault()
    if (!canEnroll) return
    void perform(async () => {
      await apiRequest({ method: 'POST', url: endpoint + '/admin', data: { name, sourceKey: key } })
      setName(''); setKey('')
    }, 'Библиотека подключена. Запустите индексацию.')
  }
  function changeEnabled(library: AdminLibrary, enabled: boolean) {
    if (typeof library.enabled !== 'boolean' || typeof library.revision !== 'string' || !library.revision) return
    setConfirm(null)
    void perform(() => apiRequest({method:'PUT', url:`${endpoint}/admin/${library.id}/enabled`, data:{enabled, expectedRevision:library.revision}}),
      enabled ? 'Библиотека включена.' : 'Библиотека отключена.', true)
  }
  const selected = panel?.libraries.find(library => library.id === id)
  const managementTarget=selected&&selected.managementPending===false&&typeof selected.generation==='string'&&managementUuid.test(selected.generation)&&managementRevision.test(selected.revision)
  function changeManagement(library:AdminLibrary,enabled:boolean){
    if(library.managementPending!==false||typeof library.generation!=='string'||!managementUuid.test(library.generation)||!managementRevision.test(library.revision)||enabled&&library.managementAvailable!==true)return
    setManageConfirm(null)
    void perform(()=>apiRequest({method:'PUT',url:`${endpoint}/admin/${library.id}/management`,data:{enabled,expectedRevision:library.revision,expectedGeneration:library.generation}}),enabled?'Режим управления включён. Назначьте отдельные права папок.':'Режим управления отключён.',true)
  }
  async function recoverManagement(library:AdminLibrary){
    const operationId=library.managementOperationId
    if(busy||mutation.current||library.managementPending!==true||typeof operationId!=='string'||!managementUuid.test(operationId))return
    mutation.current=true;setBusy(true);onMutationBusyChange(true);setError('');setStatus('')
    try{
      const result=await apiRequest<{operationId:string;state:string}>({method:'POST',url:`${endpoint}/admin/${library.id}/management/recover`,data:{operationId},skipRefresh:true})
      if(!result||result.operationId!==operationId||!['reserved','ambiguous','reconciled','rejected'].includes(result.state))throw Error('invalid receipt')
      recoveryRefresh.current=library.id
      setStatus(result.state==='reconciled'||result.state==='rejected'?'Проверка завершена. Сверяем доступность библиотеки.':'Операция ещё проверяется. Действие не отправлено повторно.')
    }catch{setError('Состояние операции не подтверждено. Повторите проверку позже; действие не было отправлено повторно.')}
    finally{reload();onUpdate?.();mutation.current=false;setBusy(false);onMutationBusyChange(false)}
  }
  const scan = (library: AdminLibrary) => void perform(
    () => apiRequest({ method: 'POST', url: `${endpoint}/admin/${library.id}/scan` }), 'Индекс обновлён.', true,
  )

  return <section className="external-libraries__admin library-admin" aria-labelledby={`${sectionId}-title`}>
    <header className="library-admin__heading">
      <div><h2 id={`${sectionId}-title`}>Внешние библиотеки</h2><p className="muted">Управляйте источниками и доступом к папкам</p></div>
      <button className="button button--primary" type="button" aria-expanded={connectOpen} aria-controls={`${sectionId}-enroll`} disabled={libraryBusy || nasSending} onClick={()=>setConnectOpen(!connectOpen)}><Plus size={16} aria-hidden="true"/>{connectOpen ? 'Свернуть' : 'Подключить'}</button>
    </header>
    {connectOpen ? <section className="library-admin__surface" id={`${sectionId}-enroll`}>
      <NasEnrollment blocked={libraryBusy} onSending={onNasSending} onConnected={onNasConnected}/>
      <h3>Подготовленный источник</h3>
      {!panel?.sources.length ? <p className="muted">Нет дисков, подготовленных оператором сервера.</p> :
        <form className="external-libraries__form library-admin__enroll" onSubmit={enroll}>
          <label className="field">Источник
            <select className="input" value={key} disabled={busy} onChange={(event) => setKey(event.currentTarget.value)}>
              <option value="">Выбрать источник</option>
              {panel.sources.map(source => {
                const mode = nfsMode(source)
                return <option key={source.key} value={source.key} disabled={!source.available || source.registered}>{source.key}{mode ? ` · ${mode}` : ''}</option>
              })}
            </select>
          </label>
          <label className="field">Название
            <input className="input" value={name} onChange={(event) => setName(event.currentTarget.value)} maxLength={120} required disabled={busy}/>
          </label>
          <button className="button button--primary library-admin__connect" disabled={!canEnroll} type="submit">Подключить библиотеку</button>
        </form>}
    </section> : null}
    {error ? <p role="alert" className="inline-alert">{error} <button type="button" className="text-link" disabled={busy} onClick={reload}>Обновить список</button></p> : null}
    {status ? <p role="status">{status}</p> : null}
    {refreshing ? <p className="muted" role="status">Загружаем настройки библиотек…</p> : null}
    {panel ? <section className="library-admin__connected" aria-labelledby={`${sectionId}-connected`}>
      <h3 id={`${sectionId}-connected`} className="library-admin__caption">Подключённые библиотеки</h3>
      {panel.libraries.length === 0 ? <p className="muted">Пока нет подключённых библиотек.</p> : null}
      <div className="library-admin__cards">
      {panel.libraries.map(library => {
        const cardId = `${sectionId}-${library.id}`
        const selected = id === library.id
        const indexHint = library.scanning ? 'Идёт индексация…' : !library.indexed ? 'Чтобы настроить права, сначала проиндексируйте библиотеку.' : null
        return <article key={library.id} className={`library-admin__card${selected?' library-admin__card--selected':''}`} aria-labelledby={`${cardId}-name`}>
          <button type="button" className="library-admin__card-select" disabled={busy} aria-pressed={selected} aria-label={`Настройки: ${library.name}`} onClick={()=>setId(library.id)}>
          <span className="library-admin__card-header">
            <span className="library-admin__disk"><HardDrive size={19} aria-hidden="true"/></span>
            <span className="library-admin__card-copy"><span className="library-admin__card-name" id={`${cardId}-name`}>{library.name}</span>
            <span className="library-admin__mode">{library.managementEnabled===true?'Управление по правам':nfsMode(library) ?? 'Доступ по правам'}</span></span>
            <span className={`library-admin__badge${library.enabled && library.available?' library-admin__badge--active':''}`}>{library.enabled === false?'Отключена':library.available === false?'Недоступна':library.enabled === true?'Активна':'Статус неизвестен'}</span>
          </span>
          </button>
          {indexHint ? <p className="library-admin__hint">{indexHint}</p> : null}
        </article>
      })}
      </div>
    </section> : null}
    {selected && <section className="library-admin__workspace" aria-label="Настройки выбранной библиотеки">
      <header className="library-admin__workspace-header"><div><h3>{selected.name}</h3><span className="muted">{selected.available?'Источник доступен':'Источник недоступен'}</span></div>
      <div className="library-admin__actions">
        {selected.enabled === true ? <button className="library-admin__switch" role="switch" aria-checked="true" aria-label="Библиотека включена" type="button" disabled={busy || !selected.revision || selected.managementPending===true} onClick={()=>setConfirm(selected)}><span>Включена</span><span className="library-admin__toggle" aria-hidden="true"/></button>
          : selected.enabled === false ? <button className="button button--ghost" type="button" disabled={busy || !selected.revision || selected.managementPending===true} onClick={()=>changeEnabled(selected,true)}>Включить библиотеку</button> : null}
        <button className="button button--ghost" type="button" disabled={busy || selected.scanning || selected.available === false || selected.managementPending===true} onClick={()=>scan(selected)}><RefreshCw size={15} aria-hidden="true"/>{selected.indexed?'Обновить индекс':'Индексировать'}</button>
      </div></header>
      {selected.enabled === false && <p className="library-admin__hint">Библиотека скрыта от пользователей; файлы и права сохранены.</p>}
      {typeof selected.managementEnabled==='boolean'&&<section className="library-admin__management-mode" aria-label="Режим управления">
        <div><h4>Управление файлами и папками</h4>
        <p className="library-admin__hint">{selected.managementPending===true?'Незавершённая операция. Проверьте её состояние; повторное выполнение не требуется.':selected.managementEnabled?'Включено. Доступ только по отдельным правам.':selected.managementAvailable===true?'Доступна проверенная служба управления. По умолчанию выключено.':'Недоступно: необходима проверенная служба управления на стороне хранилища.'}</p>
        <p className="library-admin__hint">Без перезаписи, окончательного удаления или истории версий. Прежняя загрузка не используется в режиме управления.</p></div>
        {selected.managementPending===true&&typeof selected.managementOperationId==='string'&&managementUuid.test(selected.managementOperationId)&&<button className="button button--ghost" type="button" disabled={busy} onClick={()=>void recoverManagement(selected)}>Проверить операцию</button>}
        {selected.managementEnabled===true?<button className="button button--ghost" type="button" disabled={busy||!managementTarget} onClick={()=>setManageConfirm(selected)}>Отключить управление</button>:selected.managementAvailable===true?<button className="button button--ghost" type="button" disabled={busy||!managementTarget||selected.enabled!==true} onClick={()=>setManageConfirm(selected)}>Включить управление</button>:null}
      </section>}
      {selected.indexed && !refreshing ? <FolderWorkspace key={selected.id+':'+revision} library={selected} busy={busy||selected.managementPending===true} saveManage={(folder,manageUsers)=>{if(!readyManagement(selected)||selected.managementPending!==false)return;void perform(()=>apiRequest({method:'PUT',url:`${endpoint}/admin/${selected.id}/folders/${folder.id}/management`,data:{expectedIdentity:folder.identity,expectedRevision:selected.revision,expectedGeneration:selected.generation,manageUsers}}),'Права управления сохранены.',true)}} save={(folder,data)=>void perform(
        ()=>apiRequest({method:'PUT',url:`${endpoint}/admin/${selected.id}/folders/${folder.id}/policy`,data}),'Права сохранены.',true)}/> : null}
    </section>}
    {manageConfirm&&<ManagementConfirmation enabled={manageConfirm.managementEnabled!==true} name={manageConfirm.name} cancel={()=>setManageConfirm(null)} proceed={()=>changeManagement(manageConfirm,manageConfirm.managementEnabled!==true)}/>}
    {confirm && <DisableConfirmation name={confirm.name} cancel={()=>setConfirm(null)} proceed={()=>changeEnabled(confirm,false)}/>}
  </section>
}

function ManagementConfirmation({enabled,name,cancel,proceed}:{enabled:boolean;name:string;cancel():void;proceed():void}){
  const cancelRef=useRef<HTMLButtonElement>(null),confirmRef=useRef<HTMLButtonElement>(null),label=useId()
  useEffect(()=>{
    const previous=document.activeElement instanceof HTMLElement?document.activeElement:null
    cancelRef.current?.focus();return()=>{if(previous?.isConnected)previous.focus()}
  },[])
  return <div className="library-admin__confirm-overlay" onPointerDown={event=>event.stopPropagation()}>
    <section className="library-admin__confirm" role="dialog" aria-modal="true" aria-labelledby={label} onKeyDown={event=>{
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();cancel()}
      if(event.key==='Tab'){event.preventDefault();event.stopPropagation();(document.activeElement===cancelRef.current?confirmRef:cancelRef).current?.focus()}
    }}>
      <h3 id={label}>{enabled?'Включить управление библиотекой?':'Отключить управление библиотекой?'}</h3>
      <p><strong>{name}</strong></p>
      {enabled?<p>Создание папок, переименование, перемещение и корзина будут доступны только пользователям с отдельно заданными правами управления. Прежний режим добавления новых файлов не используется. Явная замена файла доступна только с подтверждённым компонентом хранения; исходник сохраняется в закрытой корзине. Неявная перезапись и окончательное удаление запрещены.</p>:<p>Новые операции управления станут недоступны. Файлы, корзина и настройки прав сохранятся. Незавершённая операция блокирует отключение.</p>}
      <div className="library-admin__actions"><button type="button" className="button button--ghost" ref={cancelRef} onClick={cancel}>Отмена</button><button type="button" className="button button--primary" ref={confirmRef} onClick={proceed}>{enabled?'Включить управление':'Отключить управление'}</button></div>
    </section>
  </div>
}

function DisableConfirmation({name,cancel,proceed}:{name:string;cancel():void;proceed():void}) {
  const cancelRef=useRef<HTMLButtonElement>(null)
  const confirmRef=useRef<HTMLButtonElement>(null)
  const label=useId()
  useEffect(()=>{
    const previous=document.activeElement instanceof HTMLElement ? document.activeElement:null
    cancelRef.current?.focus()
    return()=>{if(previous?.isConnected) previous.focus()}
  },[])
  return <div className="library-admin__confirm-overlay" onPointerDown={(event)=>event.stopPropagation()}>
    <section className="library-admin__confirm" role="dialog" aria-modal="true" aria-labelledby={label} onKeyDown={(event)=>{
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();cancel()}
      if(event.key==='Tab'){event.preventDefault();event.stopPropagation();(document.activeElement===cancelRef.current?confirmRef:cancelRef).current?.focus()}
    }}>
      <h3 id={label}>Отключить библиотеку?</h3>
      <p><strong>{name}</strong> будет скрыта от пользователей до повторного включения.</p>
      <ul><li>Файлы, индекс и права доступа сохранятся.</li><li className="library-admin__link-warning">Публичные ссылки на файлы этой библиотеки временно станут недоступны. После включения действующие ссылки снова будут доступны, если не истекли и не отозваны.</li><li>Подключение диска или NAS не изменится.</li><li>Незавершённые загрузки нужно завершить или отменить.</li></ul>
      <div className="library-admin__actions"><button type="button" className="button button--ghost" ref={cancelRef} onClick={cancel}>Отмена</button>
      <button type="button" className="button button--danger" ref={confirmRef} onClick={proceed}>Отключить библиотеку</button></div>
    </section>
  </div>
}

type PolicyData = { expectedIdentity: string; readMode: Folder['readMode']; readUsers: number[] | null; uploadUsers: number[] | null; publishUsers: number[] | null }
type FolderQuery = {parent:string; q?:never} | {q:string;parent?:never}
function FolderWorkspace({library,busy,save,saveManage}:{library:AdminLibrary;busy:boolean;save(folder:Folder,data:PolicyData):void;saveManage(folder:Folder,manageUsers:number[]|null):void}) {
  const [folder,setFolder]=useState<Folder|null>(null)
  const [search,setSearch]=useState('')
  const query=search.trim()
  const [detail,setDetail]=useState(false)
  const treeRef=useRef<HTMLElement>(null), detailRef=useRef<HTMLElement>(null), searchRef=useRef<HTMLInputElement>(null)
  const select=(value:Folder)=>{setFolder(value);setDetail(true)}
  useEffect(()=>{
    if (detail && treeRef.current && getComputedStyle(treeRef.current).display==='none') detailRef.current?.focus({preventScroll:true})
  },[detail,folder])
  function back(){setDetail(false);requestAnimationFrame(()=>searchRef.current?.focus({preventScroll:true}))}
  return <div className={`library-admin__browser${detail?' library-admin__browser--detail':''}`}>
    <section ref={treeRef} className="library-admin__tree-pane" aria-label="Папки">
      <h4>Папки</h4>
      <label className="library-admin__search"><Search size={16} aria-hidden="true"/><input ref={searchRef} className="input" aria-label="Найти папку" placeholder="Найти папку" value={search} maxLength={120} disabled={busy} onChange={event=>{setSearch(event.currentTarget.value);setFolder(null);setDetail(false)}}/></label>
      <div className="library-admin__tree" aria-label="Папка для настройки">
        <FolderLevel key={query} libraryId={library.id} query={query?{q:query}:{parent:'root'}} selected={folder?.id} busy={busy} select={select} depth={0}/>
      </div>
    </section>
    <section ref={detailRef} tabIndex={-1} className="library-admin__permissions" aria-label="Права выбранной папки">
      <button className="button button--ghost library-admin__back" type="button" disabled={busy} onClick={back}>‹ Папки</button>
      {folder ? <>
        <header><span className="library-admin__permission-label"><ShieldCheck size={16} aria-hidden="true"/> Права доступа</span><h4>{folder.path[folder.path.length-1]??'Корень библиотеки'}</h4>
        <p className="library-admin__breadcrumb">{library.name}{folder.path.length?' / '+folder.path.join(' / '):''}</p></header>
        <FolderPolicy key={folder.id+folder.identity} folder={folder} busy={busy} readOnly={library.readOnly===true} legacyWriteDisabled={library.managementEnabled===true} manageEnabled={readyManagement(library)&&library.managementPending===false&&(folder.manageUsers===null||Array.isArray(folder.manageUsers)&&folder.manageUsers.every(value=>Number.isSafeInteger(value)&&value>0))} saveManage={users=>saveManage(folder,users)} save={data=>save(folder,data)}/>
      </> : <p className="muted">Выберите папку, чтобы настроить права доступа.</p>}
    </section>
  </div>
}
function FolderLevel({libraryId,query,selected,busy,select,depth}:{libraryId:string;query:FolderQuery;selected?:string;busy:boolean;select(value:Folder):void;depth:number}) {
  const [entries,setEntries]=useState<Folder[]>([])
  const [next,setNext]=useState<number|null>(null)
  const [offset,setOffset]=useState(0)
  const [loading,setLoading]=useState(true)
  const [error,setError]=useState(false)
  const [attempt,setAttempt]=useState(0)
  const [rootOpen,setRootOpen]=useState(true)
  const parent=query.parent, q=query.q
  useEffect(()=>{
    const controller=new AbortController()
    void apiRequest<{entries:Folder[];nextOffset:number|null}>({url:`${endpoint}/admin/${libraryId}/folders`,params:{...(q?{q}:{parent}),offset},signal:controller.signal}).then(result=>{
      if(controller.signal.aborted)return
      if(!result||!Array.isArray(result.entries)||result.entries.length>100||result.entries.some(item=>!item||typeof item.id!=='string'||typeof item.identity!=='string'||!Array.isArray(item.path)||item.path.some(part=>typeof part!=='string'))||!(result.nextOffset===null||Number.isSafeInteger(result.nextOffset)&&result.nextOffset>offset)) {setError(true);setLoading(false);return}
      setEntries(old=>offset===0?result.entries:[...old,...result.entries.filter(item=>!old.some(existing=>existing.id===item.id))])
      setNext(result.nextOffset);setLoading(false)
    },()=>{if(!controller.signal.aborted){setError(true);setLoading(false)}})
    return()=>controller.abort()
  },[libraryId,parent,q,offset,attempt])
  const load=(value:number)=>{setLoading(true);setError(false);setOffset(value);setAttempt(n=>n+1)}
  const root=entries.find(item=>item.path.length===0)
  return <>
    {root&&<FolderRow folder={root} depth={depth} selected={selected} select={select} busy={busy} libraryId={libraryId} expandable={false} rootOpen={rootOpen} toggleRoot={()=>setRootOpen(!rootOpen)}/>}
    {(!root||rootOpen)&&entries.filter(item=>item.path.length!==0).map(item=><FolderRow key={item.id} folder={item} depth={parent==='root'?depth+1:depth} selected={selected} select={select} busy={busy} libraryId={libraryId} expandable={!q} search={Boolean(q)}/>)}
    {loading&&<p className="library-admin__hint" role="status">Загружаем папки…</p>}
    {error&&<p className="library-admin__hint" role="alert">Не удалось открыть список папок. <button type="button" className="text-link" disabled={busy} onClick={()=>load(offset)}>Повторить</button></p>}
    {!loading&&!error&&!entries.length&&<p className="library-admin__hint">{q?'Папки не найдены':'Нет папок'}</p>}
    {!loading&&!error&&next!==null&&<button type="button" className="button button--ghost library-admin__more" disabled={busy} onClick={()=>load(next)}>Ещё папки</button>}
  </>
}
function FolderRow({folder,depth,selected,select,busy,libraryId,expandable,rootOpen,toggleRoot,search}:{folder:Folder;depth:number;selected?:string;select(value:Folder):void;busy:boolean;libraryId:string;expandable:boolean;rootOpen?:boolean;toggleRoot?():void;search?:boolean}) {
  const [open,setOpen]=useState(false)
  const label=(folder.path[folder.path.length-1]??'Корень библиотеки')+(folder.replaced?' (заменена)':'')
  return <div className="library-admin__branch">
    <div className={`library-admin__tree-row${selected===folder.id?' library-admin__tree-row--selected':''}`} style={{paddingInlineStart:Math.min(depth,6)*12+4}}>
      {toggleRoot&&folder.hasChildren?<button type="button" className="library-admin__twisty" aria-label={`${rootOpen?'Свернуть':'Раскрыть'} ${label}`} aria-expanded={rootOpen} disabled={busy} onClick={toggleRoot}>{rootOpen?<ChevronDown size={16}/>:<ChevronRight size={16}/>}</button>:expandable&&folder.hasChildren&&/^[a-f0-9]{64}$/.test(folder.id)? <button type="button" className="library-admin__twisty" aria-label={`${open?'Свернуть':'Раскрыть'} ${label}`} aria-expanded={open} disabled={busy} onClick={()=>setOpen(!open)}>{open?<ChevronDown size={16}/>:<ChevronRight size={16}/>}</button>:<span className="library-admin__twisty" aria-hidden="true">{folder.path.length===0?<ChevronDown size={16}/>:null}</span>}
      <button type="button" className="library-admin__folder-choice" disabled={busy} aria-pressed={selected===folder.id} aria-label={label} title={folder.path.join(' / ')||label} onClick={()=>select(folder)}>
        <FolderIcon size={18} aria-hidden="true"/><span><strong>{label}</strong>{folder.path.length===0?<small>Весь источник</small>:search?<small>{folder.path.join(' / ')}</small>:folder.appendTarget?<small>Подготовлена для добавления</small>:null}</span>
      </button>
    </div>
    {open&&<FolderLevel libraryId={libraryId} query={{parent:folder.id}} selected={selected} busy={busy} select={select} depth={depth+1}/>}
  </div>
}

function FolderPolicy({ folder, busy, readOnly, save, manageEnabled, saveManage, legacyWriteDisabled }: {
  folder: Folder; busy: boolean; readOnly: boolean; manageEnabled:boolean;legacyWriteDisabled:boolean;saveManage(users:number[]|null):void;
  save(data: { expectedIdentity: string; readMode: Folder['readMode']; readUsers: number[] | null; uploadUsers: number[] | null; publishUsers: number[] | null }): void
}) {
  const [users, setUsers] = useState<AdminUser[]>([])
  const [readMode, setReadMode] = useState<NonNullable<Folder['readMode']> | ''>(folder.readMode ?? '')
  const [readUsers, setReadUsers] = useState(folder.readUsers ?? [])
  const [uploadUsers, setUploadUsers] = useState(folder.uploadUsers)
  const [publishUsers, setPublishUsers] = useState(folder.publishUsers)
  const [manageUsers,setManageUsers]=useState(folder.manageUsers??null)
  const [confirmed, setConfirmed] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [usersLoading, setUsersLoading] = useState(true)
  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      const all: AdminUser[] = []
      for (let page = 1; page <= 20; page++) {
        const result = await getAdminUsers(page, 50, '', controller.signal)
        all.push(...result.items)
        if (all.length >= result.total) break
        if (result.items.length === 0 || page === 20) throw new Error('incomplete user list')
      }
      if (!controller.signal.aborted) { setUsers(all.filter((item) => item.isActive)); setUsersLoading(false) }
    }
    void load().catch(() => { if (!controller.signal.aborted) setLoadError(true) })
    return () => controller.abort()
  }, [])
  const selectUsers = (value: number[], change: (ids: number[]) => void, label: string) => <fieldset className="library-admin__users" disabled={busy || usersLoading || loadError}>
    <legend>{label}</legend>
    {[...users.map(item=>({id:item.id,name:item.name,email:item.email})),...value.filter(userId=>!users.some(item=>item.id===userId)).map(id=>({id,name:`Пользователь №${id}`,email:''}))].map(item=><label key={item.id} className="library-admin__user"><input type="checkbox" checked={value.includes(item.id)} onChange={event=>change(event.currentTarget.checked?[...value,item.id]:value.filter(id=>id!==item.id))}/><span><strong>{item.name}</strong>{item.email&&<small>{item.email}</small>}</span></label>)}
    {!users.length&&!value.length&&!usersLoading&&!loadError&&<span className="muted">Нет активных пользователей</span>}
  </fieldset>
  return <><form className="external-libraries__policy" onSubmit={(event) => {
    event.preventDefault()
    if (busy || loadError || usersLoading || (folder.replaced && !confirmed)) return
    save({ expectedIdentity: folder.identity, readMode: readMode || null, readUsers: readMode === 'users' ? readUsers : null, uploadUsers: legacyWriteDisabled ? folder.uploadUsers : readOnly ? (folder.appendTarget === true ? uploadUsers : null) : uploadUsers, publishUsers: readOnly ? null : publishUsers })
  }}>
    {loadError ? <p role="alert">Список пользователей не удалось загрузить.</p> : null}
    {folder.replaced ? <label className="library-admin__confirmation"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.currentTarget.checked)} /> Применить настройки к новой папке</label> : null}
    <label className="field">Чтение<select className="input" disabled={busy || usersLoading || loadError} value={readMode} onChange={(event) => setReadMode(event.currentTarget.value as typeof readMode)}>
      <option value="">Наследовать</option><option value="closed">Запретить</option><option value="all">Всем вошедшим</option><option value="users">Выбранным пользователям</option>
    </select></label>
    {readMode === 'users' ? selectUsers(readUsers, setReadUsers, 'Кто может читать') : null}
    {readOnly ? (legacyWriteDisabled ? <p className="muted">Прежняя загрузка недоступна в режиме управления. Существующие настройки сохраняются.</p> : folder.appendTarget === true ? <>
      <p className="muted">Разрешить добавление новых файлов только в эту папку. Замена файлов и гостевые ссылки отключены.</p>
      {selectUsers(uploadUsers ?? [], setUploadUsers, 'Кто может добавлять файлы')}
      {uploadUsers && uploadUsers.length > 0 ? <button type="button" className="text-link library-admin__clear-append" disabled={busy} onClick={() => setUploadUsers([])}>Отключить добавление</button> : null}
    </> : <p className="muted">NFS доступна только для чтения. Загрузка и гостевые ссылки отключены.</p>) : <>
    <label className="field">Загрузка<select className="input" disabled={busy || usersLoading || loadError || legacyWriteDisabled} value={uploadUsers === null ? 'inherit' : 'explicit'} onChange={(event) => setUploadUsers(event.currentTarget.value === 'inherit' ? null : [])}>
      <option value="inherit">Наследовать</option><option value="explicit">Свой список (пустой запрещает)</option>
    </select></label>
    {!legacyWriteDisabled && uploadUsers !== null ? selectUsers(uploadUsers, setUploadUsers, 'Кто может загружать') : null}
    <label className="field">Публикация<select className="input" disabled={busy || usersLoading || loadError} value={publishUsers === null ? 'inherit' : 'explicit'} onChange={(event) => setPublishUsers(event.currentTarget.value === 'inherit' ? null : [])}>
      <option value="inherit">Наследовать</option><option value="explicit">Свой список (пустой запрещает)</option>
    </select></label>
    {publishUsers !== null ? selectUsers(publishUsers, setPublishUsers, 'Кто может публиковать') : null}
    </>}
    <div className="library-admin__policy-actions">
      <button className="button button--ghost" disabled={busy} type="button" onClick={()=>{setReadMode(folder.readMode??'');setReadUsers(folder.readUsers??[]);setUploadUsers(folder.uploadUsers);setPublishUsers(folder.publishUsers);setConfirmed(false)}}>Отменить правки</button>
      <button className="button button--primary" disabled={busy || usersLoading || loadError || (folder.replaced && !confirmed)} type="submit">Сохранить права</button>
    </div>
  </form>
  {manageEnabled&&<form className="external-libraries__policy library-admin__management-acl" onSubmit={event=>{event.preventDefault();if(!busy&&!usersLoading&&!loadError&&!folder.replaced)saveManage(manageUsers)}}>
    <h4>Отдельные права управления</h4>
    <p className="library-admin__hint">Чтение и управление — отдельные разрешения. Пустой список запрещает управление; наследование не выдаёт новые права.</p>
    {folder.replaced&&<p className="library-admin__hint">Папка заменена. Сначала подтвердите обычные права для новой папки.</p>}
    <label className="field">Управление файлами<select className="input" disabled={busy||usersLoading||loadError||folder.replaced} value={manageUsers===null?'inherit':'explicit'} onChange={event=>setManageUsers(event.currentTarget.value==='inherit'?null:[])}>
      <option value="inherit">Наследовать</option><option value="explicit">Свой список (пустой запрещает)</option>
    </select></label>
    {manageUsers!==null?selectUsers(manageUsers,setManageUsers,'Кто может управлять файлами'):null}
    <div className="library-admin__policy-actions">
     <button className="button button--ghost" type="button" disabled={busy} onClick={()=>setManageUsers(folder.manageUsers??null)}>Отменить правки</button>
     <button className="button button--primary" type="submit" disabled={busy||usersLoading||loadError||folder.replaced}>Сохранить права управления</button>
    </div>
  </form>}
  </>
}
