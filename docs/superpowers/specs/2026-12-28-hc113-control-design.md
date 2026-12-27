# HomeCloud 1.1.3 — Контроль и удобство

Статус: проектирование согласовано владельцем 28.12.2026 (исключены коллекции и палитра Cmd+K; дополнительно согласована работа над оставшимся roadmap). Концепты ПК/телефона показаны до реализации. База TEST e425cd3, стабильный MAIN 8a268c0, функционально одинаковы. Это не разрешение на PROD deployment.

## Цели и подходы

- Центр передач: не новый механизм загрузки. Расширить существующий UploadQueueProvider/UploadManager и центральный владелец модалок FileBrowserLayout. Альтернатива второго глобального менеджера отклонена: риск нарушения resume, owner isolation и fairness. Один компактный вход, на mobile переиспользовать док. Состояния «В работе / Требуют действия / Завершены», передача с подтверждёнными байтами, ETA только передачи, сохранение без ложного процента. Скачивания переданы браузеру, не измеряются. Native ZIP и public guest workflow остаются отдельными. Внешние библиотеки: отображать только доказуемое состояние, не обещать продолжение при уходе с маршрута; не смешивать capabilities.
- Мои ссылки: вместо дублирования по каждому объекту — общий owner-only список, отдельно от диалога создания. Использовать текущую семантику счётчика допуска, не аналитика завершённых скачиваний. Статус active/expired/limit/revoked/unavailable, поиск, bounded paging, безопасное копирование/QR лишь существующих recoverable active URL, revoke с явным предупреждением. External tokens hash-only; ссылку нельзя восстановить, счётчик неизвестен; NFS capability не расширяется. Изоляция владельцев, отсутствие токенов в историях/логах; no-store. Не читать или показывать ссылки других пользователей.
- Диагностика: расширить существующий admin-only StorageDiagnosticsSection, не новая система наблюдения. Bounded 7d history, 1h/24h/7d, реальный sampled coverage, disjoint bytes/duration, gaps=null, не превращать нет данных в ноль. CPU process delta относительно одного ядра, RAM process RSS, не VM/host; сохранять без вмешательства в ядро записи и без Docker socket, host mounts или NAS polling. Серийные bounded записи, retention 10 080 мин, shutdown/restart/reset обработаны. При недостатке coverage честная подпись.
- Дизайн: DESIGN.md, общий Liquid Glass, 44px цели, адаптивность 320/390/620/1360, keyboard/focus/reduced motion, не добавлять конкурирующие ряд/модалку, без дублирования и без ложных данных.

## Не входит в этот пакет
Коллекции, палитра команд, новое NFS версионирование, расширение гостевых/административных прав, изменения PROD. Большой append >1 GiB не подменять UI, отдельный native create/resume qualification. Следующие работы roadmap разграничиваются отдельно: private sharing, managed persistent multi-storage, independent offsite, monitoring and security maintenance.

## Qualification
Новые тесты с RED/GREEN; реальные Linux PostgreSQL для isolation/revoke/sampling; frontend unit/lint/build; browser desktop/mobile and narrow Mac, fault cases, owner transition, privacy, exact signed TEST, preservation check. Не трогать PROD до отдельной явной команды.
