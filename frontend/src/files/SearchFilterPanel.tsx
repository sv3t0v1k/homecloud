import { useState } from 'react'
import { normalizeSearchFilters, SEARCH_TYPES } from './searchApi'
import type { SearchFilters, SearchType } from './searchTypes'

function localDateTime(value?: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
  return local.toISOString().slice(0, 16)
}

export function SearchFilterPanel({ applied, disabled, onApply, onClose }: {
  applied?: SearchFilters
  disabled: boolean
  onApply: (value: SearchFilters) => boolean
  onClose: () => void
}) {
  const [draft, setDraft] = useState<SearchFilters>({ ...applied })
  const [error, setError] = useState(false)
  const [datePreset, setDatePreset] = useState(false)
  const [showSizeRange, setShowSizeRange] = useState(() => (
    applied?.maxBytes !== undefined || (applied?.minBytes !== undefined && applied.minBytes !== '1073741825')
  ))
  const [showDateRange, setShowDateRange] = useState(() => !!applied?.modifiedFrom || !!applied?.modifiedBefore)
  const folder = draft.type === 'folder'

  function change<K extends keyof SearchFilters>(key: K, value: SearchFilters[K]) {
    setDraft(old => ({ ...old, [key]: value }))
    setError(false)
  }

  function chooseType(type?: SearchType) {
    setDraft(old => ({ ...old, type, ...(type === 'folder' ? { ext: undefined, minBytes: undefined, maxBytes: undefined } : {}) }))
    setError(false)
  }

  function setDate(key: 'modifiedFrom' | 'modifiedBefore', value: string) {
    setDatePreset(false)
    const date = new Date(value)
    change(key, value && Number.isFinite(date.getTime()) ? date.toISOString() : undefined)
  }

  function apply() {
    // Capture one absolute interval at Apply, not at each page.
    const now = new Date()
    const candidate = datePreset ? {
      ...draft, modifiedFrom: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString(),
      modifiedBefore: now.toISOString(),
    } : draft
    const clean = normalizeSearchFilters(candidate)
    if (!clean) { setError(true); return }
    if (onApply(clean)) onClose()
  }

  return <section id="search-filter-panel" className="search-filter-panel" aria-label="Параметры фильтров" onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose() }
    // Enter within a filter editor applies the whole draft, not the outer search form.
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement) { event.preventDefault(); if (!disabled) apply() }
  }}>
    <fieldset><legend>Тип <small>по расширению</small></legend>
      <div className="search-filter-choices">
        <button type="button" aria-pressed={!draft.type} onClick={() => chooseType()}>Любой</button>
        {Object.entries(SEARCH_TYPES).map(([type, label]) => <button key={type} type="button" aria-pressed={draft.type === type} onClick={() => chooseType(type as SearchType)}>{label}</button>)}
      </div>
      <label className="search-filter-input">Точное расширение
        <input value={draft.ext ?? ''} disabled={folder} placeholder="pdf, mp4…" maxLength={16} onChange={event => change('ext', event.target.value.replace(/^\./, '').toLowerCase() || undefined)} />
      </label>
      <p className="search-filter-scope-note">Фильтры ищут файлы. Для папок выберите тип «Папки».</p>
    </fieldset>
    <fieldset disabled={folder}><legend>Размер</legend>
      <div className="search-filter-choices">
        <button type="button" aria-pressed={!showSizeRange && draft.minBytes === '1073741825' && !draft.maxBytes} onClick={() => { setShowSizeRange(false); setDraft(old => ({ ...old, minBytes: '1073741825', maxBytes: undefined })); setError(false) }}>Более 1 ГБ</button>
        <button type="button" aria-pressed={!showSizeRange && draft.minBytes === undefined && draft.maxBytes === undefined} onClick={() => { setShowSizeRange(false); setDraft(old => ({ ...old, minBytes: undefined, maxBytes: undefined })); setError(false) }}>Любой</button>
        <button type="button" aria-pressed={showSizeRange} onClick={() => setShowSizeRange(true)}>Диапазон размера</button>
      </div>
      {showSizeRange ? <div className="search-filter-range">
        <label className="search-filter-input">От, байт<input inputMode="numeric" maxLength={19} value={draft.minBytes ?? ''} onChange={event => change('minBytes', event.target.value || undefined)} /></label>
        <label className="search-filter-input">До, байт<input inputMode="numeric" maxLength={19} value={draft.maxBytes ?? ''} onChange={event => change('maxBytes', event.target.value || undefined)} /></label>
      </div> : null}
    </fieldset>
    <fieldset><legend>Изменён <small>дата в облаке</small></legend>
      <div className="search-filter-choices">
        <button type="button" aria-pressed={datePreset} onClick={() => { setShowDateRange(false); setDatePreset(true); setDraft(old => ({ ...old, modifiedFrom: undefined, modifiedBefore: undefined })); setError(false) }}>Последние 30 дней</button>
        <button type="button" aria-pressed={!showDateRange && !datePreset && !draft.modifiedFrom && !draft.modifiedBefore} onClick={() => { setShowDateRange(false); setDatePreset(false); setDraft(old => ({ ...old, modifiedFrom: undefined, modifiedBefore: undefined })); setError(false) }}>Любая дата</button>
        <button type="button" aria-pressed={showDateRange} onClick={() => { setDatePreset(false); setShowDateRange(true) }}>Диапазон дат</button>
      </div>
      {showDateRange ? <div className="search-filter-range">
        <label className="search-filter-input">С, включительно<input type="datetime-local" value={datePreset ? '' : localDateTime(draft.modifiedFrom)} onChange={event => setDate('modifiedFrom', event.target.value)} /></label>
        <label className="search-filter-input">До, не включительно<input type="datetime-local" value={datePreset ? '' : localDateTime(draft.modifiedBefore)} onChange={event => setDate('modifiedBefore', event.target.value)} /></label>
      </div> : null}
    </fieldset>
    {error ? <p className="search-help is-error" role="alert">Проверьте расширение и границы размера или даты.</p> : null}
    <div className="search-filter-actions">
      <button type="button" className="button button--ghost" onClick={onClose}>Отмена</button>
      <button type="button" className="button button--primary" disabled={disabled} onClick={apply}>Применить фильтры</button>
    </div>
  </section>
}
