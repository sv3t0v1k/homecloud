import { useState } from 'react'
import { formatBytes } from '../ui/formatBytes'
import { Icon } from '../ui/Icon'
import { NfsCaptureUploadForm } from './NfsCaptureUpload'
import { useNfsCaptureDiscovery } from './nfsCaptureDiscoveryContext'

export function NfsCaptureCenter({ ownerId, live }: { ownerId: string; live: ReadonlyMap<string, string> }) {
  const { targets, rows, checking, refresh } = useNfsCaptureDiscovery()
  const [selection, setSelection] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  if (!targets.length) return null
  const selected = selection && targets.includes(selection) ? selection : null
  return <section className="transfer-downloads transfer-nas" aria-label="Загрузки NAS">
    <h3>Загрузки NAS</h3>
    {selected ? <>
      <button className="button button--ghost" disabled={busy} type="button" onClick={() => { setSelection(null); refresh() }}>Назад к передачам NAS</button>
      <NfsCaptureUploadForm key={selected} path={selected} ownerId={ownerId} onBusyChange={setBusy} onUploaded={refresh} />
    </> : <>
      {checking && <p role="status">Проверяем загрузки NAS…</p>}
      {!checking && rows !== null && (rows.every(x => x.receipts?.length === 0) ? <p className="muted">{live.size ? 'Ожидаем подтверждение операции NAS.' : 'Нет незавершённых загрузок NAS.'}</p> : <ul>
        {rows.flatMap(row => row.receipts === null
          ? [<li className="transfer-nas-unavailable" key={row.target}><Icon name="warning"/><span>Папка NAS {targets.indexOf(row.target) + 1}: сведения недоступны</span></li>]
          : row.receipts.map(r => <li className="transfer-nas-row" key={row.target + ':' + r.operationId}>
            <Icon name="server"/>
            <div className="transfer-nas-details">
              <strong>{r.name}</strong>
              <p>{formatBytes(r.confirmedBytes)} / {formatBytes(r.size)} подтверждено на NAS{live.has(row.target + ':' + r.operationId) ? ' (последняя проверка)' : ''}</p>
              <small>{live.get(row.target + ':' + r.operationId) ?? (r.active ? 'Ожидает подтверждения' : r.state === 'uploading' ? 'Нужен исходный файл' : r.state === 'verifying' ? 'Проверка целостности' : 'Нужно проверить состояние')}</small>
            </div>
            <button className="button button--ghost" type="button" disabled={live.has(row.target + ':' + r.operationId)} onClick={() => setSelection(row.target)}>Открыть загрузки</button>
          </li>))}
      </ul>)}
      <button className="button button--ghost" disabled={checking} type="button" onClick={refresh}>Проверить загрузки NAS</button>
    </>}
  </section>
}
