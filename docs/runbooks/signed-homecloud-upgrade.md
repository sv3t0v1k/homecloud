# Подписанная поставка HomeCloud

Установщик и worker проверяют один комплект. GitHub Releases хранит `release-lock.json`, его подпись Ed25519 и исходный архив тега. Подписанный lock связывает хеши файлов развёртывания, миграций и закреплённые версии образов. Worker повторно сверяет выбор UI с каталогом и проверяет смонтированные данные на хосте.

## Чистая установка подписанного TEST

Установщик запускается с параметрами --channel test --interactive.
Используйте bootstrap из утверждённого коммита TEST.
Параметры --ref и --images не используются.
После установки обновления запускаются из UI.

Команда установки на Linux (подставьте SHA опубликованного TEST):

    RAW=https://raw.githubusercontent.com/sv3t0v1k/homecloud/SHA
    curl -fsSL "$RAW/deploy/user/bootstrap.sh" | sudo env HOMECLOUD_RAW="$RAW" sh -s -- --channel test --interactive

## Переход старой установки

Используйте утверждённый тег переходной поставки с файлами `upgrade-bootstrap.py` и `upgrade-bootstrap.py.sig`. Команда ниже рассчитана на уже установленный RELEASE worker. Подставьте утверждённый тег. Она проверяет подпись bootstrap установленным ключом до запуска скачанных байтов.

```sh
sudo env -i HOME=/root PATH=/usr/sbin:/usr/bin:/sbin:/bin \
  /usr/bin/python3 -I -B -S - '<утверждённый-тег>' <<'PY'
import re
import runpy
import sys
import urllib.request

tag = sys.argv[1]
if not re.fullmatch(r'v\d+\.\d+\.\d+(?:-beta\.[1-9]\d*)?', tag):
    sys.exit('Ожидается утверждённый тег HomeCloud')

base = f'https://github.com/sv3t0v1k/homecloud/releases/download/{tag}/'

def get(asset, limit):
    with urllib.request.urlopen(base + asset, timeout=30) as stream:
        data = stream.read(limit + 1)
    if not 0 < len(data) <= limit:
        sys.exit('Недопустимый размер файла перехода')
    return data

legacy = runpy.run_path('/usr/local/sbin/homecloud-user-update')
source = get('upgrade-bootstrap.py', 1024 * 1024)
signature = get('upgrade-bootstrap.py.sig', 4096)
legacy['verify_signature'](source, signature.decode('ascii'), legacy['load_public_key'](), legacy['Deps']())
sys.argv = ['upgrade-bootstrap.py', 'migrate', '--tag', tag]
exec(compile(source, 'upgrade-bootstrap.py', 'exec'), {
    '__name__': '__main__', '__file__': 'upgrade-bootstrap.py',
})
PY
```

После перехода последующие обновления запускаются из UI. Worker сохраняет установленный канал. При обновлении он проверяет восстановление SQL-копии в отдельном контейнере и временно закрывает вход до проверки приложения и PostgreSQL. Контрольная копия БД и файлов хранится в `/var/lib/homecloud-update/checkpoints/` под хешем выбранной поставки. Копии содержат пользовательские данные и доступны только root.

Прерванное переключение продолжается по журналу той же поставки. При `MANUAL_RECOVERY_REQUIRED` запись остаётся на диске. После устранения причины хостовый `sudo /usr/local/sbin/homecloud-user-update resume` повторно проверяет и продолжает эту же транзакцию. Если нужно вернуть данные из копии, сначала сохраните более новое состояние отдельно и проверьте копию на изолированном PostgreSQL. Смена образов сама по себе схему БД не восстанавливает.

## Каталоги и публикация

Хранилище каталогов — служебная ветка `homecloud-update-catalog`. Статические файлы `release.json` и `test.json` обслуживают два канала. RELEASE использует семантические версии, TEST — один текущий идентификатор коммита `test-<SHA>`. Подписанная публикация TEST требует отдельной квалификации. Оба файла проверяются одним протоколом, а подпись покрывает имя канала, номер, срок действия и хеш каждого lock. Изменение каталога становится предложением обновления в UI.

Авторизованный процесс публикации готовит следующий каталог из уже подписанных и квалифицированных lock-файлов. Передайте прежний подписанный каталог в `--previous` и увеличьте номер. Для продления срока выпустите следующий номер с теми же поставками. Для отзыва всех предложений используйте `--revoke` без `--lock`.

```sh
python3 -B scripts/ci/sign-update-catalog.py --channel release \
  --sequence "$NEXT_SEQUENCE" --expires-at "$EXPIRY_EPOCH" \
  --previous previous-release.json --lock release-lock.json --output release.json
```

Публикуйте RELEASE только из утверждённого тега MAIN после приёмки TEST. Сценарий приёмки на VM100 должен сохранить исходный стенд, проверить переход со старого worker, чистую установку, два последовательных запуска из UI и неизменность пользователей, файлов и настроек. Смена Compose, обоих инфраструктурных образов, worker и добавление миграции должны войти в проверяемые поставки. Отдельно воспроизведите отказ сети, неверную подпись и прерывание до и после начала применения.
