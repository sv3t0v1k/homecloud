# SEC-02: приёмка PR #102

Исходный HEAD приёмки `7f49235d2a13f4845b355d04a999f984355e7c55`, base `test` — `9c753200b5460738c7ee9a80ef37bc8752260f90`. Исторические материалы SEC-02.12A/B и локальная qualification сохранены как evidence для прежних digest.

| Замечание | Изменение и доказательства |
|---|---|
| R-01 | `qualify-apt-tool.sh` и `install-oci-scanner.sh` вошли в `release.SOURCE_PATHS`. Regression-тест удаляет каждую запись отдельно, пересчитывает identity и требует отказа валидатора. |
| R-02 / H-01 | Для четырёх **действующих** digest проверены build-time подписи точных tar и отдельные transfer attestations registry digest. [Сборка](https://github.com/sv3t0v1k/homecloud/actions/runs/46236710608), [перенос 4/4](https://github.com/sv3t0v1k/homecloud/actions/runs/46240164256), [Linux CI исходного HEAD](https://github.com/sv3t0v1k/homecloud/actions/runs/46264437784). Старые digest не получили ретроспективных подписей. Authenticated roundtrip проверял все blob в GHCR. Отдельная свежая анонимная загрузка четырёх digest без Docker-кэша проверила manifest, config и слои; историческое чтение manifest/кэшированный pull сами по себе этим доказательством не были. |
| R-02 / H-02 | Строгий HIGH/CRITICAL gate на каждом фактическом hosted Ubuntu экземпляре проектных `skopeo` и `age`/`age-keygen` закрывает исходное замечание. Gate проверяет apt и ELF closure, привязку source/run/attempt и runner identity. Вложенный Debian учтён отдельно в R-04. |
| R-03 | Подготовлен [операторский runbook PostgreSQL и протокол VM100](../../runbooks/sec-02-postgres-transition.md). TEST installer и RELEASE updater продолжают отклонять изменение operational deployment. Выполнение квалификации VM100 и решение о RELEASE остаются отдельным этапом. |
| R-04 | На фактическом runtime image preflight записывает `RECOVERY_AGE_CLOSURE` с native arch, пакетами/версиями, хешами обоих исполняемых файлов и ELF-библиотек. Отсутствующий, чужой или неизвестный элемент блокирует запуск. Внешний preflight и вложенный сценарий используют один immutable config ID. Фактические значения выдают Linux job logs, тестовые fixtures их не подменяют. Debian runner работает с синтетическими данными, без сети, credentials, host data или host Docker socket. Privileged DinD разделяет ядро с ephemeral VM runner. Инвентаризация не даёт вердикт CVE и не переносится в публикацию или production. |

M-01 остаётся в backlog. Новых исключений CVE нет. Прямой рестарт хоста использует квалифицированный digest, повторной проверки Sigstore при старте нет. RELEASE — **NO_GO** до отдельной квалификации.
