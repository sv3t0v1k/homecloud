import { useId, useState, type FormEvent } from 'react'
import { modeLabel, validDigest, validExport, validFolder, validKey, type NasMode, type Probe } from './nasEnrollmentApi'

export function NasProbeForm({servers, busy, draft, onProbe}: {servers:string[]; busy:boolean; draft:Probe|null; onProbe:(data:Probe)=>void}) {
  const hint = useId()
  const [server,setServer] = useState(draft?.server ?? '')
  const [sourceKey,setSourceKey] = useState(draft?.sourceKey ?? '')
  const [exportPath,setExportPath] = useState(draft?.exportPath ?? '')
  const [markerSha256,setMarker] = useState(draft?.markerSha256 ?? '')
  const [mode,setMode] = useState<NasMode>(draft?.mode ?? 'read-only')
  const [uploadDirectory,setFolder] = useState(draft?.mode === 'append-only' ? draft.uploadDirectory : '')
  const [sync,setSync] = useState(false), [isolated,setIsolated] = useState(false)
  const append = mode === 'append-only', trusted = servers.includes(server)
  const invalid = sourceKey && !validKey(sourceKey) ? 'Ключ: до 63 строчных латинских букв, цифр и дефисов. Начните с буквы или цифры.' :
    exportPath && !validExport(exportPath) ? 'Укажите абсолютный путь до 255 символов: латинские буквы, цифры, точка, дефис или подчёркивание. Без пустых частей, «.» и «..».' :
    markerSha256 && !validDigest(markerSha256) ? 'Нужен SHA-256 маркера: 64 строчных шестнадцатеричных символа, не все нули.' :
    append && uploadDirectory && !validFolder(uploadDirectory) ? 'Нужно имя одной обычной папки (до 255 байт), не путь и не служебная папка HomeCloud.' : ''
  const ready = !busy && trusted && validKey(sourceKey) && validExport(exportPath) && validDigest(markerSha256) &&
    (!append || (validFolder(uploadDirectory) && sync && isolated))
  function submit(e:FormEvent) {
    e.preventDefault()
    if (!ready) return
    const base = {sourceKey,server,exportPath,markerSha256}
    onProbe(append ? {...base,mode:'append-only',uploadDirectory,serverDurability:'operator-confirmed-sync',
      exportIsolation:'operator-confirmed-no-alias'} : {...base,mode:'read-only'})
  }
  return <form className="nas-enrollment__stack" onSubmit={submit}>
    <p className="account-hint">Укажите экспорт NFSv4.2. Проверка сверит источник, но не подключит его и не изменит файлы.</p>
    <fieldset className="nas-enrollment__fields" disabled={busy}>
      <legend>Параметры сетевого источника</legend>
      <label>Адрес NAS<select className="input" required value={trusted ? server : ''} onChange={e=>setServer(e.currentTarget.value)}>
        <option value="">Выберите адрес NAS</option>
        {servers.map(ip=><option key={ip} value={ip}>{ip}</option>)}
      </select></label>
      <label>Путь экспорта<input className="input" required spellCheck={false} autoCapitalize="none" maxLength={255} placeholder="/media"
        value={exportPath} onChange={e=>setExportPath(e.currentTarget.value)} aria-invalid={!!exportPath && !validExport(exportPath)} /></label>
      <label>Ключ источника<input className="input" required spellCheck={false} autoCapitalize="none" maxLength={63} placeholder="family-nas"
        value={sourceKey} onChange={e=>setSourceKey(e.currentTarget.value)} aria-invalid={!!sourceKey && !validKey(sourceKey)} /></label>
      <label>Режим доступа<select className="input" value={mode} onChange={e=>{setMode(e.currentTarget.value === 'append-only'?'append-only':'read-only');setSync(false);setIsolated(false)}}>
        <option value="read-only">{modeLabel['read-only']}</option><option value="append-only">Чтение и добавление</option>
      </select></label>
      <label className="nas-enrollment__wide">SHA-256 маркера<input className="input nas-enrollment__mono" required autoCapitalize="none"
        spellCheck={false} maxLength={64} value={markerSha256} onChange={e=>setMarker(e.currentTarget.value)}
        aria-invalid={!!markerSha256 && !validDigest(markerSha256)} aria-describedby={hint}/></label>
    </fieldset>
    <p className="account-hint" id={hint}>Оператор разрешает адрес на хосте HomeCloud, не в Compose. Хеш файла <code>.homecloud-nfs-source</code> получите отдельно, у владельца NAS. Это не пароль.</p>
    {append && <fieldset className="nas-enrollment__append" disabled={busy}>
      <legend>Безопасное добавление</legend>
      <p className="account-hint">Только новые файлы в одной подготовленной папке. Замена, удаление, перемещение и гостевая загрузка недоступны.</p>
      <label>Папка для добавления<input className="input" required placeholder="Входящие" maxLength={255} spellCheck={false} value={uploadDirectory}
        aria-invalid={!!uploadDirectory && !validFolder(uploadDirectory)} onChange={e=>setFolder(e.currentTarget.value)}/></label>
      <label className="nas-enrollment__check"><input type="checkbox" checked={sync} onChange={e=>setSync(e.currentTarget.checked)}/>
        На NAS включены sync и root_squash, служебная папка .homecloud-nfs-staging закрыта от других пользователей.</label>
      <label className="nas-enrollment__check"><input type="checkbox" checked={isolated} onChange={e=>setIsolated(e.currentTarget.checked)}/>
        Этот каталог не опубликован под другим путём и не пересекается с другими экспортами.</label>
    </fieldset>}
    {invalid && <p className="inline-alert" role="status">{invalid}</p>}
    <div><button className="button button--primary" disabled={!ready} type="submit">Проверить источник</button></div>
  </form>
}
