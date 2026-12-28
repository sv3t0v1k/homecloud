import { useRef, type MouseEvent, type PointerEvent, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { Icon } from '../ui/Icon'
import { morphWorkspace } from './workspace-motion'
import './workspace-hub.css'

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
