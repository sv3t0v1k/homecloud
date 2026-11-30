# SEC-03 — безопасный переход PostgreSQL

Статус: проект архитектуры.
RELEASE: NO_GO.

## 1. Исходная точка

TEST: 710fdfc74cd35b4e9119e83a727b9485aefff3a3.
PR #102 интегрирован.

PostgreSQL SEC-02:
ghcr.io/sv3t0v1k/homecloud-sec02c-postgres@sha256:3659c10de5af987e0b07ef65759c4d78cdaaf8c8b9118fd119617d792fa8929e

На VM100 подтверждены:
- чистая установка Linux AMD64;
- PostgreSQL 16.16 и 35 миграций;
- startup gates и readiness;
- перезагрузка;
- загрузка и скачивание контрольного файла;
- операторский DB+Storage backup;
- isolated SQL+Storage restore;
- запуск восстановленных DB+Backend;
- сохранность контрольного файла;
- регрессионные проверки защиты updater.

Штатный RELEASE recovery, внешний offsite,
версионный rollback и переход существующей
установки остаются неквалифицированными.

## 2. Архитектурные замечания

### SEC03-F01

RELEASE updater использует:
 /var/lib/homecloud-update/status/install.lock

Backup и Restore используют:
 /etc/homecloud/maintenance/release-operation.lock

Необходим общий контракт взаимного исключения
для всех операций изменения deployment и данных.

Отдельные lock-файлы не доказывают
взаимного исключения между контурами.

### SEC03-F02

Legacy RELEASE recovery ожидает checkout:
 /opt/homecloud

Пользовательский установщик на VM100 использует:
 /opt/homecloud/repo

Legacy TEST определяется через project name
или фиксированный checkout старого TEST.

Необходима проверенная identity установки,
канала, canonical root и runtime configuration.

Запрещено ослаблять существующие проверки
ради поддержки новых путей.

## 3. Общий контракт операции

1. Проверить identity установленного deployment.
2. Проверить допустимость целевого deployment.
3. Проверить подписи, digest, platform и security.
4. Захватить общий operation lock.
5. Проверить отсутствие незавершенных операций.
6. Записать durable transaction journal.
7. Создать maintenance inhibitor.
8. Остановить ingress и всех writers.
9. Захватить storage root fence.
10. Создать согласованный DB+Storage checkpoint.
11. Проверить возможность isolated restore.
12. Штатно остановить PostgreSQL.
13. Создать защищенную cold copy.
14. Активировать квалифицированный deployment.
15. Проверить PostgreSQL через startup gate.
16. Проверить schema, migrations и данные.
17. Выполнить закрытый application smoke.
18. Подтвердить отдельную точку допуска записи.
19. Зафиксировать завершение операции.
20. Возобновить штатное обслуживание.

Порядок освобождения storage fence и запуска
backend должен учитывать native root lock.

Каждый переход журнала должен быть durable.
Незавершенная операция запрещает новую операцию.
Recovery не должен угадывать состояние данных.

## 4. Recovery target

Исторический PostgreSQL 16.15 не считается
security-approved rollback target.

Старые неподписанные OCI artifacts не допускаются
к эксплуатации на основании исторических отчетов.

Recovery image требует:
- точного immutable digest;
- подписанной build provenance;
- проверенной registry identity;
- свежего HIGH/CRITICAL security gate;
- Linux AMD64 qualification;
- совместимости PGDATA, extensions и collation;
- успешного восстановления и startup gate;
- проверки сохранности новых записей.

Повторный запуск того же PostgreSQL 16.16
не является доказательством версионного rollback.

Синтетическая квалификация безопасной пары
образов не заменяет проверку перехода с 16.15.

## 5. Политика восстановления

До допуска новых записей:
 допустим возврат к согласованному checkpoint
 только с разрешенным recovery deployment.

После допуска новых записей:
 запрещен автоматический возврат к старому backup.

Необходимо сохранить актуальные DB и Storage,
проверить возможность восстановления без потерь.

При неизвестном состоянии считать, что новые
записи были приняты.

Если сохранность не доказана:
 MANUAL_RECOVERY_REQUIRED.
 Ingress остается закрытым.

## 6. Границы SEC-03

Не изменять production VM.
Не устанавливать уязвимый PostgreSQL.
Не отключать startup gates.
Не изменять подписанные deployment bytes вручную.
Не удалять installed-lock.json.
Не ослаблять security policy.
Не создавать дополнительные Git worktree.
Не публиковать RELEASE.

Любые новые host-side executables должны входить
в проверяемый и подписываемый source contract.

Перепривязка RELEASE updater рассматривается
отдельным этапом после квалификации transition.

## 7. Критерии приемки

- отсутствие параллельных операций;
- fail-closed admission;
- проверенная identity deployment;
- проверенный recovery target;
- отсутствие потерь данных;
- fault injection по фазам транзакции;
- безопасное поведение после перезагрузки;
- неизменность исходных backup;
- независимый review;
- обязательные CI gates;
- отдельная квалификация VM100.

До выполнения критериев RELEASE остается NO_GO.

## 8. Контракт координации RELEASE-операций

Общий lock:
 /etc/homecloud/maintenance/release-operation.lock

Существующий lock updater:
 /var/lib/homecloud-update/status/install.lock

### Порядок захвата

RELEASE install, bootstrap и archive:

1. Общий release-operation.lock.
2. Существующий install.lock.
3. Проверка durable receipts и inhibitor.
4. Выполнение разрешенной операции.
5. Освобождение install.lock.
6. Освобождение release-operation.lock.

Запрещен обратный порядок захвата.

Существующие Backup/Restore сохраняют общий lock.
PostgreSQL transition использует тот же lock.

При занятости lock немедленный отказ.
Не ждать и не выполнять retry внутри операции.

### Защита lock-файлов

- canonical root-owned path;
- доверенные родительские каталоги;
- regular file;
- root:root;
- mode 0600;
- nlink=1;
- O_NOFOLLOW;
- O_NONBLOCK;
- O_CLOEXEC;
- проверка inode до и после flock;
- LOCK_EX | LOCK_NB.

Lock-файл постоянный.
Не удалять и не заменять его для разблокировки.
При отказе освобождать все захваченные FD.

### Durable admission

Проверять отсутствие чужих незавершенных операций:

- maintenance.inhibit;
- restore.pending.json;
- restore-migration.*;
- updater transaction.json;
- будущий PostgreSQL transition journal.

Поврежденные, неизвестные и dangling symlink
вместо служебных файлов приводят к STOP.

Собственная незавершенная транзакция допускается
только в специально предусмотренном recovery path.
Чужая транзакция запрещает новые операции.

Archive также проходит admission, поскольку
может инициировать recover_transaction().

### Совместимость поколений

Установленный старый RELEASE worker не захватывает
новый для него общий operation lock.

Поэтому изменение исходников само по себе
не квалифицирует существующий RELEASE host.

До обновления доверенного host worker требуется
операторское окно с отключенными и остановленными
update units, проверкой отсутствия процессов
и незавершенных транзакций.

Нельзя подменять установленный worker вручную
вне подписанного deployment и процедуры rebind.

### Обязательные негативные тесты

- updater против backup;
- updater против restore;
- updater против transition;
- занятый legacy install.lock;
- незавершенный updater journal;
- незавершенный restore receipt;
- существующий maintenance inhibitor;
- символьная ссылка вместо lock;
- hardlink вместо lock;
- FIFO вместо lock;
- неверные owner и mode;
- освобождение FD после ошибки;
- завершение процесса после захвата lock;
- сохранность durable receipt после аварии;
- отсутствие mutation при отказе.

Проверка конкурентности использует реальные
kernel flock и файловые дескрипторы.

Mock-тесты не заменяют Linux qualification.
