# HomeCloud — текущее состояние проекта

**2 января 2027: кандидат 1.1.6, не опубликован.** Накопительный кандидат вместо неопубликованного 1.1.5, тег которого сохранён. Три подписанных TEST-перехода прошли: первый с последним полным бэкапом, второй и третий только с копией базы (95 102 и 95 306 байт). Третий переход с исправленными зависимостями: 13 файлов, 66 миграций, шесть служб проверены; 17:33 до возврата HTTPS, простой 10:30–10:50. [Заметки и границы](releases/1.1.6.md). Квалификация RELEASE и локальный переход опубликованной версии ещё не выполнены. PROD не изменён в рамках кандидата.

**30 декабря 2026: 1.1.4 опубликован.** RELEASE CI 15/15, подпись, 170 хешей, 66 миграций, отдельный штатный переход завершён 04:10 (UTC+10), два контрольных SHA-256 совпали. PROD 1.1.3 здоров, кандидат 1.1.4 доступен; обновление оставлено оператору. Подписанный TEST установлен штатно в 02:43 (UTC+10), 66 миграций, шесть healthy-сервисов, совпали данные HDD и NFS. [Native recovery: 10/10](https://github.com/sv3t0v1k/homecloud/actions/runs/52539607810), [TEST CI](https://github.com/sv3t0v1k/homecloud/actions/runs/52557553466), [заметки 1.1.4](releases/1.1.4.md). PROD не менялся.

**Актуальный стабильный выпуск 1.1.3:** Подписанный RELEASE [1.1.3](https://github.com/sv3t0v1k/homecloud/releases/tag/v1.1.3), [CI 52464833574](https://github.com/sv3t0v1k/homecloud/actions/runs/52464833574): 15/15 заданий, Ed25519, 168 хэшей источников, 64 миграции, пять квалифицированных ролей. Коммит `af4fc93a930b4c88be1dab2cfaf4a10d66c7956d`, manifest `7b2e58fc9e0c6e7f16810bfc22c7ddac25da63cac07c53ef71e64f7f4a358c13`; [подписанный каталог](https://github.com/sv3t0v1k/homecloud/actions/runs/52481253299).
Штатный переход RELEASE 1.1.2 → 1.1.3 на отдельном стенде завершился 29.12.2026 в 18:38 (UTC+10): `INSTALLED / COMPLETE`, около 11 минут, 64 миграции, пять здоровых основных сервисов и отдельный ingress; два контрольных файла на диске и через браузер совпали по SHA-256. Интерфейс обновлений сообщил `current`. PROD штатно обновлён до 1.1.3 29.12.2026 в 20:26 (UTC+10): 64 миграции, пять healthy-сервисов, совпали 85 записей файлов и контрольный агрегат, внешний HTTPS 200. Активация NAS capture не является частью обычного обновления.
Подписанный TEST: `bb55148ced0c5b37505d6f5a76c78abfca2774d6`, [CI 52438047740](https://github.com/sv3t0v1k/homecloud/actions/runs/52438047740), manifest `1b1ce4a2d082008ad6d1a2ed6091fce68558b1d4df8494eb584324c356564f8b`, 175 хэшей источников, 64 миграции. Установлен штатно 29.12.2026 в 13:33 (UTC+10); шесть здоровых сервисов и отдельный ingress, контрольные показатели базы, файлов и NAS совпали.
1.1.3 включает личные доступы, постоянную HTTPS-сессию, крупный NAS append с отдельной активацией и обновлённый интерфейс. [Заметки 1.1.3](releases/1.1.3.md).
Отдельно квалифицирован переход стабильной 1.1.1 → 1.1.2 через UI:
`INSTALLED / COMPLETE`, 61 миграция, пять здоровых основных сервисов,
оба синтетических файла скачаны с прежним SHA-256.
PROD также обновлён штатно (04:18 UTC+10); установлен точный manifest, 61 миграция,
пять здоровых основных сервисов, актуальный интерфейс и внешний HTTPS 200,
контрольные агрегаты данных неизменны.

**Функциональная граница установленной PROD 1.1.2:** версии обычных файлов, умный поиск, личная
активность, анализатор, расширенное управление внешними библиотеками,
оптимизация обновлений и Liquid Glass 2.0. Для NFS отдельная
возобновляемая замена доступна только квалифицированному authority;
прежний append ограничен 1 ГиБ, версии NFS отсутствуют.
[Заметки 1.1.2](releases/1.1.2.md) и
[дизайн-квалификация](evidence/hc112-design-system-qualification.md).

**Следующие этапы:** постоянные тома, независимый offsite и мониторинг, Security Maintenance. Большой NFS append реализован и проверен на TEST с отдельной активацией; PROD не активирован. Коллекции и Cmd+K исключены.
[Единый roadmap](ROADMAP.md) ·
[порядок и условия следующей очереди](superpowers/specs/2026-12-28-roadmap-next-stages-design.md).
Подписанный PROD 1.1.2 не означает готовность будущих работ, независимого
offsite failure domain или новой активации хранилищ. Датированные записи
ниже являются историческими, включая прежние NO_GO и PARTIAL.

**Историческая запись 27 декабря 2026, кандидат 1.1.1:** согласованный накопительный TEST
`8fbb767b` ([PR #276](https://github.com/sv3t0v1k/homecloud/pull/276))
подписан ([CI 51953971312](https://github.com/sv3t0v1k/homecloud/actions/runs/51953971312)),
установлен через обычный интерфейс: `INSTALLED / COMPLETE`, 52 миграции,
шесть здоровых сервисов, сохранены две NFS-проекции и два контрольных SHA-256.
На живом TEST подтверждены компактные действия корзины на 320/390 px и ПК,
без дублирования, отмена подтверждения и возврат фокуса. 1119 тестов фронтенда
и сборка прошли. Готовится отдельная подписанная RELEASE-поставка и
проверка перехода с публичной 1.1.0. Стабильный выпуск до публикации остаётся 1.1.0.

**Предыдущая линия, сводка 2026-12-24:** стабильная [1.0.9](releases/1.0.9.md) опубликована и подписана: [релиз](https://github.com/sv3t0v1k/homecloud/releases/tag/v1.0.9), [квалификация RELEASE](https://github.com/sv3t0v1k/homecloud/actions/runs/51583755302). [Штатный переход 1.0.8 → 1.0.9](https://github.com/sv3t0v1k/homecloud/actions/runs/51592174019) подтверждён: один клик, установка и сохранность контрольных файлов. Внешние библиотеки и штатное восстановление SSD ON доступны начиная с [1.0.7](releases/1.0.7.md) в документированных границах. Ротация служебных SSD-комплектов проверена после штатного обновления TEST: 19 → 3,6 ГиБ, последний комплект и контрольные файлы сохранены. Состояние конкретного производственного сервера из этой сводки не следует.

**Сводка 2026-12-25:** стабильная [1.1.0](releases/1.1.0.md) опубликована и подписана: [релиз](https://github.com/sv3t0v1k/homecloud/releases/tag/v1.1.0), [квалификация RELEASE](https://github.com/sv3t0v1k/homecloud/actions/runs/51811418254), [стабильный каталог](https://github.com/sv3t0v1k/homecloud/actions/runs/51816018918). На отдельном чистом стенде штатный UI-переход с публичной 1.0.9 завершился `INSTALLED / COMPLETE`: точный подписанный lock, 52 миграции, сохранены администратор и два контрольных HDD-файла, пять основных сервисов здоровы, TLS и /login возвращают 200. Штатный таймер активировал независимый ingress, обычная авторизация в браузере и видимость обоих контрольных файлов подтверждены; физические SHA-256 повторно совпали. Обновление конкретного рабочего сервера не следует из лабораторной проверки.

**Квалификация TEST 1.1.0:** полный подписанный TEST [51794133458](https://github.com/sv3t0v1k/homecloud/actions/runs/51794133458)
(`45dffb35`, PR [#262](https://github.com/sv3t0v1k/homecloud/pull/262)) проверен штатным
UI-переходом с предыдущего TEST `83448d0` с активной NFS v3 библиотекой.
Ed25519, 157 хэшей исходников, 52 миграции, `INSTALLED / COMPLETE`, TLS
503 → 200, прежний outer ingress, шесть здоровых сервисов, сохранены пять
локальных контрольных записей и восемь контрольных записей NFS (SHA-256,
для NAS также inode). Новый интерфейс Liquid Glass 2.0, вход и права прежней
библиотеки подтверждены. На первом отдельном стенде мастер прошёл отказ
при неверном маркере RO и корректные проверку/отмену RO. Итоговый TEST
`fed1b49` ([PR #263](https://github.com/sv3t0v1k/homecloud/pull/263))
переносит проверку пары append в новый запуск штатного archive worker,
сохраняя строгие условия. Подтверждён фактический запрос append проверки
из UI: первый worker сохранил точную пару монтирований и завершился,
следующий штатный archive timer опубликовал verified. Два обычных
обновления до `fed1b49` (manifest `868492…`) подтверждены: пять/шесть
здоровых сервисов, прежние ingress, контрольные SHA-256 и inode NFS
сохранены. Подтверждены отдельное подключение append через UI
(`connected`), шесть здоровых сервисов, обычная регистрация/индексация,
раздельные права чтения и добавления, точная запись нового файла 8 МиБ;
старые NAS/HDD-файлы сохранены, private staging пуст. После штатной
перезагрузки обе NFS-проекции восстановились автоматически, шесть сервисов
и outer ingress здоровы, HTTPS 200 после archive reconciliation, исходные
права и присутствие нового файла подтверждены в браузере. Физические SHA-256
четырёх NFS- и двух HDD-контрольных файлов после перезагрузки совпали,
private staging пуст.
[Заметки, доказательства и ограничения](releases/1.1.0.md) · [Обслуживание](runbooks/site-maintenance.md) ·
[NFS и мастер подключения](runbooks/nfs-external-libraries.md#мастер-подключения-nas-в-админке-110).

## Исторические контрольные точки

Статусы, версии и ограничения далее относятся к указанным датам. Для текущей линии используйте [roadmap](ROADMAP.md), [CHANGELOG](../CHANGELOG.md) и заметки к установленному выпуску.

**TEST Channel — актуальное состояние VM 120 на 2026-11-24:** установлен `f5ae4fb…` (защищённый `test`, merge PR #91; PR #85–#91). Self-service UI-обновление работает end-to-end: UI-заявка принимается постоянным `homecloud-update-admission.path` (`enabled/active`), установка manifest `c43ce7f…` прошла автоматически, receipt архивирован, host в NO_JOB; 35 миграций, 4/4 healthy, `AUTO_UPDATE=false`, ручное управление окном не требуется. [Evidence](./evidence/vm120-e2e/self-service-ui-window-20261124.md); детали и история — в [`ROADMAP.md`](./ROADMAP.md). **Production RELEASE — NO_GO.**

**TEST Channel v1 и периодическое TEST Discovery — Operational E2E PASS на VM 120 (2026-11-06):** установлена J `76474223ebd7a2fc0dab418a2778dcdd42ab18bc`, защищённый `test` содержит обнаруженную K `8dbcc4088f9545863ed78d31c4446964ba534a93`. Ручная установка из UI, backup/restore и version rollback подтверждены; 4/4 healthy, 30 миграций, HTTPS, авторизация и файлы проверены. Discovery timer `enabled/active`, обнаружение автоматическое, установка только вручную, `AUTO_UPDATE=false`. [TEST Channel checkpoint](./evidence/test-channel-v1-operational-20261106.md), [discovery evidence из PR #34](./evidence/vm120-e2e/test-discovery-2026-11-06.md), [PR #34](https://github.com/sv3t0v1k/https---github.com-sv3t0v1k-HomeCloud/pull/34). **Production RELEASE — NO_GO.**

**Текущий локальный baseline — 2026-10-06:** `167498dd60bb298168a8b8b8a5a7a6154e2137ee` подтвердил полный 50 ГиБ UI upload/native download в IAB, три SHA-256, восстановление и очистку; [отчёт](evidence/archive/browser-50gib-qualification-20261006/report.md). Финальная нумерованная предпроизводственная версия — `v0.9.0-local.1`; [контракт](runbooks/local-release-baseline.md). Production **NOT_READY / NO_GO**, Safari 50 ГиБ **UNQUALIFIED**.

Ниже исторические Phase/checkpoints отражают результат на дату их выполнения. Старые числа тестов, ограничения 50 ГиБ/O(N²), незавершённые механизмы TLS/secrets/backup и прежние temporary runtime paths не описывают текущий baseline; текущие контракты задают README, ROADMAP, runbook и профильные документы.

> Этот документ даёт краткую точку входа в подтверждённое состояние репозитория. План работ и статусы находятся в [`ROADMAP.md`](./ROADMAP.md). Детальные решения следует читать в профильных документах, ссылки на которые приведены ниже.

## Назначение

HomeCloud — самостоятельно размещаемое облачное хранилище файлов. Проект предоставляет REST API для пользователей, файлового дерева, возобновляемых загрузок, публичных ссылок и превью, а также процедуры резервного копирования и восстановления. Пользовательский web-интерфейс — рабочий аутентифицированный клиент backend; его функциональный runtime smoke подтверждён в изолированном окружении.

## Архитектура

- **Backend:** NestJS 10 и TypeScript; корневой модуль — `backend/src/app.module.ts`, запуск и глобальные middleware — `backend/src/main.ts`.
- **Данные:** PostgreSQL 16 через TypeORM. Схема изменяется последовательными миграциями из `backend/src/migrations`.
- **Хранилище:** локальная файловая система через `StorageService`; постоянные файлы находятся в `/storage`, временные части загрузок — в `/storage/.tmp`.
- **Аутентификация:** JWT access/refresh tokens, ротация и отзыв refresh-сессий, bcrypt для паролей.
- **Основные backend-модули:** `auth`, `users`, `files`, `uploads`, `sharing`, `previews`, `storage`, `common`.
- **Frontend:** React 18, Vite и Tailwind; аутентификация и защищённая навигация, файловый браузер, upload/download с очередью и потоковой выдачей, sharing/preview, корзина и файловые операции интегрированы с backend. После Phase 13 выполнен адаптивный редизайн с русским UI, локальными Manrope/JetBrains Mono, списком/плиткой, контекстными меню и доступными drawer/диалогами. Универсальная загрузка и восстановление подтверждены отдельным checkpoint; полный файл 50 ГиБ загружен и скачан через IAB с точными SHA-256 и очисткой 2026-10-06, независимый review ACCEPT. [Доказательства и границы](evidence/archive/browser-50gib-qualification-20261006/report.md).
- **Резервное копирование:** `scripts/backup.sh`, `scripts/restore.sh`, `scripts/reconcile.py`, тесты безопасности в `scripts/tests`.

## Runtime и deployment

Обычная локальная работа использует только `homecloud-preview`: `docker-compose.production.yml` + `docker-compose.local.yml`, существующие внешние volumes `homecloud-preview_db_data` и `homecloud-preview_storage_data`, постоянные runtime/TLS/challenges вне репозитория. Redis выключен; `docker-compose.yml` — историческая конфигурация. [Канонический запуск](runbooks/operations-runbook.md#единственный-локальный-baseline-homecloud). PostgreSQL, Redis, backend и frontend имеют Compose healthchecks; backend endpoint `/api/v1/health` проверяет только состояние процесса (liveness), а `/api/v1/health/ready` — готовность: PostgreSQL (`SELECT 1` через отдельное ограниченное соединение) и реальное чтение/запись storage root и `.tmp` через собственные эксклюзивные probe-артефакты. Совместимый `/api/v1/health/live` также доступен. Readiness объединяет параллельные проверки, кэширует результат на 1 s и ограничивает HTTP-ожидание 3 s; filesystem I/O не отменяется таймером. При общем timeout dependency status консервативно unavailable. Backend healthcheck в compose использует readiness-endpoint `/api/v1/health/ready`. Backend `depends_on` только на PostgreSQL (`service_healthy`); Redis не блокирует запуск backend.

Redis package и runtime-конфигурация присутствуют, но backend не создаёт Redis-клиент и не обращается к Redis — не является хранилищем сессий или кэшем приложения. Volume `uploads_data` объявлен, но не подключён. Общая production readiness, внешнее хранение резервных копий и управление секретами пока не подтверждены. TLS/proxy baseline см. отдельный checkpoint ниже.

Backend пишет структурированные JSON-логи с безопасными operational messages и HTTP completion. `X-Request-Id` принимается только в консервативном формате и возвращается в response; AsyncLocalStorage сохраняет request context. Сырые SQL query logs отключены. `/api/v1/metrics` выдаёт Prometheus text с bounded HTTP labels и runtime signals; endpoint выключен без `METRICS_TOKEN`, иначе требует отдельный Bearer token. Текущие frontend/production ingress nginx закрывают metrics от публичного маршрута; private scrape обращается напрямую к backend и сохраняет Bearer protection. [Runbook](runbooks/operations-runbook.md) описывает triage и ограничения.

## Подтверждённые завершённые этапы

- **Phase 1–4 — security baseline.** Checkpoint-тег `security-phase-4-batch-1` указывает на `f37d323`. Детальная реконструкция содержания этих фаз не выполняется без отдельного источника.
- **Phase 5 — Backup & Disaster Recovery.** Checkpoint `phase-5-backup-dr-complete` (`1297051`). Архитектура и эксплуатационный контракт описаны в [`PHASE-5.1-BACKUP-DR-ARCHITECTURE.md`](phases/PHASE-5.1-BACKUP-DR-ARCHITECTURE.md) и [`backup-and-restore.md`](runbooks/backup-and-restore.md).
- **Phase 6 — Database Integrity & Performance.** Аудит и remediation подтверждены в [`phase-6.1-audit-report.md`](security/phase-6.1-audit-report.md) и [`phase-6.2-remediation-report.md`](security/phase-6.2-remediation-report.md).
- **Phase 7 — Storage & Filesystem Integrity.** Завершены транзакционные операции файлового дерева, проверки имён/циклов и безопасный порядок DB/filesystem изменений.
- **Phase 8 — Uploads & Large Files.** Исторически завершены JSONB-учёт чанков, лимиты, idempotency, quota locking, reconciliation и очистка временных данных. Текущий учёт использует отдельные durable записи `upload_chunks` и компактные счётчики; JSONB остаётся legacy migration input.
- **Phase 9 — Authentication & Sessions.** Завершены документирование модели угроз и жизненного цикла сессий, усиление refresh rotation/reuse/revocation и regression tests. Авторитетные документы: [`auth-threat-model.md`](security/auth-threat-model.md) и [`session-lifecycle.md`](security/session-lifecycle.md).
- **Phase 10 — Sharing & Access Control.** Помимо исходных этапов подтверждены единая fail-closed проверка public share, запрет выдачи soft-deleted объектов, безопасный streaming, `Cache-Control: no-store`, отдельные IP/token/attempt rate limits и блокировка перебора пароля.
- **Связанная целостность папок и их файловых представлений.** `FileEntity` связан с `FolderEntity` через `folderId`; rename/move/soft-delete/restore/permanent-delete и очистка корзины синхронизируют обе сущности транзакционно и не предполагают равенство их ID.

- **Phase 11 — Backend/API Hardening.** Границы API, validation/error contracts, private cache policy и readiness для PostgreSQL и storage проверены; Compose healthcheck использует readiness. Redis не входит в readiness. Checkpoint `39dc751`.
- **Phase 12 — Performance & Scalability.** Подтверждены database cleanup/N+1 fixes, асинхронные файловые пути, disk-backed multipart ingress, streaming/backpressure и authenticated Range download; 30 GiB end-to-end qualification PASS. Checkpoint `e408425`; На дату этого checkpoint 50 GiB не были квалифицированы, O(N²)-style reconciliation оставался риском. Последующая remediation устранила повторный полный обход частей; 50 ГиБ IAB квалифицированы 2026-10-06.
- **Phase 13 — Frontend.** Подэтапы 13.1–13.7 COMPLETE: auth, файловый браузер, upload/download, sharing/preview, корзина и файловые операции, финальная регрессия. Checkpoint `0147a4c`. Последующий redesign (`3f94b54`) и quota fix (`743b47e`) — отдельная работа без новых номеров Phase.

## Исторические стабильные checkpoints

Исторический backend operational checkpoint — `cefff5094d9824c924afe06bb06ed9281e4056d1`: ненумерованный Observability & Operations baseline. Full backend 609 PASS / 15 SKIPPED, build и lint gate пройдены; изолированный runtime подтвердил health/degradation/recovery, logs/request ID и защищённые metrics. Independent review APPROVE. [Evidence и ограничения](runbooks/observability-checkpoint.md). Это не production release gate и не повторная полная browser qualification.

Предыдущий проверенный product checkpoint — `743b47e544b114970c777d3ca27222738e1aab11`. Он включает завершённые backend Phase 11 (`39dc751`) и Phase 12 (`e408425`), frontend Phase 13 (`0147a4c`), owner-directed redesign (`3f94b54`) и исправление расчёта квоты (`743b47e`). Последующий изолированный runtime verification подтвердил download при каноническом storage root, основные пользовательские сценарии, Chromium 1440/768/390 и accessibility spot-check (`POST_FIX_CHECKPOINT: PASS`); это историческое product evidence, выполненное до последующего observability checkpoint. Это не подтверждение production readiness.

## Phase 10 — завершена

Цель Phase 10 — сделать публичные ссылки управляемой границей доступа с явной политикой владельца, token/password, срока действия, отзыва, скачивания и folder semantics.

Подтверждено завершены:

- **10.1:** access-control matrix и целевая folder-sharing semantics — [`PHASE-10.1-ACCESS-CONTROL.md`](phases/PHASE-10.1-ACCESS-CONTROL.md), commit `22651e6`.
- **10.2:** fail-closed expiry check в password verification, commit `d23f793`.
- **10.3:** null-safe expiry enforcement в lookup и download count, commit `a51ff17`.
- **10.4:** single-range HTTP streaming и path confinement, commit `f45a00a`.
- **10.5:** атомарный лимит скачиваний и HTTP validation, исходный commit Kilo `9753c97`, исправления и приёмка `951cb2f`.
- **Последующий hardening без новых номеров Phase:** единая public policy и soft-delete enforcement (`1b09424`), `no-store` и dedicated IP/token throttling (`1b09424`, `635985a`, `13ea42e`), password-attempt lockout (`5257de9`).
- **Связанный integrity prerequisite:** явная связь folder mirror через `folderId` (`4b4801f`), транзакционная синхронизация (`dc1d341`) и рекурсивное permanent-delete/empty-trash с PostgreSQL regression coverage (`9962192`).

- **10.6:** публичный просмотр потомков общей папки — `60ac7bd`;
- **10.7:** безопасный scoped download потомка по `fileId` — `60ac7bd`;
- **10.8:** потоковое ZIP-скачивание папки, один слот на архив — `08ea21f`;

Phase 10 завершена: listing, scoped download и ZIP реализованы и проверены. Актуальные завершённые этапы и незавершённые направления указаны в [`ROADMAP.md`](./ROADMAP.md); публикация и production deployment не подтверждены.

## Failure & Security Testing

Ненумерованный checkpoint завершён: реальный disposable restore с проверкой целостности, DB/storage failure-recovery, representative security/ownership/session/rate-limit regressions и privacy signals. Full backend 57 suites / 651 tests PASS без skipped integrations; independent review APPROVE. [Подробное evidence и границы](security/failure-security-checkpoint.md). Production readiness не подтверждена; Phase 13 и observability baseline сохранены.

## Известный deferred backlog

- Автоматический retry для serialization/deadlock конфликтов в транзакционных folder operations, если появится эксплуатационная необходимость.
- Внешние scrape/alerts/log shipping и дополнительные сценарии отказов и нагрузочные проверки за пределами завершённой Phase 12. Базовый ненумерованный Observability & Operations checkpoint завершён; централизованный мониторинг не установлен.
- Production deployment: public CA/domain/bind/scheduler qualification, production offsite/operator qualification и финальный recovery/acceptance; incremental strategy — отдельное решение.

Подробные статусы и критерии приёмки находятся только в [`ROADMAP.md`](./ROADMAP.md); этот раздел не заменяет roadmap.

## Правила использования документации

1. Начинать знакомство с этим документом, затем читать только профильные authoritative документы.
2. Проверять `git status`, текущий commit и статус активной работы перед изменениями.
3. Не выводить завершённость этапа из названия ветки или коммита без подтверждённого результата и обновления roadmap.
Детальные актуальные контракты backup, auth и sharing находятся в профильных документах.

## Production Architecture & Release Gate

Добавлены ранняя fail-closed production config validation до DB initialization и release helpers config/artifact/migrations/runtime. Redis production startup больше не требует, readiness остаётся DB+storage. [Topology](architecture/production-topology.md), [release/rollback](runbooks/release-and-rollback.md), [evidence](runbooks/production-readiness-checkpoint.md): full backend 674 PASS и production same-artifact recovery drill PASS. Независимый review APPROVE. Общая production readiness NOT_READY; previous-version/schema/frontend rollback этим drill не доказаны. Никакой TLS/secrets/offsite rollout не выполнен.


## Production TLS / Proxy Boundary & Private Operational Exposure

Ненумерованный checkpoint: COMPLETE после full gates, runtime evidence и independent review APPROVE. Добавлены standalone production Compose и TLS ingress HTTP308/secure headers; frontend/backend не публикуются, trusted forwarding ограничен точными socket IP двух отдельных сетей. Общий clientIp применяется к существующим process-local лимитам; spoofed headers не меняют client/proto/host от untrusted socket и не обходят budgets. Health/readiness/metrics закрыты обоими nginx, internal metrics сохраняет Bearer. Full backend 59 suites / 686 tests PASS; focused 54 PASS; lint/build/typecheck/config validation PASS. Реальный nginx self-signed TLS smoke и Chromium login/files/fonts/CSP PASS. [Evidence и ограничения](runbooks/production-readiness-checkpoint.md). Public CA provisioning/renewal и конечный production deployment не заявляются. Общая готовность NOT_READY: secret lifecycle, encrypted/offsite backup и final recovery/acceptance остаются блокерами. Предыдущие COMPLETE checkpoints сохранены; новая Phase не создана, следующий блок автоматически не начинается.

## Production Readiness — Secret Lifecycle

Ненумерованный checkpoint: COMPLETE; independent review APPROVE. Инвентарь actual secrets, strengthened fail-closed validation, external-only CSPRNG generation, Docker context exclusions и vendor-neutral environment delivery завершены. JWT planned maintenance cutover явно инвалидирует старые tokens; DB/metrics rotation и rollback проверены на isolated compiled runtime. Focused106, full backend702 (59 suites, без skipped), generator1, lint/build/typecheck/Compose gates PASS. [Контракт](security/secret-lifecycle.md), [evidence и ограничения](runbooks/production-readiness-checkpoint.md). Автоматическая JWT ротация не добавлена. OVERALL_PRODUCTION_READINESS: NOT_READY; encrypted/offsite backup, public certificate lifecycle и final recovery/acceptance остаются блокерами. Предыдущие COMPLETE checkpoints сохранены; новая Phase не создана. Рекомендуемый следующий блок — encrypted/offsite backup, автоматически не начинается.


## Production Readiness — Backup Productionization

Ненумерованный checkpoint: COMPLETE в границах реализации и isolated qualification; independent review APPROVE. Standard age encrypted full backups, verified vendor-neutral filesystem replication, atomic generation sets, retention7/30d (minimum2), safe failure signals и encrypted offsite restore поверх существующего v1 tooling. Focused34, legacy backup27, restore validation15 PASS; real offsite-authoritative disposable DB/storage drill и readiness200 PASS. [Контракт, evidence и ограничения](runbooks/backup-productionization.md). Production физический offsite mount/failure domain, schedule/alerts, key custody и full-volume RPO/RTO требуют operator validation. Incremental engine не добавлен. OVERALL_PRODUCTION_READINESS: NOT_READY; public certificate lifecycle, final recovery/acceptance и remaining operator/release checks остаются блокерами. Новая Phase не создана; следующий блок автоматически не начинается.


## Production Readiness — Public Certificate Lifecycle

Ненумерованный checkpoint: COMPLETE в границах native Linux lifecycle mechanics; independent review APPROVE. Certbot issuance/HTTP01 renewal contract, external-only snapshots/key0600, atomic activation, nginx validation/graceful reload/served fingerprint/rollback, configurable expiry JSON signaling завершены. Focused10/10 и native Linux daemon-side bind runtime PASS; public ACME protocol/CA issuance не упражнялись. Docker Desktop/macOS host shared bind не поддерживается из-за stale atomic symlink. [Контракт](runbooks/certificate-lifecycle.md), [evidence/ограничения](runbooks/production-readiness-checkpoint.md). OVERALL_PRODUCTION_READINESS: NOT_READY. Production CA/domain/bind/scheduler/alerts qualification, final recovery/acceptance и remaining operator/release checks остаются gates. Новая Phase не создана; предыдущие COMPLETE сохранены. Следующий рекомендуемый блок — final acceptance/go-live gate; автоматически не начинается.


## Final Production Acceptance / Go-Live Gate — 2026-10-01

Ненумерованная финальная кампания; новая Phase не создана. **OVERALL_PRODUCTION_READINESS: NOT_READY**. Fresh backend702/702 и frontend96/96, locked Docker builds, previous-backend compiled rollback и encrypted same-host offsite recovery PASS в явно ограниченных границах. Полный production deployment/TLS E2E остановлен occupied fixed proxy subnets; существующее preview не менялось. Public DNS/CA/target bind, operational scheduler/alert delivery, independent offsite/key custody/approved measured budgets и полный previous backend/frontend immutable-pair/operator acceptance остаются BLOCKING. Исправлен подтверждённый raw-URI/token logging дефект обоих nginx; raw proxy error diagnostics исключены, status/time и backend безопасные logs сохранены. [Матрица, raw evidence, классификации и operator checklist](runbooks/final-production-acceptance.md). Предыдущие COMPLETE checkpoints сохранены; запуск не разрешён, следующий workstream автоматически не начинается.

Independent final review: **NO_GO** по raw evidence. Дополнительно unresolved external-only secret input path legacy backup/restore versus checkout .env; workaround не применён. Dependency audit finding/exposure см. final acceptance.
