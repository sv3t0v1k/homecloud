import { useExternalTransferStatus } from '../files/externalTransferStatus'
import { useState, type FormEvent } from 'react'
import { apiRequest } from '../api/client'
import './external-libraries.css'

export function LibraryUpload({ path, guest = false, onUploaded, onBusyChange }: {
  path: string; guest?: boolean; onUploaded?(): void; onBusyChange?(busy: boolean): void
}) {
  const [picked, setPicked] = useState<{ file: File; id: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState(0)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  useExternalTransferStatus('Добавление во внешнюю библиотеку', busy, guest)

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!picked || busy) return
    const form = event.currentTarget
    onBusyChange?.(true)
    setBusy(true); setProgress(0); setStatus(''); setError('')
    try {
      const result = await apiRequest<{ received: boolean; indexed?: boolean }>({
        method:'POST', url:path, data:picked.file, skipAuth:guest, withCredentials:true,
        headers: {
          'Content-Type':'application/octet-stream',
          'X-Upload-Name': encodeURIComponent(picked.file.name),
          'X-Upload-Request': picked.id,
        },
        onUploadProgress: (event) => {
          if (event.total) setProgress(Math.round(Math.min(1,event.loaded/event.total)*100))
        },
      })
      if (!result.received) throw new Error('Unconfirmed upload')
      setStatus(result.indexed === false ? 'Файл принят. Если он не появился в списке, обновите индекс.' : 'Файл принят.')
      setPicked(null); form.reset()
      onUploaded?.()
    } catch { setError('Загрузка не подтверждена. Проверьте доступ, размер и имя файла.') }
    finally { onBusyChange?.(false); setBusy(false) }
  }
  return <form className="external-libraries__form" onSubmit={(event) => void send(event)}>
    <label>Файл для загрузки<input type="file" disabled={busy} onChange={(event) => {
      const file=event.currentTarget.files?.[0]
      if (file && file.size > 1024**3) {
        setError('Максимальный размер файла: 1 ГиБ.'); setPicked(null); return
      }
      setError(''); setStatus('')
      setPicked(file ? {file,id:crypto.randomUUID()} : null)
    }} /></label>
    <button className="button button--primary" disabled={!picked || busy} type="submit">{busy ? 'Загружается…' : 'Загрузить'}</button>
    {busy ? <progress aria-label="Ход загрузки" max={100} value={progress} /> : null}
    {status ? <p role="status">{status}</p> : null}
    {error ? <p role="alert" className="inline-alert">{error}</p> : null}
  </form>
}
