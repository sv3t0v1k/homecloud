# Браузерная приёмка подписанного обновления

Сценарий проверяет переход **через интерфейс** с публичного `v1.0.6` (`9f76b4b71fed2af1cb4ba562511b145e604424cf`, подписанный RELEASE manifest `080cf8599c37f365d92114727494b8d39e75663afc95b1c579d6fc87812f3cbe`) на конкретную следующую совместимую поставку. Только одноразовый стенд с синтетическими данными. Не запускать на VM100, PROD, через SSH port forwarding или в Docker context реального сервера.

## Что является результатом

| Результат | Что доказано |
| --- | --- |
| `PRECHECK_ONLY`, exit 77 | Реальный браузер вошёл нужным администратором и прочитал экран «Обновления». Запрос установки не отправлялся. |
| `NOT_RUN`, exit 77 | Ни одной установки: штатное обнаружение не дало проверенного кандидата. |
| `INSTALLED_UI`, exit 0 | Один POST штатной кнопки с точным `manifestSha256`, HTTP 202/`QUEUED`; свежая квитанция хоста `INSTALLED/COMPLETE`, совпадающий установленный lock и новый установленный SHA после повторного входа. Для hosted TEST также `STOCK_FILE_CONTINUITY_VERIFIED`. |
| `FAILED`, exit 1 | Условия или доказательства не соблюдены. Если `submissions` не равен нулю, проверить состояние хоста. Не отправлять заявку повторно. |

Проверка не квалифицирует восстановление, физические диски, подключённые внешние библиотеки или сохранность реальных пользовательских данных. Снимки, дополнительные проверки сохранности, проверку очереди после архивации и аварийные сценарии выполняют отдельно по [эксплуатационной процедуре](ssd-signed-update.md). Прогон `observe` не считается приёмкой обновления.

## Подготовка одноразового стенда

1. Нужен изолированный Linux x86_64 с локальным rootful Docker, Compose и systemd, отвечающий требованиям [установщика](../updates/user-installer-phase2.md). Имя хоста и проекта должны быть `hc-ui-update-<fixtureId>` (12 случайных hex). Оператор загружает утверждённые виртуальные или физические диски только этого стенда. Пользователь браузера не root.
2. Установить исходную версию **официальным** bootstrap на чистом стенде. Сохранить стандартные каталоги updater. Для `--answers` использовать штатный формат `deploy/user/install.sh`, с `project_name=hc-ui-update-<fixtureId>`, `install_root=/opt/hc-ui-update-<fixtureId>`, `project_root=<install_root>/repo`, `public_host=hc-ui-update-<fixtureId>.example.test` и `https_port=8443` для hosted TEST, `public_bind_ip=127.0.0.1`, реальными UUID/serial стенда и выбранными свободными портами. Обе ссылки на образы в ответах берутся только из проверенной поставки; штатный установщик сверяет их с lock. Не изменять сгенерированный `runtime.env`. В TTY создать первого администратора `hc-ui-update-<fixtureId>@example.test` со случайным паролем. Для минимальной проверки RELEASE можно выбрать штатный SSD OFF.

```sh
# Выполнять только в одноразовой системе с проверенным исходным checkout v1.0.6.
fixture_id=0123456789ab # заменить новым случайным идентификатором стенда
project="hc-ui-update-$fixture_id"
sudo sh deploy/user/bootstrap.sh --local-bootstrap --tag v1.0.6 \
  --root "/opt/$project" --name "$project" --answers /path/to/disposable-answers.json
```

3. Для публичного RELEASE будущий кандидат обязан появиться в **официальном подписанном RELEASE-каталоге**, быть доступным установленному worker и совместимым с ним. PR-голова, тег без бандла или `releases/latest` этого не доказывают. Проверить отдельно подпись, SHA, OCI и совместимость. Не вставлять квитанцию вручную и не менять URL/ключ каталога. Ждать штатную службу/таймер обнаружения; установка инициируется только в UI.
4. TEST использует независимый штатный TEST-якорь и официальные подписанные TEST-поставки. Для этой пары допустимы только фактические merge SHA закреплённых PR в защищённую `test`, с точными упорядоченными родителями и целыми reviewed Git-деревьями. Порядок merge и публикации: [репетиция TEST](../../scripts/tests/update-rehearsal/SIGNED-TEST.md). Не использовать неподписанный `--ref`, не смешивать RELEASE и TEST. Эквивалентность Git-деревьев не означает тождество OCI-поставок; TEST не засчитывается как публичное RELEASE-обновление.
   Hosted TEST сам связывает `hc-ui-update-<fixtureId>.example.test` с `127.0.0.1` только в одноразовом госте.
   Канонический HTTPS origin и сертификат используют это имя, не IP. Числовой loopback в примерах ручного RELEASE — старый транспорт для локального наблюдения, не рецепт запуска штатного production v1.0.6: его валидатор такой `FRONTEND_URL` отвергает. Этот TEST-патч не квалифицирует и не расширяет RELEASE.

Перед заявкой на hosted TEST runner подтверждает точную учётку только что созданного владельца (квота и использование 0), штатным API назначает **только ей 64 КиБ**, затем записывает и скачивает маленький синтетический файл A. После подтверждённых `INSTALLED/COMPLETE`, смены lock и нового входа на точный B он сверяет тот же ID владельца и сохранённую квоту, прежний ID, метаданные и каждый байт файла, проверяет 404 на несуществующем файле и записывает и скачивает другой маленький файл. Оба upload используют штатный SSD ON и SHA-256, один chunk и один `complete` без повторов. Учётка, аутентификация и адрес взяты только из уже проверенного гостя. Отправка запроса обновления остаётся исключительно через кнопку UI. `guest-install-a`, `observe` и отдельный сценарий RELEASE не выполняют этих записей. Файловый отказ после постановки обновления в очередь не разрешает повторную заявку.

### Привязка runner к стенду

На одноразовом хосте установить только проверенный вспомогательный скрипт как `/usr/local/libexec/homecloud-ui-update-status`, `root:root 0755`. Для выделенного пользователя разрешить в `sudo` ровно этот путь **без аргументов**; никакого общего Python, shell, Docker или записи в обновления. Проверка читает только выборку штатных lock/receipt и опознаёт установку по `update-worker.json`, имени хоста и loopback-порту. Не расширять права штатных каталогов. Скрипт не устанавливает кандидата и не запускает worker.

```sh
sudo install -o root -g root -m 0755 scripts/tests/signed-update-host-probe.py \
  /usr/local/libexec/homecloud-ui-update-status
printf '{"format":"homecloud-ui-update-disposable-v1","fixtureId":"%s","bootId":"%s","origin":"https://127.0.0.1:18443"}\n' \
  "$fixture_id" "$(cat /proc/sys/kernel/random/boot_id)" > /path/to/lab-marker.json
sudo install -o root -g root -m 0444 /path/to/lab-marker.json /run/homecloud-ui-update-acceptance.json
```

Указать фактический HTTPS-порт в marker и плане. Для hosted TEST оба поля origin должны совпадать с `https://hc-ui-update-<fixtureId>.example.test:8443`, а hosts и TLS готовит сам гость. `install` требует HTTPS и стандартную проверку сертификата Chromium; настроить доверие к точному публичному сертификату/CA одноразового стенда в изолированном профиле пользователя, не отключать TLS-проверку. Browser relay передаёт запросы только точному loopback origin, не следует редиректам и передаёт подлинный ответ без подмены. Браузер и установленный backend должны быть на **одном** стенде.

### Запуск из checkout с проверками

Подготовить Node и Playwright в отдельном временном каталоге (`npm install --prefix "$work" playwright`, `"$work/node_modules/.bin/playwright" install chromium`). Путь к пакету можно указать через `HOMECLOUD_PLAYWRIGHT_MODULE`, к уже подготовленному Chromium через `HOMECLOUD_CHROMIUM_BIN`. Для `install` Chromium запускается с sandbox.

Начальный план для просмотра (`observe` разрешает HTTP или HTTPS на loopback). Пароля в плане нет:

```json
{
  "mode": "observe",
  "origin": "https://127.0.0.1:18443",
  "fixtureId": "0123456789ab",
  "channel": "release",
  "baseline": {
    "version": "v1.0.6",
    "commit": "9f76b4b71fed2af1cb4ba562511b145e604424cf",
    "manifestSha256": "080cf8599c37f365d92114727494b8d39e75663afc95b1c579d6fc87812f3cbe"
  },
  "target": null
}
```

Для `install` поставить `"mode": "install"`, заменить `target` объектом из точно проверенных `version`, `commit`, `manifestSha256` официального кандидата. Для TEST `version` для базы и цели имеет формат `test-<полный commit>`, `manifestSha256` берётся из соответствующего подписанного TEST-бандла. Пара должна принадлежать **одному каналу**, заранее устанавливается только исходная сборка; указывайте только доступную пару, не выдумывайте целевой manifest для PR. Задать `timeoutSeconds` (30–900) только при необходимости.

Для TEST `baseline.commit` и `target.commit` — фактические merge SHA, подтверждённые в [репетиции TEST](../../scripts/tests/update-rehearsal/SIGNED-TEST.md); head PR, GitHub preview и неподписанные коммиты указывать нельзя. Старый #181 не подходит. `manifestSha256` берётся только из штатной подписанной поставки. Для финального install обязательны:

```json
"sourceProof": {
  "format": "homecloud-ui-update-merge-proof-v1",
  "repository": "/var/lib/hc-rehearsal/reference",
  "reviewedTargetCommit": "d77aa8a85aec3b4d6adebf69f42dbdb475776351",
  "reviewedTargetTree": "a98170e9c2c55a455d43001058239685effcd3f9"
}
```

Отдельный readonly observer для A использует такой же proof с `/var/lib/hc-rehearsal/reference-a`, без target. Эти root-owned bare Git снимки отделены от установленного приложения и проверяются runner по полным tree и raw упорядоченным родителям. Proof не доступен для RELEASE и не заменяет штатную подпись, worker и каталог.

```sh
node --test scripts/tests/signed-update-browser.test.cjs scripts/tests/signed-update-file-canary.test.cjs
# Bash, пароль только одноразового администратора; не включать set -x.
read -rs -p 'Fixture password: ' fixture_password; printf '\n'
printf '%s\n' "$fixture_password" | HOMECLOUD_PLAYWRIGHT_MODULE="$work/node_modules/playwright" \
  node scripts/tests/signed-update-browser.cjs /path/to/disposable-plan.json
unset fixture_password
```

`observe` можно использовать на локальном dev fixture из **точного релизного исходника**, с настоящими PostgreSQL/Nest и авторизованным UI. Если такой fixture предъявляет подлинный начальный lock, но на нём нет systemd worker и `release-candidate.json`, ожидаются `check_unavailable`, `DISABLED`, 0 заявок и exit 77. Это отсутствие механизма на fixture, а не утверждение о содержимом официального каталога или квалификация public OCI-обновления.
