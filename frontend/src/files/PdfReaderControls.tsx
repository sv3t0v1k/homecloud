import { useEffect, useId, useRef, useState } from 'react'
import { Icon } from '../ui/Icon'

interface Props {
  page: number; count: number; draft: string; setDraft(value: string): void; go(page: number): void
  zoom: number | null; effectiveZoom: number; canZoomIn: boolean; canZoomOut: boolean
  zoomIn(): void; zoomOut(): void; setZoom(scale: number | null): void
  automatic: boolean; setAutomatic(): void; continuous: boolean; toggleContinuous(): void
}

export function PdfReaderControls({page, count, draft, setDraft, go, zoom, effectiveZoom,
  canZoomIn, canZoomOut, zoomIn, zoomOut, setZoom, automatic, setAutomatic, continuous, toggleContinuous}: Props) {
  const [open, setOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const pageRef = useRef<HTMLInputElement>(null)
  const formId = useId()
  const menuId = useId()
  const edited = draft !== String(page)
  const percentage = `${Math.round(effectiveZoom * 100)}\u202f%`
  const scaleLabel = automatic ? 'Авто' : zoom === null ? 'По ширине' : percentage
  useEffect(() => {
    if (!open) return
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismissOutside)
    return () => document.removeEventListener('pointerdown', dismissOutside)
  }, [open])
  return <div className="ql-readerbar" role="group" aria-label="Управление PDF">
    <div className="ql-pages" role="group" aria-label="Страницы PDF">
      <button className="ql-command" type="button" disabled={page === 1} onClick={() => go(page - 1)}
        aria-label="Предыдущая страница" title="Предыдущая страница"><Icon name="chevron-left" /></button>
      <form className="ql-page-form" data-digits={String(count).length} id={formId} onSubmit={event => {
        event.preventDefault()
        go(Number(draft))
        pageRef.current?.focus()
      }}>
        <label htmlFor={formId + '-page'}>Стр.</label>
        <input ref={pageRef} id={formId + '-page'} aria-label="Номер страницы" title="Введите номер и нажмите Enter"
          type="number" inputMode="numeric" min={1} max={count} step={1} value={draft}
          onChange={event => setDraft(event.target.value)} />
        <span className="pdf-page-total">из {count}</span>
      </form>
      {edited ? <button className="ql-command ql-apply-page" type="submit" form={formId} aria-label="Перейти" title="Перейти">
        <Icon name="enter" />
      </button> : <button className="ql-command" type="button" disabled={page === count} onClick={() => go(page + 1)}
        aria-label="Следующая страница" title="Следующая страница"><Icon name="chevron" /></button>}
    </div>
    <div className="ql-view-options" ref={menuRef}
      onBlur={event => {
        if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
      onKeyDown={event => {
        if (open && event.key === 'Escape') {
          event.preventDefault(); event.stopPropagation()
          setOpen(false); triggerRef.current?.focus()
        }
      }}>
      <button className="ql-view-trigger" type="button" ref={triggerRef} aria-controls={open ? menuId : undefined} aria-expanded={open}
        aria-label={`Настройки вида: ${scaleLabel}`} title="Масштаб и вид PDF" onClick={() => setOpen(value => !value)}>
        <Icon name="search" /><span>{percentage}</span><Icon className="ql-caret" name="chevron" />
      </button>
      {open && <div className="ql-view-panel" id={menuId} role="group" aria-label="Масштаб и вид PDF">
        <div className="ql-scale-row">
          <button type="button" className="ql-command" aria-disabled={!canZoomOut} onClick={() => canZoomOut && zoomOut()}
            aria-label="Уменьшить PDF" title="Уменьшить PDF"><Icon name="zoom-out" /></button>
          <span>{percentage}</span>
          <button type="button" className="ql-command" aria-disabled={!canZoomIn} onClick={() => canZoomIn && zoomIn()}
            aria-label="Увеличить PDF" title="Увеличить PDF"><Icon name="zoom-in" /></button>
        </div>
        <button type="button" className="ql-option" aria-label="Автомасштаб" title="Автомасштаб" aria-pressed={automatic}
          onClick={setAutomatic}><Icon name="page-single" />Автомасштаб{automatic && <Icon className="ql-check" name="check" />}</button>
        <button type="button" className="ql-option" aria-label="По ширине" title="По ширине" aria-pressed={!automatic && zoom === null}
          onClick={() => setZoom(null)}><Icon name="fit-width" />По ширине{!automatic && zoom === null && <Icon className="ql-check" name="check" />}</button>
        <button type="button" className="ql-option" aria-label="100%" title="100%" aria-pressed={zoom === 1}
          onClick={() => setZoom(1)}><Icon name="actual-size" />Исходный размер{zoom === 1 && <Icon className="ql-check" name="check" />}</button>
        <button type="button" className="ql-option ql-continuous" aria-pressed={continuous}
          aria-label={continuous ? 'Постранично' : 'Непрерывно'} title={continuous ? 'Постранично' : 'Непрерывно'}
          onClick={toggleContinuous}><Icon name="pages-continuous" />Непрерывно{continuous && <Icon className="ql-check" name="check" />}</button>
      </div>}
    </div>
  </div>
}
