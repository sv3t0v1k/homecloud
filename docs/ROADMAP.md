# HomeCloud — единый roadmap

## Актуальная линия 1.x — 2 января 2027

- Кандидат 1.1.6 (вместо неопубликованного 1.1.5): штатное обновление SSD ON без архива пользовательских файлов при неизменной истории миграций после первого полного бэкапа. Три подписанных TEST-перехода прошли, включая обновление зависимостей; RELEASE пока не опубликован. [Заметки 1.1.6](releases/1.1.6.md).

- Опубликованный [RELEASE 1.1.4](https://github.com/sv3t0v1k/homecloud/releases/tag/v1.1.4): исправления корзины, восстановления, SSD и центра передач; подписанный TEST и все 10 native recovery сценариев прошли. RELEASE CI 15/15, подпись и каталог подтверждены; отдельный штатный переход 1.1.3 → 1.1.4 завершён, PROD остаётся 1.1.3. [Заметки 1.1.4](releases/1.1.4.md).

- Подписанный RELEASE [1.1.3](https://github.com/sv3t0v1k/homecloud/releases/tag/v1.1.3), [CI 52464833574](https://github.com/sv3t0v1k/homecloud/actions/runs/52464833574): 15/15 заданий, Ed25519, 168 хэшей источников, 64 миграции, пять квалифицированных ролей. Коммит `af4fc93a930b4c88be1dab2cfaf4a10d66c7956d`, manifest `7b2e58fc9e0c6e7f16810bfc22c7ddac25da63cac07c53ef71e64f7f4a358c13`; [подписанный каталог](https://github.com/sv3t0v1k/homecloud/actions/runs/52481253299).
- Подписанный TEST: `bb55148ced0c5b37505d6f5a76c78abfca2774d6`, [CI 52438047740](https://github.com/sv3t0v1k/homecloud/actions/runs/52438047740), manifest `1b1ce4a2d082008ad6d1a2ed6091fce68558b1d4df8494eb584324c356564f8b`, 175 хэшей источников, 64 миграции. Установлен штатно 29.12.2026 в 13:33 (UTC+10); шесть здоровых сервисов и отдельный ingress, контрольные показатели базы, файлов и NAS совпали. [Заметки 1.1.3](releases/1.1.3.md).
- Штатный переход RELEASE 1.1.2 → 1.1.3 на отдельном стенде завершился 29.12.2026 в 18:38 (UTC+10): `INSTALLED / COMPLETE`, около 11 минут, 64 миграции, пять здоровых основных сервисов и отдельный ingress; два контрольных файла на диске и через браузер совпали по SHA-256. Интерфейс обновлений сообщил `current`. PROD штатно обновлён до 1.1.3 29.12.2026 в 20:26 (UTC+10): 64 миграции, пять healthy-сервисов, совпали 85 записей файлов и контрольный агрегат, внешний HTTPS 200. Активация NAS capture не является частью обычного обновления.
- Независимая квалификация стабильного перехода 1.1.1 → 1.1.2 штатной кнопкой: отдельный изолированный стенд, `INSTALLED / COMPLETE`, 61 миграция, пять здоровых сервисов плюс независимый ingress; два синтетических файла скачаны через браузер и совпали по SHA-256. PROD обновлён штатно 28.12.2026 в 04:18 (UTC+10); точный подписанный manifest, 61 миграция, пять здоровых основных сервисов, интерфейс версии 1.1.2 и внешний HTTPS 200 подтверждены; агрегатные контрольные показатели данных совпали до/после. Это не утверждение независимой offsite-квалификации или наличия пользовательского выбора постоянного тома.
- 1.1.2 включает версии обычных файлов (текущая + две предыдущие по умолчанию), умный поиск, личную активность, анализ хранилища, управление внешними библиотеками и явную возобновляемую замену при квалифицированном authority, без версионности NFS; [пределы](runbooks/external-library-management.md). Прежний NFS append остаётся ограниченным 1 ГиБ. Дизайн/диагностика/оптимизация обновлений включены; функции 1.1.3 описаны в заметках к выпуску.

## Следующая работа — согласованные направления, не завершённые этапы

- Выпуск 1.1.3 опубликован: центр передач, управление ссылками, диагностика, личный доступ, большой NFS append с отдельной операторской активацией, единый Liquid Glass, исправления сессии и предпросмотра. TEST принят, подписанный RELEASE и штатный переход с 1.1.2 на изолированном стенде квалифицированы. Коллекции и Cmd+K исключены.
- Дальнейшие отдельные workstreams — управляемые постоянные тома и перенос; независимая offsite-копия и эксплуатационная приёмка мониторинга; ручной Security Maintenance workflow. Независимая копия требует доказанной физической независимости, отдельной копии NAS и безопасного хранения ключей. Не объединять рисковые операции в одну неквалифицированную поставку.
- [Проектный порядок, границы и acceptance gates](superpowers/specs/2026-12-28-roadmap-next-stages-design.md). Физические цели, расширение прав и рабочая эксплуатационная активация требуют отдельных явных предпосылок. Никаких новых номеров Phase и утверждений COMPLETE без проверок.

## Исторический кандидат 1.1.1 (27 декабря 2026)

- Накопительный выпуск: Office DOCX/XLSX/PPTX только для чтения, PWA,
  диагностика, Quick Look, мобильная панель, корзина, NAS и полировка Liquid Glass 2.0.
  [Список изменений](../CHANGELOG.md), [заметки](releases/1.1.1.md).
- Точный подписанный TEST `8fbb767b` установлен и проверен; 52 миграции,
  6 сервисов, контрольные SHA-256 совпали. RELEASE-квалификация и обычный
  переход из опубликованной 1.1.0 выполняются отдельно.
- Следующие функции не включаются в этот цикл; до подписанной публикации
  стабильной остаётся 1.1.0.

## Историческая линия 1.x (25 декабря 2026)

- Стабильный выпуск: [1.1.0](releases/1.1.0.md). [Подписанный релиз](https://github.com/sv3t0v1k/homecloud/releases/tag/v1.1.0), [квалификация RELEASE](https://github.com/sv3t0v1k/homecloud/actions/runs/51811418254) и [стабильный каталог](https://github.com/sv3t0v1k/homecloud/actions/runs/51816018918). Штатный UI-переход из публичной 1.0.9 завершился на отдельном стенде: 52 миграции, пять здоровых основных сервисов, сохранены контрольные файлы и администратор, независимый ingress активирован таймером, обычный браузерный вход и доступ к контрольным файлам подтверждены.
- Внешние библиотеки и подписанное восстановление с SSD ON поддерживаются в [1.0.7](releases/1.0.7.md) и последующих стабильных выпусках, в пределах [инструкции оператора](runbooks/external-libraries.md).
- В 1.0.9: независимые загрузки, обслуживание, оптимизация и возобновление передач, сеансы, избранное, миниатюры, мобильный интерфейс и ротация служебных комплектов SSD. [Квалификация RELEASE](https://github.com/sv3t0v1k/homecloud/actions/runs/51583755302) пройдена.
- Поддержка NAS появилась в 1.1.0; перенос между постоянными томами и интеграция Rust остаются за пределами этого выпуска.
- В 1.1.0 (не входит в 1.0.9): фирменная страница общего обслуживания сайта с HTTP 503, независимая от контейнеров приложения. Включение автоматически при обновлении или вручную администратором. Та же страница по публичным ссылкам без раскрытия имени, содержимого и других метаданных файлов/папок; после снятия обслуживания действующие ссылки снова ведут к прежним файлам. API и запросы скачивания/докачки получают HTTP 503 с `Retry-After`, а не HTML вместо ожидаемого машинного ответа. Это отдельно от уже реализованной в 1.0.9 паузы приёма новых загрузок. Ручное восстановление доступно только через `/maintenance-admin` с авторизацией администратора; автоматическое обслуживание закрывает и эту страницу. [Инструкция](runbooks/site-maintenance.md).
- В 1.1.0: Liquid Glass 2.0, плавные загрузки и ускорение финализации, автоматическое возобновление после ручной паузы, иконки форматов и внешние библиотеки NFSv4.2. [Полный подписанный TEST](https://github.com/sv3t0v1k/homecloud/actions/runs/51794133458) установлен через обычную кнопку с предыдущего TEST с активным writer; подтверждены 52 миграции, шесть здоровых сервисов, сохранность локальных и NFS-файлов и 503 → 200 при обновлении. [Заметки и границы](releases/1.1.0.md).
- NFS v2 — чтение; отдельный v3 — добавление только новых файлов в одну явно разрешённую папку (без замены, пользовательского удаления, перемещения или гостевой записи). Нативная проверка и подписанные TEST-переходы пройдены. Мастер NAS подключает подготовленный экспорт из админки только после отдельного разрешения адресов оператором; для append [PR #263](https://github.com/sv3t0v1k/homecloud/pull/263) выполняет завершающую физическую проверку в новом запуске штатного archive worker, не публикуя разрешение по старой VFS-проекции. Отложенная проверка append на финальном TEST `fed1b49` подтверждена реальным запросом из UI и штатным таймером; обычное UI-обновление с активным writer на тот же код прошло с сохранением данных. Подключение нового append, обычная регистрация, ACL и загрузка 8 МиБ через UI также подтверждены; после штатной перезагрузки NFS-проекции и доступ с прежними правами восстановились автоматически. SHA-256 четырёх NFS- и двух HDD-контрольных файлов после перезагрузки совпали, staging пуст.
- Для каждого выпуска поддерживать [CHANGELOG](../CHANGELOG.md), README, документацию и GitHub Release notes в согласованном состоянии; см. [порядок публикации](runbooks/release-management.md#актуальная-линия-и-документация-выпуска).

Исторические контрольные точки ниже сохранены; их версии, цифры и статусы
относятся к датам соответствующих проверок, а не к состоянию 1.x сегодня.
В частности, прежние NO_GO, PARTIAL и SSD OFF описывают соответствующие
старые срезы; актуальный 1.1.3 и оставшиеся границы указаны в верхней сводке.

## CI-SIMPLIFY — упрощение инфраструктуры

Статус: IN_PROGRESS.

Концепция утверждена владельцем.
Разработка ведётся в отдельной рабочей ветке.

Цель: отказ от автоматического CI повседневной
разработки, ручная публикация TEST и RELEASE,
сохранение функциональных тестов и безопасности.

Подробный план:
[CI-SIMPLIFY](runbooks/ci-simplify.md).

Независимый технический review PR #105 завершён: PASS.
Проверенный HEAD: 7fb8d85fa2ec2193b397ffa4b766141a253d1a12.
Владелец отменил предварительный цикл RELEASE v2.
Чистая установка и обновление проверяются на двух RELEASE v3
после интеграции новой системы публикации.
B-01, hosted qualification и серверная приёмка остаются PENDING.

**TEST Channel — актуальное состояние VM 120 на 2026-11-24:** установлен `f5ae4fbbb94776bf0ff7c9909d070966d12d92f7` (защищённый `test`, merge PR #91; история включения PR #85–#91). Первый полный self-service цикл выполнен: UI-заявка владельца на manifest `c43ce7f…` принята постоянным single-slot listener `homecloud-update-admission.path` (`enabled/active`), установка прошла автоматически (~2 мин), terminal receipt архивирован, host вернулся в NO_JOB; 35 миграций, 4/4 healthy, `AUTO_UPDATE=false` сохраняется — автоматической установки по расписанию нет. Ручное открытие/закрытие admission-окна больше не требуется. [Evidence self-service цикла](./evidence/vm120-e2e/self-service-ui-window-20261124.md), [evidence перехода](./evidence/vm120-e2e/trusted-transition-20261124.md). **Production RELEASE — NO_GO.**

**TEST Channel v1 и периодическое TEST Discovery — Operational E2E PASS на VM 120 (2026-11-06).** На VM установлена J `76474223ebd7a2fc0dab418a2778dcdd42ab18bc`; защищённый `test` содержит обнаруженную K `8dbcc4088f9545863ed78d31c4446964ba534a93`. Установка I → J из административного UI, backup, restore и version rollback проверены на TEST; четыре контейнера healthy, 30 миграций, HTTPS, авторизация и файлы подтверждены. Discovery timer `enabled/active`, обнаружение автоматическое, установка только по нажатию администратора, `AUTO_UPDATE=false`. [TEST Channel checkpoint](./evidence/test-channel-v1-operational-20261106.md), [discovery evidence из PR #34](./evidence/vm120-e2e/test-discovery-2026-11-06.md), [PR #34](https://github.com/sv3t0v1k/https---github.com-sv3t0v1k-HomeCloud/pull/34). **Production RELEASE — NO_GO.**

**Исторический test checkpoint на 2026-10-30:** установлен backend `0387feda2496adc3c0e97d2653c7de6bc055a9d7` и frontend `52ddb5dac277a11ec783b4ca9bdeb89e992c4487`. Browser Acceptance QA, включая UX v2, ZIP и Public Sharing, принята в проверенном тестовом объёме; backup/isolated restore, метаданные установленной версии, 30 миграций и health 4/4 — PASS. QA-данные перемещены в корзину, evidence сохранены. [Границы и доказательства](#test-deployment-and-browser-acceptance-2026-10-30). Production — **NO_GO**, Multi-Storage — **DEFERRED**.

**Состояние на 2026-10-13:** полный 50 ГиБ Browser E2E — **PASS** в IAB/localhost ([доказательства](evidence/archive/browser-50gib-qualification-20261006/report.md)); универсальное хранение и очередь с докачкой подтверждены; единственный Mac тестовый стек — `homecloud-preview`, основной `docker-compose.yml`, HTTP localhost:8080 и постоянные volumes; TLS не требуется для ежедневной работы. Safari 50 ГиБ — **UNQUALIFIED**, production — **NOT_READY / NO_GO**. Предпроизводственная версия `v0.9.0-local.1` не вводит новую Phase. [Контракт версии](runbooks/local-release-baseline.md).

Разделы выполненных Phase и датированные checkpoints ниже — история на соответствующую дату. Старые 1/10 ГиБ, Blob/100 МиБ, O(N²), BLOCKED/FAIL и временные TLS paths сохраняются как исторические границы; актуальное состояние задают позднейшие ненумерованные checkpoints и эта сводка.

> Единственный источник истины по статусам и последовательности работ. Архитектурный обзор находится в [`PROJECT-STATE.md`](./PROJECT-STATE.md). Статус `COMPLETE` присваивается только после проверки результата и фиксации подтверждающего commit/checkpoint.

## Правила ведения

1. Перед началом работы проверить этот документ, `git status` и текущий commit.
2. Работать только в границах явно утверждённой задачи.
3. Не начинать следующий этап самостоятельно.
4. Не считать название commit или наличие незакоммиченных файлов доказательством завершения.
5. Сначала проверить acceptance criteria, затем обновить roadmap.
6. Новые номера Phase вводятся только отдельным решением владельца проекта. Ненумерованные задачи остаются backlog.

## Сводка статусов

| Область | Статус | Подтверждение |
|---|---|---|
| Phase 1–4 — security baseline | `COMPLETE` | `security-phase-4-batch-1` → `f37d323` |
| Phase 5 — Backup & Disaster Recovery | `COMPLETE` | `phase-5-backup-dr-complete` → `1297051` |
| Phase 6 — Database Integrity & Performance | `COMPLETE` | отчёты Phase 6.1/6.2/6.3 |
| Phase 7 — Storage & Filesystem Integrity | `COMPLETE` | commits серии Phase 7, итог зафиксирован в `c877829` |
| Phase 8 — Uploads & Large Files | `COMPLETE` | commits серии Phase 8 и Remediation B, итог зафиксирован в `c877829` |
| Phase 9 — Authentication & Sessions | `COMPLETE` | `83adfa1`, `11b27f2`, `744b27c`, `09dea37` |
| Phase 10 — Sharing & Access Control | `COMPLETE` | 10.1–10.8 подтверждены; checkpoint `08ea21f` |
| Phase 11 — Backend/API Hardening | `COMPLETE` | 11.1–11.5; checkpoint `39dc751` |
| Phase 12 — Performance & Scalability | `COMPLETE` | 12.1–12.6; checkpoint `e408425` |
| Phase 13 — Frontend | `COMPLETE` | 13.1–13.7; checkpoint `0147a4c` |
| Observability & Operations — ненумерованный operational baseline | `COMPLETE` | checkpoint `cefff50`; [evidence](runbooks/observability-checkpoint.md) |
| Failure & Security Testing — ненумерованный checkpoint | `COMPLETE` | [evidence и границы](security/failure-security-checkpoint.md) |
| Универсальное хранение и докачка — ненумерованный checkpoint | `COMPLETE` | [IAB/Safari functional evidence](evidence/archive/universal-storage-upload-ux-20261005/report.md) |
| Единый локальный Docker baseline — ненумерованный checkpoint | `COMPLETE` | `bf97bef` / `f578030`; [runbook и preservation boundaries](runbooks/operations-runbook.md) |
| D5.1 — Release Management & CI Foundation | `PARTIAL / RELEASE_BLOCKED` | Штатный PR CI подтверждён для PR №5–8; опубликованный совместимый beta-кандидат канала `test` не подтверждён. [Test checkpoint](#test-deployment-and-browser-acceptance-2026-10-30) |
| Полный 50 ГиБ IAB Browser E2E — ненумерованный checkpoint | `PASS` | `167498d`; [scope/evidence](evidence/archive/browser-50gib-qualification-20261006/report.md); Safari 50 ГиБ UNQUALIFIED |
| Test deployment / Browser Acceptance, включая UX v2 и ZIP | `PASS` в проверенном тестовом объёме | Разные SHA backend/frontend, QA, backup/restore, metadata, 30 миграций и health 4/4 подтверждены; [test checkpoint](#test-deployment-and-browser-acceptance-2026-10-30) |
| Public Folder Sharing v1.0 — анонимная загрузка в общую папку | `PARTIAL` | Safari Browser Acceptance PASS в проверенном тестовом объёме; исторический план и ограничения сохраняются. [Test checkpoint](#test-deployment-and-browser-acceptance-2026-10-30) |
| TEST Channel v1 — ручная установка и восстановление | `Operational E2E PASS` на VM 120 | UI install I → J, backup, restore, version rollback, 30 миграций, HTTPS/auth и SHA256 файлов; [checkpoint](./evidence/test-channel-v1-operational-20261106.md) |
| Периодическое обнаружение TEST-сборок | `Operational PASS` на VM 120 | Два разовых и два запуска timer с кодом 0; UI показывает K при установленной J, автоматической установки нет; timer `enabled/active`, `AUTO_UPDATE=false`; [evidence](./evidence/vm120-e2e/test-discovery-2026-11-06.md), [PR #34](https://github.com/sv3t0v1k/https---github.com-sv3t0v1k-HomeCloud/pull/34) |
| Production RELEASE | `NO_GO` | TEST qualification не является production release qualification; [production gate](runbooks/final-production-acceptance.md) |
| Multi-Storage и выбор пользователем места хранения | `DEFERRED` | Исторические checkpoint’ы и зависимости сохранены в соответствующих разделах; продолжение только после отдельного решения |

## Completed

### Phase 1–4 — Security baseline

Подтверждён только общий checkpoint `f37d323`. Детальный состав не восстанавливается по догадке.

### Phase 5 — Backup & Disaster Recovery

Реализованы fail-closed backup/restore, checksum и metadata sidecar, безопасное переключение storage, reconciliation, retention и health check после восстановления.

Авторитетные документы:

- [`PHASE-5.1-BACKUP-DR-ARCHITECTURE.md`](phases/PHASE-5.1-BACKUP-DR-ARCHITECTURE.md)
- [`backup-and-restore.md`](runbooks/backup-and-restore.md)

Acceptance criteria подтверждены checkpoint-тегом `phase-5-backup-dr-complete` (`1297051`) и профильными safety tests.

### Phase 6 — Database Integrity & Performance

Завершены аудит, transactional remediation и final DB hardening: FK, индексы, ограничения целостности и атомарный учёт квоты.

Авторитетные документы:

- [`phase-6.1-audit-report.md`](security/phase-6.1-audit-report.md)
- [`phase-6.2-remediation-report.md`](security/phase-6.2-remediation-report.md)

### Phase 7 — Storage & Filesystem Integrity

Завершены:

- транзакционные `createFile` и `createFolder`;
- безопасный порядок физического удаления после commit;
- защита от циклов папок;
- проверки непустых имён и соответствующая миграция;
- критические regression/failure tests.

Acceptance criteria: закрыты F-08, F-09 и F-13; ownership/path/name/cycle и DB/filesystem invariants покрыты тестами; итог зафиксирован в истории Phase 7 и commit `c877829`.

### Phase 8 — Uploads & Large Files

Завершены:

- JSON → JSONB для `uploadedChunks`;
- лимиты file/chunk/session;
- idempotent upload и completion;
- pessimistic quota locking;
- DB ↔ disk reconciliation;
- атомарная запись чанков и cleanup stale/orphan temp data;
- memory-safe MIME detection.

Acceptance criteria: F-07 закрыт; migration/entity/tests согласованы; quota, retry, stale cleanup и failure scenarios покрыты тестами; итог зафиксирован в `c877829` и последующих Remediation B commits.

### Phase 9 — Authentication & Sessions

Завершены threat model, session lifecycle, refresh rotation/reuse/revocation/concurrency hardening, cleanup истёкших токенов и синхронизация README/API.

Авторитетные документы:

- [`auth-threat-model.md`](security/auth-threat-model.md)
- [`session-lifecycle.md`](security/session-lifecycle.md)

Acceptance criteria: lifecycle и threat model документированы; expiry/reuse/revocation/concurrency покрыты regression tests; production-like startup/security configuration проверена.

### Phase 10 — подтверждённая часть

- **10.1:** access-control matrix и folder-sharing semantics — `22651e6`, документ [`PHASE-10.1-ACCESS-CONTROL.md`](phases/PHASE-10.1-ACCESS-CONTROL.md).
- **10.2:** fail-closed expiry check в password verification — `d23f793`.
- **10.3:** null-safe expiry enforcement в public lookup и download count — `a51ff17`.
- **10.4:** HTTP single-range streaming, ответы 200/206/416 и confinement storage path — `f45a00a`.

- **10.5:** `maxDownloads` — работа Kilo `9753c97`, исправления и приёмка `951cb2f`; [`отчёт`](phases/PHASE-10.5-REVIEW.md). 217 backend tests PASS, включая реальную PostgreSQL concurrency и migration up/down; lint/build PASS.

- **10.6:** публичный просмотр потомков общей папки — `60ac7bd`;
- **10.7:** безопасное scoped download потомка по `fileId` — `60ac7bd`;
- **10.8:** потоковое ZIP-скачивание папки, один слот на архив — `08ea21f`;
- dedicated IP/token/attempt rate limiting — `1b09424`, `635985a`, `13ea42e`;
- атомарная блокировка перебора password-protected share — `5257de9`;
- явная связь folder mirror через `folderId` и транзакционная синхронизация жизненного цикла папок — `4b4801f`, `dc1d341`, `9962192`.

Стабильный checkpoint Phase 10: `08ea21f`.

Общий acceptance criteria Phase 10 — все пункты соблюдены и подтверждены commit `08ea21f`:

- access-control matrix и folder semantics документированы;
- все public endpoints применяют согласованную проверку состояния ссылки, password, expiry, ownership и file/folder policy;
- streaming, Range, download policy и revocation покрыты тестами;
- удалённый или недоступный объект не выдаёт содержимое;
- README/API reference соответствуют фактической реализации;
- итоговый commit проверен и roadmap обновлён.

## Phase 11 — Backend/API Hardening — COMPLETE

11.1 API Boundary Inventory — COMPLETE
- auth/users/health;
- files/folders/uploads/previews;
- sharing boundary;
- no confirmed authz/IDOR defects;
- no Phase 10 sharing regression.

11.2 Validation & Error Contracts — COMPLETE
- Auth: RefreshTokenDto/LogoutDto gained `@IsString`+`@IsNotEmpty`+`@MaxLength(1024)` (`abdc9f3`); valid `refreshToken` reaches handler → 200; missing/non-string/empty/over-limit/unknown → 400; global ValidationPipe unchanged (behavior verified empirically).
- Users: GET/PATCH `/users/me`, authenticated-but-absent, now `404` via `NotFoundException` instead of HTTP 200 `{error}` / 500; successful responses still strip `password` (`b258056`).
- Input bounds: `CreateShareDto.password` ≤1024, `CreateSessionDto.filename` ≤255, `UpdateProfileDto.avatar` ≤255; at-limit accepted, above-limit rejected (`f79666b`).
Regression: `auth.validation.spec.ts`, `users.controller.contract.spec.ts`, `dto-input-bounds.spec.ts`; `tsc --noEmit` clean.

11.3 HTTP Cache Boundary — COMPLETE
- Authenticated `GET /previews/:id/thumbnail` (JwtGuard) now serves `Cache-Control: private, max-age=86400` + `Vary: Authorization`; `public` directive removed (`259148b`). Preview generation/storage and public-sharing no-store policy unchanged.
- Regression: `previews.controller.spec.ts` asserts private policy, absent `public`, `Vary: Authorization`, and unauthenticated → 403 without reaching the service; `previews.service.spec.ts` unchanged.

11.4 Health Readiness Contract — COMPLETE
- 11.4A inventory: PostgreSQL required at startup (TypeOrmModule pool), storage root required (StorageService constructor `ensureDirectories`), Redis UNUSED (no client/import/consumer in `src/`).
- 11.4B implementation: `GET /api/v1/health` unchanged as process liveness; new `GET /api/v1/health/ready` returns 200 only when PostgreSQL `SELECT 1` succeeds **and** storage root exists + is directory + process has `W_OK`; otherwise 503 with `{ status:"not_ready", checks:{ database, storage } }`. No raw errors, credentials, filesystem paths or stack traces exposed. Redis not instantiated, not queried, not in readiness result.
- 11.4C orchestration alignment: backend Docker healthcheck switched from liveness `/api/v1/health` to readiness `/api/v1/health/ready` (interval 10s, timeout 5s, retries 5, start_period 30s). No startup cycle introduced — DB already `depends_on service_healthy` before the healthcheck runs; `storage_data` volume mounted before healthcheck executes. Redis removed from backend `depends_on` — zero runtime consumers; Redis service itself stays in compose (deferred separately). Frontend depends only on backend.
- Smoke verification (Docker available): rebuilt image `homecloud-backend:11.4b`; container on `homecloud_app_network` with `storage_data` mounted and `homeredis` **exited** → `/health` 200, `/health/ready` 200 `{"checks":{"database":"ok","storage":"ok"}}`. DB-unreachable container exits fail-closed during TypeORM bootstrap (expected). Smoke containers removed; production stack intact.
- Tests: `backend/src/common/health.controller.spec.ts` 7/7 — liveness unchanged/no-probe; ready→200; DB fail→503; storage missing→503; not-directory→503; not-writable→503; error/path/credential non-exposure. `tsc --noEmit` clean.
- Commit: `6d065f2` (11.4B), `919de64` (11.4C compose).

11.5 Final Gate & Documentation — COMPLETE
- focused regressions: `health.controller.spec` 7/7;
- full backend suite: 354 passed, 10 skipped, 0 failed (2 suites skipped — real-Postgres, gated by `HOMECLOUD_TEST_DATABASE_URL`);
- tsc: clean;
- lint: 0 errors (15 pre-existing warnings in `security.config.spec.ts`, outside Phase 11 scope);
- build: `nest build` clean, `dist/` gitignored;
- documentation reconciliation: roadmap updated, Phase 11 marked COMPLETE.
- Final Phase 11 checkpoint: `39dc751`; readiness и Compose changes подтверждены `6d065f2` и `919de64`.

Phase 11 acceptance:
1. confirmed boundary validation gaps closed;
2. users error contracts normalized;
3. authenticated thumbnail cannot be publicly cached;
4. approved readiness contract implemented and tested;
5. no authz/IDOR or Phase 10 sharing regression;
6. full final gate PASS.

Explicitly deferred / not Phase 11 defects:
- dedicated per-user upload-chunk rate limiting pending evidence/policy;
- broad rate-limit redesign;
- performance/load testing;
- observability;
- frontend;
- production deployment/TLS/secrets;
- Phase 10 sharing redesign.

## Phase 12 — Performance & Scalability — COMPLETE

Goal: establish measurable backend performance characteristics, identify evidence-backed bottlenecks, remediate only confirmed critical issues, and verify improvements without weakening correctness/security guarantees.

### 12.1 Performance Baseline & Hot-Path Inventory — COMPLETE
- reproducible baseline scenarios and measurement methodology;
- DB/query hot-path inventory;
- filesystem/streaming hot-path inventory;
- uploads/downloads/listing/search/previews/sharing/ZIP;
- distinguish structural risks from measurement candidates;
- no optimization during inventory.

Accepted DB/query structural risks:
- unbounded list/search/trash/upload-session/share result sets;
- `cleanupExpiredSessions` materializes all active sessions globally then filters in JS;
- `cleanupOrphanedTempDirs` performs one DB lookup per temp directory (N+1).

Accepted filesystem/request-path structural risks:
- `completeUpload` whole-chunk synchronous `readFileSync`, bounded by configured chunk size;
- `uploadChunk`/`completeUpload` run O(totalChunks) synchronous `existsSync`/`statSync` reconciliation loops;
- thumbnail/image preview synchronous whole-file read, bounded to 5 MB;
- `StorageService` synchronous `existsSync`/`mkdirSync` on file-creation paths.

Already-streaming paths (no whole-file or archive buffering confirmed):
- public download/Range streams via `createReadStream` → `pipe(res)`;
- folder ZIP streams via `archiver` → `res`, members streamed individually.

Accepted measurement contract:
12.2: listing/search scaling; cleanup DB query count/timing; PostgreSQL query plans where justified.
12.3: upload reconciliation/assembly scaling; preview latency vs bounded input size; download/Range/ZIP baseline verification.
12.4: concurrent upload/locking behavior.

Methodology: fixed/reproducible environment; comparative before/after evidence; no invented production SLOs or arbitrary universal thresholds.

Policy: structural evidence may justify placement in remediation backlog; when practical, obtain baseline BEFORE implementation so 12.5 can verify before/after effect; indexes, full-text/trigram and lock redesign require measurement evidence; already-streaming download/Range/ZIP must not be redesigned without evidence.

### 12.2 Database Query Performance — COMPLETE

**Query/listing evidence**
- trusted 1k/10k/100k measurements established proportional growth for unbounded listing/search paths;
- search leading-wildcard `ILIKE` has confirmed scan-bound behavior;
- `findAll` at 100k showed parallel scan/external sort, while service-level cost is strongly affected by TypeORM hydration/result volume;
- `listUploadSessions` and `listUserShares` scale proportionally with returned cardinality.

**Remediation**
- `cleanupOrphanedTempDirs()` N+1 classification removed;
- production now loads referenced `tempPaths` once and performs in-memory set membership;
- DB failure remains fail-safe: delete nothing.

**Trusted AFTER evidence (committed harness, isolated benchmark DB, storage guard)**
- 1k: median 6.67 ms, 1 classification query, 900 referenced / 100 orphan / 100 deleted;
- 10k: median 45.36 ms, 1 classification query, 9000 referenced / 1000 orphan / 1000 deleted;
- DB/storage residual = 0;
- benchmark isolation PASS;
- normal resources untouched.
- Speedup against old cleanup timings NOT calculated.

**Evidence caveat**
- old cleanup timings are NOT trusted baseline because earlier harness had storage-isolation and wiring defects;
- old 1000/10000 query counts may be retained only as structural diagnostic evidence of the former N+1 algorithm.

**Explicit deferred / no-change decisions**
- pagination for `findAll`/`findFolders`/`listUploadSessions`/`listUserShares` deferred because it changes existing API/frontend contracts;
- search pagination deferred for the same contract reason;
- trigram/full-text search deferred: no evidence sufficient to justify that redesign in 12.2;
- `cleanupExpiredSessions` unbounded materialization deferred; FS side effects prevent unsafe bulk-delete shortcut;
- no additional DB index added because current evidence did not justify one.

**Final Gate**
- focused regressions: cleanupOrphanedTempDirs 7/7, bench cleanup 19/19;
- full backend suite: 379 passed, 10 skipped;
- typecheck PASS;
- lint PASS: 0 errors, 15 pre-existing test warnings;
- build PASS;
- diff-check PASS.

### 12.3 Filesystem & Streaming Performance — COMPLETE

**Findings and final decisions**
- A — `uploadChunk` reconciliation: `DEFER`. The real request path remains O(totalChunks): 100/1000/5000 chunks caused 101/1001/5001 `existsSync` calls and one `statSync`. Safe removal requires per-chunk schema/recovery and observable progress/API redesign; the current scan repairs arbitrary FS ↔ DB drift, while JSONB `uploadedChunks` remains O(N). The risk remains open.
- B — `completeUpload` backpressure: `FIX_CONFIRMED`. Before, `write(false)` was ignored and writable buffering grew to the full upload size. Since `2cfc61a5`, assembly awaits `drain`; trusted multi-chunk evidence bounded `maxWritableLength` to one 5 MiB chunk, drains matched false writes, and correctness was preserved.
- B-extra — `completeUpload` synchronous chunk read: `DEFER`. With the default 50 MiB `MAX_CHUNK_SIZE`, trusted one-chunk direct `readFileSync` median was 2.827 ms (range 2.733–2.998 ms), immediate delay 3.927 ms, and callback maximum about 4.073 ms. At 1 MiB the direct/immediate medians were 0.144/0.173 ms; at 5 MiB, 0.375/0.443 ms. The synchronous risk has not disappeared; it is accepted under the current cap and must be re-evaluated if the cap, storage, or runtime assumptions change (`4e612364`).
- C1 — physical file copy: `FIX_CONFIRMED`. The 100 MiB immediate delay changed from about 47.95 ms to about 0.019 ms, callbacks before service return from 0/20 to 20/20, synchronous copy calls from 1 to 0, with one async copy attempt; SHA, metadata, and quota remained correct (`3bf48fc9`, benchmark adaptation `16572dcb`). This confirms restored event-loop responsiveness, not a faster physical copy.
- C2 — copy metadata/quota consistency: `FIX_CONFIRMED`. The async physical copy precedes a short DB transaction; quota reservation and metadata save use the same transaction manager, with compensation and an explicit ambiguous-commit policy. In the PostgreSQL race, two 100-byte copies with quota 150 produced exactly one committed copy, `storageUsed = 100`, and consistent metadata/filesystem state (`e30536f7`).
- D — permanent deletion: `FIX_CONFIRMED`. For 1000 files, immediate delay changed from median 36.744 ms to 0.023 ms, callbacks before service return from 0/20 to 20/20; after remediation synchronous unlink calls were 0, async attempts equalled N, and maximum in-flight unlink was 1 (`5aec6c95`, benchmark adaptation `cd16f3c3`). Event-loop responsiveness was fixed; deletion remains sequential O(N), and no claim is made that total O(N) latency disappeared.

**Verified no-change streaming/preview paths**
- public download and single-Range responses stream file contents through `createReadStream`; HTTP regressions cover 200/206/416 and range boundaries;
- folder ZIP passes each member to `archiver` as a file stream; no whole-file or full archive payload buffering was found, although metadata, entry names, and library buffers still exist;
- text preview is streamed and truncated using a nominal 5 MiB threshold; image preview and thumbnail generation retain known synchronous whole-file reads only after rejecting files above 5 MiB;
- no new numeric latency, throughput, or RSS baseline is claimed for these paths. Phase 12.3 introduced no change here because inventory, code inspection, and regressions did not establish a critical remediation target.

**Final Gate**
- full backend suite, including isolated PostgreSQL tests and Phase 12.3 benchmark/harness suites: 43/43 suites, 491/491 tests passed;
- typecheck (`tsc --noEmit`), backend build, benchmark TypeScript compile, and compiled CommonJS `file-type` runtime regression: PASS;
- lint: 0 errors, 15 pre-existing `jest/expect-expect` warnings in `security.config.spec.ts`;
- `git diff --check`: PASS;
- independent review found no unresolved MUST_FIX in the agreed 12.3 scope; production code was unchanged by closure work.

**Scope boundary**
- deferred technical debt remains A and B-extra; neither is presented as fixed;
- startup/maintenance sync I/O is not automatically a defect;
- Phase 12 exclusions remained unchanged; Phase 12.4 was outside the 12.3 closure scope.

### 12.4 Large-file & Concurrency Baseline — COMPLETE
- shipped nginx verified for 32 KiB, 2 MiB, 25 MiB and 50 MiB chunks; the exact chunk endpoint required body-limit alignment and disabled proxy request buffering, while the backend remained authoritative above 50 MiB;
- controlled 25/50 MiB concurrency scenarios confirmed linear whole-memory multipart ingress growth, including about 509.59 MiB RSS growth at 50 MiB x4;
- full-file HTTP baseline confirmed 200 MiB healthy and 500 MiB correct for assembly, hash, accounting and cleanup, while exposing `MaxListenersExceededWarning` and O(N) listener accumulation at the shared destination;
- the observed about 200 ms event-loop maxima were attributed to benchmark lifecycle before upload; an upload-path production event-loop risk was not confirmed.

### 12.5 Evidence-based Remediation — COMPLETE
- nginx chunk-ingress alignment is fixed in `c1e908f`; disk-backed bounded multipart ingress is fixed in `94b60fc`, with 50 MiB x4 AFTER RSS growth about 64.36 MiB and cleanup/error/abort/boundary semantics preserved;
- completion uses one pipeline in `6429914`; the 600-small-chunk regression and 500 MiB requalification confirmed bounded listeners, absent warning, correct hash/accounting/cleanup and healthy event loop;
- macOS memory safety accounting is corrected in `36e100c`; the 15% reserve and swap/throttling fail-closed gate remain intact, with the Linux/cgroup path unchanged;
- first-class authenticated original-byte streaming with single-range resume is implemented and tested in `eaac6c4` with 200/206/416 behavior;
- the verified 30 GiB checkpoint associated with benchmark expansion `a7010f7` passed 615/615 HTTP chunks, assembly, exact 32,212,254,720-byte authenticated download, streaming SHA-256 `ac30e93301e9888820584f1f9819120bce53688bb950a77b78b17acb520a6ace`, late 206 resume, session/accounting, bounded-memory/event-loop safety and complete DB/filesystem/temp cleanup. The benchmark path was canonicalized for the macOS `/var` -> `/private/var` alias before the clean full rerun. Result: `READY_FOR_30GIB_PRODUCT_SUPPORT=YES`.

Known limits and deferred risks:
- 50 GiB has not been qualified;
- `uploadChunk` reconciliation retains O(N²)-style scaling and remains a deferred redesign risk; the successful 30 GiB qualification does not remove that architectural limitation;
- tracked operative defaults in the service, Compose and `.env.example` remain `MAX_FILE_SIZE=1 GiB` and `MAX_TOTAL_SIZE=10 GiB`; the 30 GiB qualification used runtime-only overrides, so deployment configuration is required to expose that limit;
- frontend/browser upload workflow was outside this backend qualification.

### 12.6 Performance Regression & Final Gate — COMPLETE

**Fresh final regression evidence**
- database orphan cleanup remained at one classification query for 1000 directories (6.07 ms median); the historical N+1 behavior did not return;
- multipart 50 MiB x4 passed the unchanged macOS safety gate with four overlapping requests, exact hashes/accounting, zero DB/filesystem residuals and 66,961,408-byte (~63.86 MiB) peak RSS growth, versus about 509.59 MiB before disk-backed ingress and about 64.36 MiB in the trusted remediation run;
- the canonical 500 MiB end-to-end cell passed 10/10 HTTP chunks, assembly, exact 524,288,000-byte authenticated full download (200), streaming SHA-256 `2c72cdc80600b910a6cad0a66a37fa6d4f3a86b7a14a31b23d582150ab9c052e`, late 1 MiB Range (206), accounting, session state and complete DB/filesystem/temp cleanup;
- the 500 MiB event-loop window was reset after session setup and covered upload through authenticated retrieval: p99 11.518 ms, maximum 15.663 ms. No `MaxListenersExceededWarning` returned, and focused high-chunk/backpressure regressions passed;
- the first diagnostic HTTP attempt used the macOS `/var` alias and correctly failed storage-root validation after `realpath` resolved `/private/var`; a canonical `/private/var` 200 MiB confirmation and the fresh canonical 500 MiB final cell both passed. This was a benchmark invocation error, not a production regression;
- the existing 30 GiB qualification record from 12.5 remains the product-scale evidence and was not redundantly repeated.

**Final gates**
- focused regressions: 22/22 suites, 238/238 tests passed;
- full backend suite: 46 suites passed, 4 skipped; 546 tests passed, 15 skipped;
- typecheck, backend build, benchmark TypeScript compile and `git diff --check`: PASS;
- lint: 0 errors, 15 pre-existing `jest/expect-expect` warnings in `security.config.spec.ts`;
- independent review: APPROVE; no production regression or unresolved MUST_FIX remained in the Phase 12 scope;
- disposable final-gate and diagnostic resources were removed after exact label verification; old unowned containers and the normal HomeCloud stack were not used or modified.

Phase 12 is complete at checkpoint `e4084256b4c34053a4d74b27764b92d348a9a10d`. The known 50 GiB, O(N²) reconciliation, deployment-limit and frontend/browser boundaries recorded in 12.5 remain unchanged.

OUT OF SCOPE:
- observability/metrics infrastructure;
- broad security/failure injection;
- frontend performance;
- production deployment/TLS/secrets;
- backup performance redesign;
- Redis redesign/removal;
- unrelated refactoring.

## Phase 13 — Frontend — COMPLETE

Goal: превратить исходное React/Vite-приложение в минимальный рабочий клиент к подтверждённым backend-контрактам без преждевременной смены стека, усложнения state management или заявления неподтверждённой browser-scale поддержки.

Phase 13 начат отдельным решением владельца и завершён после итоговой регрессии 13.7, checkpoint `0147a4c0f846a4bb977b1153d8f52587215528d6`. Позднее отдельно выполнен owner-directed redesign; он не является новой Phase.

### Подтверждённые ограничения backend-контрактов

- дефект эффективного logout устранён в 13.2: refresh token находится через bcrypt comparison, а активный потомок rotation-chain отзывается транзакционно;
- authenticated original download использует bearer-token transport. Первый frontend-срез ограничивается небольшим файлом через контролируемый `Blob`-путь; поддержка 30 GiB в браузере, надёжный resume и прямой browser download не заявляются до отдельного решения по безопасному transport;
- `GET /uploads/sessions` не возвращает сессии в состоянии `uploading`; поэтому восстановление незавершённой загрузки после reload не входит в acceptance criteria 13.4 до исправления backend-контракта;
- httpOnly cookie transport отсутствует. Персистентное хранение refresh token в JavaScript-доступном storage имеет XSS-компромисс и не принимается молча: в 13.1 должен быть зафиксирован минимальный security-aware lifecycle, согласованный с текущим bearer/refresh API, без ослабления backend-модели.

### 13.1 Frontend Architecture & API Foundation — COMPLETE

Objective: сформировать минимальный клиентский фундамент поверх существующего React/Vite-приложения и реальных API-контрактов.

In scope:
- сохранить React Router и Axios, уже присутствующие в проекте;
- определить route shell и guards, единый API client, environment/base-URL contract и нормализацию ошибок;
- определить владельца auth/session state, refresh coordination и явную политику хранения токенов с учётом отсутствия httpOnly cookies;
- использовать React state/context для небольшого client state; production state library или cache layer вводить только при подтверждённой необходимости;
- зафиксировать базовые loading/error/empty patterns и test tooling для последующих подэтапов.

Out of scope:
- пользовательские file/upload/sharing features;
- визуальная полировка и новая design system;
- миграция framework/build tooling или добавление библиотек «на будущее»;
- изменение backend-контрактов.

Acceptance criteria:
- приложение конфигурируемо обращается к реальному API через один boundary;
- auth refresh/error handling не дублируются по компонентам, исключают бесконечные retry loops и различают network, validation, authorization и session-expiry cases;
- token-storage решение и его XSS/CSRF-компромиссы документированы в кодовой архитектуре и тестируемы;
- routing, API boundary и базовые состояния покрыты целевыми unit/component tests;
- новые зависимости добавлены только при доказанной необходимости.

Dependencies: текущие backend auth/error contracts и отдельное явное разрешение начать Phase 13; решение logout-блокера не требуется для старта 13.1, но требуется для закрытия 13.2.

Implemented and verified:
- единый Axios boundary использует same-origin `/api/v1` по умолчанию; неработающая runtime-передача build-time `VITE_API_URL` через Compose удалена;
- backend success envelope распаковывается централизованно, ошибки нормализуются в network/validation/authentication/authorization/rate-limit/server categories;
- access token хранится только в памяти, refresh token — в `sessionStorage`; XSS-риск, отсутствие httpOnly cookies и граница multi-tab явно зафиксированы;
- refresh rotation координируется single-flight, защищённые запросы повторяются не более одного раза, auth endpoints исключены из interceptor recursion;
- session epoch предотвращает запись токенов из устаревшего in-flight refresh после local session termination или замены сессии;
- SessionProvider выполняет bootstrap через refresh и `/users/me`; guard различает bootstrapping, anonymous, authenticated и временную недоступность без redirect flicker;
- добавлены Vitest, Testing Library и рабочая ESLint 9 flat configuration без production state/cache library.

Evidence: 3 frontend test files, 12/12 tests PASS; production build PASS; lint PASS; `git diff --check` PASS; independent review APPROVE после одного bounded correction cycle.

### 13.2 Authentication UX — COMPLETE

Objective: реализовать понятный login/session/logout lifecycle поверх foundation 13.1.

In scope:
- login, восстановление допустимой сессии после reload, access-token refresh и route protection;
- session expiry/revocation/401 handling без циклов и потери диагностируемости;
- logout UX после исправления эффективного backend logout;
- meaningful loading и error states.

Out of scope:
- регистрация, email verification, password reset и социальный вход;
- ослабление token transport ради удобства клиента;
- обход или frontend-маскировка дефекта backend logout.

Acceptance criteria:
- валидный пользователь входит и попадает в защищённую область;
- допустимая сессия восстанавливается после reload в пределах утверждённой token-storage модели;
- refresh rotation, истечение, revocation и 401 приводят к одному предсказуемому состоянию;
- после backend-исправления logout реально инвалидирует ожидаемую сессию и подтверждён интеграционным тестом;
- auth contract tests и ключевые component/e2e сценарии проходят.

Dependencies: 13.1; backend-исправление эффективного logout обязательно для статуса `COMPLETE`.

Implemented and verified:
- login подключён к реальному `/auth/login`, после выдачи token pair пользователь подтверждается через `/users/me` и попадает в защищённую область;
- invalid credentials, network/rate-limit/backend failures отображаются без создания фиктивной сессии; неуспешный `/users/me` атомарно очищает только что выданные токены;
- bootstrap после reload, single-flight rotation, terminal expiry/revocation и защищённые routes используют единый session lifecycle; expiry сопровождается явным сообщением на login screen;
- logout сначала получает согласованную актуальную access/refresh пару, затем вызывает backend без interceptor replay; локальная сессия очищается только после подтверждённой ревокации, а transient failure сохраняет её для повторной попытки;
- backend logout исправлен: raw token сопоставляется через `bcrypt.compare`, row блокируется в транзакции, rotation-chain проходится по user-scoped `replacedBy`, активный потомок отзывается conditional update;
- registration, email verification, password reset, social auth и file features не реализовывались.

Evidence: backend auth 24/24 tests PASS; full backend suite 46 passed / 4 skipped, 549 tests passed / 15 skipped; frontend 4 test files, 18/18 tests PASS; backend/frontend build PASS; frontend lint PASS; backend lint 0 errors и 15 pre-existing test warnings; `git diff --check` PASS; independent security review APPROVE.

### 13.3 File Browser — COMPLETE

Objective: дать аутентифицированному пользователю минимальную навигацию по собственному root и папкам.

In scope:
- root listing, folder navigation и отображение фактических file/folder metadata;
- loading, empty, not-found, forbidden и recoverable error states;
- обновление списка после операций первого вертикального среза;
- минимальные доступные keyboard/focus semantics, необходимые для функционального UX.

Out of scope:
- sharing, previews, trash и расширенные file operations;
- виртуализация, бесконечная прокрутка и frontend pagination до появления согласованного backend-контракта;
- косметическая полировка сверх функциональной читаемости.

Acceptance criteria:
- пользователь видит только собственный root, открывает вложенную папку и возвращается назад;
- empty/loading/error состояния различимы и не подменяют друг друга;
- navigation и access failures проверены component/integration tests против реальных response shapes;
- отсутствие backend pagination явно не маскируется неподтверждённой client-side масштабируемостью.

Dependencies: 13.1 и защищённая сессия из 13.2; существующие files/folders endpoints.

Implemented and verified:
- root и вложенные папки загружаются из реальных раздельных `GET /files` и `GET /files/folders` contracts; для navigation используется числовой `FolderEntity.id`, а bigint metadata обрабатывается как `string | number`;
- маршруты `/files` и `/files/folders/:folderId`, browser history и breadcrumbs поддерживают навигацию вперёд/назад; direct reload восстанавливает именную цепочку предков;
- добавлен узкий authenticated `GET /files/folders/:id`: только активная owned folder metadata, одинаковый 404 для отсутствующей/недоступной папки и строгая проверка положительного safe-integer id;
- loading, empty, recoverable error/retry, not-found и forbidden states разделены; частичный результат двух listing requests не показывается как полный каталог;
- stale navigation requests отменяются через `AbortController`; таблица, breadcrumbs, folder buttons и status/error states имеют базовую semantic/keyboard accessibility;
- file mutations, search, trash, sharing, previews, upload и download не реализовывались; pagination/scaling claims не заявлялись.

Evidence: backend folder/service targeted tests 52/52 PASS; full backend suite 47 passed / 4 skipped, 557 tests passed / 15 skipped; frontend 5 test files, 24/24 tests PASS; backend/frontend build PASS; frontend lint PASS; backend lint 0 errors и 15 pre-existing test warnings; `git diff --check` PASS; independent review APPROVE после одного bounded correction cycle.

### 13.4 Upload & Download — COMPLETE

Objective: замкнуть первый реальный file workflow: небольшая session/chunk/complete загрузка и authenticated original download.

In scope:
- create session → upload chunk(s) → complete с реальными limit/chunk/error contracts;
- retry/idempotency только в пределах подтверждённого backend behavior;
- отображение прогресса текущей вкладки и обновление browser listing после completion;
- небольшой authenticated original download через bearer request и контролируемый `Blob`-путь;
- обработка 401, 4xx validation/conflict, network interruption и отмены UI-операции.

Out of scope:
- reload-resume незавершённой загрузки, пока `GET /uploads/sessions` не возвращает `uploading` sessions;
- заявление 30 GiB browser support, large-download resume или универсального прямого download до transport decision;
- параллельный scheduler, offline queue и premature worker architecture;
- sharing/public download.

Acceptance criteria:
- небольшой файл загружается через реальный session/chunk/complete API, появляется в текущей папке и совпадает при обратном скачивании;
- повтор запроса обрабатывается согласно backend idempotency contract без ложного успеха;
- session expiry и значимые backend errors видны пользователю и не оставляют UI в фиктивном success state;
- интеграционный/e2e тест покрывает первый вертикальный срез без требования reload upload resume;
- browser-scale ограничения явно сохранены и не экстраполируются из backend 30 GiB qualification.

Dependencies: 13.1–13.3; transport decision нужен для расширения download beyond small `Blob`; backend contract change нужен для reload-resume.

Implemented and verified:
- однопоточная загрузка создаёт backend session для текущей папки, последовательно отправляет 10 MiB `File.slice()` chunks и вызывает completion без чтения всего файла в память;
- progress агрегируется по фактически переданным байтам и остаётся ниже 100% до успешного completion; отдельные состояния показывают подготовку, передачу и финализацию;
- chunk retry ограничен тремя попытками только для network/5xx; 4xx и completion автоматически не повторяются, а terminal failure и user cancel выполняют best-effort abort server session без подмены исходной ошибки;
- смена папки отменяет активную загрузку; успешный completion обновляет оба listing endpoint текущей папки и показывает новый файл;
- quota, size/chunk limit, MIME validation, session expiry, auth, network и server failures преобразуются в краткие пользовательские состояния;
- authenticated original download использует существующий bearer-aware Axios boundary и контролируемый `Blob`-путь с жёстким лимитом 100 MiB до запроса; 30 GiB browser support, resume и универсальный native streaming download не заявляются;
- backend не изменялся; runtime max chunk size по-прежнему не публикуется API, поэтому клиентский 10 MiB chunk явно согласован с текущим deployment contract и ошибки меньшего deployment limit остаются видимыми.

Evidence: frontend focused transfer tests 26/26 PASS; full frontend suite 7 files / 44 tests PASS; production build PASS; lint PASS; `git diff --check` PASS; independent review APPROVE после одного bounded correction cycle. Real-API smoke не выполнялся против постоянного normal stack без изолированных credentials/cleanup lifecycle; вертикальный workflow подтверждён Axios contract/component integration tests, а backend upload/download contracts ранее покрыты backend suites.

### 13.5 Sharing & Previews — COMPLETE

Objective: подключить существующие sharing и preview contracts после стабилизации основного приватного workflow.

In scope:
- создание/просмотр/отзыв доступных share links в пределах backend policy;
- authenticated previews/thumbnails с соблюдением cache/auth boundary;
- public share flows только по фактическим password/expiry/download-limit contracts.

Out of scope:
- redesign backend sharing policy;
- новые preview formats, кромеvideопревью (одобрено владельцем проекта 2026-11-21, 1 кадр как картинка, см. docs/video_preview/plan.md); обход существующих size limits;
- включение sharing/previews в первый вертикальный срез.

Acceptance criteria:
- owner/public states, expiry/password/revocation и preview access проверены интеграционными сценариями;
- приватные preview не получают публичное кеширование;
- ошибки политики не маскируются generic success/empty states.

Dependencies: 13.1–13.4 и стабильные sharing/preview backend contracts.

Delivered:
- file/folder share links создаются через owner-authenticated contract; доступны active-list, copy/open и revoke с expiry/password/max-download controls ровно в пределах backend DTO;
- owner share responses больше не сериализуют password hash, user record или storage path; folder listing/detail публикуют owner-scoped mirror `shareFileId`, необходимый существующей folder-sharing модели;
- authenticated text/image previews используют существующий 5 MiB backend boundary; unsupported MIME, too-large, missing, forbidden, auth и network/server states отображаются явно;
- preview requests отменяются при смене/закрытии, а image object URLs освобождаются детерминированно; публичное кеширование не добавлялось.

Evidence: focused frontend sharing/preview/browser tests 35/35 PASS; full frontend suite 9 files / 66 tests PASS; focused backend files/sharing tests 53/53 PASS; full backend suite 47 passed / 4 skipped, 562 passed / 15 skipped tests; frontend/backend production builds PASS; frontend lint PASS; backend lint PASS с 15 прежними `jest/expect-expect` warnings; `git diff --check` PASS; independent review APPROVE. Real-API smoke не выполнялся против постоянного normal stack без гарантированно disposable credentials/data и полного cleanup lifecycle.

### 13.6 Trash, File Operations & UX Resilience — COMPLETE

Objective: завершить повседневные file operations и устойчивость интерфейса без расширения backend scope.

In scope:
- доступные create/rename/move/copy/delete/restore/permanent-delete operations по фактическим endpoints;
- подтверждение необратимых действий, stale-state recovery и повторная синхронизация списка;
- accessibility essentials, responsive functional layout и согласованные error/loading/empty states.

Out of scope:
- новые backend operations;
- offline-first режим, realtime synchronization и визуальная полировка как самостоятельная цель;
- production observability infrastructure.

Acceptance criteria:
- поддерживаемые операции сохраняют корректную навигацию и обновляют server state;
- destructive flows требуют явного подтверждения и отображают частичные/полные failures;
- основные keyboard/focus/responsive paths проходят regression checks.

Dependencies: 13.1–13.4; фактические files/trash contracts; 13.5 не является обязательной зависимостью.

Delivered:
- добавлены отдельная корзина с датой удаления, restore, permanent delete и empty trash, а также create folder, rename/move/delete файлов и папок и copy файлов по фактическим backend-контрактам;
- folder lifecycle HTTP routes и operation DTO validation закрывают ранее недоступные backend-сервисы; restore файла или папки безопасно возвращает объект в root, если прежний parent больше не активен;
- listing state привязан к загрузившему его `folderId` и request generation: после A→B stale-строки немедленно неактивны, late A response не заменяет B, а mutation handlers используют явные item IDs и загруженный folder context;
- успешное удаление отражается локально до refetch, поэтому transient повторная загрузка не воскрешает удалённый элемент; ошибки остаются безопасными и доступны для retry;
- destructive actions требуют подтверждения, повторные мутации блокируются, terminal mutation 401 проходит через единый session-expiry lifecycle.

Evidence: focused frontend operations/trash/API/auth tests 34/34 PASS; full frontend suite 11 files / 81 tests PASS; focused backend lifecycle/DTO tests 54/54 PASS; full backend suite 48 passed / 4 skipped, 567 passed / 15 skipped tests; frontend/backend production builds PASS; frontend lint PASS; backend lint 0 errors и 15 прежних `jest/expect-expect` warnings; changed backend files formatted штатным Prettier; `git diff --check` PASS; independent review APPROVE после bounded remediation cycle.

### 13.7 Frontend Regression & Final Gate — COMPLETE

Objective: подтвердить рабочий frontend-срез без завышенных product/performance claims.

In scope:
- unit/component/integration/e2e regression matrix для auth, navigation, small upload/download и реализованных later features;
- production build/runtime configuration, nginx fallback/base-URL и browser smoke checks;
- security review token lifecycle, error leakage и private caching;
- сверка документации и roadmap с фактическим результатом.

Out of scope:
- объявление production readiness, TLS/secrets/deployment release gate;
- 30/50 GiB browser qualification без отдельного утверждённого harness и transport решения;
- backend performance requalification, не вызванная frontend-контрактом.

Acceptance criteria:
- agreed frontend suites, production build и browser smoke scenarios проходят;
- первый вертикальный срез воспроизводим в чистой сессии;
- logout и reload-resume claims делаются только после устранения соответствующих backend-блокеров;
- independent review подтверждает отсутствие contract mismatch, security regression и незаявленной реализации;
- roadmap обновляется по фактическим evidence, после чего Phase 13 может быть закрыт отдельным checkpoint.

Dependencies: завершённые применимые подэтапы 13.1–13.6 и устранение блокеров для заявляемых возможностей.

Delivered:
- итоговая регрессия повторно подтвердила auth/session, browser navigation, transfer, sharing/preview и trash/file-operation сценарии без расширения функционального scope;
- `PreviewModal` и `ShareDialog` получили минимальный modal focus lifecycle: начальный фокус, Escape, двунаправленный focus trap, восстановление trigger и безопасное поведение при исчезновении trigger или изменении доступных controls во время async mutation;
- production build/typecheck, lint, runtime/base-URL/nginx configuration и согласованность security/contracts подтверждены; прежние ограничения browser download/upload, MIME, anonymous sharing, search/bulk/drag-drop и 30 GiB browser support сохранены;
- real-API smoke не выполнялся без disposable credentials и безопасного изолированного cleanup lifecycle; постоянные данные и старые контейнеры не затрагивались.

Evidence: focused modal tests 27/27 PASS; frontend regression groups 19/19, 21/21, 13/13, 27/27 и 6/6 PASS; full frontend suite 11 files / 86 tests PASS; targeted backend contract gate 14 suites / 194 tests PASS; full backend suite 48 passed / 4 skipped, 567 passed / 15 skipped tests; frontend/backend production builds PASS; frontend lint PASS; backend lint 0 errors и 15 прежних `jest/expect-expect` warnings; `git diff --check` PASS; independent accessibility/consistency review APPROVE.

### Первый вертикальный срез

Целевой сценарий: пользователь открывает приложение → проходит bootstrap/login → допустимая сессия восстанавливается после reload → пользователь видит собственный root, открывает папку → загружает небольшой файл через реальный session/chunk/complete API → скачивает тот же оригинал через authenticated small-file path → получает понятные expiry/error states.

Ownership по подэтапам:
- 13.1: bootstrap, routing, API/error/session foundation;
- 13.2: login, session restore, refresh/expiry и защищённые routes;
- 13.3: root/folder listing и navigation states;
- 13.4: small upload/download и сквозной e2e scenario.

Границы первого среза были историческим scope 13.1–13.4: позднее в 13.5–13.6 добавлены sharing/previews/trash, а эффективный logout подтверждён в 13.2. Reload-resume upload, large browser download и 30 GiB browser support по-прежнему не заявляются.

После Phase 13 выполнен owner-directed redesign (`3f94b54dab41bfdf6b68921be847fd2e927e90b1`): русский UI, единая система токенов, локальные Manrope и JetBrains Mono, доступный drawer, список/плитка, контекстные меню, унифицированные диалоги и компактный менеджер загрузок. CSS compatibility-layer удалён. Frontend gate: 96/96 tests, lint и build PASS; independent review APPROVE. Backend quota arithmetic fix (`743b47e544b114970c777d3ca27222738e1aab11`) устранил строковую конкатенацию PostgreSQL BIGINT/SUM с проверкой недопустимых и небезопасных значений при сохранении транзакционной защиты; focused 178 PASS / 5 skipped, full backend 597 PASS / 15 skipped, build PASS, lint 0 errors, independent review APPROVE. Изолированный runtime подтвердил две загрузки по 125 bytes (`storageUsed = 250`), границы квоты и download 125 bytes (HTTP 200, точное совпадение байтов) при каноническом storage root `/private/tmp/...`. Auth, файлы/папки, upload/download, preview, sharing, trash/restore, Chromium 1440/768/390 и accessibility spot-check PASS; Safari/Firefox SKIPPED. `POST_FIX_CHECKPOINT: PASS`. Это проверка продукта в изолированном runtime, не production release gate.

### Observability & Operations — ненумерованный operational baseline

Статус: `COMPLETE`. Owner-approved направление существующего backlog, без новой Phase. Checkpoint `cefff5094d9824c924afe06bb06ed9281e4056d1`.

Добавлены JSON backend logs без сырых URLs/токенов/SQL parameters, `X-Request-Id` и изолированный async context, completion/error severity, bounded dependency-aware readiness для PostgreSQL и реального read/write storage root + `.tmp`. Redis остаётся некритичным и не используется backend. Prometheus metrics включают HTTP count/duration/in-flight и process memory/uptime; endpoint выключен без dedicated token, иначе Bearer protected. Compose продолжает проверять readiness; добавлена только необязательная metrics config. Frontend не менялся.

Evidence: focused 64/64 PASS; full backend 609 PASS / 15 SKIPPED (51 suites PASS / 4 SKIPPED); lint 0 errors / 15 прежних warnings; build/typecheck, Compose config, изменённое implementation formatting и `git diff --check` PASS с двумя задокументированными legacy formatting exceptions. Изолированный runtime: healthy 200, DB/storage degradation 503 при live 200, recovery 200, request IDs, защищённая text exposition и privacy marker scan PASS. Independent review APPROVE. `OBSERVABILITY_OPERATIONS_CHECKPOINT: PASS`.

[Эксплуатационный runbook](runbooks/operations-runbook.md) и [подробное evidence/ограничения](runbooks/observability-checkpoint.md). Внешние scrape/alerts/log shipping, distributed tracing и domain metrics не добавлены; production readiness не заявляется.

### Failure & Security Testing — ненумерованный checkpoint

Статус: `COMPLETE`. Owner-approved направление после Observability & Operations, без новой Phase. Реальные disposable backup/restore с проверкой строк/байтов/квоты, DB/storage failure и recovery, representative ownership/share/session/rate-limit abuse gates пройдены. Focused 34 suites / 453 tests и full 57 suites / 651 tests PASS без пропусков; build/typecheck/lint PASS. Independent review APPROVE. [Evidence, команды и ограничения](security/failure-security-checkpoint.md). Phase 13 и observability checkpoint сохраняются COMPLETE; production readiness не заявляется.

### Production Readiness — Architecture & Release Gate

Ненумерованный checkpoint: COMPLETE; independent review APPROVE. Production topology contract, maintenance release/migration/rollback policy, early production config validation и narrow release helpers добавлены. Full backend 674 PASS; limited same-artifact recovery drill PASS. [Evidence и пределы](runbooks/production-readiness-checkpoint.md). Общий Production Readiness INCOMPLETE; на момент Architecture checkpoint TLS/proxy, secret lifecycle и offsite/encrypted backup оставались blocking follow-up; актуальное состояние TLS/proxy см. следующий ненумерованный checkpoint. Phase 13 и предыдущие operational checkpoints COMPLETE сохранены.

### Production Readiness — TLS / Proxy Boundary & Private Operational Exposure

Ненумерованный checkpoint: COMPLETE; independent review APPROVE. Standalone production ingress завершает TLS, HTTP308 и secure headers, не публикует frontend/backend; exact trusted socket peers и общий normalized clientIp защищают существующие process-local лимиты от forwarded spoofing. Health/readiness/metrics приватны, internal metrics дополнительно Bearer. Focused 54 PASS; full backend 59 suites / 686 tests PASS без skipped integrations; lint/build/typecheck/config gates PASS. Реальные два nginx, self-signed TLS, auth/upload/download/public share, rate-limit spoofing и Chromium fonts/CSP PASS. [Evidence и пределы](runbooks/production-readiness-checkpoint.md). Public CA lifecycle/конечный deployment не подтверждены. OVERALL_PRODUCTION_READINESS: NOT_READY; secret lifecycle, encrypted/offsite backup и final recovery/acceptance остаются blocking follow-up. Предыдущие COMPLETE checkpoints сохранены; новая Phase не создана.

## Planned

Эти направления остаются будущей работой без новых номеров Phase; завершённые backend hardening и frontend здесь не дублируются:

- **Production readiness — INCOMPLETE:** production offsite/operator qualification, final recovery/production deployment acceptance и public CA/domain qualification; TLS/proxy baseline см. checkpoint выше; incremental strategy — отдельное решение. Architecture & Release Gate см. checkpoint выше.

### Internal Sharing (user-to-user) — идея backlog (2026-11-22)

Статус: `IDEA / BACKLOG`, решение о старте не принималось. Публичный шаринг не затрагивается и продолжает работать как есть.

Суть: приватное расшаривание файлов/папок между пользователями сервиса (не публичные ссылки) + чекбокс при удалении аккаунта «удалять файлы или нет»: при выборе «нет» поделённые файлы физически остаются на диске и доступ получателям сохраняется, при выборе «удалить» удаляется всё, включая доступ.

Предварительная резолюция (не план работ):
- отдельная сущность грантов (`ownerId`, `recipientId`, `fileId`, `permission`) и отдельный API-контур «Доступно мне»; существующие `userId`-скопленные запросы `FilesService` и публичный capability-механизм не меняются;
- передача владения при «сохранить» без физического перемещения: переписывается `userId` записей, `storagePath` остаётся валидным; физическая чистка журнала `UserDeletionEntity` идёт только по неподелённым файлам;
- публичные ссылки при удалении владельца по-прежнему отзываются (`owner.isActive`-проверка сохраняется);
- открытые решения до старта: политика при нескольких получателях одного объекта, расположение чекбокса (админское удаление vs самоудаление), участие расшаренного в глобальном поиске и квотах получателя.

Ни одно planned-направление не разрешено начинать автоматически.

### Public Folder Sharing v1.0 — исторический план (2026-10-22)

**Текущий статус IN_PROGRESS: backend этапы 1–4 COMPLETE локально; frontend этап 5 IMPLEMENTED локально, Safari acceptance OPEN.** Ниже сохранён исторический план. База изучения: локальный `17d77c9f967cfaf98ac31717142f9fb7a772bc45`, рабочее дерево до изменения документа чистое. Сервер `17d77c9` и регрессия Public Sharing **PASS** — входные результаты предыдущей работы, повторно не проверялись. Production **NO_GO**, Multi-Storage **DEFERRED**, CI/CD и действующие этапы/история сохраняются. Новая Phase не вводится; реализация требует отдельного согласования.

**Цель и scope.** Как владелец, я хочу выдавать ссылку на папку с разрешением «Разрешить загрузку», чтобы получать материалы без регистрации отправителей. Как посетитель, я хочу просматривать дерево, скачивать файлы, загружать отдельные файлы и папки с вложенностью, создавать каталоги. Must: эти действия, create-only, квоты, целостность и изоляция дерева. Все обладатели ссылки равноправны; отдельных анонимных личностей/ACL нет. Вне v1: удаление, переименование, перемещение объектов посетителем, overwrite, новый storage placement и SSD activation. «Перемещаться внутри дерева» означает навигацию.

#### Подтверждённое переиспользование по коду

| Механизм | Что использовать / чего недостаточно |
|---|---|
| `backend/src/sharing/sharing.service.ts` | Active/expiry/active owner lookup, password/lockout, `folderSubtreeSql`, `listSharedChildren`, scoped file download и ZIP уже есть. Ссылка хранит mirror `fileId`, а корень дерева — mirror `folderId`; эти ID нельзя смешивать. Живые ancestors/mirrors обязательны, legacy mirror без folderId закрыт |
| `backend/src/files/files.service.ts` | `createFolder` атомарно создаёт folders + files mirror; отдельного FoldersService нет. `assertFolderOwnership` проверяет владельца, а не принадлежность public subtree/живых ancestors. Нужна внутренняя операция с переданной транзакцией; предварительная проверка плюс отдельная транзакция createFolder недостаточны |
| `backend/src/uploads/uploads.service.ts` | Legacy session/chunk/status/reconcile/complete/abort, chunk hashes, optional whole SHA-256, actual size, quota reservation под user lock, idempotent complete, TTL/cleanup. Сегодня авторизация сессии только по userId/uploadId — для public этого недостаточно |
| Storage/ingress | `storage/storage.service.ts`, `uploads/upload-workspace.ts`, abortable disk storage и ingress cleanup: generated object paths, workspace binding, path guards, cleanup. Каталоги UI — логические metadata, не filesystem paths |
| Rate limits | `uploads/upload-rate-limit.ts`, `common/security.config.ts`: IP/public token/password limits и owner/global upload concurrency. Upload matcher знает только owner routes, interceptor требует req.user — прямое копирование в public facade неверно |
| Frontend | `sharing/ShareDialog.tsx`, `PublicSharePage.tsx`, `publicShareApi.ts`: флаг/публичная навигация/password/download. `files/upload.ts`, `uploadQueue.ts`, `wholeSha256.ts`: chunks, hash, bounded queue, retry/Retry-After. Очередь связана с owner API/discovery/storage key; нужен scoped transport adapter |

#### Рекомендуемая архитектура

1. **Policy и UI владельца.** `share_links.allowUpload boolean NOT NULL DEFAULT false`, `true` допустим только для живой folder share с mirror. Owner CreateShareDto/POST sharing и owner list/public capability projection получают поле; старые ссылки/file shares сохраняют права. Флаг выключен по умолчанию, показан только для папки; текст объясняет расход квоты владельца всеми обладателями ссылки. Минимальный v1 не требует PATCH: изменение прав — revoke старой ссылки и создание новой.
2. **Отдельный public facade.** Новые handlers под `/api/v1/sharing/public/:token`, без снятия JwtGuard с owner `/files` и `/uploads`. Сервер определяет owner/root/workspace по ссылке. Клиент не назначает userId, storage path/placement/workspace/root; задаёт только допустимый target folder и имя. Общий authorizer + transaction-bound scope resolver подключаются к write hooks upload core, а не к произвольным owner service methods.
3. **Минимальная БД для binding.** Добавить `upload_sessions.origin` (owner/public, default owner, неизменяемый) и nullable `shareLinkId` с индексом/FK `ON DELETE SET NULL`. Public session создаётся с binding/parent/quota reservation в одной транзакции; последующие запросы не меняют цель. Каждая операция проверяет origin + exact share ID + owner + uploadId. Ссылка B того же владельца не управляет сессией A. Owner endpoints тоже явно отказывают public sessions, owner list их не раскрывает. Public списка всех сессий нет.
4. **Lifecycle удаления.** Public origin с NULL shareLinkId всегда fail-closed и никогда не понижается до owner. SET NULL нужен потому, что удаление root file каскадно удаляет share, а completed sessions сохраняются: FK RESTRICT блокировал бы owner hard-delete. Cleanup независимо от ссылки освобождает temp/quota pending orphan sessions в bounded TTL; опубликованные файлы принадлежат владельцу и не удаляются при revoke. Проверить все generic service entrypoints и owner hard-delete path.
5. **Retry создания.** Небольшая public operation receipt table: `(shareLinkId, operationKind, idempotencyKey)` UNIQUE, request fingerprint, result IDs, TTL; orphan receipt недоступен, FK SET NULL, bounded cleanup. Для create-session receipt/binding/quota атомарны, для mkdir — receipt/folder/mirror. Тот же key/payload возвращает тот же результат, другой payload — 409; replay повторно авторизуется и проверяет live result scope. После TTL неопределённый create не повторять автоматически. Новая таблица — metadata операций, не учёт посетителей.
6. **Коллизии без потерь.** Файл/папка получают `name (1)`, `name (2)` (для файла перед расширением) с ограничением длины и возвратом actual name/ID. Проверяется общее живое namespace files, включая folder mirrors. Existing duplicate names не переименовывать, global UNIQUE/backfill не вводить. Папка при коллизии создаётся отдельно, без merge с существующей; manifest хранит path→actual folder ID. File name выбирается атомарно при публикации; повтор complete возвращает тот же объект. Физический объект имеет generated unique key и exclusive create; cleanup удаляет только собственные staging artifacts.
7. **Сериализация metadata — обязательный design gate.** Минимальная предлагаемая модель: общий transaction advisory lock по owner для коротких metadata mutations public/owner create, complete, rename, move, restore, delete и revoke. Проверка live subtree/expiry и выбор имени выполняются в той же транзакции, что публикация. Одних locks public parent недостаточно против owner move предка или rename. Нужно согласовать единый порядок advisory/session/user/FK locks во всех затронутых путях: текущий complete держит session lock на всей assembly и затем обновляет quota; hard-delete через FK SET NULL может образовать обратный порядок. Нельзя просто обернуть existing complete новым lock. До кодирования этапа загрузки выбрать и независимо проверить порядок/timeout/retry; staging assembly вне короткой metadata critical section допускается только с явным fencing от concurrent complete/cleanup. Не вводить новый finalizer/journal без обоснования. Передачу и hash не держать под общим owner metadata lock; подтвердить runtime race/deadlock tests.
8. **Пароль и admission.** Каждая новая операция требует live share/owner/root, allowUpload, password authorization и scope до multipart, затем повторную проверку перед commit. Existing verifySharePassword увеличивает attempts до bcrypt: вызов на каждом параллельном chunk может заблокировать правильный пароль. Рекомендуется короткоживущий подписанный access proof после существующего verify, scoped к share/policy/password revision, в request header и только в памяти страницы. Это capability, не visitor identity; все обладатели ссылки имеют те же права. Proof не заменяет live revoke/expiry/owner/scope check, TTL ограничен сроком ссылки, invalidation проверяется сервером. Альтернатива — отдельно reviewed узкое исправление failure accounting; простое повторение verify на chunks не принимать. Signing key/policy revision/TTL contract согласовать на первом этапе, секрет в БД не хранить.
9. **Хранилище без Multi-Storage.** Используется только текущий legacy workspace/default placement; public API не принимает выбор storage и не включает SSD. При несовместимом режиме public write fail-closed. Сохраняются workspace resolver, placement и path protections. Новые logical relative paths никогда не конкатенируются с storage root.

#### Предлагаемый API и контракты

Существующие public metadata/verify/children/download сохраняются. Verify для upload link дополнительно выдаёт scoped access proof; для ссылки без пароля proof выдаётся после такого же live authorization без password attempt. Exact public proof route/TTL фиксируются на первом этапе.

| Метод / суффикс public base | Назначение |
|---|---|
| `GET /upload-limits` | Только допустимые размеры/chunks/concurrency, без точного owner usage/IDs/paths |
| `POST /folders` | parentId + одно имя + idempotency key; возвращает actual folder ID/name |
| `POST /uploads/session` | parentId/name/totalSize/chunkSize/expectedSha256 + idempotency key; safe session projection |
| `POST /uploads/session/:uploadId/chunk` | Bounded multipart/chunkIndex; public auth/admission до записи ingress |
| `GET /uploads/session/:uploadId` | Только известная связанная сессия, progress/chunk receipts; без owner discovery |
| `POST /uploads/session/:uploadId/complete` | Финальная policy/scope/size/hash/quota проверка; safe file projection |
| `DELETE /uploads/session/:uploadId` | Отмена незавершённой связанной сессии; опубликованные объекты не удаляет |

Отсутствующий parent означает share root; явный null/невалидный ID отклоняется, owner root никогда не выбирается. Пароль/proof не передавать через URL или localStorage. На каждом endpoint — allowUpload и live checks, включая status/replay/abort. Для complete/reconcile нельзя напрямую вернуть FileEntity: только allowlisted display fields, никаких storagePath/tempPath/placement/owner/internal errors. При completed replay проверить, что файл ещё жив и внутри дерева. Public ответы no-store; upload ошибки — JSON + понятный UI, 429/Retry-After. Existing native file/ZIP download и browser-form 303 errors сохраняются.

`maxDownloads` ограничивает только скачивания: upload/mkdir его не расходуют, исчерпание не выключает разрешённую запись само по себе. Revoke/expiry/inactive owner закрывают все новые операции; записанный до revoke файл остаётся у владельца.

#### Границы, целостность и ограничения

- На каждом запросе — folder type/mirror, active owner/share, expiry, password/proof; parent=root либо живой потомок с живыми ancestors/mirrors и тем же owner. Sibling/foreign/deleted/moved-out ID, cycles, missing mirror и folderId=NULL закрываются без утечки чужих metadata. Root следует identity папки при owner move, но новые ancestors должны быть валидны; parent, перемещённый наружу, теряет доступ.
- Commit — точка авторизации записи: revoke/delete/move, совершённые до него, запрещают публикацию; последующие не отменяют уже записанное. Expiry проверяется по актуальному серверному времени при commit, а не только перед долгой сборкой. При отказе нет публикации/двойного quota debit; staging/резервация освобождаются безопасным lifecycle.
- Manifest содержит только logical paths: запрет absolute/drive/UNC, dot/dot-dot, NUL/control, slash/backslash внутри имени, пустых/неоднозначных компонентов и повторного decoding. Единый серверный контракт Unicode/сравнения имён. До включения записи задать numeric bounds длины компонента/пути, глубины, числа записей/каталогов, manifest bytes, pending sessions, receipt retention и temp usage; нельзя оставлять их безграничными.
- Сохранить owner quota reservations с учётом обычных uploads и всех ссылок, file/chunk/session limits и owner/global concurrency. Добавить bounded IP/share admission для create/mkdir/chunk/replay, авторизацию до multipart и ingress-byte limits. Exact upload route matcher/verified-transfer marker расширять узко под verified public capability; не подделывать req.user и не открывать global rate-limit bypass. Password/token/proof/пути не писать в logs.
- Использовать chunk index/size/hash validation и retry; для public файлов требовать whole expectedSha256, вычисляемый клиентом потоково и сравниваемый сервером. Сверять actual size и сохранять checksum; скачанные bytes проверять SHA-256. MIME/HTTP success не заменяют проверку целостности. Existing fsync/cleanup/quota atomicity сохраняются.
- Импорт дерева не атомарен целиком: отдельные mkdir/files закончены независимо. При partial failure остаётся успешно созданное, UI перечисляет результаты, destructive rollback отсутствует; retry использует прежний receipt/ID mapping.
- Текущий upload требует totalSize>0: 0-byte files явно получают unsupported/error и не входят в «всё загружено». File-only directory input может не сообщить пустые папки: сохранять обнаруженные directory entries, заранее показать ограничение и предложить manual mkdir. Полная поддержка пустых файлов/всех пустых каталогов не заявляется; если «целиком» включает их обязательно, до реализации согласовать расширение scope. Acceptance дерева относится к поддерживаемым файлам и обнаруженным каталогам.

#### Frontend

В PublicSharePage добавить «Загрузить файлы», «Загрузить папку», «Создать папку», bounded queue/progress, actual names и partial errors только при разрешении записи. Сохранить breadcrumbs/пагинацию и обновление listing после commit. Target фиксируется при enqueue, навигация его не меняет. Transport adapter использует public routes и skipAuth/skipRefresh, не вызывает owner session discovery. Очередь отдельно по ссылке/заданию, без raw credentials в storage; v1 не обещает восстановление после закрытия вкладки, известные session IDs/retry сохраняются в памяти страницы.

Directory picker/entries — feature-detected: bounded manifest, mkdir сверху вниз, map исходного path к actual folder IDs, затем individual chunk uploads. Одинаковые имена в разных ветвях не смешиваются. Проверить фактические Safari/Chromium picker/empty-directory возможности; при отсутствии выбора папки показать ограничение и оставить files + manual mkdir, без ложного успеха.

#### Этапы реализации — все PLANNED

| Этап | Законченный результат и критерии приёмки |
|---|---|
| Контракт и metadata | Утверждены numeric bounds, collision/Unicode/empty-file policy, proof/signing/revision/TTL, migration design и lock-order/fencing схема. Disposable migration up/down: old links=false/sessions=owner; без backfill имён/потери данных. Root/share hard-delete не блокируется, orphan origin не понижается. Public запись ещё недоступна |
| Scoped mkdir | Given upload link + допустимый parent, When create/retry, Then один folder+mirror и тот же receipt; коллизия создаёт отдельный suffix. Wrong parent/read-only/file link/password/revoke → отказ без записей. Проверена сериализация с owner namespace/tree mutations |
| Один файл end-to-end | Session/chunk/status/complete/abort + safe projections + admission/proof. SHA-256 upload/download совпадает; неизменяемая binding/цель; replay не дублирует file/quota. PostgreSQL races revoke/move/delete/expiry/cleanup/concurrent complete, correct-password concurrency, disk/DB failures и quota/429 проходят. JwtGuard owner API сохранён |
| Дерево загрузки | Bounded manifest + top-down directories + queue. Вложенность/одинаковые имена разных ветвей сохранены; existing top folder не изменён. Retry не дублирует дерево, partial result честный; invalid/deep/large paths отвергаются, ограничения пустых объектов видны |
| UI владельца/посетителя | Флаг default OFF, readonly без upload actions; anonymous upload без login/refresh и смешивания owner queues. Safari/Chromium: files/folders/mkdir/navigation/download, collision names, partial failure, unsupported picker, password/expiry/revoke/429; enqueue target не меняется при навигации |
| Целевой final gate | Независимый review реализации, migration и PostgreSQL concurrency/failure tests, browser synthetic tree/SHA-256 manifest. Existing scoped read/file download/ZIP/password/expiry/revoke/429 contract сохранён. COMPLETE только с evidence; production NO_GO автоматически не снимается |

**Критическая матрица.** Две ссылки одного owner с разными roots/правами и две ссылки на один root; два анонима одной ссылки; owner create/rename/move/delete/restore против public mkdir/complete; root/ancestor delete и FK SET NULL; forged/unknown uploadId, подмена share/parent, explicit null/negative/oversized ID; traversal/symlink/Unicode/длинные имена; file-vs-folder collision и concurrent same-name uploads; потеря create/complete response и retry после revoke; corrupted/missing chunks, disconnect, restart, cleanup, quota/temp exhaustion и manifest/receipt flooding. Given existing object, When collision, Then его name/ID/bytes/checksum неизменны, новый объект отдельный, quota списана ровно один раз. Given revoke/move-out before commit, Then публикации нет.

**Риски/метрики.** Все обладатели ссылки расходуют квоту владельца; IP limits не идентифицируют человека, общие права не изолируют посетителей одной ссылки. Byte quota недостаточна против mkdir/receipt flooding — нужны object/rate/temp bounds. Общий metadata lock может увеличить contention; обязательны отсутствие lock на streaming и проверка deadlocks/timeout/retry. Критерий успешного файла — публикация и скачивание с совпавшим SHA-256; guardrails: ноль overwrite/scope escapes/двойного quota accounting и bounded cleanup backlog. Performance пороги задаются gate по фактическим измерениям.

**Независимый архитектурный review (2026-10-22).** Один отдельный read-only reviewer проверил решения по коду; итог: пригодно для PLANNED, не разрешение реализации. В план внесены его замечания: immutable origin + SET NULL вместо RESTRICT; safe public DTO/reconcile scope; auth/admission до multipart; password concurrency и scoped proof; общий namespace lock с owner operations; отдельный design gate lock order/fencing из-за existing session→quota/FK lifecycle. Блокеры дизайна оставлены явными критериями первого этапа, runtime безопасность без реализации/тестов не заявляется. Старые аудиты/регрессия не повторялись. В этой задаче не выполняются код, миграции, CI/CD, push/merge/release/deployment; после плана остановка до согласования реализации.

### Public Folder Sharing — этап 3.0: разделение сборки и публикации (2026-10-23)

**COMPLETE**, локально; checkpoint core `9c873dc`. Устранён блокер
session→user / user→session: legacy assembly
вынесена из транзакции, session advisory fence удерживается выделенным соединением;
короткие операции используют shared fence и прежний session row lock. Публикация
и удаление согласованы по user-first порядку. Повторно проверяются живой каталог
с ancestors/mirrors, исходная цель и состояние сессии, владелец, TTL и квота.
Уникальные attempt paths, recovery hard link, SHA-256, атомарное имя и преобразование
reservation→usage сохраняют retry/abort/TTL cleanup и историческое восстановление.
Миграций нет. [Протокол и ограничения](updates/legacy-upload-publication.md).

Linux Node20.20.2 / PostgreSQL16.15, зависимости по текущему package-lock:
адресные4 suites/199 tests и полный backend84 suites/1195 tests без skips — PASS.
Новый набор15 проверок включает реальные complete↔hard-delete/empty-trash/ancestor
trash, test-only FK SET NULL для исходной session dependency, pg_terminate_backend
с повтором до завершения старой попытки, pool.max=1, неоднозначный COMMIT,
неопубликованный hard link с последующей TTL cleanup, SHA-256, quota и коллизии.
Backend lint — PASS (0 errors, 19 существующих warnings); build — PASS.
Исторические fixtures дополнены только полями allowUpload/origin для совместимости
с текущими entity/selectors. Изменений production Multi-Storage нет.

Независимый security/architecture review ACCEPT: найденный обход trusted-path guard
при error cleanup исправлен и перепроверен; блокирующих замечаний нет. Ограничения:
соединение БД занято во время assembly, hard link только на одной FS, аварийная
очистка при retry/TTL/startup; power-loss/физический диск не квалифицированы.
Публичные upload endpoints не добавлены, контракт этапа1 не изменён. Домашний сервер,
CI/CD, frontend и Multi-Storage не менялись; Production NO_GO сохранён. Публичная
загрузка и следующий этап начинаются только по отдельному согласованию.

### Public Folder Sharing — этап 3: публичный файл (2026-10-23)

**COMPLETE**, локально. Checkpoint API `63bca1f`, core `1e28600`, FK guard `aca461e`.
Реализованы POST session/chunk/complete, GET status и DELETE session под
`/api/v1/sharing/public/:token/uploads/session`. JWT посетителю не нужен;
используются существующие scoped proofs, обязательны allowUpload/live share и HTTPS.
Upload/Storage core, SHA-256, quota reservations, resumable chunks, stage3.0 publication,
atomic namespace и cleanup переиспользованы. Все public selectors требуют exact
share/root/user binding; owner API сохраняет origin=owner. Responses/errors безопасны
и no-store; completed/create replays повторно проверяют живое дерево и результат.

Новая аддитивная миграция исправляет обнаруженный реальными мигрированными тестами
конфликт parent FK SET NULL с immutable public guard. Допускается только nested FK
обнуление уже удалённого target; direct NULL/rebind запрещены. Переноса данных нет;
up/down/up, public orphan fail-closed и TTL cleanup проверены только в disposable DB.

Linux Node20.20.2 / PostgreSQL16.15, точный текущий package-lock: targeted8 suites/227
и полный backend85 suites/1226 без skipped — PASS. Новый набор31 case покрывает
реальные HTTP modules/secure multipart, upload/download SHA-256, resume/replays,
revoke/expiry/move/delete/proof expiry во время сборки, owner/public isolation,
конкурентные имена/квоты, отказ workspace preparation, неопределённый COMMIT,
receipt/metadata bounds и cleanup. 121 HTTP chunk проходит отдельный verified бюджет.
Две одновременные сборки оставляют возможность revoke; третья отклоняется429,
connect failure освобождает admission. EXDEV не запускает copy/fallback. Lint — PASS
(0 errors, 19 существующих warnings), build — PASS.

Независимый security/architecture review **ACCEPT**; исправлены замечания к abort
owner-rate и FK invalidation, блокирующих findings нет. Admission process-local;
public complete требует pool>=3 и делит с owner лимит до2 сборок. Hard link только
в пределах одной FS; домашний mount/power-loss не квалифицированы. Proof до5мин
проверяется и перед публикацией; успешность более долгой сборки не заявляется.
Подробности: [API, ресурсы и ограничения](public-folders/public-folder-upload-operations.md).

Frontend/загрузка дерева не реализованы. Домашний сервер, CI/CD и production
Multi-Storage не изменялись; push/merge/release/deployment не выполнялись.
Production NO_GO, Multi-Storage DEFERRED сохраняются. После этапа3 остановка;
продолжение только после отдельного согласования владельца.

### Public Folder Sharing — этап 4: дерево через существующие API (2026-10-23)

**COMPLETE**, локально в границах backend-протокола. Checkpoint `b038438`.
Дерево передаётся последовательностью scoped mkdir сверху вниз с mapping исходного
пути к возвращённому folder ID и individual chunk upload sessions. Существующие
папки при коллизии не объединяются с импортом; actual suffix не меняет parent mapping.
Пустые directory entries создаются явно. Массовый endpoint, server job и второй
upload engine не добавлены. Клиентские manifest/picker/очередь/UI в продукте — этап 5;
здесь протокол проверен синтетическим HTTP caller с очередью двух файлов.

Исправлены два пробела resume: общий cap1000 receipts ссылки учитывает и mkdir,
и file-session creates; replay созданного результата после перемещения в другую
ветвь внутри ссылки возвращает409, включая mkdir и completed create/status/complete.
Live scope checks сохранены; outside/deleted/revoked отказывают. Folder names теперь
отклоняют C1 controls, согласованно с upload core. Новых миграций нет.

Linux arm64 Node20.20.2 / PostgreSQL16.15, UID1001, точный текущий package-lock:
targeted9 suites/257 tests и full85 suites/1254 tests без skipped — PASS.
Новые28 cases покрывают дерево с пятью уровнями компонентов, разные ветви/пустые
каталоги, коллизии и параллельные импорты, SHA-256 stored/downloaded каждого файла,
потерянные create/complete ответы, прерванные chunks, partial quota/503/transient
failure и resume, revoke/move/delete, внутрикорневое перемещение результата,
конкурентный mixed operation cap и HTTP429/Retry-After, traversal/control names.
Отдельно20/20 параллельных импортов и single-file HTTP с реальным pool.max=3 — PASS.
Эти выбранные диагностические прогоны не прибавляются к1254. Устранена гонка
жизненного цикла test listener в Supertest; backend для этого не менялся.
Lint — PASS (0 errors,19 прежних warnings), build — PASS.

Независимый read-only security review **ACCEPT**, блокирующих замечаний нет.
Импорт не атомарен целиком; partial result ведётся вызывающей стороной по каждому
пути, successful objects не откатываются, retry сохраняет ключи/session/ID mapping.
Manifest bounds1000/depth32/path4096 — клиентский протокол, backend без manifest
endpoint не гарантирует размер одного импорта. Process-local admission, pool>=3,
same-FS hard link и proof<=5мин сохраняются. Перевод часов на6мин проверяет отказ
публикации и retry после нового proof, но реальная успешная assembly>5мин,
домашний mount/NAS/power-loss не квалифицированы. Пустые файлы не поддерживаются.
[Протокол, partial result и ограничения](public-folders/public-folder-tree-upload.md).

Домашний сервер, CI/CD, frontend и production Multi-Storage не изменялись;
push/merge/release/deployment отсутствуют. Production **NO_GO**, Multi-Storage
**DEFERRED**. На checkpoint этапа4 была выполнена остановка; последующая локальная
реализация этапа5 отдельно согласована и описана ниже.

### Public Folder Sharing — этап 5: frontend (2026-10-23)

**IMPLEMENTED локально; полная браузерная приёмка OPEN из-за Safari NOT_RUN.**
Checkpoint интерфейса `c93f2b2`, публичного transport `ca4245d`. Backend остался
побайтово на базе `bc1a553`; API, CI/CD и домашний сервер не менялись.

ShareDialog добавляет default-off «Разрешить загрузку» только для папки, сохраняя
password/expiry/download limits/revoke. PublicSharePage сохраняет browse/navigation/
native download и добавляет mkdir, file/folder selection, обнаруженные empty dirs,
drag/drop, bounded progress, actual names и partial retry. Public transport подключён
к существующему UploadQueue (2 файла /1 chunk на файл, потоковый whole SHA-256),
без owner discovery/JWT/persistent credentials. Root берётся из children.parentId.
Ключи/payload/target/path→actual ID сохраняются при повторе, каталоги revalidate
сверху вниз, completed files также проверяются. Import неатомарен; UI показывает
частичный результат и явную потерю checkpoint при завершении задания/reload.

Адресные109 PASS, после дополнительного new-batch regression — sharing60 PASS.
Полный frontend25 suites/305 tests — PASS; lint0 errors/0 warnings; build — PASS.
Компонентные тесты не выдаются за браузерные. Independent review **ACCEPT**, включая
дополнительный fix гонки new batch → повторная авторизация → drop.

Chromium E2E — **11 PASS**: реальный HTTPS backend sources bc1a553 + npm ci exact
current lock; Linux arm64 /Node20.20.2. Read-only/navigation, native download SHA,
12МиБ+137bytes/chunks, tree5/collision actual mapping, empty directory synthetic drop,
network interruption/same-session resume/no duplicate, outside-tree404, quota retry,
revoke и expiry. 375px без horizontal overflow; снимки проверены. Native OS drag
не квалифицирован. Ранние неуспешные прогоны и отдельный regression не прибавляются
к11 финальным. Runtime dependency mismatch старого test image устранён npm ci в
одноразовом контейнере; backend host files не менялись.
Safari не запускался: Remote Automation выключена; WebKit binary отсутствует,
настройки не менялись. Chromium fallback без showDirectoryPicker не заменяет Safari.
Поэтому общий milestone остаётся IN_PROGRESS; COMPLETE не заявлен.

Public metadata не содержит allowUpload: используется существующий proof capability
probe. Public limits endpoint отсутствует: локальные chunk10МиБ/cap10000 не являются
обнаруженными серверными bounds; сервер самостоятельно ограничивает размер/квоту.
Generic403 не позволяет точно различить quota/access. Empty files отклоняются;
webkitdirectory может не обнаружить пустые папки, ограничение показано до выбора.
Checkpoint только в памяти вкладки; большой файл/assembly>5мин и production mount
не квалифицированы. Серверные границы subtree/session независимо проверены по коду
и адресной реальной HTTP проверкой в browser harness; backend расширения не нужны.

[Реализация, проверки и повтор harness](public-folders/public-folder-frontend.md),
[review и evidence](evidence/public-folder-stage5-20261023/independent-review.md).
После этой локальной работы остановка. Этап6/серверное обновление требуют отдельного
согласования. Production **NO_GO**, Multi-Storage **DEFERRED**; push/merge/release/
deployment отсутствуют. Домашний сервер остаётся `17d77c9` по входному контексту,
повторное подключение/проверка в этом этапе не выполнялись.

## Deferred

- **Автоматизация обслуживания безопасности HomeCloud — DEFERRED (2026-12-02).**
  - Приступить только после достижения эксплуатационной готовности HomeCloud и отдельного решения владельца.
  - Единый универсальный Security Maintenance workflow с ручным запуском.
  - Определение затронутых образов и выборочная пересборка.
  - Автоматизация Trivy, функциональной квалификации, build/transfer attestations и публикации кандидатов в GHCR.
  - Автоматическое согласованное обновление digest, provenance, lock-файлов и потребителей.
  - Формирование готового PR в TEST для независимой проверки.
  - Исключить создание одноразовых workflows и ручной перенос идентификаторов артефактов при каждом обновлении безопасности.
  - Сохранить строгую security policy, закреплённые digest, криптографическую проверку и последовательность TEST → MAIN → RELEASE.
  - Не возвращать автоматический CI на каждый push/PR и не разрешать автоматическую установку на серверы.
  - Критерий приёмки: однотипное обновление безопасности выполняется одним ручным запуском workflow с получением квалифицированных кандидатов и готового PR.
  - Текущий SEC-03 не расширяется этой задачей.

- **Multi-Storage и пользовательский выбор хранилища — DEFERRED; реализация возможна только после отдельного решения владельца.** Исторические записи сохраняют факты и точные статусы ограниченных checkpoint’ов (Schema & Legacy Compatibility, MS-2, MS-3A, SSD→HDD этапы 1–2.3 и API integration, Frontend SSD Integration); это не разрешение продолжать и не означает завершения всего workstream. Датированные формулировки `следующий gate/action` отражают план на дату записи и заменяются этой текущей отсрочкой.
  - **Предпосылки активации:** закрыть документированные блокеры безопасного descriptor-relative lifecycle, постоянной операторской регистрации и восстановления, квалификации целевого Linux mount, безопасного ingress и DB admission. До этого SSD activation остаётся OFF, `secureOpen=false`, production — `NO_GO`.
  - **Активация SSD→HDD и эксплуатационная квалификация:** отдельно согласовать и пройти target writer fencing/native rebuild, сверку исторических журналов, migration/enrollment/rollback preflight; проверить реальные mount/outage, аварийное завершение (включая SIGKILL), reboot/power-loss и требуемые 50+ ГиБ/RSS gates. Уже выполненные изолированные finalizer/API/browser checkpoints подтверждают только свой ограниченный scope.
  - **Постоянное размещение и выбор пользователем:** только после предпосылок спроектировать и реализовать назначение approved storage location новым файлам, storage-aware download и связанные lifecycle-пути, policy/admin/API и UI выбора только approved mount key. Сохраняются зависимости дизайна: один default в первой поведенческой реализации; fixed default + min-free reserve + ordered fallback для policy v1; secondary offline → `DEGRADED`; удаление location только после drain и нулевых ссылок. Произвольные browser/API filesystem paths не допускаются.
  - Это зависимая последовательность; ранее выполненные legacy-compatible schema/registry/workspace и staging checkpoints не переоткрываются без подтверждённой данными причины. Ни один следующий этап, изменение конфигурации, включение SSD, миграция или qualification не начинается автоматически.
- Incremental backup — отдельное решение после full-volume RPO/RTO qualification; encrypted/offsite baseline завершён ниже.
- Полноценное использование Redis либо удаление неподтверждённой зависимости.
- Удаление или подключение `uploads_data`.
- Full-text search вместо leading-wildcard `ILIKE` после появления performance evidence.
- Email verification, password reset и автоматическая ротация JWT secrets — не реализованы и не должны заявляться как готовые возможности.

Закрытые исторические findings F-07, F-08, F-09 и F-13 не возвращаются в deferred backlog.

## Production Readiness — Secret Lifecycle

Ненумерованный checkpoint: COMPLETE; independent review APPROVE. Инвентарь actual secrets, strengthened fail-closed validation, external-only CSPRNG generation, Docker context exclusions и vendor-neutral environment delivery завершены. JWT planned maintenance cutover явно инвалидирует старые tokens; DB/metrics rotation и rollback проверены на isolated compiled runtime. Focused106, full backend702 (59 suites, без skipped), generator1, lint/build/typecheck/Compose gates PASS. [Контракт](security/secret-lifecycle.md), [evidence и ограничения](runbooks/production-readiness-checkpoint.md). Автоматическая JWT ротация не добавлена. OVERALL_PRODUCTION_READINESS: NOT_READY; encrypted/offsite backup, public certificate lifecycle и final recovery/acceptance остаются блокерами. Предыдущие COMPLETE checkpoints сохранены; новая Phase не создана. Рекомендуемый следующий блок — encrypted/offsite backup, автоматически не начинается.


## Production Readiness — Backup Productionization

Ненумерованный checkpoint: COMPLETE в границах реализации и isolated qualification; independent review APPROVE. Standard age encrypted full backups, verified vendor-neutral filesystem replication, atomic generation sets, retention7/30d (minimum2), safe failure signals и encrypted offsite restore поверх существующего v1 tooling. Focused34, legacy backup27, restore validation15 PASS; real offsite-authoritative disposable DB/storage drill и readiness200 PASS. [Контракт, evidence и ограничения](runbooks/backup-productionization.md). Production физический offsite mount/failure domain, schedule/alerts, key custody и full-volume RPO/RTO требуют operator validation. Incremental engine не добавлен. OVERALL_PRODUCTION_READINESS: NOT_READY; public certificate lifecycle, final recovery/acceptance и remaining operator/release checks остаются блокерами. Новая Phase не создана; следующий блок автоматически не начинается.


## Production Readiness — Public Certificate Lifecycle

Ненумерованный checkpoint: COMPLETE в границах native Linux lifecycle mechanics; independent review APPROVE. Certbot issuance/HTTP01 renewal contract, external-only snapshots/key0600, atomic activation, nginx validation/graceful reload/served fingerprint/rollback, configurable expiry JSON signaling завершены. Focused10/10 и native Linux daemon-side bind runtime PASS; public ACME protocol/CA issuance не упражнялись. Docker Desktop/macOS host shared bind не поддерживается из-за stale atomic symlink. [Контракт](runbooks/certificate-lifecycle.md), [evidence/ограничения](runbooks/production-readiness-checkpoint.md). OVERALL_PRODUCTION_READINESS: NOT_READY. Production CA/domain/bind/scheduler/alerts qualification, final recovery/acceptance и remaining operator/release checks остаются gates. Новая Phase не создана; предыдущие COMPLETE сохранены. Следующий рекомендуемый блок — final acceptance/go-live gate; автоматически не начинается.


## Final Production Acceptance / Go-Live Gate — 2026-10-01

Ненумерованная финальная кампания; новая Phase не создана. **OVERALL_PRODUCTION_READINESS: NOT_READY**. Fresh backend702/702 и frontend96/96, locked Docker builds, previous-backend compiled rollback и encrypted same-host offsite recovery PASS в явно ограниченных границах. Полный production deployment/TLS E2E остановлен occupied fixed proxy subnets; существующее preview не менялось. Public DNS/CA/target bind, operational scheduler/alert delivery, independent offsite/key custody/approved measured budgets и полный previous backend/frontend immutable-pair/operator acceptance остаются BLOCKING. Исправлен подтверждённый raw-URI/token logging дефект обоих nginx; raw proxy error diagnostics исключены, status/time и backend безопасные logs сохранены. [Матрица, raw evidence, классификации и operator checklist](runbooks/final-production-acceptance.md). Предыдущие COMPLETE checkpoints сохранены; запуск не разрешён, следующий workstream автоматически не начинается.

Independent final review: **NO_GO** по raw evidence. Дополнительно unresolved external-only secret input path legacy backup/restore versus checkout .env; workaround не применён. Dependency audit finding/exposure см. final acceptance.

## Universal Storage & Upload UX — ненумерованный checkpoint

Контракт HomeCloud — универсальное хранение файлов. Расширение, MIME и содержимое определяют возможность превью, но не допуск к хранению. В коде реализованы приём произвольных бинарных файлов, пакетный выбор, перетаскивание файлов в текущую папку и общая очередь. Передача ограничена двумя файлами одновременно, по одной части на файл. Доступны отдельные Pause / Resume / Cancel и продолжение после перезагрузки с повторным выбором исходного файла.

Историческое отложение докачки после перезагрузки в разделе 13.4 описывает прежний контракт. Теперь реализованы сведения о сессии и принятых частях с проверкой владельца, а также обнаружение неистёкших сессий в состояниях `pending/uploading`. Отпечаток локального файла рассчитывается по выборке до 3 × 64 КиБ; это не полный хеш файла. При продолжении проверяется SHA-256 каждой принятой части. Обычный выбор файла остаётся корректным вариантом для Safari; проверка хешей требует HTTPS или защищённого localhost.

Свежая браузерная приёмка — **PASS** в IAB и отдельном Safari; [доказательства и ограничения](evidence/archive/universal-storage-upload-ux-20261005/report.md) зафиксированы в ненумерованном checkpoint. Произвольные типы и точные скачивания, batch, file DnD, Pause / Resume / Cancel, reload с повторным выбором, контролируемые429/503 runtime проверены. Backend825/825, PostgreSQL68/68 без пропусков, frontend218/218; независимые review ACCEPT. Перетаскивание папок, пустые файлы, автоматическое восстановление файловых дескрипторов и постраничное обнаружение сессий остаются будущими возможностями. Предел 1 ТиБ на файл является настраиваемым инфраструктурным ограничением.

Исторически, на дату checkpoint 2026-10-05, сертификат и ключ TLS-превью оставались под `/private/tmp`. Consolidation 2026-10-06 перенесла их в постоянный внешний operations root; полный 50 ГиБ IAB PASS выполнен позднее. В том checkpoint расположение не менялось. `50_GIB_BROWSER_E2E_STATUS = FAIL / REQUALIFICATION_REQUIRED`; повторный 50 GiB Browser E2E здесь не запускается.


## Docker Preservation + Consolidation + Auth Baseline (2026-10-06)

Ненумерованный owner-directed checkpoint; новая Phase не создаётся. Обычная локальная
разработка использует только `homecloud-preview`, production Compose + tracked local
override, existing external preview DB/storage volumes и durable runtime/TLS/challenge
paths вне repo и `/private/tmp`. Runtime frontend/ingress проверены и совпадают с принятыми
streaming/privacy конфигурациями. Local self-signed TLS не является public CA или
macOS atomic-rotation qualification. Не запускать legacy Compose и 50 GiB автоматически.

Все uncertain legacy/acceptance/bench volumes сохранены локальными readable архивами
с SHA256 и удерживаются `UNKNOWN/PRESERVE`; release/rollback images сохраняются.
До первого изменения все известные HomeCloud containers/networks уже отсутствовали;
исторические writable layers недоступны, их сохранность не доказана. Это отдельный
preservation gap, который работающий canonical stack не устраняет. Полный factual
report и manifest хранятся во внешнем operations path; secrets/passwords в Git отсутствуют.

Фактическая приёмка: четыре canonical services healthy; Compose/config и runtime
Nginx equality PASS; controlled force-recreate сохранил SQL/storage fingerprints,
существующих пользователей/файлы/папки/shares/20 миграций, новый dev account и pending
upload. Binary 2,097,289 bytes HTTP/HTTPS exact SHA256, разрешённый public text,
API pause/resume/cancel и cleanup PASS; storage снова5files/37021bytes. Dev account
обычный; квота100GiB назначена только ему оператором, registration default0/no quota
API остаётся ограничением. Backend757 + isolated PostgreSQL68 =825, frontend218,
lint/build, certificate10, hostname/Compose/diff checks PASS. Удалены только3
empty/unreferenced verification volumes. Независимый review: runtime и remaining
volumes ACCEPT; full historical preservation REJECT/UNVERIFIABLE. Полный checkpoint
не получает безусловный PASS из-за недоступных прежних writable layers.


## Полный 50 ГиБ Browser E2E — 2026-10-06

Ненумерованная квалификация по прямому разрешению владельца. 50_GIB_BROWSER_E2E_STATUS = PASS в границах IAB/localhost: фактическая загрузка 5120 частей через IAB, Pause/точечный обрыв/reload/reselect с сохранением 479 частей, скачивание всех 53687091200 байт менеджером браузера, три SHA-256 совпали. Cancel и cleanup подтвердили сохранность исходных данных. Независимый review ACCEPT; нерешённых CRITICAL/HIGH нет. [Доказательства и ограничения](evidence/archive/browser-50gib-qualification-20261006/report.md). Единственный локальный стек homecloud-preview. Safari50 ГиБ, public CA/production и старые writable layers этим прогоном не квалифицированы.


## Multi-Storage — Storage Registry & Secure Resolver (MS-2)

Ненумерованный owner-directed checkpoint **COMPLETE** в разрешённом ограниченном
профиле. Immutable approved bindings, explicit marker bootstrap, exact Linux mountinfo,
process identity pin с retained marker FD и capability diagnostics интегрированы в legacy
consumers. Новые user storage locations заблокированы. **secureOpen=false**: Node20
path-based legacy операции сохраняют trusted exclusive-directory/check→open TOCTOU
ограничение; openat2 protection не заявляется. Container mount identity не доказывает
physical host disk; NFS/Desktop/host disappearance требуют отдельной qualification.

Final Linux backend66/884 с real PostgreSQL без skipped, lint/typecheck/build/bench compile,
canonical preview identity и API smoke PASS. Original10 tables и5files/37021bytes сохранились,
перенос0bytes; mounts и DB/frontend/ingress не менялись. Production **NOT_READY / NO_GO**.
[Архитектура](architecture/multi-storage-architecture.md), [операторский контракт](architecture/storage-registry-operations.md),
[MS-2 evidence](evidence/archive/multi-storage-registry-20261010/report.md). MS-3 Workspace abstraction
не начинается автоматически; расширение доверия/user locations требует secure-open и host
identity qualification. 50 GiB здесь не запускался.


## Multi-Storage — Upload Workspace Architecture & Session Binding (MS-3A)

Ненумерованный checkpoint: **COMPLETE, 2026-10-10**, только legacy `/storage/.tmp`.
Minimal UploadWorkspace, immutable session FK/bridge и backfill21/21, schema11 tables/
22 migrations. Ingest/status/reconcile/finalize/cancel/expiry/recovery/cleanup используют
binding; missing/swapped workspace fail closed без fallback. Ingress/chunks одна legacy FS,
rename/EXDEV зависимость сохранена, bytes moved0. Проверенный fenced backup + `.tmp`
supplement, isolated DB migration/old-new restore, canonical counts/row/FS invariants PASS.
Full backend68 suites/917 tests, PostgreSQL9 suites без skips, lint/typecheck/build и runtime
pause/reload/resume/429/quota/expiry/recovery PASS; scoped independent reviews ACCEPT.
Обычный auth startup удалил12 подтверждённо expired refresh tokens; прочие source rows
сохранены. Процессное нарушение запрета чтения одной audit matching строки зафиксировано
в evidence; файл не изменён/staged/committed, три исходных untracked сохранены.

[Архитектура](architecture/multi-storage-architecture.md), [операторский контракт](architecture/upload-workspace-operations.md),
[evidence](evidence/archive/upload-workspace-20261010/report.md). **secureOpen=false**, legacy TOCTOU
и `.tmp` anchor only process lifetime. Production NOT_READY / NO_GO. MS-3B Secure Workspace
Activation — следующий отдельный checkpoint; второй диск/cross-FS/политики/admin/UI,
50GiB run, push/tag/release не выполнялись. После MS-3A работа остановлена.


## Multi-Storage — Secure Workspace Activation (MS-3B)

Ненумерованный checkpoint: **BLOCKED / activation disabled, 2026-10-10**.
Actual Node20 Linux qualification подтверждает отсутствие callable descriptor adapter;
Multer ancestor swap записал5 test bytes через symlink, restart принимает replacement
workspace. **secureOpen=false**. tmpfs namespace/empty-dir refusal/EXDEV доказаны; physical
SSD/NVMe/removal/remount, Docker Desktop host disk и NFS/SMB **UNQUALIFIED**.

Production code/config/schema/mounts неизменны; only legacy workspace,21/21 bindings,
11tables/22migrations, original5files/37021bytes сохранены,0bytes moved. Full backend
68/921 real PostgreSQL без skips, targeted7/197, lint/typecheck/build PASS; EXDEV no-copy
rollback/retry и original `.tmp` return+explicit restart regression PASS. Four independent
reviews ACCEPT только disabled outcome, read-only canonical runtime identity/live200,
preview healthy; rollout не выполнялся.

[Architecture](architecture/multi-storage-architecture.md), [operator contract](architecture/upload-workspace-operations.md),
[MS-3B evidence/platform matrix/blockers](evidence/archive/secure-workspace-activation-20261010/report.md).
Next gate: reviewed descriptor-safe lifecycle adapter, durable operator identity/recovery,
actual target mount qualification, secure ingress и DB admission. MS-4 cross-FS finalizer
не начат. Production **NOT_READY / NO_GO**. Остановились после MS-3B; no50GiB/push/tag/release.


## Multi-Storage — Secure Filesystem Boundary (MS-3B-R)

Отдельный remediation checkpoint **BLOCKED**, 2026-10-11. Standalone openat2/FD probe
прошёл 2000 попыток открытия при symlink swaps без записи вне root. Production ingress
race и restart `.tmp` substitution **не исправлены**. Native Node adapter и внешний
enrollment не внедрены. Реальные isolated tmpfs unmount/remount показали reuse полного
обычного mountID/dev/ino tuple; unique mount IDs различились. Физическая identity не доказана.

Полный backend: 68 suites / 921 tests, 9 real PostgreSQL suites без skips;
targeted 7/178, lint/typecheck/build PASS. Canonical hashes 11 таблиц и FS inventory
совпали, 21/21 bindings сохранены, исходные bytes не перемещались; runtime live HTTP200.
Два независимых scoped reviews приняли только blocked outcome. **secureOpen=false**,
additional activation disabled; physical SSD/NVMe, Desktop, NFS/SMB UNQUALIFIED.
[Design, probes и итоговый report](evidence/archive/secure-filesystem-boundary-20261011/report.md).

Production **NOT_READY/NO_GO**; MS-3B не COMPLETE, MS-4 не начат. Остановились после MS-3B-R.
Следующий gate: реально используемый descriptor lifecycle, доверенный внешний enrollment,
workspace generation и qualification целевой физической платформы.
50GiB/push/tag/release/deploy не выполнялись.

## Multi-Storage — MS-3B-R1: остановка до реализации (2026-10-11)

**R1_GATE=BLOCKED**, preliminary STOP; adapter не реализован и новых test PASS нет.
Оба независимых scoped reviewer-запуска отклонены платформенной проверкой безопасности;
review verdict отсутствует. Доступная среда подтверждена как macOS + Docker Desktop
LinuxKit; native Linux target для обязательной отдельной qualification не определён.
Это внешние prerequisites, а не вывод о невозможности реализации adapter.
По owner stop-условию R2 не начат; MS-4 не начат. `secureOpen=false`, extras disabled,
Production NOT_READY / NO_GO. Production source/schema/config/runtime/data не изменены.
Исторические 68/921 и 21/21 не выдаются за новый прогон.
[Факты остановки, ограничения и варианты владельцу](evidence/archive/secure-filesystem-adapter-r1-20261011/report.md).


## MS-3B-R1 — реализация сохранена, qualification BLOCKED (2026-10-11)

Прежняя остановка до кода снята решением владельца: разработка macOS/Docker Desktop,
целевой image Linux amd64, ARM64 не обязателен, ARMv7/32-bit исключены. Реальный
Linux Node-API descriptor adapter подключён к production Multer и upload lifecycle,
включая staging/chunks/read/hash/rename/delete/cleanup/recovery; finalizer publication
не переписан. Native LinuxKit arm64: ingress FAIL_CLOSED/outside0,2000concurrent attempts,
actual EXDEV без fallback, two-process UploadsService+PostgreSQL SIGKILL recovery PASS;
69suites/931tests с9PG suites PASS, lint0errors/15existing warnings, typecheck/build PASS.
Независимый scoped review завершён с limitations, все выявленные P1/P2 исправлены.

Docker linux/amd64 BUILD PASS, но Desktop amd64 RUNTIME FAIL_CLOSED/ENOSYS до upload
bytes. Точная причина ENOSYS не установлена; syscall downgrade или изменение Docker
не выполнялись. Владелец выбрал сохранить implementation/evidence до native amd64
host qualification. **R1_GATE=BLOCKED**, native Linux amd64 host UNQUALIFIED,
secureOpen=false, additional activation disabled, production NOT_READY/NO_GO.
R2 не начат; переход только после полного R1 PASS и отдельного решения. MS-4 не начат.
Durable enrollment/restart substitution остаются вне R1; canonical data/21bindings
сохранены. [Текущий R1 report/design/evidence](evidence/archive/secure-filesystem-adapter-implementation-r1-20261011/report.md).


## MS-3B-R1Q — диагностика ENOSYS / native AMD64 qualification (2026-10-11)

**R1Q_GATE=BLOCKED / BLOCKED_ENVIRONMENT, R1_GATE=BLOCKED.** Локальный ENOSYS
экспериментально локализован в Rosetta guest→host syscall path до native openat2:
x86 raw/libc437→ENOSYS, ARM437 работает в том же контейнере; дополнительный
inherited deny437-filter меняет native результат на EACCES, guest остаётся ENOSYS.
Fresh AMD64 Docker build/ELF addon PASS; production Multer FAIL_CLOSED до bytes.
Настоящий Linux AMD64 host/VM в доступных local contexts отсутствует, qualification
UNQUALIFIED. Fresh ARM64 boundary10/10 PASS не заменяет target qualification.
Независимый scoped review COMPLETED_WITH_LIMITATIONS; canonical11table/FS hashes
и21/21bindings сохранены,4services healthy. secureOpen=false, extra workspaces disabled;
production NOT_READY/NO_GO. R2/MS-4 не начаты. Следующий owner action — разрешённый
existing native x86-64 host с disposable FS/PG для полного qualification; остановка после R1Q.
[Отдельный отчёт, evidence и требования](evidence/archive/secure-filesystem-adapter-native-amd64-r1q-20261011/report.md).


## MS-3B-R1Q — native Linux AMD64 квалификация PASS (2026-10-11)

**Текущий статус: R1Q_GATE=PASS; R1_GATE=PASS в утверждённом descriptor-safe R1 scope.**
Прежние BLOCKED записи выше — история отдельных попыток. На Intel N100/Ubuntu22.04.5/
kernel6.8 обычный Docker builtin seccomp пропускает openat2; native rebuilt addon byte-identical,
production runner UID1001 PASS. Own ext4/PG: targeted10/194, persistent10/10,
full69/932 с9PG suites, lint0errors/15existing warnings, src typecheck/build/runtime PASS.
Symlink after-guard outside0;2000descriptor attempts с ancestor swaps outside0;actual EXDEV,
cleanup,100FDcycles, SIGKILL UploadsService+PG recovery и production Multer success HTTP PASS.
Единственный source delta — environment-independent cgroup unit test; production adapter
и collector неизменны. Полная image build выполнялась на Mac под AMD64 эмуляцией из-за
server DNS; addon rebuild и весь qualification runtime — native AMD64.
Canonical11table/FS hashes,21/21bindings,4canonical services и26server containers сохранены.
Own stand остановлен: контейнеры/сети/PGvolume удалены; source/config/logs/fixtures/imagecache оставлены.
Observed available RAM>=4.157GiB, OOM0; shared swap вырос~197MiB, zero-impact claim отсутствует.
Power loss, auth/controller adversarial HTTP и durable enrollment/R2 вне доказанного scope.
**secureOpen=false; additional activation disabled; production NOT_READY/NO_GO.**
R2/MS-4 не начаты; остановка после R1Q, продолжение только по отдельному решению владельца.
[Native qualification report/evidence](evidence/archive/secure-filesystem-adapter-home-server-native-r1q-20261011/report.md).


## MS-3B-R2.1 — Persistent Identity Qualification, только исследование (2026-10-11)

**R2.1_GATE=BLOCKED.** Утверждённое владельцем исследование выполнено на домашнем
native Linux сервере. R1/R1Q PASS сохраняется в descriptor-safe scope. name_to_handle_at
из O_PATH и O_RDONLY FD работает на ext4 и read-only XFS root под штатным Docker
seccomp без capabilities. На ext4 подтверждены сохранение handle при process/container
restart/recreation, различение копии marker и replacement directory, фактический reuse
inode с изменившимся handle. Nested bind того же объекта сохраняет handle; NO_XDEV
возвращает EXDEV при crossing. Обычный mount ID повторён, unique ID изменился при restart.
Overlayfs root возвращает EOPNOTSUPP95; fallback не вводился. UID1001 проверен только
на raw capability; production ownership/enrollment не проверен. XFS writable workspace,
FS remount/reboot, physical replacement, stacked/live mutation и доверенная host→container
attestation остаются UNQUALIFIED. Full FS clone/same-UID/root adversary не закрыты;
process restart не доказывает power-loss durability.

Оба native research runner завершились rc0, 35 offline evidence checks PASS. Независимый
узкий review ACCEPT только BLOCKED/disabled outcome. Сведения о 26 исходных контейнерах
и полный host mountinfo совпали до/после, включая финальный follow-up; 10 собственных
probe-контейнеров удалены. В новых approved subdirs оставлены только собственные
project artifacts около 2.1 MiB и ext4 fixtures 40 KiB. Записей на XFS не было. Реальные
mounts/services/config/data не изменялись; resource snapshots не доказывают zero-impact.
Production code/schema/runtime/bindings неизменны.
**secureOpen=false; additional activation disabled; production NOT_READY/NO_GO.**
R2.2/MS-4 не начаты; integration/release/tag/push не выполнялись. Следующий предлагаемый
checkpoint — отдельно разрешённое продолжение R2.1: disposable ext4/XFS remount и
host attestation qualification. Privileged namespace tests требуют отдельного прямого
разрешения; реальные диски не размонтировать.
[Матрица, evidence, scope, ограничения и review](evidence/archive/persistent-identity-r2-1-20261011/report.md).


## MS-3B-R2.1B — Mount Identity Qualification: ожидает ручного запуска (2026-10-11)

**R2.1B_GATE=BLOCKED; R2.1_GATE=BLOCKED.** Preflight подтвердил отдельную user/mount
namespace с UID0→host1000, но не initial-userns права для ext4/XFS. Обычный mountns
вход EPERM; sudo требует пароль. Пользователь отдельно разрешил собственные disposable
loop allocations и ручной однократный root-вход владельцем. Подготовлен проверенный
isolated-helper, source/launcher переданы в exclusive server test project; ещё не выполнен.
18 offline consistency checks PASS не являются filesystem qualification PASS.
26 исходных container records, полный host mountinfo и прежние R2.1 fixture metadata/content
равны в preflight; после загрузки source container records и mountinfo SHA прежние.
Новых loops/FS mounts/containers0. Независимый scoped AI review ACCEPT только historical
preflight BLOCKED; исправленный helper допускает manual run с явными ограничениями
trusted quiescent hs/root writers и own-loop identity/cleanup. Матрица ext4/XFS и
rprivate/attestation trust boundary design-only; fresh experiment evidence ещё нет.
**secureOpen=false; additional workspaces disabled; production NO_GO.** R2.2/MS-4
не начаты; production code/config неизменны, suites/lint/build не запускались.
[Отчёт, raw evidence, helper и независимые reviews](evidence/archive/mount-identity-r2-1b-20261011/report.md).


## MS-3B-R2.1B — первый ручной отказ, recovery/v2 подготовлен (2026-10-11)

**R2.1B_GATE=BLOCKED; R2.1_GATE=BLOCKED.** Владелец выполнил первый root launcher.
Доказаны отдельная mount namespace и rprivate propagation до allocation. Создан
только own fresh regular ext4 image64MiB, mkfs на pinned FD rc0; loop8 allocation
осталась после guard отказа до первого FS mount. XFS и identity/remount/bind tests
NOT_RUN. Вероятная причина — literal BACK-MAJ:MIN guard против padded util-linux
output; actual root raw row первого RUN не сохранён. Cleanup ещё не завершён.
Исправленный numeric guard/raw journaling, fixed own-loop8 recovery и fresh v2
launcher прошли independent scoped review; source-only upload SHA совпал.
Recovery принимает лишь verified old image/loop mapping, отсутствие users и kernel
ENXIO после detach; mismatch/unknown→STOP. Owner manual root нужен повторно; агент
не получает пароль и не выполняет root вход. Recovery/v2 NOT_RUN, loop8 pending.
26 selected container records/full host mountinfo и old R2.1 fixtures равны; upload
records/mountinfo SHA прежние. 41 offline consistency/mock checks PASS не gate PASS.
Docker rprivate supplier mapping/attestation/reboot/physical uniqueness UNQUALIFIED.
**secureOpen=false; additional workspaces disabled; production NO_GO.** R2.2/MS-4
не начаты, production code/config неизменны, suites/lint/build не запускались.
Предыдущая запись о неисполненном helper — historical preflight, заменена follow-up:
[Отказ, raw evidence, pending cleanup, v2 и reviews](evidence/archive/mount-identity-r2-1b-20261011/failed-run/report.md).


## MS-3B-R2.1B — изолированные ext4/XFS и источник Docker (2026-10-12)

**R2.1B_GATE=BLOCKED; R2.1_GATE=BLOCKED.** Ручной v2 helper завершился rc0.
Оставшийся собственный loop8 очищен; ошибка первого guard подтверждена: util-linux
возвращал BACK-MAJ:MIN с пробелами. В отдельной private mount namespace проверены
последовательно ext4 64MiB и XFS 384MiB. Подтверждены opaque handles из O_RDONLY FD
через новый процесс, различение копии marker и замены каталога, фактический inode
recycling (ext4: итерация1; XFS:120), nested/stacked bind и EXDEV, live replacement
с сохранённым FD, rw→ro→rw и чистый unmount/re-mount. После re-mount handle прежний,
unique mount instance новый. Обычные mount ID, namespace inode и st_dev повторяются.
Эти результаты относятся к root-пробнику; профиль обычного приложения на FS не квалифицирован.

Отдельный non-root пробник использовал новую user/mount namespace, tmpfs 4MiB и два
последовательных обычных контейнера: cap-drop ALL, NNP, Seccomp2, read-only, UID1000,
network none, memory96MiB, CPU0.1. Default rprivate consumer увидел исходный ext4 source
из namespace daemon при private supplier bind replacement, restart и recreation.
Docker client работал в initial host namespace; live mutation в namespace daemon не испытывалась.
Оба пробных контейнера удалены, tmpfs и bind stacks сняты. Собственные loop associations
освобождены с kernel ENXIO6; сохранены sparse images512MiB logical и source/evidence.
95 FS/runtime evidence checks,36 mapping checks,5 offline guard checks PASS.
Независимые scoped AI reviews принимают только BLOCKED и отключённую активацию.
Исходные26 container records, полный host mountinfo, boot/self namespaces и17 прежних
fixtures совпали с baseline, включая12октября07:50 Asia/Vladivostok. Собственных
контейнеров с test label нет; ещё7 checkpoint checks PASS. Zero-impact не заявлен.

Не квалифицированы XFS container continuity, live disposable remount в namespace
Docker daemon, доверенная attestation с lifetime/freshness/replay/anti-rollback и
reboot/clone/physical uniqueness. Numeric namespace inode+boot не доказывает lifetime;
нужен удерживаемый namespace FD или trusted observer epoch. Следующий исследовательский
checkpoint — эти blockers, с прежним запретом на physical host mount mutations и
production привилегии. **secureOpen=false; additional workspaces disabled; production NO_GO.**
R2.2/MS-4 не начаты. Production code/dependencies/config неизменны; suites/lint/build
не запускались. [Матрица, изоляция, cleanup, raw evidence и reviews](evidence/archive/mount-identity-r2-1b-20261011/runtime-v2/report.md).


## MS-3B-R2.1C — Trusted Attestation Bridge, research-only (2026-10-12)

**R2.1C_GATE=BLOCKED; R2.1_GATE=BLOCKED.** Standalone ephemeral Ed25519 host signer
и обычный native AMD64 consumer подтверждают signed challenge/lease, fresh process
nonce/epoch, previous-epoch refusal при restart/recreation, replay refusal, revoke и
expiry с отказом следующего cooperative admission. Same-FD opaque identity ext4 own
directory и read-only XFS root сохраняется через3lifetimes; writable disposable XFS
workspace/remount не квалифицированы. Host directory substitution/ABA измеряет host
pinned FD и показывает ограниченность samples, не live daemon-host mount mutation.

32protocol model checks local/native,3native lifetimes rc0,126offline evidence checks
PASS, включая4Ed25519 envelopes. Independent scoped AI review принимает только
BLOCKED/disabled outcome. Signer authority-context overwrite устранён strict factory;
failed compiler/stdin attempts и historical V3 sources/evidence сохранены отдельно.
Trusted daemon/container namespace lifetime/topology/source→capability binding не доказан:
daemon namespace read EACCES; signed workload field consumer не проверяет. Durable
protected enrollment/revision/revocation/key distribution, TOCTOU serialization,
in-flight I/O/publication fencing и suspend-inclusive freshness остаются blockers.
Live daemon-host remount требует отдельного owner consent и не выполнялся.

Исходные26service records/full host mountinfo/17fixtures/boot/user/mount namespaces
равны precise baseline;9own CIDs удалены,4RUN labels пусты. Ручных mount/umount/loop
операций0; Docker временно создавал own mounts, host mountinfo после cleanup byte-equal.
Сохранены только own source/binaries/evidence и tiny fixtures (~4856KiB+80KiB allocated).
Zero-impact/power-loss/physical uniqueness/privileged-host guarantees не заявляются.
Production code/schema/dependencies/config не менялись; production suites/lint/build
не запускались. **secureOpen=false; additional workspaces disabled; production NO_GO.**
R1/R1Q historical PASS сохранён; R2.2/MS-4 не начаты, push/tag/release отсутствуют.
Остановиться после R2.1C. Следующий предлагаемый отдельно разрешаемый checkpoint —
disposable native AMD64 VM с собственным daemon для writable FS/live source mapping/
trusted observer/fencing, без передачи реальных host roots.
[Report, design, raw evidence, verification и review](evidence/archive/trusted-attestation-r2-1c-20261012/report.md).


## SSD→HDD — подготовка Storage Registry и Upload Workspace, этап 1 (2026-10-12)

Отдельно разрешённая владельцем подготовка в рамках существующего multi-storage
workstream; новая Phase не создана. База: `4ba373275baf98344596176658c5ae54a3ca4b0b`.
Владелец подтвердил: обычные новые загрузки остаются legacy до согласования этапа 2.

Добавлены reserved SSD workspace identity и транзакционная additive migration
`1746825170000`, опциональный operator mount mapping и `trusted-upload` admission,
отдельная prepared SSD descriptor capability. Постоянные File placement/download
сохраняют только legacy storage (целевой HDD); старые sessions, chunks, paths,
quota и shares не перепривязаны. DB session guard остаётся legacy-only.

Никаких новых full-file RAM buffers, фоновых переносов или неограниченной
параллельности. Streaming/backpressure существующего upload пути не изменены.
RAM/RSS для 50+ ГБ и физический SSD→HDD цикл не квалифицированы.

Проверки: targeted 55/55 PASS; full backend 879 PASS / 71 FAIL. На исходном HEAD
861 PASS / те же 71 FAIL, статусы всех 932 старых тестов совпали. Lint 0 errors /
15 прежних warnings; build/typecheck PASS. Independent review: blockers отсутствуют
после исправления и PostgreSQL-проверки rollback migration.
[Отчёт и границы доказательств](evidence/archive/ssd-hdd-stage1-20261012/report.md).
**Этап не помечается COMPLETE; production NOT_READY / NO_GO сохраняется.**
На macOS нельзя подтвердить Linux descriptor boundary и реальные mount.
Live сервер, Docker/VM, реальные диски, persistent volumes и данные не изменялись.
Операторский контракт: [Workspace](architecture/upload-workspace-operations.md#подготовка-ssd-workspace-этап-1-2026-10-12),
[Registry](architecture/storage-registry-operations.md#два-назначения-на-доверенном-сервере-подготовка-этапа-1).

После отчёта остановиться. Cross-FS finalizer, recovery, перенос данных и реальные
50 GiB испытания требуют отдельного разрешения владельца; автоматически не начинать.


## SSD→HDD — изолированный finalizer, только этапы 2.1–2.2 (2026-10-12)

Отдельно разрешённая реализация после этапа 1, база `84c6974`.
Добавлены internal unwired finalizer, bounded64KiB последовательная SSD chunk
assembly во temporary HDD file, manifest/chunk/whole SHA-256/size verification,
fsync и native no-overwrite HDD publication. Короткая PostgreSQL transaction
атомарно фиксирует File/quota/session; immutable durable operation journal и
sealed paginated manifest сохраняют intent/bindings для будущего recovery.
Все source chunks удерживаются; незавершённая операция блокирует новые finalizations.

Обычные uploads/API/session admission остаются legacy; SSD ingress не включён.
Новый runtime не зарегистрирован в providers/controllers/schedulers. Existing
legacy guards/rows сохранены; новая additive migration `1746825180000` проверена
up/down на populated isolated PostgreSQL schema. Live сервер, Docker/VM,
реальные диски/данные/volumes не затрагивались.

Targeted107/107, actual PostgreSQL25/25 PASS. Full947PASS/71FAIL; exact base
879PASS/те же71FAIL. Статусы всех950исходных test instances совпадают, новых
падений нет. Lint0errors/15прежних warnings, typecheck/build PASS.
Independent review: unresolved MUST_FIX в изолированном scope отсутствуют.
[Отчёт, crash windows, checks и review](evidence/archive/ssd-hdd-stage2-20261012/report.md).

Crash около rename/fsync и ambiguous commit требуют дальнейшего recovery;
DB guards не заменяют API filesystem fencing. Portable doubles не квалифицируют
Linux native boundary/physical cross-FS/power loss/RSS на8GiB host/50+GiB.
Implementation/test checkpoint `daf4c94`; финальный documentation HEAD/status
записан в отдельном closure-state, ссылка в отчёте.
**COMPLETE не установлен; production NOT_READY / NO_GO сохраняется.**
Этап2.3 recovery/cleanup, SSD admission/routing и реальные испытания не начаты;
продолжение только после отдельного согласования. После2.1–2.2 работа остановлена.


## SSD→HDD — Recovery + Cleanup, только этап 2.3 (2026-10-12)

Отдельно разрешённый checkpoint на базе `70c6887`; implementation/test HEAD `8612f0d`.
Добавлены internal unwired replay persisted journal, authoritative primary DB outcome,
immutable HDD inode checkpoint, exact size/whole SHA-256 и повторная approved mount/source/
marker проверка, cooperative nonblocking kernel worker fence. Повторяемая очистка удаляет
только проверенные manifest-owned SSD chunks после committed DB receipt и HDD fsync;
затем атомарно освобождает reserved chunk rows/lifecycle guards/pending singleton.
Unknown artifacts и ambiguous outcomes сохраняют копии/barriers. Journal/manifest retained.

Targeted186/186PASS (actual PostgreSQL42/42); exact base full947PASS/71FAIL.
Первый candidate1025PASS/72FAIL: дополнительная timing race неизменённого legacy cleanup
воспроизведена на base диагностическим delayed-open test и не скрыта. Один повтор
неизменённого final candidate1026PASS/71FAIL; все1018 старых instances совпали сbase,
79новыхPASS. Lint0errors/15прежних warnings;typecheck/buildPASS. Независимый critical
review после исправлений: unresolved MUST_FIX нет. [Отчёт и crash windows](evidence/archive/ssd-hdd-stage23-20261012/report.md).

Обычные API/session admission legacy, SSD ingress/routing выключен; runtime/startup/
scheduler wiring не добавлен. LiveDocker/VM/сервер, реальные диски/данные/volumes не менялись.
Linux native/reboot/power loss/50+ГБ RSS на8ГБ host не квалифицированы. Старые journal
без recorded inode fail-closed; несколько retained committed требуют reconciliation до
новой migration. API lifecycle fencing, admission/routing и реальные испытания отдельно.
**COMPLETE не установлен; production NOT_READY / NO_GO сохраняется.**
Работа остановлена после2.3; следующий этап не начат. Ждать согласования владельца.

## SSD→HDD — ограниченная API Integration и legacy race (2026-10-12)

Отдельно разрешённый checkpoint на базе `dcd6986b`; implementation HEAD `71cdc88`.
Legacy async-open cleanup race исправлена отдельно (`baaf67b`); durable hash/MIME contract
(`26ca22e`) и Nest DI/API runtime (`71cdc88`) подключены. New SSD sessions только при
явном flag ON с immutable expected whole SHA256; flag OFF по умолчанию, старые sessions legacy.
Bounded payload I/O вне DB transactions; shared kernel fence complete/chunk/cancel/expiry,
one-attempt replay и управляемый startup recovery, capacity/quota и MIME/preview metadata.

Native ARM64 Docker exact baseline1097/1097 и candidate1148/1148 PASS,0 skipped;
все1097 исходных statuses совпали,51 новых PASS. Full lint0errors/15 прежних warnings,
typecheck/build PASS. Real compiled JWT/Multer API15/15 checkpoints PASS: ext4 SSD fixture
→ disposable overlay HDD, response loss, startup recovery, exact download/Range, PNG/text preview,
оба capacity branches, реальный disconnect с удержанием fence, wrong-hash preservation.
Первый full compile failure benchmark fixture и amd64 ENOSYS diagnostic сохранены.
Independent review ACCEPT, unresolved MUST_FIX0. [Отчёт и ограничения](evidence/archive/ssd-hdd-integration-20261012/report.md).

Mac baseline71 FAIL из2.3 здесь не объявляется исправленным; свежий native Linux полный
набор зелёный. Persistent config/preview DB/volumes не менялись, ON только внутри disposable
fixture process; mini-PC/physical disks/deployment не использованы. Activation отдельно:
client whole SHA256, historical journal reconciliation, target Linux/writer fencing/native rebuild,
реальные SSD/HDD/mount outages/SIGKILL/power loss/50+ГиБ/RSS на8ГБ остаются gates.
Global SSD writer serialization и one-process Nest restart оговорены в evidence.
**COMPLETE не установлен; SSD activation OFF / production NO_GO. Работа остановлена;
следующий шаг только после согласования владельца.**


## Frontend SSD Integration — ограниченный браузерный checkpoint (2026-10-13)

Отдельно разрешённый этап на exact `cbeca1d04ab543def8273bd7749d3458f3e5a362`.
Инкрементальный browser whole SHA256 с read cap2MiB, BigInt length/task yields/abort;
GET limits и lowercase64 expectedSha256 до SSD admission, legacy OFF без whole hash.
UI hash/upload/HDD finalization/completed, durable progress, pause/cancel/reselect/resume;
bounded503 jitter/Retry-After и capacity distinction, без ambiguous admission replay.
GET completed receipt не завершает финализацию сам: bounded idempotent complete POST
освобождает pending cleanup barrier, включая resume после lost response; отмена ограничена.

Final frontend targeted114/114, full278/278 PASS; exact baseline218/218, все218
старых statuses совпали,60 новыхPASS. Lint0, TypeScript/Vite buildPASS. Real Chromium
in isolated ARM64 Docker14/14: whole hash→SSD→HDD→exact UI download/Range, reload/resume,
cancel, bounded busy503/capacity, OFF legacy, baselineON400; postcommitHTTP500→2POST/
oneFile/onequota/cleaned receipt→следующая обычная SSD-загрузка PASS. Промежуточный
12-check gate и failed barrier audit сохранены; независимый review unresolved MUST_FIX0.
[Отчёт и точные ограничения](evidence/archive/frontend-ssd-integration-20261013/report.md).

Backend production/config/migrations и постоянный preview stack не менялись. ON только
в disposable fixture process; mini-PC не использовался. Небольшие файлы не квалифицируют
50+ГиБ/RSS/физические диски/power loss; startup recovery и target enrollment отдельно.
Неаттестированные ранние anonymous volumes сохранены; blanket prune не выполнялся.
**COMPLETE не установлен; SSD activation OFF / production NO_GO. Работа остановлена
после этого checkpoint; следующий gate только по отдельному согласованию.**


## D1 — Backup & Restore Hardening (2026-10-13)

Отдельно разрешённый checkpoint на exact `5279d25a2c0c798f546e346a95d89c2f4c99ef4f`;
implementation/test HEAD `e8fd368`. Actual backend mount identity, external name/bind,
RO helpers/no implicit volumes; private SQL+migration preflight current13/historical
7–11 и13@518/519; pending SSD fail-closed, retained swap/staging, error/signal shell
fencing и owned migration cleanup, bounded readiness. Deployment/backend/migrations/
frontend/SSD activation не менялись. [Отчёт и ограничения](evidence/archive/d1-backup-restore-20261013/report.md).

72 offlinePASS/3 explicit baseline-onlySKIP; current disposable12/12 и historical/
additional9/9PASS. Original scripts9 expected regression assertionFAIL;25 прежних
offline instances сохранилиPASS. Mac backend exact source956PASS/38FAIL/154SKIP;
backend src byte-equal, failures не исправлялись. Lint0errors/15 прежнихwarnings,
TypeScript/NestbuildPASS. Independent critical review unresolvedMUST_FIX0.

Final canonical records13existingcontainers/76volumes/10networks равны before/after;
12own fixtures cleanupPASS/residue0. Preview/live contents/DB/mini-PC не использованы.
Первый mixed-script runtime и tmpfs1777 historical failure сохранены, не gate.
Нет полного rollback/atomic whole switch/daemon bind inode proof; maintenancebarrier
обязателен, largeDB/payload/physicalSSD/HDD/reboot/powerloss/50+GiB не квалифицированы.
**COMPLETE не установлен; production NOT_READY/NO_GO и SSD activationOFF сохраняются.**
Работа остановлена послеD1. D2/D3 не начаты; следующий gate только по отдельному
согласованию владельца. Запрещённый audit file и чужие untracked не включены в работу.


## Рабочий Compose Mac/dev и подготовка Linux (2026-10-13)

По прямому уточнению владельца текущий Mac Docker — тестовый, важных данных нет;
вторая тестовая инфраструктура не создавалась. Exact base `c2edc270`.
Main Compose + optional Vite local override + Linux production override, рабочий env
шаблон, русские YAML comments, migrations-before-API, native Linux build, parsed
healthcheck и D1 env/mount/image compatibility. Existing DB/storage volumes сохранены.

Build/config/3healthy PASS; API22/22 (upload/download/Range/native/pending persistence),
IAB native download exactSHA256 PASS; Vite5173→API3000 PASS; probe7/7; offline73PASS/
3expectedSKIP (добавлен1config regression); frontend278/278; lint0errors/15existing
backendwarnings. Recovery/config и release fingerprint совместимость проверены; operator preflight13/13
и manifest31/31 PASS. Исторические release harnesses не requalified.
Два независимых review: unresolved MUST_FIX0. Backend full baseline
38FAIL/154SKIP не исправлен и не выдаётся за PASS. Stopped old TLS ingress и собственные
малые smoke данные сохранены; unrelated containers unchanged.
[Runbook](runbooks/docker-compose.md), [отчёт и границы](evidence/archive/compose-20261013/report.md).

Linux SSD DB/HDD storage — только подготовка. Физические disks/mini-PC/TLS/50+GiB/RSS,
SSD enrollment/recovery и destructive restore не проверены; SSD mapping отсутствует,
feature OFF. 520 seals legacy-only admission; будущий ON требует отдельного enrollment.
**COMPLETE не установлен; production NOT_READY/NO_GO. Остановиться после этапа.**


## D3 — подготовка Linux mini-PC (2026-10-13)

Разрешена только подготовка на Mac, исходный HEAD `69959de`. Production override:
SSD PostgreSQL/HDD `/storage` и `.tmp`, SSD upload OFF/manual/mapping absent.
Host preflight UUID/serial/exact mount/UID-GID/capacity/native architecture, restart=no
и systemd mount dependencies; DB placement/nested WAL guard, D1 recovery config и
операторская инструкция. 520 legacy-only не расширяется через env: reviewed forward
path отдельно, migration520 не менялась/не повторялась/не откатывалась.

30/30 isolated D3 fixtures, actual Compose merge/config, 12/12 D1 config regressions,
read-only native ARM64 scratch command и Python syntax PASS. Два независимых scoped
reviews: unresolved MUST_FIX0. Mac main/local Compose, backend Dockerfile, migration520
и данные сохранены; работающие Mac сервисы не менялись. Hardware/systemd Linux,
actual target architecture/build, SSD→HDD/recovery, offsite target restore, reboot/
powerloss/50+GiB/RSS на8GiB не проверены.
[Инструкция оператора и STOP](runbooks/linux-mini-pc.md), [evidence](evidence/archive/d3-preparation-20261013/report.md).
**COMPLETE не установлен; SSD OFF; production NOT_READY/NO_GO.** Подготовка D3
закончена; остановиться. Следующие аппаратные/SSD действия требуют отдельного задания.


### Коррекция D3: существующий Docker-хост (2026-10-13)

Исходный HEAD `3228bb99992f029a5b632831ae10972522b02643`. HomeCloud — независимый
Docker Compose project; Docker Engine/чужие приложения не менялись. Обязательный
systemd unit заменён per-start entrypoint gate PostgreSQL/backend до initdb/migrations/API:
UUID device metadata + host/source + собственный bind identity/root, physical markers,
UID/GID/mode, nested mounts/PG layout. Ранний restart при missing mount отказывает;
поздний host mount не разрешает stale underlay bind. Systemd оставлен опциональным
boot-order helper. Production ports/origin/subnets задаются явно, networks project-scoped.

27 gate fixtures,36 preflight/config fixtures,12 D1 config regressions и isolated Docker
missing-config/direct-restart smoke PASS. Независимое review: оба выявленных P1 исправлены,
неустранённых критических замечаний нет. Подробные результаты и пределы:
[evidence](evidence/archive/d3-docker-first-20261013/report.md), [точные команды](runbooks/linux-mini-pc.md).
Mini-PC не подключали; actual Linux UUID/udev/proc/mount/reboot/failure/D1 qualification
не выполнена. Mac стек/данные и посторонние untracked сохранены. Временные chunks остаются
на HDD до reviewed SSD forward enrollment; SSD uploads OFF/manual/mapping absent.
**COMPLETE не установлен; production NOT_READY / NO_GO.** Работа остановлена после
этой коррекции, последующие этапы автоматически не начинать.

## D4 — сохранённая версия испытаний mini-PC (отчёт 2026-10-13)

Исходная Mac main `b5c954f35b7ea9d81ffc4aa41d78e56fc7fc8ec4`; отдельная история
`испытания/d4-проект`: `e6551678a219f1f08bce563c1a338ae97a6ef2ce` →
`48fb9c0e8982f23dea835cf1a2e36f83d4e38f3b`. По переданному отчёту последняя ревизия — source export
работающего тестового mini-PC, migration520, четыре healthy контейнера и smoke/restart проверки.
В D5.1 сервер не опрашивался: это **REPORTED**, не новое подтверждение live health/полной квалификации.
[Источник и границы evidence](evidence/archive/d5-1-20261013/report.md). Production NO_GO сохранён.

## D5.1 — Release Management & CI Foundation (2026-10-13)

**IMPLEMENTED_LOCALLY / GITHUB_ACCEPTANCE_PENDING; release BLOCKED; COMPLETE не установлен.**

Согласованный этап: аудит Mac/GitHub refs, сохранение D4 ancestry, SemVer beta candidates, PR/push CI,
Linux/amd64 GHCR build/publish только после gates и manual approved tag+SHA, draft prerelease provenance,
immutable image locks и offline reconciliation. [Политика и release команды](runbooks/release-management.md),
[фактические проверки и blockers](evidence/archive/d5-1-20261013/report.md).

Mac main и GitHub main проверены на b5c954f; D4 впереди на 2 коммита, remote D4 отсутствует.
Работа подготовлена в отдельной ветке `этап/d5-1-ci` от 48fb9c0; исходный Mac checkout/Compose/данные
и посторонние untracked сохранены. Действующие refs не переписывались, force push отсутствует.

Локально: release negative tests 16, actionlint, четыре Compose config merges, startup 43 / preflight 72,
frontend 278 tests, оба lint/build и compiled file-type PASS. Backend Mac full suite **FAIL**:
956 PASS / 38 FAIL / 154 SKIP; native Linux/PG CI и Docker image/registry runtime **NOT_RUN**.
Нельзя считать эти gates успешными до реального GitHub evidence. Backend lint имеет 15 existing warnings.

Security: 17 backend production advisories; 55 backend full; 12 frontend. High/critical hard-block release,
нет uncontrolled upgrades или silent exceptions. Historical secret findings independently classified;
38 exact fingerprints для 48 findings, новых broad exclusions нет. Node20 EOL/base image CVE qualification
остаётся открытым риском. GitHub main пока unprotected, CI runs ещё отсутствуют, GHCR writes не проверены.

Acceptance pending: owner-approved public push/PR, реальные CI runs, advisory remediation/review,
настройка protected main, утверждённый tag/SHA, remote build→digest→candidate manifest→draft prerelease.
Связь обязательна для успешно завершённых этапов: **этап → commit → CI → release → image digests →
deployment evidence**. Release candidate и deployment имеют отдельные статусы; draft/CI green не даёт
DEPLOYED или Production GO. D1 qualification manifests не подменяются CI candidate.

### D5.2 — CD & Safe Deployment — NOT_STARTED

Только отдельное разрешение после D5.1 gates: approved deployment manifest/digests, target preflight,
backup/restore evidence, scoped update, health/smoke и rollback с учётом schema compatibility.
В D5.1 нет SSH к mini-PC, автоматического CD, изменений общих Docker/DNS/mounts/volumes/data.


### D5.1 — публикация на review и исправление CI (2026-10-13)

По отдельному разрешению опубликована ветка `этап/d5-1-ci`, создан
[draft PR №1](https://github.com/sv3t0v1k/https---github.com-sv3t0v1k-HomeCloud/pull/1). Main/tags не менялись.
Первый Linux CI: native compile и12PostgreSQL suites выполнялись; полный backend1121PASS/27FAIL/0SKIP
из-за корректного отказа root. Frontend/secrets PASS; security BLOCKED по high/critical; preflight2errors
воспроизводятся перестановкой serialized mounts. [Факты](./evidence/archive/d5-1-20261013/github-ci-initial.json).

Подготовлены reviewed corrections: backend CI tests под unprivileged node; preflight exact6unique
mount targets с сохранением всех safety checks,4новых regression tests. Локально76preflight и16release
negative tests PASS; actionlint PASS. Новый CI результат pending; failures не объявлены исправленными
до фактического выполнения. COMPLETE не установлен, GHCR/новый release не выполнялись. D5.2 NOT_STARTED.


D5.1 второй PR CI на b0a8439: Linux backend1148/1148tests,79/79suites,0SKIP;12PostgreSQL suites,
lint/compiled build PASS; frontend/secrets PASS. Configuration остаётся FAIL из-за Compose2.38.2
omitempty false bind flag, причина воспроизведена отдельно. CI pin Compose5.1.3/checksum подготовлен;
production false flag gate не ослаблен. [Evidence](./evidence/archive/d5-1-20261013/github-ci-backend-pass.json).
Security/release BLOCKED сохраняется; COMPLETE и D5.2 не меняются.


### D5.1.1 — Security Remediation (2026-10-14)

**HIGH_CRITICAL_REMEDIATED / REVIEWED; release BLOCKED; COMPLETE не установлен.**
[Аудит всех 55 backend / 12 frontend записей, версии/пути и review](evidence/archive/d5-1-1-20261014/report.md).
Backend full 55→30 moderate, production 17→9 moderate; frontend 12→0. High/critical/low backend 0,
frontend всех severity 0; all-tree security gate не ослаблен. Scoped compatible patches, Multer2.4
inclusive bounds, Sharp0.35.5, dev-only CLI11/Vitest4 и удаление неиспользуемого Tailwind compiler.
Авторский CSS сохранён; 279-node parity / 4 Chromium-WebKit probes PASS. Independent security review APPROVE.
Локально runtime7/targeted61/frontend278/build/lint/actionlint, release16/preflight76/startup43 и4Compose PASS.
Свежий [PR CI38482225216](https://github.com/sv3t0v1k/https---github.com-sv3t0v1k-HomeCloud/actions/runs/38482225216) и [push CI38482221084](https://github.com/sv3t0v1k/https---github.com-sv3t0v1k-HomeCloud/actions/runs/38482221084) на2f671f1: все9jobs PASS; backend1148/1148,79suites,0FAIL/0SKIP,12PG/154tests;
frontend278; runtime7; Compose4/preflight76/startup43/release16; Linux-amd642images/musl-native smoke PASS.
[Точные source/merge refs и raw results](./evidence/archive/d5-1-1-20261014/github-ci.json).
Остаточные4leaf/5GHSA включают untrusted file-type ASF risk; Node20EOL/base CVE qualification,
main/tag protection и registry/provenance/release acceptance открыты. Draft PR№1 обновлён,
main/tags/release/GHCR/deployment/мини-ПК не меняются. Production NO_GO; D5.2 NOT_STARTED.

На documentation head864c55c PR CI38482861251PASS, push CI38482857360FAIL: frontend Retry-After
real Date.now999ms vs1000ms (277PASS/1FAIL), gateFAIL сохранён в [incident evidence](./evidence/archive/d5-1-1-20261014/github-ci-timing-incident.json).
Исправлен только тест: fake timers с отрицательными999ms/положительными1000ms assertions,
SHA/session/publication не ослаблены; SSD13/fullfrontend278/lint/build и independentreview PASS.
Production код не менялся. Финальный source HEAD проверяется новым PR/push CI; фактические checks
на PR не подменяются прежним source2f671f1. D5.1 release acceptance остаётся открытым; D5.2 NOT_STARTED.

### D5.1.4 — Image Security Policy & Base Qualification (2026-10-14)

**BLOCKED; Production NO_GO.** [Политика и CVE](security/image-security-policy.md).
Runtime D5.1.3 backend/frontend0H/0C; base PostgreSQL1C/24H — Go stdlib в gosu,
source-inferred недостижимость не является разрешённым исключением. Node8H/nginx3H/
CI Node4C60H остаются блокерами. Совместимые теги сохранили прежние digests;
PG16Bookworm4C87H и Node24Trixie0C51H не приняты. CI Perl обновляется адресно,
scan DB freshness/identity сохраняются отдельно; raw severity gate не ослаблен.
Production floating PostgreSQL/ingress и post-install build/CI coverage не закрыты.
COMPLETE/Production GO не установлены; D5.2 NOT_STARTED.

### D5.1.2 — Release Readiness (2026-10-14)

**BLOCKED; Production NO_GO; COMPLETE не установлен.** Исправлены достижимые ASF/ZIP
в file-type21.3.2, uuid9 удалён через совместимые Nest10 adapters, Node24.21.0 LTS,
pinned Node/nginx/Postgres bases и amd64 mapping. Audit30→25moderate full/9→4production;
SSE/dev sprintf остаются с предметным triage/owner/deadline, acceptance pending, gate не ослаблен.
Реальный Trivy scan всех4bases содержит high/critical; PR CI добавляет обязательный scan runtime images.
Согласованные3GitHub rulesets применены: main protected + gate/review, immutable v* и admin-only creation.
Независимое GitHub approval отсутствует (сейчас collaborator только владелец).
Provenance unsigned OCI verifier/dry-run и pair manifest PASS на9d33bd2, adversarial8PASS.
Свежие PR/push CI FAILURE только по image scans/gate: backend1148/1148(12PG suites),frontend278/278,
lint/build/config/audit/secrets/smokesPASS. Результаты в [evidence](evidence/archive/d5-1-2-20261014/report.md).
GHCR/tag/release/merge/deployment не выполнялись; D5.2 NOT_STARTED.


### D5.1.7 — Security Findings Triage & Release Decision (2026-10-16)

**BLOCKED / Production NO_GO; COMPLETE не установлен.** [Реестр, evidence и точные решения владельца](./evidence/d5-1-7-security-triage-20261016.md).
Сгруппированы production/build/CI findings D5.1.6; никаких CVE dispositions или изменений gates.
Закреплён ingress nginx1.30.6 exact amd64; targeted remote scan0C/0H/1M.
Trivy0.76 candidate0C/0H; Compose5.6 уменьшает49H→4H. Новый source требует CI qualification и независимого review.
PostgreSQL1C/24H (gosu), build/CI и остаточные Compose findings остаются блокерами. D5.2 NOT_STARTED.

D5.1.7: первый run38755110763 выявил frontend rootfs timeout45мин с Trivy0.76 и остановлен как INCOMPLETE.
Разрешённый предел двух попыток: одна корректировка existing rootfs budget до60мин при неизменных gates, затем окончательная фиксация результата без третьего цикла.

### D5.1.8 — CI Environment Minimization (2026-10-16)

**BLOCKED / Production NO_GO; COMPLETE не установлен.**
[Scope, evidence и условия проверки](./evidence/d5-1-8-ci-minimization-20261016.md).
До workload удаляется только неиспользуемый hosted .NET SDK; полный host-rootfs
scan и прежние16 окружений/gates сохранены, timeout60мин не увеличен.
Единственный exact-binary gosu/CVE-2025-68121 qualifier проверяет фактический OCI,
SHA256/evidence/expiry2026-11-15; raw findings и24H PostgreSQL не подавляются.
52 целевых tests и actionlint PASS; итоговый CI/coverage/actual disposition PENDING.
Остаточные инструменты/build/CI findings остаются блокирующими. D5.2 NOT_STARTED.


### D5.1.9 — Security Remediation & Gate Closure (2026-10-16)

**BLOCKED / Production NO_GO; COMPLETE не установлен.** Исходный checkpoint
`372bb1d`, CI38873878408:16/16 COVERED,9/9 образов,27/27 tools.
Узкое восстановление проверки публичных Go FIX references: максимум две сетевые
попытки на уникальный exact reference только при временном сбое; source/span,
исторический FIX context, TLS и точное commit equality остаются обязательными.
На сохранённых122 raw findings новый classifier122/122 PASS; прежний CI120/122 FAIL
не переписывается. Регрессии на реальные/соседние credentials и fail-closed сохранены.

Подготовлено совместимое обновление global npm11.19.0→11.21.1 только в build/CI,
без изменения app dependencies. Immutable official bundle закреплён SHA256,
проверен до установки; candidate scan144packages/0findings со свежей БД.
Фактические стадии, installed inventory и полные16 окружений нового source
требуют единственного итогового CI; candidate scan не заменяет их квалификацию.
PostgreSQL24H(gosu), Gitleaks1C/35H, Compose4H, esbuild1C/24H, BuildKit107H и
mandatory runner rootfs остаются BLOCKED без новых dispositions или suppressions.
Exact gosu/CVE-2025-68121 approval не расширен, expiry2026-11-15T00:00:00Z сохранена.
Итоговые HEAD/CI/review и остаточные пакетные группы фиксируются в
`outputs/d5-1-9-20261016/report.md` mirror проекта. D5.2 NOT_STARTED.


D5.1.9: первый run38880466381 остановлен после точного отказа stage cache proof:
remote ADD создал дополнительный некешированный transfer vertex; все actual RUN/COPY
были cached, backend stagesnpm11.21.1/0C/0H, runtime smoke/provenance PASS.
Единственная корректировка переносит загрузку+checksum+offline install в обычный RUN;
strict cache gate не меняется. Разрешённый предел — одна исправляющая попытка,
без третьего CI цикла; итоговые coverage/review остаются PENDING.

### D5.1.10 — экспериментальная квалификация PostgreSQL/gosu (2026-10-17)

**Эксперимент PASS; Release BLOCKED / Production NO_GO; COMPLETE не установлен.**
От подтверждённого `1c7d242` отдельно квалифицирован exact PostgreSQL16.15/linux-amd64
с gosu1.19 на исправленном Go1.26.9. Только experimental manifest
`sha256:fd2e86b5b1a2d9381d6e6018feacda382e6b669dda0a519dbc4744aa46980f95`:
парные raw scans на одной свежей БД дают1C/24H→0C/0H, остаток2M/1UNKNOWN без исключений.
154/154 PostgreSQL tests,26 migrations+повторный no-op, SQL backup/restore мигрированной
fixture-схемы, startup/shutdown/restart и official↔candidate на disposable PGDATA PASS.
Независимый security review APPROVE только эксперименту. Production image/Compose/locks
сохранены; прежняя disposition не переносилась на новый SHA. Остальные build/CI/rootfs
блокеры D5.1.9 сохраняются. D5.2 NOT_STARTED.
[Точные identities, evidence, ограничения и одно решение владельца](./evidence/d5-1-10-postgres-gosu-20261017.md).


### D5.1.11 — узкая квалификация остаточных PostgreSQL findings (2026-10-17)

**INCOMPLETE; Release BLOCKED / Production NO_GO; COMPLETE не установлен.**
Подтверждены zlib/CVE-2026-85091 (Trivy Medium, CNA High), moby/user/CVE-2026-61801
(Medium) и x/sys/CVE-2026-39824 (UNKNOWN без severity, Windows-only; raw finding сохранён).
Moby/user0.4.1 отклонён: upstream parser tests FAIL, обходов нет. Собран только
zlib1.3.2-r1, gosu побайтово прежний; все прочие44packageversions/config сохранены.
Manifest `sha256:83b8b00eca9cb7e77dc6c6bbb3fd4bef197853afa0c2cd104991d7a9673abbe8`
не квалифицирован. Exact-image resume39016144800 подтвердил неизменность10apk scripts,
но второй отказ filesystem allowlist наvar/log/apk.log завершил эксперимент в лимите.
Третьей попытки нет. Новые scans/SBOM/runtime не выполнены;154/26 не переносились.
Review одобряет отчёт INCOMPLETE, итогового APPROVE image нет. Production не менялся;
dispositions/exceptions/gates не расширены. D5.2 NOT_STARTED.
[Квалификация, evidence, ограничения и решение владельцу](./evidence/d5-1-11-postgres-residual-20261017.md).


### D5.1.12 — подготовка интеграции собственного PostgreSQL image (2026-10-18)

**PREPARATION ONLY; Release BLOCKED / Production NO_GO; COMPLETE не установлен.**
Обновление D5.1.11: сохранённый exact manifest
`sha256:83b8b00eca9cb7e77dc6c6bbb3fd4bef197853afa0c2cd104991d7a9673abbe8`
получил экспериментальный PASS: один scan с DB около4ч, 0C/0H/1M/1UNKNOWN,
zlib CVE отсутствует; независимый PASS только эксперименту. Это последующее
свидетельство уточняет исторические INCOMPLETE выше, не меняя release status.
Подготовлены pins/25 retained evidence, минимальный Dockerfile, offline verifier и
сборочный протокол; образ не пересобирался. Provenance/SBOM UNSIGNED, весь OCI
UNPROVEN reproducible; новый результат рецепта не наследует квалификацию.
Статический Compose contract PASS; runtime production gate и прямой rollback на
official ещё UNQUALIFIED. Runbook различает возврат образа и recovery DB+HDD.
Независимый review нового пакета — PASS только preparation;8/8 новых tests PASS.
Medium/UNKNOWN не приняты; Gitleaks/Compose/esbuild/BuildKit/CI rootfs blockers
сохраняются. Production Compose/locks/deployed images не менялись, D5.2 NOT_STARTED.
[Пакет подготовки, проверки и решение владельцу](evidence/archive/d5-1-12/report.md).

### D5.1.13 — PostgreSQL Integration & Recovery Drill (2026-10-18)

**BLOCKED_ENVIRONMENT до первого runtime-теста; Release BLOCKED / Production NO_GO;
COMPLETE не установлен.** Исходный HEAD `9c550be`, ahead5/behind0; PR№1 draft
подтверждён read-only API. Четыре hashes preparation inputs совпали с D5.1.12 review.
Доступный host Darwin/arm64; отдельный gate-compliant Linux/amd64 runner с доказанной
изоляцией не установлен. Mac Docker/mini-PC/реальные данные не использованы,
production Compose не затронут; containers/volumes/network не создавались.
Exact OCI↔official, startup gate и DB+HDD recovery **NOT_RUN**, RPO/RTO
**NOT_MEASURED**. Старые tests/scans не повторялись; push/CI/publish/deploy отсутствуют.
Medium/UNKNOWN не приняты, OCI reproducibility UNPROVEN, прежние security/tooling
блокеры сохранены. Нужен одноразовый изолированный Linux/amd64 runner; до этого
drill не запускать. [Evidence, матрица и решение владельцу](evidence/archive/d5-1-13/report.md).

D5.1.13, продолжение18.10: владелец выбрал GitHub-hosted Linux/amd64 вместо
отдельной машины. **PREPARATION_READY / RUNTIME_BLOCKED**, Production NO_GO;
COMPLETE не установлен. Подготовлен manual-only preflight (1job/25мин,
contents/actions read, fail-closed без контейнеров, always evidence). Exact OCI
проверяется без rebuild; official и actual runner/tools security gates не сняты.
Полный recovery harness пока не реализован; исходная матрица и контракт его
исполнения сохранены, все сценарии NOT_RUN, RPO/RTO NOT_MEASURED.
До отдельного согласия нет push/dispatch/GitHub writes. Публикация текущей ветки
затронет накопленные6commits и ожидаемо запустит2CI+1residual experiment;
новый workflow требует отдельной reviewed регистрации на protected main.
PR№1 draft. [Подготовка, ограничения, расходы и план согласования](evidence/archive/d5-1-13/actions-preparation/report.md).

D5.1.13, локальная реализация18.10: push HEAD95d3deb владельцем не разрешён.
Подготовлен исполнимый hosted-only synthetic DB+HDD harness:18сценариев,
single writer, real startup gate, direct/cold/logical recovery, integrity/RPO/RTO
и cleanup с проверкой фактического отсутствия owned resources. Exact remote OCI
подтверждён полным pinned ZIP SHA и прежним tar/manifest/config/14layers verifier
после bounded Range resume, без rebuild. Локальные pure/mock tests и независимый
review квалифицируют только подготовку; **runtime UNQUALIFIED/NOT_RUN**, реальные
RPO/RTO NOT_MEASURED. Manual workflow:1job,run_drill=false по умолчанию,
runtime вариант≤55мин, обязательные image+actual runner/tool gates до контейнеров.
Регистрация на main всё ещё BLOCKED настоящим required gate; bypass не добавлен.
Medium/UNKNOWN не приняты, UNSIGNED/UNPROVEN и **Production NO_GO** сохранены;
COMPLETE не установлен, PR№1 draft. [Код, evidence, ограничения и минимальный план](evidence/archive/d5-1-13/harness-preparation/report.md).

### D5.1 — устранение дублирующего CI на рабочих ветках (2026-10-18)

Локально `ci.yml` ограничен push-триггером в `main`; полный `pull_request` и
`workflow_call` сохранены. PR на открытие/обновление, включая синхронизацию с
`main`, получает прежний полный CI; push в `main` также получает полный CI.
Сохранены обязательный `gate`, все18 expanded jobs, permissions, security checks,
артефакты и `concurrency` с `cancel-in-progress: false`; release и recovery workflows
не менялись. Рабочие push без PR больше не запускают CI, а push рабочей ветки с PR
не дублирует PR-run. При ручной отмене run статус gate не считается PASS; защита
`main` продолжает требовать успешный `gate` для актуального SHA. При быстром потоке
событий GitHub concurrency может заменить ожидающий, но не текущий run; проверка
последнего PR SHA остаётся обязательной.
Статическая проверка сценариев и YAML-инвариантов PASS; independent review APPROVE.
CI **NOT_RUN**, push **NOT_AUTHORIZED**. PR№1 draft, Production **NO_GO**.

### D5.1 — локальная проверка runner и skopeo apt closure (2026-10-19)

**IMPLEMENTED_LOCALLY / HOSTED_CONFIRMATION_PENDING; RELEASE BLOCKED; Production NO_GO.**
Сохранена provider-managed граница для ephemeral GitHub-hosted Ubuntu 24.04 host rootfs:
полный scan/inventory и все findings удерживаются в evidence; установленное workflow ПО и
pinned job containers остаются под строгим scan gate. Добавлена строгая closure-проверка
apt-installed `skopeo`: baseline/final dpkg inventories, рекурсивные Depends/Pre-Depends,
ELF shared-library owners, точные package versions и SHA-256 `.deb`/установленных файлов,
проверенный origin против enabled apt source, точные `Signed-By` keyring hashes,
хеши apt source/config/index/trust store,
успешный `apt-get update --error-on=any` с привязанным log hash, bind к source/run/attempt/
runner identity и строгая оценка closure findings по полному rootfs report. Используется
APT-secure, предоставленный идентифицированным GitHub Ubuntu image; отдельный verifier
подписей не реализован. Insecure/trusted overrides, неподтверждённый origin, неполная/
неизвестная зависимость, отчёт или hash блокируют до GHCR login/write. Локальные targeted
tests и независимый review подтверждают только модель; hosted release run не выполнялся,
поэтому runtime evidence схемы отсутствует. Открыты BuildKit 107H, PostgreSQL/gosu 1C/24H, ingress
`libexpat` High, esbuild 1C/24H без byte-verified npm binary и runtime/recovery квалификация
D5.1.13. Security gates и CVE exception policy не ослаблялись. PR№1 draft;
push/CI/release/deployment не запускались; D5.2 NOT_STARTED.

### D5.1 — runner evidence binding и PR qualification `skopeo` (2026-10-19)

Локально исправлена проверка контекста minimization/environment evidence: сравниваются
все обязательные GitHub identity поля (`run_id`, `run_attempt`, `sha`, `job`,
`runner_environment`); отсутствующее/пустое или несовпадающее поле блокирует, дополнительные
поля разрешены. Добавлены регрессионные тесты для частичного, изменённого и расширенного
контекста.

В PR CI подготовлен отдельный `skopeo-qualification` job с `contents: read`, без секретов,
`packages: write` и GHCR login. Он получает apt-installed executable, полный пакетный и ELF
dependency closure, привязывает их к apt update evidence, Ubuntu runner image/source/run и
полному rootfs scan; итоговый closure gate остаётся строгим, а артефакты загружаются при
ошибке; отдельный итоговый artifact сообщает PASS лишь при успешном job status и scan. Job включён в обязательные `gate` needs. Он не заменяет release-time closure,
production qualification, policy coverage или image scans и добавляет один hosted job с
полным rootfs scan на каждый CI run. Локально прошли runner minimization (12), environment
evidence (27), skopeo closure (27), scan policy (8), Python/shell/YAML syntax и `git diff --check`;
два независимых security review дали APPROVE без блокирующих замечаний. GitHub Actions не запускался.
Остальные image blockers
не менялись, PR№1 draft, Production **NO_GO**, D5.1 не завершён.

### D5.1 — skopeo dependency closure and hosted Platform boundary (2026-10-19)

Run `39236137424` exposed a `skopeo-qualification` failure: `Unresolved installed dependency of golang-github-containers-common`; the job skipped the scan and uploaded artifact `12179251219`. The resolver matched only package names and did not read dpkg `Provides`, so installed virtual-package providers could not enter the assessed closure. Ubuntu Noble package metadata identifies `container-network-stack` as a virtual dependency of `golang-github-containers-common`, provided by `containernetworking-plugins`; the saved job log does not print the exact relation, and the artifact payload was not readable through the available GitHub connector. Therefore this is the evidence-supported root-cause explanation, but the exact edge was not directly extracted from run evidence.

Locally, the resolver now includes installed `Provides`, checks versioned virtual provisions, and applies Debian native/explicit/`any` architecture and `Multi-Arch` rules. `Architecture: all` is treated as the native architecture, not as a wildcard. Native architecture is recorded and bound into `homecloud-skopeo-apt-closure-v2`; v1 evidence and baseline inputs are explicitly rejected. Unsupported syntax, unknown dependencies, missing providers, and unsatisfied versions remain blocking. The CI failure now includes package, dependency field, and unresolved relation for diagnosis. No image, severity gate, CVE disposition, or publication permission changed. Targeted closure tests: 35 passed; environment evidence 27, release 21, policy coverage 12 passed; Python syntax and `git diff --check` passed.

`policy-coverage` is not shown to have a coverage defect: the run downloaded and verified 30 artifacts; `errors: []` represents evidence-validation errors, not successful environment qualification. Fifteen of sixteen environments were reported BLOCKED, which keeps overall qualification and required `gate` blocked. The report JSON was not independently parsed from the artifact in this environment; no coverage logic was changed.

The agreed runner boundary currently applies `PLATFORM_ASSURANCE` to the full provider-owned rootfs while retaining its raw findings and requiring runner identity/completeness checks. Strict qualification still scans global npm and executed tools, so findings there block even when the identical host rootfs findings are classified as Platform. Proposed, not implemented: retain host scan and evidence checks; classify packages by verifiable ownership/provenance. Only provider-preinstalled packages bound to the runner image identity and explicit inventory could use the Platform boundary. Workflow-installed/HomeCloud-managed tools remain under strict gates; unknown ownership blocks. This requires policy-owner review before implementation. PR№1 remains draft, Production **NO_GO**, D5.1 is not complete; no push or CI rerun was performed.

### D5.1 — локальное разделение PR и release qualification (2026-10-19)

Локально отдельный PR `skopeo-qualification` удалён из workflow и `gate`. Строгая closure-квалификация `skopeo` в release job `images` сохранена в том же job до Docker/Skopeo registry login и GHCR writes. Сканирование других jobs, production OCI digest binding, scan policy и release validator не изменялись. Следует учитывать: прежний standalone job был на другом ephemeral runner и не удостоверял apt-installed `skopeo` в `image-build`/`support-images`; эти jobs не имеют registry-write permission, а их OCI outputs уже проверяются digest/manifest/config/scan/source/provenance bindings. Per-job closure для этих экземпляров не заявляется.

Прямые base-image diagnostic scans `node`, `nginx`, `postgres`, `node-ci` условно оставлены обязательными для push в `main` и reusable release CI, но пропускаются на PR. Release caller явно передаёт обязательный `qualification_profile: release`; profile не зависит от `github.event_name`, который в reusable workflow принадлежит вызывающему workflow. `policy-coverage` выпускает qualification v2 с профилем (`pull-request`, `main`, `release`): PR требует полные runtime/build evidence и 12 не-base execution environments; main/release — прежние 16 environments плюс все четыре raw base reports. `release.py` принимает только profile `release` и продолжает требовать точный прежний набор raw reports/evidence. Новый fail-closed gate разрешает только skip `base-image-scan` в PR и отвергает неизвестный профиль, любое другое отсутствие/skip, failure или изменение required job set.

Ожидаемое PR-состояние jobs: 14 jobs выполняются, `base-image-scan` пропускается целиком до раскрытия matrix (обычно один skipped job result). Условие `jobs.<job_id>.if` в GitHub Actions оценивается до применения matrix; hosted отображение не подтверждено этим локальным изменением. Удалены четыре фактических base scan executions и один отдельный Skopeo job — на пять меньше выполняемых jobs на PR (без оценки тарифицируемых минут). Release сохраняет все base scans и strict pre-publication Skopeo closure. Целевые локальные проверки и independent review завершены без блокеров; GitHub CI не запускался, push отсутствует. PR№1 draft, Production **NO_GO**, D5.1 не завершён.

### UX v2 — первый локальный рабочий вариант (2026-10-24)

**ОЖИДАЕТ ОЦЕНКИ ВЛАДЕЛЬЦА; COMPLETE не установлен; production NO_GO.**
База `b297e739`; локальный commit обработки дерева `1add654`, основной интерфейс
остаётся в рабочем дереве: автоматическая проверка разрешений для следующего commit
не выполнилась из-за лимита сервиса. Нет push/merge/release/deployment.

Убрана боковая навигация; добавлены немедленная загрузка файлов/деревьев через
существующий UploadQueue/API, единое меню добавления, сворачиваемый прогресс,
поиск в текущей папке, выделение/двойной клик/контекстные и массовые действия,
модальная корзина с подтверждениями и восстановлением. Общие ActionMenu и чтение
деревьев используются также публичной загрузкой; write capability сохранена.

Frontend 313/313, lint и build PASS. Локальный IAB: login, создание папки,
автозагрузка выбранного файла, навигация, просмотр, контекстное меню, прогресс,
корзина/отмена permanent delete/restore PASS; 375px и landscape проверены.
Реальные Safari/Chromium folder picker и OS drop не квалифицированы; деревья/drop,
массовые и необратимые операции подтверждены автотестами, live public E2E не запускался.
Запущен существующий Mac тестовый стек без rebuild/config changes, домашний сервер
не менялся. [Инструкция, ограничения и границы проверок](ux/ux-v2-local-preview.md).
Остановиться для личного тестирования и корректировок владельцем.

### UX v2 — массовое скачивание ZIP, локальный вариант (2026-10-24)

Реализованы приватная подготовка одноразового права на ZIP, потоковый ZIP через общий с публичной папкой `archiver` и кнопка «Скачать ZIP» для множественного выделения. Миграция, адресные тесты и независимый security review включены. [Контракт, ограничения и сценарии личной проверки](ux/ux-v2-mass-zip.md). **ОЖИДАЕТ ЛИЧНОЙ ПРОВЕРКИ ВЛАДЕЛЬЦА; UX v2 COMPLETE не установлен; Production NO_GO; Multi-Storage DEFERRED.** Нет push, merge, release или обновления домашнего сервера.

### UX v2 + ZIP — локальная интеграция (2026-10-24)

Владелец лично одобрил UX v2 и ZIP. Итоговая локальная ветка
`интеграция-ux-v2-zip` сохраняет линейную историю от `main` через nginx P1,
UX v2 Preview 2, ZIP API и исправление двойного клика. Оба nginx-шаблона
дополнены потоковым маршрутом приватного ZIP. Backend Linux 1025 PASS,
frontend 321 PASS; адресные PostgreSQL/nginx проверки, lint/build и выборочный
независимый review завершены без открытых блокеров. **ЛОКАЛЬНАЯ ИНТЕГРАЦИЯ
ПРОВЕРЕНА; обновление домашнего сервера ожидает отдельного разрешения;
Production NO_GO; Multi-Storage DEFERRED.** [План совместимости, обновления и
отката](ux/ux-v2-zip-integration.md).


### CI Reset v1 — локальная реализация (2026-10-25)

**LOCAL_IMPLEMENTATION / GITHUB_UNVERIFIED; Production NO_GO; Multi-Storage DEFERRED.**
В отдельной ветке `ci-reset-v1` от `ac1aca1` подготовлены независимые обязательные
`pr-fast-backend` и PostgreSQL integration jobs. Backend suites разделены без
пересечения: 56 unit и 17 PostgreSQL + 14 bench; 26 frontend test-файлов
проверяются по фактическому отчёту. Recovery contract tests используют
подставной Docker. Security reports отдельно показывают runtime и дополнительную
dev-часть npm audit; полный audit и прежние HIGH/CRITICAL gates сохраняются.
Новый fast backend runner получает собственное строгое environment evidence;
PR/main/release требуют 13/17/17 execution environments соответственно.
Независимый review маршрутизации и security gate не нашёл блокирующих замечаний.
Hosted execution, фактический PR №2 и время fast job не подтверждены; push,
merge, release, deployment и обновление домашнего сервера не выполнялись.

### Updates v1 — этап 1: версии и обнаружение (2026-10-26)

**IMPLEMENTED_LOCALLY / FULL_GATE_OPEN; Production NO_GO; Multi-Storage DEFERRED.**
Перед началом GitHub подтвердил merge PR №3 в `8ae50d5`; актуальный удалённый
`main` взят за основу отдельной ветки. Локальная реализация `a887afd` добавила
read-only backend проверку опубликованного beta prerelease канала `test`,
`release-lock.json`, точной пары GHCR digests, release workflow/tag и совпадения
миграций. В аккаунте настроенного администратора добавлен раздел «Обновления».
Отсутствие установленного deployment metadata и недоступность проверки не
превращаются в ложное сообщение о доступном обновлении. Публикация, установка,
Docker, backup/restore и миграции не выполнялись; CI/release workflow не менялись.
[Контракт и конфигурация](updates/updates-stage-1.md). На дату проверки опубликованного
beta release `test` нет.

Адресные backend 5/5 и frontend 13/13 PASS; оба lint и build PASS (backend lint:
19 прежних warning). Независимый read-only review обнаружил пять замечаний:
Unicode checksum, актуальность GHCR digests, связь run/tag, источник изменений
и metadata существующего тестового сервера. Код и контракт исправлены,
локальная работа review проверена по diff и адресным тестам. Полный backend
suite на macOS: 4 failed Linux-only suites, 68 passed, 17 skipped; запуск
прерван после итогового отчёта из-за open handle. Полный frontend: 322 passed,
1 failed в существующем `PublicUploadPanel.test.tsx`; тот же fail воспроизведён
на исходном checkout без изменений Updates. Hosted gate и работа на домашнем
сервере не проверялись. `COMPLETE` до их подтверждения не установлен.

### Updates v1 — подготовка ручного test deploy, без установки (2026-10-26)

**DEPLOY BLOCKED; Production NO_GO; Multi-Storage DEFERRED.** На тестовом
сервере `SOURCE_REVISION=48fb9c0`, а обе работающие app-image labels указывают
`ac1aca1`. Единственное несовпадение `SOURCE_MANIFEST.sha256` —
`deploy/ingress/default.conf.template`: manifest от 13 октября ожидает
`cfc23d1b295811456269b346ce2400e19989a3a532482dc6b7cfe68d92648420`,
серверный файл от 25 октября имеет
`880eba62e7e8e3f7f3cff1e25e5433e967ed3e7102712a407a9bb44044fdb192` и побайтово
совпадает с текущим Git; различие — одна строка потокового ZIP-маршрута из
`f8965c1`. Причина расхождения установлена, но серверный source manifest
остаётся недействительным; файл и manifest не изменялись.

Штатный `project-test.sh` требует root для read-only disk/config/mount/Docker
preflight и использует ровно три Compose файла; `start` после preflight
пересоздаёт только четыре сервиса с `--no-build --pull never`, а backend startup
выполняет миграции. `sudo -n` для SSH-пользователя недоступен; обход защиты и
изменение sudoers не выполнялись. Локальный test-only commit `939c496`
передаёт `UPDATE_ADMIN_USER_ID` и путь к операторским метаданным через
существующий `/storage`, сохраняя пустой ID по умолчанию; Mac/production
конфигурации, mounts и сервисы не менялись. Трёхфайловый Compose config с
синтетическими значениями PASS: прежняя конфигурация после удаления двух новых
ключей структурно совпадает по JSON, ID проходит в backend, mounts неизменны.
Адресные backend 5/5 PASS, независимый read-only review без блокеров.

Сервер, контейнеры, БД, storage, CI/release и резервные копии не менялись;
push/merge/deploy не выполнялись. Проверка source export и доступ к штатному
root preflight остаются обязательными до backup и установки. Исходный целевой
SHA `0056d6c` не подменён новым локальным commit конфигурации: дальнейший
deployment должен явно зафиксировать, какой SHA образов и какой SHA Compose
используются. `COMPLETE` не установлен.

### Updates v1 — блокировка резервного копирования и цель test deploy (2026-10-27)

**DEPLOY BLOCKED; Production NO_GO.** Единственная цель следующей отдельной
попытки test deploy — merge-коммит `main`
`af6f25ed7506c3a6d2f80ae653e36e433ee7b60b` (PR №4). `0056d6c` был
целевой версией предыдущей подготовки и не является актуальным deployment HEAD;
оставшиеся на сервере staging-скрипты для него запускать нельзя.

Ручной backup остановился до публикации комплекта на проверке SQL-дампа.
Предыдущие контейнеры восстановлены и healthy; установка и E2E QA не выполнялись.
В коде обнаружен и на длинном тестовом дампе воспроизведён механизм ложного
отказа: `gunzip | grep -q` с `pipefail` прерывает распаковку через SIGPIPE
после раннего DDL. Исправление в отдельной рабочей ветке не разрешает deploy
без нового успешного backup и проверки восстановления.

Исходный серверный `SOURCE_MANIFEST.sha256` совпадал с Git `48fb9c0` по всем
1012 строкам. После неудачного backup в manifest изменён только hash
`deploy/ingress/default.conf.template`: новый hash соответствует реальному
ZIP-маршруту из `f8965c1` и текущему `main`, но `SOURCE_REVISION` остался
`48fb9c0`. Кто и каким процессом изменил manifest, не установлено. Текущий
manifest не доказывает происхождение всего серверного source export; подгонять
hash или объявлять эту правку доверенной нельзя.

### Test deployment and Browser Acceptance (2026-10-30)

**TEST_ACCEPTED в проверенном объёме; Production NO_GO; Multi-Storage DEFERRED.**
Это новый датированный checkpoint. Предыдущие записи выше описывают состояние на
свои даты и не пересматриваются задним числом.

Удалённый `main` на дату checkpoint —
`52ddb5dac277a11ec783b4ca9bdeb89e992c4487`. На домашнем тестовом сервере
фактически работают backend
`0387feda2496adc3c0e97d2653c7de6bc055a9d7` и frontend
`52ddb5dac277a11ec783b4ca9bdeb89e992c4487`. Их image IDs и revision
labels сверены с работающими контейнерами и установленными metadata; общий
`gitSha` в metadata относится к backend, отдельное поле frontend отражает
его новый SHA. Backend, frontend, PostgreSQL и ingress — 4/4 healthy; 30
применённых миграций подтверждены. Предварительный backup PostgreSQL + storage
и изолированное восстановление SQL и storage — PASS. Это test
deployment, не опубликованный release и не production qualification.

Browser Acceptance QA в Safari принята для авторизации/сессии, QA-файлов,
публичного скачивания с паролем и без, публичной загрузки файлов и деревьев,
пустых папок, предпросмотра, мультивыделения и ZIP с проверкой содержимого.
Исправление уведомления о скачивании проверено в списке, плитке и при ширине
375 px. Это PASS UX v2/ZIP/Public Sharing только в проверенном тестовом объёме;
исторические ограничения большого Safari upload и production остаются.
Свои QA-объекты перемещены штатно в корзину без безвозвратного удаления;
интерфейс показывал 0 активных ссылок для проверенных QA-объектов. Локальные
отчёты, скриншоты, SHA-256 и deployment evidence сохранены.

Updates v1 на тестовом сервере показывает установленную версию и выполняет
read-only проверку. Публикация совместимого beta-кандидата канала `test` не
подтверждена; доступное обновление не заявляется. Установка в Updates v1 не
реализована. D5.1 release qualification и D5.2 safe CD не объявляются
завершёнными. [Санитизированный указатель evidence](./evidence/test-checkpoint-20261030.md),
[контракт Updates v1](updates/updates-stage-1.md), [production blockers](runbooks/final-production-acceptance.md).
