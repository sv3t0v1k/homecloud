import { useEffect, useRef, useState } from 'react'
import { apiRequest } from '../api/client'

type UpdateCheck = {
  channel: 'test' | 'release'
  installed: { version: string; gitSha: string } | null
  available: { version: string; gitSha: string; manifestSha256: string; changes: string; compatibility: string } | null
  status: 'installed_unknown' | 'available' | 'current' | 'check_unavailable'
}

type InstallStatus = {
  status: 'DISABLED' | 'NO_JOB' | 'UNKNOWN_REQUIRES_REVIEW' | 'QUEUED' |
    'VALIDATION_REQUIRED' | 'RUNNING' | 'STOP' | 'MANUAL_RECOVERY_REQUIRED' | 'INSTALLED'
  manifestSha256: string | null
  phase: string | null
  updatedAt: string | null
  reasonCode?: string
}

const phases = new Map(Object.entries({
  VERIFY_TRUST: 'Проверка сборки', FETCH_MANIFEST: 'Получение манифеста',
  PREPARATION: 'Подготовка установки',
  INSTALLER: 'Запуск установщика', CHECKOUT: 'Проверка исходного кода',
  VERIFY_IMAGES: 'Проверка образов', PREBACKUP: 'Проверка резервной копии',
  CHECK_COMPATIBILITY: 'Проверка совместимости',
  STAGE_DEPLOYMENT: 'Подготовка файлов поставки',
  PREPARE_RESOURCES: 'Проверка ресурсов сервера',
  DRAIN_UPLOADS: 'Завершение активных загрузок',
  VERIFY_BACKUP: 'Проверка резервной копии и пробное восстановление',
  START_DATABASE: 'Запуск базы данных',
  START_PREVIEW_WORKER: 'Запуск службы предпросмотра',
  START_BACKEND: 'Запуск серверной части и миграций',
  START_FRONTEND: 'Запуск интерфейса',
  VERIFY_APPLICATION: 'Проверка компонентов и миграций',
  START_INGRESS: 'Запуск шлюза и проверка HTTPS',
  STOP_SERVICES: 'Остановка сервисов', BACKUP: 'Резервное копирование',
  APPLY_DEPLOYMENT: 'Применение новой поставки',
  APPLY_MIGRATIONS: 'Обновление схемы базы данных',
  MIGRATION_APPLY: 'Обновление схемы базы данных',
  WRITE_REFS: 'Переключение образов', START_SERVICES: 'Запуск сервисов',
  VERIFY_HEALTH: 'Проверка работоспособности системы',
  SMOKE: 'Проверка HTTPS и сервисов', COMMIT_STATE: 'Фиксация результата',
  COMPLETE: 'Проверка результата', ROLLBACK: 'Откат к предыдущей версии',
  RECOVER: 'Восстановление после прерывания',
  STALE_RUN: 'Проверка прерванной установки', BOOTSTRAP: 'Первичная регистрация релиза',
}))

const reasons = new Map(Object.entries({
  DISCOVERY_UNAVAILABLE: 'Каталог обновлений недоступен. Повторите проверку позже.',
  CATALOG_INVALID: 'Не удалось подтвердить подпись, формат или актуальность каталога.',
  CANDIDATE_CHANGED: 'Выбранная поставка изменилась. Проверьте обновления снова.',
  DEPLOYMENT_INTEGRITY: 'Не удалось подтвердить целостность установленной поставки.',
  INCOMPATIBLE_DEPLOYMENT: 'Поставка несовместима с конфигурацией этого хоста.',
  INCOMPATIBLE_MIGRATIONS: 'Изменения схемы базы данных несовместимы с установленной версией.',
  BACKUP_FAILED: 'Не удалось подготовить проверенную резервную копию.',
  INSUFFICIENT_DISK_SPACE: 'Недостаточно места для безопасного обновления. Рабочие сервисы не остановлены.',
  RESOURCE_CHECK_FAILED: 'Не удалось подтвердить достаточность ресурсов сервера.',
  SSD_UPLOADS_BUSY: 'Загрузки ещё идут. Обновление отложено, файлы не затронуты. Повторите после завершения загрузок.',
  SSD_DRAIN_UNAVAILABLE: 'Не удалось безопасно приостановить новые загрузки. Обновление не началось.',
  RESOURCE_TIME_BUDGET_EXCEEDED: 'Объём данных превышает допустимый расчётный бюджет обновления.',
  HEALTH_CHECK_FAILED: 'После запуска проверка работоспособности системы завершилась ошибкой.',
  RECOVERY_REQUIRED: 'Хост приостановил обновления до завершения восстановления.',
  UPDATE_FAILED: 'Хост не смог применить поставку.',
}))

function statusText(job: InstallStatus): string {
  const phase = job.phase ? phases.get(job.phase) : undefined
  const stage = phase ? ` Этап: ${phase}.` : ''
  const reason = job.reasonCode ? reasons.get(job.reasonCode) : undefined
  const diagnostic = reason ? ` ${reason}` : ''
  switch (job.status) {
    case 'DISABLED': return 'Установка через интерфейс на этом стенде выключена.'
    case 'NO_JOB': return 'Установка не запущена.'
    case 'QUEUED': return 'Заявка передана хосту; установка начнётся автоматически.'
    case 'VALIDATION_REQUIRED': return 'Заявка принята; ожидается проверка хостом.'
    case 'RUNNING': return `Выполняется: ${phase ?? 'проверка состояния'}.`
    case 'INSTALLED': return 'Хост подтвердил успешную установку.'
    case 'STOP':
      if (job.phase === 'ROLLBACK') return `Хост восстановил предыдущую версию.${diagnostic}`
      if (job.phase === 'PREPARATION') {
        return reason
          ? `Подготовка остановлена до внесения изменений.${diagnostic}`
          : 'Подготовка остановлена до внесения изменений. После устранения причины установку можно повторить.'
      }
      return `Хост отклонил заявку до установки. Нужна проверка оператором.${stage}${diagnostic}`
    case 'MANUAL_RECOVERY_REQUIRED': return `Результат установки не подтверждён. Нужна ручная проверка; повторный запуск запрещён.${stage}${diagnostic}`
    case 'UNKNOWN_REQUIRES_REVIEW': return 'Статус хоста недостоверен. Нужна проверка оператором.'
  }
}

// Confirmation belongs to the visible, eligible manifest.
// Unmounting this component invalidates the user's intent
// without interrupting the host status monitor.
function InstallConfirmation({
  version,
  channel,
  manifestSha256,
  onConfirm,
}: {
  version: string
  channel: 'test' | 'release'
  manifestSha256: string
  onConfirm: (manifestSha256: string) => Promise<void>
}) {
  const [confirm, setConfirm] = useState(false)

  if (!confirm) {
    return (
      <button
        className="button button--primary"
        onClick={() => setConfirm(true)}
        type="button"
      >
        Установить {version}
      </button>
    )
  }

  return (
    <div role="group" aria-label="Подтверждение установки">
      <p>
        {channel === 'test' ? `Установить TEST-сборку ${version}?` : `Установить обновление ${version}?`}
        {' '}Сначала сервер проверит и скачает необходимые образы. Сервис временно недоступен на этапе обслуживания.
      </p>
      <button
        className="button button--primary"
        onClick={() => {
          setConfirm(false)
          void onConfirm(manifestSha256)
        }}
        type="button"
      >
        Подтвердить установку
      </button>
      <button
        className="button button--ghost"
        onClick={() => setConfirm(false)}
        type="button"
      >
        Отмена
      </button>
    </div>
  )
}

export function UpdatesSection({
  visible = true,
  onAccessChange,
  showAccessError = false,
}: {
  visible?: boolean
  onAccessChange?: (admin: boolean) => void
  showAccessError?: boolean
} = {}) {
  const [admin, setAdmin] = useState(false)
  const [accessError, setAccessError] = useState(false)
  const [accessRetry, setAccessRetry] = useState(0)
  const [result, setResult] = useState<UpdateCheck | null>(null)
  const [checkFailed, setCheckFailed] = useState(false)
  const [job, setJob] = useState<InstallStatus | null>(null)
  const [statusError, setStatusError] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const refreshedInstall = useRef<string | null>(null)
  const queuedAt = useRef<number | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    void apiRequest<{ admin: boolean }>({ method: 'GET', url: '/updates/access', signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) {
          const allowed = value.admin === true
          setAdmin(allowed)
          setAccessError(false)
          onAccessChange?.(allowed)
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setAdmin(false)
          setAccessError(true)
          onAccessChange?.(false)
        }
      })
    return () => controller.abort()
  }, [accessRetry, onAccessChange])
  useEffect(() => {
    if (!admin) return
    const controller = new AbortController()
    setCheckFailed(false)
    void apiRequest<UpdateCheck>({ method: 'GET', url: '/updates', signal: controller.signal })
      .then((value) => { if (!controller.signal.aborted) setResult(value) })
      .catch(() => {
        if (!controller.signal.aborted) {
          setResult(null)
          setCheckFailed(true)
        }
      })
    return () => controller.abort()
  }, [admin, refresh])
  useEffect(() => {
    if (!admin) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | undefined
    const poll = async () => {
      controller = new AbortController()
      try {
        const value = await apiRequest<InstallStatus>({ method: 'GET', url: '/updates/installations/current', signal: controller.signal })
        if (!stopped) {
          // The inbox can exist before admission publishes its durable receipt.
          setJob(value)
          setStatusError(false)
        }
      } catch {
        if (!stopped) setStatusError(true)
      } finally {
        if (!stopped) timer = setTimeout(() => { void poll() }, 3000)
      }
    }
    void poll()
    return () => { stopped = true; controller?.abort(); if (timer) clearTimeout(timer) }
  }, [admin])
  useEffect(() => {
    if (job?.status === 'INSTALLED' && job.manifestSha256 &&
        refreshedInstall.current !== job.manifestSha256) {
      refreshedInstall.current = job.manifestSha256
      setResult(null)
      setRefresh((value) => value + 1)
    }
  }, [job])
  useEffect(() => {
    if (job?.status === 'NO_JOB' && queuedAt.current !== null) {
      queuedAt.current = null
      setResult(null)
      setRefresh((value) => value + 1)
    }
  }, [job])

  const channel = result?.channel === 'test' || result?.channel === 'release' ? result.channel : null
  const available = result?.status === 'available' ? result.available : null
  const canSubmit = channel && available && /^[a-f0-9]{64}$/.test(available.manifestSha256) && job?.status === 'NO_JOB' && !statusError && !submitting
  const submit = async (manifestSha256: string) => {
    if (
      !admin ||
      !visible ||
      !canSubmit ||
      !available ||
      available.manifestSha256 !== manifestSha256
    ) return

    setSubmitting(true)
    setSubmitError(null)

    try {
      const accepted = await apiRequest<InstallStatus>({
        method: 'POST',
        url: '/updates/installations',
        data: { manifestSha256 },
      })
      queuedAt.current = Date.now()
      setJob(accepted)
    } catch {
      setSubmitError('Приём заявки не подтверждён. Проверьте статус перед повторной попыткой; предыдущая установка может требовать проверки оператором.')
    } finally { setSubmitting(false) }
  }
  if (showAccessError && accessError) {
    return <div className="alert alert--danger">
      <p role="alert">Не удалось проверить право на обновление.</p>
      <button className="button button--ghost" onClick={() => {
        setAccessError(false)
        setAccessRetry((value) => value + 1)
      }} type="button">Повторить проверку права</button>
    </div>
  }
  if (!admin || !visible) return null
  return <section aria-label="Обновления" className="account-section">
    <h3>Обновления</h3>
    {result ? (
      <div className="updates-fact">
        <h4>Текущая сборка</h4>
        <p>Установленная версия: {result.installed ? `${result.installed.version} (${result.installed.gitSha.slice(0, 7)})` : 'не определена'}.</p>
        {channel ? <p>Канал: {channel}.</p> : null}
      </div>
    ) : null}
    <div className="updates-fact">
      <h4>Проверка обновлений</h4>
      {result?.status === 'available' && result.available ? <>
        <p role="status">Доступна проверенная сборка {result.available.version}.</p>
        {result.available.changes ? <p>{result.available.changes}</p> : null}
      </> : result?.status === 'current' ? <p role="status">Новой проверенной сборки нет.</p>
        : result?.status === 'installed_unknown' ? <p role="status">Нет подтверждённых данных об установленной сборке. Сравнение недоступно.</p>
        : result || checkFailed ? <p role="status">Проверка сейчас недоступна. Наличие обновления неизвестно.</p>
        : <p role="status">Проверяем доступные сборки…</p>}
      <button className="button button--ghost" onClick={() => { setResult(null); setRefresh((value) => value + 1) }} type="button">Проверить снова</button>
    </div>
    <div className="updates-fact">
      <h4>Установка</h4>
      <p role="status">{job ? statusText(job) : 'Получаем статус установки…'}</p>
      {statusError ? <p role="alert">Связь с сервером статуса прервана. Проверка повторится автоматически; не запускайте установку повторно.</p> : null}
      {submitError ? <p role="alert">{submitError}</p> : null}
      {canSubmit && available && channel ? (
        <InstallConfirmation
          key={available.manifestSha256}
          version={available.version}
          channel={channel}
          manifestSha256={available.manifestSha256}
          onConfirm={submit}
        />
      ) : null}
    </div>
  </section>
}
