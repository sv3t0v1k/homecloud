# Доверенный переход legacy TEST

Статус: подготовлено для CI-SIMPLIFY.
Историческая процедура ноября 2026 сохранена в Git.
Текущий переход требует отдельного разрешения владельца.

## 1. Предусловия

- Независимый review фактического интеграционного коммита.
- Заранее утверждённый EXPECTED_TRANSITION_SHA.
- Защищённый HEAD TEST совпадает с утверждённым SHA.
- Успешная ручная публикация workflow_dispatch.
- Проверенные run ID, attempt, artifact ID и manifestSha256.
- Проверенный snapshot VM120 и backup всех данных.
- Подтверждена возможность восстановления.

Ожидаемый SHA задаётся из независимого заключения.
Запрещено автоматически получать его из origin/test.

На доверенном MacBook проверить GitHub API:
protected=true, точный HEAD, полные inventories,
единственный успешный publication run и точный artifact.

Неполный inventory, изменение HEAD или неоднозначность
блокируют переход до изменения системных файлов.

## 2. Подготовка VM120

Сохранить исходные checkout, anchors, SHA256, metadata,
runtime.env, installed.json, состояние контейнеров и systemd.

Состав заменяемых anchors определяется фактическим diff.

Заблокировать новые UI/API-заявки и остановить triggers:

- homecloud-update-admission.path;
- homecloud-update-archive.timer;
- homecloud-update-discover.timer.

Дождаться завершения всех активных update services.
Не прерывать работающую установку.

Проверить отсутствие:

- /var/lib/homecloud-update/inbox/request.json;
- /var/lib/homecloud-update/status/current.json;
- /var/lib/homecloud-update/status/archiving.json;
- /home/hs/homecloud-test/.runtime/test-channel/pending.json.

Даже symlink вместо отсутствующего файла блокирует переход.

Получить существующие блокировки в порядке:

1. /var/lib/homecloud-update/status/install.lock
2. /home/hs/homecloud-test/.runtime/test-channel/install.lock

Проверить root-owned regular files, mode 0600,
отсутствие symlinks. Захватить exclusive nonblocking flock.
Дескрипторы удерживать в одной операторской root-сессии.

Lock files не удалять и не пересоздавать.
При занятой блокировке — STOP.

## 3. Закрепить доверенный источник

Команды выполняются только на VM120 после подготовки.
EXPECTED_TRANSITION_SHA вводится из утверждённого evidence.

```bash
set -euo pipefail

ROOT=/home/hs/homecloud-test

: "${EXPECTED_TRANSITION_SHA:?Approved full SHA required}"
[[ "$EXPECTED_TRANSITION_SHA" =~ ^[a-f0-9]{40}$ ]]

sudo git -C "$ROOT" fetch --no-tags origin test

BATCH="$EXPECTED_TRANSITION_SHA"

test "$(sudo git -C "$ROOT" rev-parse refs/remotes/origin/test)" = "$BATCH"
test "$(sudo git -C "$ROOT" cat-file -t "$BATCH")" = commit

LIVE=$(sudo git -C "$ROOT" ls-remote origin refs/heads/test)
test "$LIVE" = "$(printf '%s\trefs/heads/test' "$BATCH")"

STATUS=$(sudo git -C "$ROOT" status --porcelain)
test -z "$STATUS"

sudo git -C "$ROOT" merge-base --is-ancestor HEAD "$BATCH"
```

Перед первой мутацией повторить проверку protected TEST
и сравнить HEAD с BATCH.

## 4. Заменить утверждённые anchors

Под удерживаемыми блокировками подготовить root-owned
backup и staging.

Для каждого изменённого anchor:

1. Проверить regular Git blob точного BATCH.
2. Извлечь байты исключительно из BATCH.
3. Проверить SHA256 до установки.
4. Установить с доверенными owner/group/mode.
5. Повторно проверить SHA256 и metadata.

Ожидаемые изменения CI-SIMPLIFY:

- deploy/linux/update-host-verify.py:
  /usr/local/sbin/homecloud-update-verify
- deploy/linux/update-host-discover.py:
  /usr/local/sbin/homecloud-update-discover

Остальные anchors сохраняются, если их изменение
не было отдельно проверено и утверждено.

При частичной ошибке не возобновлять обслуживание.

## 5. Продвинуть checkout на тот же SHA

Продолжать только после проверки всех anchors.

```bash
set -euo pipefail

: "${BATCH:?Pinned SHA required}"
: "${EXPECTED_TRANSITION_SHA:?Approved SHA required}"

test "$BATCH" = "$EXPECTED_TRANSITION_SHA"

ROOT=/home/hs/homecloud-test

STATUS=$(sudo git -C "$ROOT" status --porcelain)
test -z "$STATUS"

LIVE=$(sudo git -C "$ROOT" ls-remote origin refs/heads/test)
test "$LIVE" = "$(printf '%s\trefs/heads/test' "$BATCH")"

sudo git -C "$ROOT" merge --ff-only "$BATCH"

test "$(sudo git -C "$ROOT" rev-parse HEAD)" = "$BATCH"
```

Merge по подвижной ссылке origin/test запрещён.

Проверить все шесть QUALIFIED SHA256 по Git blobs BATCH.
Контейнеры и runtime image references пока не менять.

## 6. Приёмка

Освободить обе блокировки после согласованной замены.
Пользовательские операции пока не возобновлять.

Запустить discovery вручную и проверить available.json:

- commit равен EXPECTED_TRANSITION_SHA;
- sourceGitSha равен исходному installed.json.gitSha
  до завершения установки нового TEST-кандидата;
- runId, attempt, artifactId совпадают с evidence;
- manifestSha256 совпадает с утверждённым манифестом.

При изменении HEAD или evidence — STOP.

Root verifier независимо перепроверяет источник.
Выполнить штатную контролируемую установку TEST.

До завершения установки installed.json сохраняет SHA
фактически установленной версии, независимо от checkout.

После успешной установки проверить, что installed.json.gitSha
равен EXPECTED_TRANSITION_SHA.

Запрещено вручную изменять installed.json или available.json
ради устранения временного расхождения с checkout.

При временном расхождении installed и checkout
операторская подача заявки согласовывается отдельно.
Admission и verifier не обходить.

Подтвердить точные digest, четыре healthy сервиса,
HTTPS, авторизацию, доступ к файлам, сохранность данных,
миграции и отсутствие незавершённых операций.

Возобновить исходные triggers после приёмки.

## 7. Rollback

При ошибке не возобновлять пользовательские операции.
Восстановить проверенный snapshot и при необходимости
внешние хранилища из backup.

Проверить исходные anchors, checkout, installed state,
OCI digest, миграции, HTTPS и доступ к данным.

Запрещено обходить trust checks, удалять данные
или выполнять reset --hard ради завершения перехода.

## 8. Evidence

Зафиксировать исходный и конечный HEAD, утверждённый SHA,
run/attempt/artifact/manifest identity, SHA256 anchors,
snapshot, backup_id и результаты испытаний.

Реальные серверные операции пока не разрешены.
