import { ActivityPage } from './activity/ActivityPage'
import type { CollectionKind } from './ui/CollectionDialog'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Routes, Route, Navigate, Link, Outlet, useLocation, useNavigate, useOutletContext, useParams } from 'react-router-dom'

import { safeOperationError } from './files/operationErrors'
import { useDialogFocus } from './accessibility/useDialogFocus'
import { LoginPage } from './auth/LoginPage'
import { useSession } from './auth/SessionContext'
import { FileBrowserPage, FileWorkspaceProvider, UploadQueueProvider, TransferCenter, TransferLauncher } from './files/FileBrowserPage'
import { TrashPage } from './files/TrashPage'
import { ProtectedRoute } from './routing/ProtectedRoute'
import { Icon } from './ui/Icon'
import { WorkspaceDockProvider } from './ui/WorkspaceDock'
import { PreviewLayerProvider } from './ui/PreviewLayer'
import { LiquidCloseButton } from './ui/LiquidCloseButton'
import { AccountDialog } from './account/AccountDialog'
import { QuotaBadge } from './account/QuotaBadge'
import { InitialsAvatar } from './ui/InitialsAvatar'
import { LibraryGuestPage } from './external-libraries/LibraryGuestPage'
import { ExternalLibrariesPage, LibraryShelf, LibrariesOverviewPage } from './external-libraries/ExternalLibrariesPage'
import { PublicSharePage } from './sharing/PublicSharePage'
import { ReceivedFilesPage, ReceivedShelf } from './private-sharing/ReceivedFilesPage'
import { GlobalSearchPage } from './files/GlobalSearchPage'
import { SearchSessionProvider } from './files/useGlobalSearch'
import { HolidayDecorAuto, HolidayLogoDecorAuto } from './holidays/HolidayDecor'
import { FavoritesProvider } from "./favorites/FavoritesContext"
import { FavoritesPage } from "./favorites/FavoritesPage"
import { HolidayPreviewPage } from './holidays/HolidayPreviewPage'
import { WorkspaceHub, WorkspacePanel, HUB_PATH, type HubSection } from './workspace/WorkspaceHub'
import { WorkspaceAtmosphere } from './workspace/WorkspaceAtmosphere'

function App() {
  return (
    <div className="app-root">
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/share/:token" element={<PublicSharePage />} />
        <Route path="/library-share/:token" element={<LibraryGuestRoute />} />
        <Route element={<ProtectedRoute />}>
          <Route path="/files" element={<FileBrowserLayout />}>
            <Route index element={<DirectoryRoute root />} />
            <Route path="home" element={<WorkspaceHub />} />
            <Route path="personal" element={<DirectoryRoute personal />} />
            <Route path="folders/:folderId" element={<DirectoryRoute />} />
            <Route path="trash" element={<DirectoryRoute />} />
            <Route path="favorites" element={<FavoritesPage />} />
            <Route path="activity" element={<ActivityPage />} />
            <Route path="search" element={<GlobalSearchPage />} />
            <Route path="received" element={<ReceivedFilesPage />} />
            <Route path="received/:grantId/:folderId" element={<ReceivedFilesPage />} />
            <Route path="libraries" element={<LibrariesOverview />} />
            <Route path="libraries/:libraryId" element={<LibraryDirectoryRoute />} />
            <Route path="preview/holidays" element={<HolidayPreviewPage />} />
          </Route>
        </Route>
        <Route path="/" element={<Navigate to={HUB_PATH} replace />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </div>
  )
}

function LibraryGuestRoute() {
  const { token } = useParams()
  return <LibraryGuestPage key={token} />
}

function NotFoundPage() {
  return (
    <div className="not-found-page">
      <div className="empty-state">
        <Icon name="cloud" />
        <h2>Страница не найдена</h2>
        <p>Такого адреса в HomeCloud нет. Возможно, ссылка устарела.</p>
        <Link className="text-link" to="/files">К моим файлам</Link>
      </div>
    </div>
  )
}

function LibraryDirectoryRoute() {
  const { libraryId } = useParams()
  const { user } = useSession()
  const { libraryRevision } = useOutletContext<{ libraryRevision: number }>()
  return <ExternalLibrariesPage key={`${user?.id}:${libraryId}:${libraryRevision}`} libraryId={libraryId!} />
}

function DirectoryRoute({ root = false, personal = false }: { root?: boolean; personal?: boolean }) {
  const { revision, libraryRevision, hubMode } = useOutletContext<{ revision: number; libraryRevision: number; hubMode: boolean }>()
  return <FileBrowserPage revision={revision} rootContent={root && !personal && !hubMode ? <><ReceivedShelf/><LibraryShelf key={libraryRevision} /></> : undefined} />
}

function LibrariesOverview() {
  const { libraryRevision } = useOutletContext<{ libraryRevision: number }>()
  return <LibrariesOverviewPage key={libraryRevision} />
}

function useOffline(): boolean {
  const [offline, setOffline] = useState(() => typeof navigator !== 'undefined' && !navigator.onLine)
  useEffect(() => {
    const goOffline = () => setOffline(true)
    const goOnline = () => setOffline(false)
    window.addEventListener('offline', goOffline)
    window.addEventListener('online', goOnline)
    return () => {
      window.removeEventListener('offline', goOffline)
      window.removeEventListener('online', goOnline)
    }
  }, [])
  return offline
}

function FileBrowserLayout() {
  const session = useSession()
  const navigate = useNavigate()
  const location = useLocation()
  const home = location.pathname === HUB_PATH
  const trash = location.pathname === '/files/trash'
  const [hubVisited, setHubVisited] = useState(location.pathname === HUB_PATH || location.pathname === '/files/personal' || Boolean(location.state?.workspaceHub))
  const hubMode = hubVisited || location.pathname === HUB_PATH || location.pathname === '/files/personal' || Boolean(location.state?.workspaceHub)
  useEffect(() => { if (location.pathname === HUB_PATH || location.pathname === '/files/personal' || location.state?.workspaceHub) setHubVisited(true) }, [location.pathname, location.state])
  const panelSection: HubSection | null = location.pathname === '/files/personal' || (hubMode && (location.pathname === '/files' || location.pathname.startsWith('/files/folders/'))) ? 'mine' : location.pathname.startsWith('/files/received') ? 'received' : location.pathname.startsWith('/files/libraries') ? 'libraries' : null
  const received = location.pathname === '/files/received' || location.pathname.startsWith('/files/received/')
  const [accountOpen, setAccountOpen] = useState(false)
  const [collection, setCollection] = useState<CollectionKind | null>(null)
  const [transferVisited, setTransferVisited] = useState(false)
  const [trashOpen, setTrashOpen] = useState(trash)
  const [revision, setRevision] = useState(0)
  const [libraryRevision, setLibraryRevision] = useState(0)
  const backgroundRef = useRef<HTMLDivElement>(null)
  const [dockHost, setDockHost] = useState<HTMLDivElement | null>(null)
  const [previewHost, setPreviewHost] = useState<HTMLDivElement | null>(null)
  const offline = useOffline()
  const [compactTransfers, setCompactTransfers] = useState(() => Boolean(window.matchMedia?.('(max-width: 900px)').matches))
  useEffect(() => {
    const media = window.matchMedia?.('(max-width: 900px)')
    if (!media) return
    const resize = () => setCompactTransfers(media.matches)
    media.addEventListener?.('change', resize)
    return () => media.removeEventListener?.('change', resize)
  }, [])
  useEffect(() => { if (trash) setTrashOpen(true) }, [trash])
  const modalOpen = accountOpen || trashOpen || collection !== null
  useEffect(() => { setCollection(null) }, [location.key])
  function openCollection(kind: CollectionKind) {
    if (!accountOpen && !trashOpen && location.pathname !== '/files/' + kind) {
      if (kind === 'transfers') setTransferVisited(true)
      setCollection(kind)
    }
  }
  // Engage inert after the dialog captures its opener. Release it in the
  // layout phase, before the focus trap's passive cleanup restores focus.
  useEffect(() => {
    if (modalOpen && backgroundRef.current) backgroundRef.current.inert = true
  }, [modalOpen])
  useLayoutEffect(() => {
    const frame = backgroundRef.current
    return () => { if (frame && modalOpen) frame.inert = false }
  }, [modalOpen])

  const closeTrash = useCallback(() => { setTrashOpen(false); setRevision((value) => value + 1); if (trash) navigate('/files', { replace: true }) }, [navigate, trash])
  return <SearchSessionProvider key={session.user?.id ?? 0} ownerId={session.user?.id ?? 0}><WorkspaceDockProvider host={dockHost}><UploadQueueProvider centerMode ownerId={session.user?.id ?? 0}><FileWorkspaceProvider><FavoritesProvider><PreviewLayerProvider host={previewHost}>
    <div className="app-shell ux-v2">
      {offline ? (
        <div className="offline-banner" role="status">
          <Icon name="warning" />
          <span>Нет соединения. Новые действия могут завершиться ошибкой — проверьте сеть.</span>
        </div>
      ) : null}
      <div className="app-frame" ref={backgroundRef}>
        <a className="skip-link" href="#workspace">Перейти к содержимому</a>
        <Navbar onOpenAccount={() => setAccountOpen(true)} onOpenCollection={openCollection} compactTransfers={compactTransfers} accountOpen={accountOpen} collection={collection} />
        <main className={home ? "workspace workspace--hub" : "workspace"} id="workspace" tabIndex={-1}><WorkspaceAtmosphere active={home} />{panelSection ? <WorkspacePanel section={panelSection}><Outlet context={{ revision, libraryRevision, openCollection, hubMode }} /></WorkspacePanel> : <Outlet context={{ revision, libraryRevision, openCollection, hubMode }} />}</main>
        <div className="workspace-dock" ref={setDockHost}>
          {compactTransfers && <TransferLauncher compact expanded={collection === "transfers"} onOpen={() => openCollection("transfers")} />}
          {!received&&<button aria-label="Открыть корзину" className="trash-launcher" onClick={(event) => { event.currentTarget.focus(); setTrashOpen(true) }} type="button"><Icon name="trash" height={25} width={25} /><span aria-hidden="true" className="trash-launcher-tooltip">Корзина</span></button>}
        </div>
      </div>
      {trashOpen ? <TrashDialog onClose={closeTrash} /> : null}
      {collection === "activity" ? <ActivityPage onClose={() => setCollection(null)} /> : null}
      {collection === "favorites" ? <FavoritesPage onClose={() => setCollection(null)} /> : null}
      {transferVisited ? <TransferCenter ownerId={session.user?.id} open={collection === "transfers"} onClose={() => setCollection(null)} /> : null}
      {accountOpen ? <AccountDialog onClose={() => setAccountOpen(false)} onLibrariesChanged={() => setLibraryRevision(value => value + 1)} /> : null}
      <HolidayDecorAuto />
      <div className="preview-layer" ref={setPreviewHost} />
    </div>
  </PreviewLayerProvider></FavoritesProvider></FileWorkspaceProvider></UploadQueueProvider></WorkspaceDockProvider></SearchSessionProvider>
}

function TrashDialog({ onClose }: { onClose(): void }) {
  const [confirming, setConfirming] = useState(false)
  const ref = useDialogFocus(onClose, undefined, !confirming)
  const closingAnimation = useRef<Animation | null>(null)
  const animateClose = useCallback(() => {
    if (closingAnimation.current) return
    const overlay = ref.current?.closest<HTMLElement>('.dialog-overlay')
    if (!overlay || typeof overlay.animate !== 'function' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      onClose()
      return
    }
    try {
      const animation = overlay.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: 450, easing: 'cubic-bezier(.4,0,.3,1)', fill: 'both',
      })
      closingAnimation.current = animation
      const finish = () => { if (closingAnimation.current === animation) onClose() }
      void animation.finished.then(finish, finish)
    } catch { onClose() }
  }, [onClose, ref])
  useEffect(() => () => {
    const animation = closingAnimation.current
    closingAnimation.current = null
    animation?.cancel()
  }, [])
  useEffect(() => {
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = overflow }
  }, [])
  return <div className="dialog-overlay"><div aria-label="Корзина" aria-modal="true" className="dialog-surface trash-dialog" ref={ref} role="dialog" tabIndex={-1}>
    <div className="dialog-header"><h2 id="trash-dialog-heading">Корзина</h2><LiquidCloseButton aria-label="Закрыть корзину" onClick={onClose} /></div>
    <TrashPage embedded onConfirmationChange={setConfirming} onAutoClose={animateClose} />
  </div></div>
}

function Navbar({ onOpenAccount, onOpenCollection, compactTransfers, accountOpen, collection }: { onOpenAccount(): void; onOpenCollection(kind: CollectionKind): void; compactTransfers: boolean; accountOpen: boolean; collection: CollectionKind | null }) {
  const session = useSession()
  const location = useLocation()
  const [loggingOut, setLoggingOut] = useState(false)
  const [logoutError, setLogoutError] = useState<string | null>(null)

  const [searchOpen, setSearchOpen] = useState(false)
  const searchLauncher = useRef<HTMLButtonElement>(null)
  const searchPanel = useRef<HTMLDivElement>(null)
  const searchReturnFocus = useRef<HTMLElement | null>(null)

  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    const previous = searchReturnFocus.current
    searchReturnFocus.current = null
    if (previous?.isConnected && !previous.matches(':disabled') && !previous.closest('[inert], [hidden]')) {
      previous.focus({ preventScroll: true })
      if (document.activeElement === previous) return
    }
    searchLauncher.current?.focus()
  }, [])

  function openSearch() {
    // Preserve compatibility with existing saved search URLs.
    if (location.pathname === '/files/search') {
      document.getElementById('global-search-query')?.focus()
      return
    }
    searchReturnFocus.current = searchLauncher.current
    setSearchOpen(true)
  }

  useEffect(() => {
    searchReturnFocus.current = null
    setSearchOpen(false)
  }, [location.key])

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      const target = event.target
      if (event.defaultPrevented || event.altKey ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== 'k' ||
        (target instanceof HTMLElement &&
          target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]')) ||
        document.querySelector('[aria-modal="true"]')) return

      event.preventDefault()

      if (location.pathname === '/files/search') {
        document.getElementById('global-search-query')?.focus()
      } else if (!searchOpen) {
        const active = document.activeElement
        searchReturnFocus.current = target instanceof HTMLElement && active instanceof HTMLElement && active === target
          ? active
          : searchLauncher.current
        setSearchOpen(true)
      }
    }

    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [location.pathname, searchOpen])

  useEffect(() => {
    if (!searchOpen) return

    function outside(event: PointerEvent) {
      if (document.querySelector('[aria-modal="true"]')) return
      if (!(event.target instanceof Node)) return

      if (!searchPanel.current?.contains(event.target) &&
          !searchLauncher.current?.contains(event.target)) {
        searchReturnFocus.current = null
        setSearchOpen(false)
      }
    }

    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented ||
          document.querySelector('[aria-modal="true"]')) return

      event.preventDefault()
      closeSearch()
    }

    document.addEventListener('pointerdown', outside)
    window.addEventListener('keydown', escape)

    return () => {
      document.removeEventListener('pointerdown', outside)
      window.removeEventListener('keydown', escape)
    }
  }, [closeSearch, searchOpen])

  async function handleLogout() {
    if (loggingOut) return
    setLoggingOut(true)
    setLogoutError(null)
    try {
      await session.logout()
    } catch (caught) {
      setLogoutError(
        safeOperationError(caught, 'Не удалось выйти. Повторите попытку.'),
      )
    } finally {
      setLoggingOut(false)
    }
  }

  return (
    <>
    <header className="topbar">
      <Link className="brand" to={HUB_PATH} aria-label="HomeCloud"><span className="brand-mark"><Icon name="cloud" /><HolidayLogoDecorAuto /></span><span>HomeCloud</span></Link>
      <div className="spotlight-launcher-slot">
        <button
          className="global-search-launcher button button--ghost"
          aria-label="Поиск во всех файлах"
          aria-keyshortcuts="Control+k Meta+k"
          aria-expanded={searchOpen}
          aria-controls={searchOpen ? 'homecloud-spotlight' : undefined}
          ref={searchLauncher}
          onClick={() => searchOpen ? closeSearch() : openSearch()}
          type="button"
        >
          <Icon name="search" />
          <span className="spotlight-launcher-label">Поиск</span>
        </button>
      </div>
      <div className="account-area">
        <button className="button button--ghost favorites-nav liquid-topbar-button liquid-topbar-favorites" aria-label="Избранное" aria-current={location.pathname === "/files/favorites" ? "page" : undefined} type="button" aria-haspopup="dialog" aria-expanded={collection === "favorites"} onClick={event => { closeSearch(); event.currentTarget.focus(); onOpenCollection("favorites") }}><Icon name="star" /><span className="liquid-topbar-label" aria-hidden="true">Избранное</span></button>
        <button className="button button--ghost liquid-topbar-button liquid-topbar-activity" aria-label="Недавние и история" aria-current={location.pathname === "/files/activity" ? "page" : undefined} type="button" aria-haspopup="dialog" aria-expanded={collection === "activity"} onClick={event => { closeSearch(); event.currentTarget.focus(); onOpenCollection("activity") }}><Icon name="clock"/><span className="liquid-topbar-label" aria-hidden="true">Активность</span></button>
        {!compactTransfers && <TransferLauncher expanded={collection === "transfers"} onOpen={() => { closeSearch(); onOpenCollection("transfers") }} />}
        {session.status === 'authenticated' ? <QuotaBadge key={session.user?.id} /> : null}
        {session.status === 'authenticated' ? (
          <button
            aria-label={`Открыть аккаунт: ${session.user.name}`}
            className="button button--ghost liquid-topbar-button liquid-topbar-account"
            aria-haspopup="dialog"
            aria-expanded={accountOpen}
            onClick={(event) => {
              event.currentTarget.focus()
              onOpenAccount()
            }}
            type="button"
          >
            <InitialsAvatar name={session.user.name || session.user.email} />
            <span className="liquid-topbar-label">
              {session.user.name}
            </span>
          </button>
        ) : null}
        {logoutError ? <span className="inline-alert" role="alert">{logoutError}</span> : null}

        <button
          className="button button--ghost liquid-topbar-button liquid-topbar-logout"
          aria-label={loggingOut ? 'Выходим…' : 'Выйти'}
          disabled={loggingOut}
          onClick={() => void handleLogout()}
          type="button"
        >
          <Icon name="logout" />
          <span className="liquid-topbar-label">
            {loggingOut ? 'Выходим…' : 'Выйти'}
          </span>
        </button>
      </div>
    </header>
    {searchOpen ? (
      <div
        className="spotlight-panel"
        id="homecloud-spotlight"
        ref={searchPanel}
      >
        <GlobalSearchPage onClose={closeSearch} />
      </div>
    ) : null}
    </>
  )
}

export default App
