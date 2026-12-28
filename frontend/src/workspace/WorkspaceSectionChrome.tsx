import type { ComponentProps, ReactNode, Ref } from 'react'
import { Icon } from '../ui/Icon'
import './workspace-section.css'

export function WorkspacePageHeader({ title, description, id, headingRef, actions, actionsClassName = '' }: {
  title: string; description?: string; id: string; headingRef?: Ref<HTMLHeadingElement>; actions?: ReactNode; actionsClassName?: string
}) {
  return <header className="files-page-header workspace-section-header">
    <div className="page-heading">
      <h2 id={id} ref={headingRef} tabIndex={headingRef ? -1 : undefined}>{title}</h2>
      {description ? <p className="workspace-section-description">{description}</p> : null}
    </div>
    {actions ? <div className={`files-toolbar ${actionsClassName}`.trim()}>{actions}</div> : null}
  </header>
}

/** The state, permissions and available controls still belong to each
 * directory. This is only the shared visual and accessible chrome. */
export function WorkspaceDirectoryToolbar({ summary, children, compact, secondary = false }: {
  summary: ReactNode; children: ReactNode; compact?: boolean; secondary?: boolean
}) {
  return <div className="directory-controls workspace-section-controls">
    <div className="directory-toolbar">
      <p className="muted">{summary}</p>
      <div className={`directory-tools${secondary ? ' workspace-secondary-tools' : ''}`} data-compact={secondary ? undefined : compact}>{children}</div>
    </div>
  </div>
}

export function WorkspaceNameFilter({ value, onChange, compact = false, label = 'Фильтр по имени', maxLength }: {
  value: string; onChange(value: string): void; compact?: boolean; label?: string; maxLength?: number
}) {
  return <label className="directory-filter">
    <Icon name="search" />
    <input type="search" className="directory-filter-input" aria-label={label} placeholder={compact ? 'Фильтр' : 'Фильтр по имени'} value={value}
      maxLength={maxLength} onChange={event=>onChange(event.target.value)} />
    {value ? <button aria-label="Очистить фильтр" className="icon-button directory-filter-clear" type="button" onClick={()=>onChange('')}><Icon name="close"/></button> : null}
  </label>
}

export function WorkspaceRefreshButton({ onRefresh, busy = false }: { onRefresh():void; busy?:boolean }) {
  return <button className="icon-button workspace-section-refresh" type="button" aria-label="Обновить список" title="Обновить список" disabled={busy} onClick={onRefresh}><Icon name="refresh"/></button>
}

export function WorkspaceEmptyState({ icon, title, description, action, status = false }: {
  icon: ComponentProps<typeof Icon>['name']; title:string; description?:string; action?:ReactNode; status?:boolean
}) {
  return <div className="empty-state workspace-section-empty" role={status ? 'status' : undefined}>
    <Icon name={icon}/>
    <h3>{title}</h3>
    {description ? <p>{description}</p> : null}
    {action}
  </div>
}
