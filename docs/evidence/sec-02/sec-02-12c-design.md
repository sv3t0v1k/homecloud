# SEC-02.12C: доверенное происхождение четырёх OCI-образов

Дата: 2026-11-29. Исходный HEAD PR #102: `c5ad75f2874c01cc6216dc6fff5c38082b3a7679`.

## Цель и границы

Закрыть H-01 проверяемой цепочкой от закреплённых исходников и рецептов до
фактически исполняемого OCI digest. До проверки этой цепочки образ не должен
исполняться и не должен допускаться к публикации TEST или RELEASE. M-01 и
закрытый SEC-02.12B не меняются. Merge, RELEASE и VM100 исключены.

## Установленные факты

Четыре исходных tar и сохранённые registry manifest bytes совпадают с lock.
Бинарники и все **26** файлов `recipe_sha256` совпадают с закреплёнными
хешами. Но tar не содержат подписанной build-time attestation. Запрос OCI
referrers для каждого из четырёх digest не вернул подписанных attestations;
GitHub API для PostgreSQL digest вернул 404. Отсутствие записи в одном API
само по себе не доказывает отсутствия всех возможных подписей. Старые
image config содержат timestamps сборки; повторная честная сборка получит
другие digest. Ретроспективная подпись старого digest не считается решением.

## Выбранный путь

Отдельный GitHub-hosted workflow на точном commit рабочей ветки повторно
получает закреплённые исходники и строит `gosu`, BuildKit/CNI/runc, Gitleaks
и Compose существующими рецептами. Он проверяет хеши рецептов и бинарников,
строит четыре одноплатформенных OCI tar и подписывает их фактические bytes
через GitHub Artifact Attestations / Sigstore. Отдельный job с `packages:
write` проверяет эту подпись, переносит ровно подписанный tar в GHCR с
сохранением manifest digest, проверяет registry bytes и подписывает этот
новый OCI digest. Это разделяет исполнение сборки и credential публикации.

Первый publisher из build workflow не смог записать прежние пакеты GHCR:
`write_package` отклонён для пакетов без связи с репозиторием. Signed build
archives из run `46236710608` сохранены по artifact ID и ZIP SHA256. Поэтому
`sec02-oci-transfer.yml` повторно использует только эти четыре архива,
проверяет build-time подписи и переносит их в новые пакеты
`homecloud-sec02c-*`, связанные с этим репозиторием. Transfer attestation
удостоверяет связь проверенного tar с registry digest, но не выдаётся за
первичное build-time provenance. Старые digest не подписываются задним числом.

Все четыре задачи [переноса 46240164256, attempt 1](https://github.com/sv3t0v1k/homecloud/actions/runs/46240164256)
прошли на `9c85f9d9c112143931d6d0cce061fd7006a45c68`. Перед подписью они
прочитали manifest, config и все слои через авторизованный доступ к GHCR.
Штатный `sec02-provenance.py` отдельно подтвердил четыре опубликованные
подписи. Точные OCI digest и SHA256 исходных архивов зафиксированы в
`scripts/ci/sec02-provenance.lock.json`.

Публичный GitHub repository использует Sigstore Public Good. Identity
подписавшего workflow, его точный SHA, source commit/ref, hosted runner,
роль, recipe hashes и subject digest фиксируются в lock. Принятие подписи
из произвольного PR workflow запрещено: новый SHA подписанта допускается
только после независимого review точного workflow diff и обновления lock.
Содержимое predicate считается утверждением workflow, а не самостоятельным
криптографическим фактом; доверие к нему опирается на проверенную identity
и неизменяемый SHA workflow. Финальный reviewer проверяет и фактический
build run, и его исходный код.

## Fail-closed применение

Общий verifier вызывает `gh attestation verify` для **digest** с точным
repository, signer workflow/SHA, source commit/ref и запретом self-hosted
runner. Затем сверяет подписанный subject и predicate с локальным lock и
текущими хешами recipe. Пустой, неоднозначный, чужой или недоступный bundle
блокирует job. PostgreSQL service требует отдельного prerequisite job с
`needs`, потому что service стартует до steps. BuildKit проверяется до
`setup-buildx`; Gitleaks/Compose — до `docker pull` и извлечения бинарников.
Прямые recovery/phase3 запуски PostgreSQL и TEST/RELEASE publisher получают
такую же проверку до использования или публикации.

На host повторный старт уже закреплённого digest не выполняет live-проверку
Sigstore. Доверие к нему опирается на предварительную проверку в CI перед
публикацией, квалифицированный источник release/TEST и неизменяемый digest.
Ручной запуск с правами root/Docker admin находится за пределами этой модели;
это ограничение нельзя описывать как проверку подписи при каждом старте.

## Acceptance и ограничения

Нужны четыре новых registry digest, четыре проверенные подписанные OCI
attestations, строгие negative tests на подмену digest/identity/source/
recipe, локальная квалификация, независимый incremental review и полный CI
нового HEAD. Если GitHub не предоставляет требуемые права или подписанные
bundle нельзя проверить с нужной identity, H-01 остаётся открытым и CI
должен fail closed. Подпись не доказывает отсутствие уязвимостей и не
устраняет отложенный M-01.
