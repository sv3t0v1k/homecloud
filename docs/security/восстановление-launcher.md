# Операторское восстановление постоянного launcher

## Назначение

repair-launcher восстанавливает launcher из активного
подписанного deployment вне штатного systemd updater.

ProtectSystem=full и ReadWritePaths не изменяются.

## Условия допуска

- Root на Linux.
- Обе блокировки операций.
- Отсутствие незавершённых обновлений и восстановления.
- Проверенная подпись и source hashes.
- Совпадение установленного receipt и deployment.
- Проверенная идентичность действующих сервисов.
- Ожидаемый SHA256 установленного manifest.

## Запуск

Если доверенный установленный launcher поддерживает
repair-launcher:

    sudo /usr/bin/env -i HOME=/root PATH=/usr/sbin:/usr/bin:/sbin:/bin /usr/bin/python3 -I -B -S /usr/local/sbin/homecloud-user-update repair-launcher EXPECTED_MANIFEST_SHA256

При историческом или отсутствующем launcher необходимо
получить утверждённую подписанную поставку, содержащую
repair-launcher, через доверенный bootstrap.

До исполнения worker:

- Проверить комплект штатным bootstrap verify-local.
- Проверить соответствие канала TEST или RELEASE.
- Сверить доверенный ключ с установленным trust anchor.
- Сверить ожидаемые commit и manifest поставки.
- Использовать защищённый root-owned каталог.

После проверки:

    sudo /usr/bin/env -i HOME=/root PATH=/usr/sbin:/usr/bin:/sbin:/bin /usr/bin/python3 -I -B -S /absolute/path/to/verified-bundle/deploy/user/update-worker.py repair-launcher EXPECTED_MANIFEST_SHA256

Нельзя использовать неподписанный checkout, unsigned --ref,
непроверенный bootstrap или подменённый ключ.

Восстановление не разрешает произвольный downgrade.
Исторический S1 получает точные подписанные байты S1 worker.
Современный deployment получает собственный подписанный worker.

При незавершённой операции сначала выполняется штатное
согласование состояния. Удалять журналы для обхода запрещено.

## Атомарность

Замена выполняется под обеими блокировками, с fsync,
режимом 0700 и владельцем root.

Повторный запуск идемпотентен.
Небезопасный файл, symlink, чужая подпись и несовпадающий
manifest приводят к отказу.

## Квалификация

- Профильные тесты: 22/22 PASS.
- Нативная матрица systemd: 9/9 PASS.
- Полная регрессия updater и compatibility: 236/236 PASS.
- Ошибок и пропусков: 0.

Исторический S1 SHA256:
8614cceb30d38fb197a9f2e7bec24154755c7f6be5aabebf44951b17b52dd0f9

Нативная матрица использует настоящий systemd, реальные
ограничения read-only и тестовые Ed25519-подписи.

Смена поколений, Docker admission и передача маркера
протокола моделируются fixtures.

Реальные подписанные переходы, операторский маршрут
на подписанной поставке, resume, rollback и повторное
обновление остаются эксплуатационными проверками.

Независимая приёмка: PENDING.
