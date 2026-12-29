import { useRef, useSyncExternalStore, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
import { Link, useNavigate, useOutletContext } from 'react-router-dom'
import { Icon } from '../ui/Icon'
import { useSession } from '../auth/SessionContext'
import { readNfsAppendTargets } from '../external-libraries/nfsAppendRecoveryTargets'
import { listPendingManagement, managementEvent } from '../external-libraries/libraryManagement'
import { morphWorkspace } from './workspace-motion'
import './workspace-hub.css'
import type { WorkspaceAvailability } from './useWorkspaceAvailability'

export const HUB_PATH = '/files/home'
export type HubSection = 'mine' | 'received' | 'libraries'
const sections = [
  { id: 'mine', name: 'Мои файлы', summary: 'Личное хранилище', icon: 'folder', to: '/files/personal' },
  { id: 'received', name: 'Доступно мне', summary: 'Файлы и папки других пользователей', icon: 'user', to: '/files/received' },
  { id: 'libraries', name: 'Библиотеки', summary: 'Внешние хранилища', icon: 'server', to: '/files/libraries' },
] as const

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

function subscribeRecovery(change: () => void) {
  const events = ['focus', 'storage', 'homecloud:nfs-append-target', managementEvent]
  for (const event of events) window.addEventListener(event, change)
  return () => { for (const event of events) window.removeEventListener(event, change) }
}

export function WorkspaceHub() {
  const { availability } = useOutletContext<{ availability: WorkspaceAvailability }>()
  const { user } = useSession()
  const recovery = useSyncExternalStore(subscribeRecovery, () => Boolean(user && (
    readNfsAppendTargets(String(user.id)).length || listPendingManagement(String(user.id)).length
  )))
  const pending = availability.received === 'pending' || availability.libraries === 'pending'
  const visible = sections.filter(section => section.id === 'mine' || (availability[section.id] !== 'empty' && availability[section.id] !== 'pending'))
  return <section className="workspace-hub" aria-label="Хранилище">
    <div className="workspace-glass-grid" data-count={visible.length}>{visible.map(section => <GlassTile key={section.id} section={section}/>)}</div>
    {pending && <p className="workspace-access-status" role="status">Проверяем доступ…</p>}
    {availability.libraries === 'empty' && recovery && <div className="workspace-access-status"><Link className="text-link" to="/files/libraries" state={{workspaceHub:true}}>Проверить операции библиотек</Link></div>}
  </section>
}

export function WorkspacePanel({ section, children, availability }: { section: HubSection; children: ReactNode; availability: WorkspaceAvailability }) {
  const navigate = useNavigate()
  return <div className="workspace-panel-shell">
    <Link to={HUB_PATH} className="workspace-hub-back" onClick={event => { if (!plainClick(event)) return; event.preventDefault(); if (section !== 'mine' && (availability[section] === 'pending' || availability[section] === 'empty')) navigate(HUB_PATH); else morphWorkspace(section, 'tile', () => navigate(HUB_PATH)) }}><Icon name="arrow-left"/>Хранилище</Link>
    <div className="workspace-glass-panel" data-workspace-panel={section}><div className="workspace-panel-content">{children}</div></div>
  </div>
}
