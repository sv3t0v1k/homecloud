import { Icon } from '../ui/Icon'

export function ObjectName({ name, onOpen }: { name: string; onOpen(): void }) {
  return <button className="file-name" type="button" title={name}
    onClick={(event) => {
      // Native keyboard and assistive-technology activation produces a click with detail 0.
      if (event.detail === 0) {
        event.stopPropagation()
        onOpen()
      }
    }}
    onDoubleClick={(event) => { event.currentTarget.focus(); onOpen() }}
  ><span>{name}</span></button>
}

export function OpenObjectButton({ icon, label, onOpen }: { icon: 'chevron' | 'preview'; label: string; onOpen(): void }) {
  return <button className="icon-button open-object" type="button" aria-label={label} title={label} onClick={event => { event.currentTarget.focus(); onOpen() }}><Icon name={icon} /></button>
}
