import { apiRequest } from '../api/client'
import { ApiError } from '../api/errors'

const endpoint = '/external-libraries/admin/nas'
const states = ['disabled', 'idle', 'queued', 'probing', 'verified', 'activating', 'connected', 'failed', 'manual-recovery-required'] as const
export type NasMode = 'read-only' | 'append-only'
export type NasStatus = {
  enabled: boolean
  state: typeof states[number]
  allowedServers: string[]
  requestId: string | null
  sourceKey: string | null
  server: string | null
  exportPath: string | null
  mode: NasMode | null
  receiptSha256: string | null
  markerSha256: string | null
  uploadDirectory: string | null
  reasonCode: string | null
  updatedAt: string | null
}
export type Probe = {mode: NasMode; sourceKey: string; server: string; exportPath: string; markerSha256: string} & (
  {mode:'read-only'} | {mode:'append-only'; uploadDirectory: string; serverDurability:'operator-confirmed-sync'; exportIsolation:'operator-confirmed-no-alias'}
)
export type NasAction = {action:'probe'; data:Probe} | {action:'activate'|'cancel'; data:{requestId:string; receiptSha256:string}}
export const modeLabel = { 'read-only': 'Только чтение', 'append-only': 'Чтение и добавление новых файлов' }

export const validKey = (s:string) => s.length > 0 && s.length <= 63 && /^[a-z0-9]/.test(s) && !/[^a-z0-9-]/.test(s)
export const validExport = (s:string) => s === '/' || (s.startsWith('/') && s.length <= 255 &&
  s.slice(1).split('/').every(part => !!part && part !== '.' && part !== '..' && !/[^A-Za-z0-9_.-]/.test(part)))
export const validDigest = (s:string) => s.length === 64 && !/[^a-f0-9]/.test(s) && s !== '0'.repeat(64)
export const validFolder = (s:string) => !!s && new TextEncoder().encode(s).length <= 255 &&
  !['.','..','.homecloud-nfs-source','.homecloud-nfs-staging'].includes(s) &&
  !Array.from(s).some(c => c === '/' || c === '\\' || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ||
    (c.length === 1 && c.charCodeAt(0) >= 0xd800 && c.charCodeAt(0) <= 0xdfff))
const validId = (s:string) => s.length === 36 && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s)
function privateIp(s:unknown): s is string {
  if (typeof s !== 'string' || /[^0-9.]/.test(s)) return false
  const p = s.split('.'), n = p.map(Number)
  return p.length === 4 && p.every((v,i) => Number.isInteger(n[i]) && n[i] <= 255 && String(n[i]) === v) &&
    (n[0] === 10 || (n[0] === 172 && n[1] >= 16 && n[1] <= 31) || (n[0] === 192 && n[1] === 168))
}

function status(value:unknown): NasStatus {
  const fail = ():never => { throw new Error('Invalid NAS status') }
  if (!value || typeof value !== 'object') return fail()
  const s = value as Partial<NasStatus>
  if (typeof s.enabled !== 'boolean' || !s.state || !states.includes(s.state) ||
    !Array.isArray(s.allowedServers) || s.allowedServers.length > 16 || !s.allowedServers.every(privateIp) ||
    new Set(s.allowedServers).size !== s.allowedServers.length ||
    (s.enabled && !s.allowedServers.length) || (s.state === 'disabled') === s.enabled) return fail()
  const check = (v:unknown, f:(text:string)=>boolean) => v === null || (typeof v === 'string' && f(v))
  if (!check(s.requestId,validId) || !check(s.sourceKey,validKey) || !check(s.server,privateIp) ||
    !check(s.exportPath,validExport) || !check(s.mode, x=>x === 'read-only' || x === 'append-only') ||
    !check(s.markerSha256,validDigest) || !check(s.receiptSha256,validDigest) || !check(s.uploadDirectory,validFolder) ||
    !check(s.reasonCode,x => x.length <= 64 && !/[^A-Z0-9_]/.test(x)) ||
    !check(s.updatedAt,x => x.length <= 40 && Number.isFinite(Date.parse(x)))) return fail()
  if (s.state === 'verified' && (!s.requestId || !s.sourceKey || !s.server || !s.allowedServers.includes(s.server) ||
    !s.exportPath || !s.mode || !s.markerSha256 || !s.receiptSha256 || (s.mode === 'append-only') !== !!s.uploadDirectory)) return fail()
  if (s.state === 'connected' && (!s.requestId || !s.sourceKey)) return fail()
  return s as NasStatus
}

export const getNasStatus = async (signal:AbortSignal) => status(await apiRequest<unknown>({url:endpoint,signal,timeout:10000}))
export const sendNasAction = async ({action,data}:NasAction,signal:AbortSignal) => status(await apiRequest<unknown>({
  url:endpoint + '/' + action,method:'POST',data,signal,timeout:15000,skipRefresh:true,
}))
const reasons:Record<string,string> = {
  POLICY_DISABLED: 'Оператор сервера должен разрешить адрес NAS на хосте HomeCloud. Из браузера этот список изменить нельзя.',
  ADDRESS_NOT_ALLOWED: 'Этот адрес больше не разрешён оператором. Обновите список доступных адресов.',
  INVALID_SOURCE: 'Проверьте ключ, путь экспорта, режим и SHA-256 маркера.',
  SOURCE_CONFLICT: 'Ключ уже занят или экспорт пересекается с подключённым источником. Существующая библиотека не будет заменена.',
  MOUNT_FAILED: 'Не удалось подключиться к экспорту. Проверьте путь и разрешения на NAS.',
  IDENTITY_MISMATCH: 'Источник не совпал с проверенной идентичностью. Сверьте экспорт и SHA-256 маркера непосредственно на NAS.',
  UPLOADS_BUSY: 'Ещё идут загрузки. Дождитесь их завершения и обновите состояние.',
  HOST_BUSY: 'Хост выполняет другую операцию. Дождитесь её завершения.',
  PROBE_TIMEOUT: 'NAS не ответил вовремя. Проверьте доступность экспорта.',
  ACTIVATION_FAILED: 'Хост не подтвердил подключение источника. Проверьте его состояние.',
  RECOVERY_REQUIRED: 'Требуется штатное восстановление на хосте. Не создавайте новую заявку.',
  STALE_RECEIPT: 'Квитанция изменилась. Сначала заново сверьте параметры проверенной заявки.',
  PROBE_FAILED: 'Проверка источника не пройдена. Проверьте экспорт и доступ HomeCloud к нему.',
  CANCELLED: 'Заявка отменена.',
  NETWORK_UNREACHABLE: 'У хоста нет связи с NAS. Проверьте адрес и маршрут до экспорта.',
  NAS_PREPARATION_REQUIRED: 'Экспорт не подготовлен. Проверьте маркер, параметры доступа и папки на NAS.',
  UNAVAILABLE: 'Управление NAS пока недоступно. Проверьте состояние на хосте.',
}
export const describeReason = (code:string|null) => code && Object.prototype.hasOwnProperty.call(reasons,code) ? reasons[code] : null
export function describeError(e:unknown) {
  if (!(e instanceof ApiError)) return 'Не удалось подтвердить состояние NAS.'
  if (e.status === 401) return 'Сеанс истёк. Войдите снова как администратор.'
  const reason = describeReason(e.code ?? null)
  if (reason) return reason
  if (e.status === 403) return 'Для этого действия нужен доступ администратора.'
  return (e.status === 409 ? 'Состояние изменилось или хост занят. Обновите состояние NAS.' :
    'Не удалось получить подтверждение от хоста.')
}
export const canProbe = (s:NasStatus) => s.enabled && (s.state === 'idle' || s.state === 'failed' || s.state === 'connected')
