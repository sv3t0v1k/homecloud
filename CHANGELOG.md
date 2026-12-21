# Изменения HomeCloud

## 1.0.6

Исправлен запуск без внешних дисков, обновлены зависимости приложения и служебные образы. Режим SSD сохраняется. [Заметки к выпуску и порядок обновления](docs/releases/1.0.6.md). Публикацию подтверждает [страница стабильных выпусков](https://github.com/sv3t0v1k/homecloud/releases/latest), а не наличие тега.

## 1.0.5 — не опубликован

[Проверки перед публикацией](https://github.com/sv3t0v1k/homecloud/actions/runs/49930253519) остановили выпуск. Тег сохранён без изменений.

## 1.0.4 — не опубликован

Обновлены вспомогательные образы и исправлен запуск без внешних дисков. Внешние библиотеки доступны только в подписанном TEST с SSD ON. [Заметки к выпуску](docs/releases/1.0.4.md).

## 1.0.3 — не опубликован

[История кандидата](docs/releases/1.0.3.md). Существующий тег не перенесён.

## Стабильные выпуски

- [1.0.2](https://github.com/sv3t0v1k/homecloud/releases/tag/v1.0.2)
- [1.0.1](https://github.com/sv3t0v1k/homecloud/releases/tag/v1.0.1)
- [1.0.0](https://github.com/sv3t0v1k/homecloud/releases/tag/v1.0.0)

## v0.9.0-local.1 — 6 октября 2026

Первая нумерованная предпроизводственная локальная версия. Предыдущие теги — тематические checkpoints. Это не production-ready release; GitHub помечает версию prerelease.

- Универсальное хранение произвольных файлов; тип влияет на превью, квота и инфраструктура — на размер.
- Durable chunk metadata, потоковая финализация и native browser download; очередь batch/file DnD, Pause/Resume/Cancel и reload с повторным выбором.
- Полные 50 ГиБ через IAB/localhost: три SHA-256, восстановление той же сессии, отмена и очистка — PASS 2026-10-06.
- Аутентификация и refresh lifecycle, sharing/password/expiry/download budgets, streamed public folder ZIP, access/security hardening и функциональный frontend baseline.
- JSON logs/private metrics/readiness, encrypted backup/DR, TLS lifecycle, scheduler/alerts и immutable-pair rollback квалифицированы локально в документированных границах.
- Docker consolidation: один `homecloud-preview`, постоянные external data volumes и внешний config/TLS; исторические данные/volumes сохраняются.
- Исправлен fail-closed restore schema gate для известных поколений из 7/8/9 таблиц; неизвестные/неполные схемы отклоняются до смены storage.
- Актуализированы README, roadmap/state, auth/session, operations, recovery и qualification index; исторические неудачи сохранены с явными границами.

Ограничения: production NOT_READY / NO_GO (реальные host/DNS/CA/registry/offsite/custody/alerts/RPO/RTO/operator gates); Safari полный 50 ГиБ UNQUALIFIED; folder DnD/empty-file/automatic File access recovery не реализованы; discovery без pagination; quota provisioning оператором; local TLS требует явного доверия и recreate на Mac.

[Контракт версии](docs/runbooks/local-release-baseline.md), [50 ГиБ evidence](docs/evidence/archive/browser-50gib-qualification-20261006/report.md), [финальный gate](docs/evidence/archive/local-release-20261006/report.md).
