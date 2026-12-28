import { useEffect, useId, useRef, useState } from 'react'
import { useDialogFocus } from '../accessibility/useDialogFocus'
import { apiRequest } from '../api/client'
import { LiquidCloseButton } from '../ui/LiquidCloseButton'
import { LibraryLinks } from './LibraryLinks'
import { LibraryUpload } from './LibraryUpload'
import { NfsAppendUpload } from './NfsAppendUpload'
import { NfsCaptureUpload } from './NfsCaptureUpload'

type FolderAccess = { canPublish: boolean; canUpload: boolean; canAppend?: boolean; canResumeAppend?: boolean; readOnly?:boolean }
type Access = { status: 'loading' } | { status: 'denied' } | { status: 'ready'; value: FolderAccess }

export function LibraryFolderDialog({ libraryId, folder, kind, onClose, onUploaded }: {
  libraryId: string
  folder: { id: string; name: string }
  kind: 'share' | 'upload' | 'append'
  onClose(): void
  onUploaded(): void
}) {
  const id = useId()
  const closeButton = useRef<HTMLButtonElement>(null)
  const mutation = useRef(false)
  const [busy, setBusy] = useState(false)
  function close() { if (!mutation.current) onClose() }
  function mutationChanged(value: boolean) { mutation.current = value; setBusy(value) }
  const ref = useDialogFocus(close, closeButton)
  const [attempt, setAttempt] = useState(0)
  const [access, setAccess] = useState<Access>({ status: 'loading' })
  const libraryPath = `/external-libraries/${encodeURIComponent(libraryId)}`
  const folderPath = `${libraryPath}/folders/${encodeURIComponent(folder.id)}`

  useEffect(() => {
    const controller = new AbortController()
    void apiRequest<FolderAccess>({
      url: `${libraryPath}/entries`, params: { parent: folder.id, offset: 0 }, signal: controller.signal,
    }).then(value => {
      if (controller.signal.aborted) return
      // The list of owned links is not an authorization check for a new publication.
      const permitted = kind === 'append' ? value?.readOnly === true && value?.canAppend === true : value?.readOnly !== true && (kind === 'share' ? value?.canPublish === true : value?.canUpload === true)
      setAccess(permitted ? { status: 'ready', value } : { status: 'denied' })
    }, () => { if (!controller.signal.aborted) setAccess({ status: 'denied' }) })
    return () => controller.abort()
  }, [attempt, libraryPath, folder.id, kind])

  const title = kind === 'append' ? 'Добавить файл в папку' : kind === 'share' ? 'Поделиться папкой' : 'Загрузить в папку'
  return <div className="dialog-overlay">
    <div ref={ref} className="dialog-surface library-folder-dialog" role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1}>
      <header className="dialog-header"><div><h2 id={id}>{title}</h2><p className="dialog-item-name">{folder.name}</p></div>
        <LiquidCloseButton ref={closeButton} aria-label="Закрыть" disabled={busy} onClick={close} />
      </header>
      <div className="dialog-body">
        {access.status === 'loading' ? <p role="status">Проверяем права на папку…</p> : null}
        {access.status === 'denied' ? <div role="alert" className="inline-alert">
          <p>Действие недоступно. Проверьте доступ к папке.</p>
          <button type="button" className="text-link" onClick={() => { setAccess({ status: 'loading' }); setAttempt(value => value + 1) }}>Повторить</button>
        </div> : null}
        {access.status === 'ready' && kind === 'share' ? <LibraryLinks endpoint={`${folderPath}/links`} canUpload={access.value.canUpload === true} onBusyChange={mutationChanged} /> : null}
        {access.status === 'ready' && kind === 'append' ? (access.value.canResumeAppend === true ? <NfsCaptureUpload path={`${folderPath}/nfs-append/capture`} onUploaded={onUploaded} onBusyChange={mutationChanged} /> : <NfsAppendUpload path={`${folderPath}/nfs-append`} onUploaded={onUploaded} onBusyChange={mutationChanged} />) : null}
        {access.status === 'ready' && kind === 'upload' ? <LibraryUpload path={`${folderPath}/upload`} onUploaded={onUploaded} onBusyChange={mutationChanged} /> : null}
      </div>
    </div>
  </div>
}
