import { useRef, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Icon } from '../ui/Icon'
import './workspace-hub.css'

export const HUB_PATH = '/files/home'
export type HubSection = 'mine' | 'received' | 'libraries'
const sections = [
  { id: 'mine', name: 'Мои файлы', summary: 'Личное хранилище', icon: 'folder', to: '/files/personal' },
  { id: 'received', name: 'Доступно мне', summary: 'Файлы и папки других пользователей', icon: 'user', to: '/files/received' },
  { id: 'libraries', name: 'Библиотеки', summary: 'Внешние хранилища', icon: 'server', to: '/files/libraries' },
] as const

type Transition = { ready: Promise<void>; finished: Promise<void>; skipTransition(): void }
type TransitionDoc = { startViewTransition?: (update: () => void | Promise<void>) => Transition }
let running: Transition | null = null
let sequence = 0

/** Wait for the real destination component, not a second file-list replica.
 * BrowserRouter can schedule its commit asynchronously; the snapshot needs
 * the actual mounted destination. No network request is awaited here. */
function waitForDestination(selector: string): Promise<void> {
  if (document.querySelector(selector)) return Promise.resolve()
  return new Promise(resolve => {
    const observer = new MutationObserver(() => { if (document.querySelector(selector)) finish() })
    const timer = window.setTimeout(finish, 450)
    function finish() { clearTimeout(timer); observer.disconnect(); resolve() }
    observer.observe(document.body, { childList: true, subtree: true })
  })
}

function morphWorkspace(section: HubSection, destination: 'panel' | 'tile', navigate: () => void) {
  const doc = document as unknown as TransitionDoc
  const selector = destination === 'panel' ? `[data-workspace-panel="${section}"]` : `[data-workspace-tile="${section}"]`
  const root = document.documentElement
  if (running) { running.skipTransition(); running = null }
  const stamp = ++sequence
  if (!doc.startViewTransition || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    delete root.dataset.workspaceMorph; delete root.dataset.workspaceDirection; navigate(); return
  }
  root.dataset.workspaceMorph = section
  root.dataset.workspaceDirection = destination === 'panel' ? 'open' : 'close'
  let committed = false
  const commit = () => { if (!committed) { committed = true; if (stamp === sequence) navigate() } }
  try {
    const transition = doc.startViewTransition(async () => {
      commit()
      if (stamp === sequence) await waitForDestination(selector)
    })
    running = transition
    void transition.ready.catch(() => undefined)
    const interrupt = () => transition.skipTransition()
    document.addEventListener('keydown', interrupt, { once: true, capture: true })
    const finish = () => {
      document.removeEventListener('keydown', interrupt, true)
      if (stamp !== sequence) return
      running = null
      // Reveal live content, rather than a stale loading-state snapshot, only
      // after the glass has reached its actual destination bounds.
      if (destination === 'panel') {
        const panel = document.querySelector<HTMLElement>(selector)
        if (panel) {
          panel.dataset.workspaceReveal = 'true'
          const clear = () => { delete panel.dataset.workspaceReveal }
          window.setTimeout(clear, 350)
        }
      }
      delete root.dataset.workspaceMorph
      delete root.dataset.workspaceDirection
      commit()
    }
    void transition.finished.then(finish, finish)
  } catch { delete root.dataset.workspaceMorph; delete root.dataset.workspaceDirection; commit() }
}

function plainClick(event: MouseEvent<HTMLAnchorElement>) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && !event.defaultPrevented
}

function GlassTile({ section }: { section: typeof sections[number] }) {
  const navigate = useNavigate()
  const ref = useRef<HTMLAnchorElement>(null)
  function light(event: PointerEvent<HTMLAnchorElement>) {
    if (event.pointerType !== 'mouse') return
    const bounds = event.currentTarget.getBoundingClientRect()
    event.currentTarget.style.setProperty('--light-x', `${(event.clientX - bounds.left) / bounds.width * 100}%`)
    event.currentTarget.style.setProperty('--light-y', `${(event.clientY - bounds.top) / bounds.height * 100}%`)
  }
  return <Link ref={ref} to={section.to} state={{ workspaceHub: true }} className="workspace-glass-tile" data-workspace-tile={section.id}
    onPointerMove={light} onPointerLeave={() => { ref.current?.style.removeProperty('--light-x'); ref.current?.style.removeProperty('--light-y') }}
    onClick={event => { if (!plainClick(event)) return; event.preventDefault(); morphWorkspace(section.id, 'panel', () => navigate(section.to, { state: { workspaceHub: true } })) }}>
    <span className="workspace-glass-relief" aria-hidden="true"><span className="workspace-glass-core"><Icon name={section.icon}/></span></span>
    <span className="workspace-glass-copy"><strong>{section.name}</strong><small>{section.summary}</small></span>
    <span className="workspace-glass-arrow" aria-hidden="true"><Icon name="chevron"/></span>
  </Link>
}

export function WorkspaceHub() {
  return <section className="workspace-hub" aria-labelledby="workspace-hub-title">
    <div className="workspace-hub-heading"><h1 id="workspace-hub-title">Хранилище</h1><p>Выберите раздел</p></div>
    <div className="workspace-glass-grid">{sections.map(section => <GlassTile key={section.id} section={section}/>)}</div>
  </section>
}

export function WorkspacePanel({ section, children }: { section: HubSection; children: ReactNode }) {
  const navigate = useNavigate()
  return <div className="workspace-panel-shell">
    <Link to={HUB_PATH} className="workspace-hub-back" onClick={event => { if (!plainClick(event)) return; event.preventDefault(); morphWorkspace(section, 'tile', () => navigate(HUB_PATH)) }}><Icon name="arrow-left"/>Хранилище</Link>
    <div className="workspace-glass-panel" data-workspace-panel={section}><div className="workspace-panel-content">{children}</div></div>
  </div>
}
