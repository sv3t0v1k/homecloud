# Воспроизводимый браузерный SSD fixture

Ожидаемое размещение этих файлов: `backend/test/frontend-ssd-browser/`. Корень репозитория вычисляется как `../../../` от этой папки. Единственный рабочий каталог задаётся абсолютным `HOMECLOUD_BROWSER_WORKDIR` **вне репозитория**. Туда заранее помещают `candidate-dist/` и `baseline-dist/`, затем туда записываются собственный private manifest, публичные результаты и снимки экрана.

Требуются Docker на Mac, образы `homecloud-stage24-candidate:arm64` и `postgres:16-alpine`, Node.js, Playwright и установленный Chromium. `HOMECLOUD_PLAYWRIGHT_DIR` задаёт путь к Playwright; стандартный путь соответствует bundled runtime Mac, на котором выполнен исходный прогон. Native backend модуль берётся из указанного тестового образа; текущие tracked backend TypeScript sources из `backend/src` компилируются внутри временного контейнера. Исходные файлы подключаются только для чтения.

После frontend targeted/full/lint/build проверок скопировать **содержимое** проверенного `frontend/dist` в `$HOMECLOUD_BROWSER_WORKDIR/candidate-dist`. Baseline для этого этапа — `cbeca1d04ab543def8273bd7749d3458f3e5a362`. Извлекать только tracked frontend-файлы, без полного archive и без untracked. Пример безопасного извлечения в собственный временный каталог:

```python
import os, pathlib, subprocess
ref = 'cbeca1d04ab543def8273bd7749d3458f3e5a362'
work = pathlib.Path(os.environ['HOMECLOUD_BROWSER_WORKDIR'])
target = work / 'baseline-source'
paths = subprocess.check_output(['git', 'ls-tree', '-r', '--name-only', ref, '--', 'frontend/']).decode().splitlines()
for name in paths:
    if not name.startswith('frontend/'):
        raise RuntimeError('Unexpected baseline path')
    output = target / pathlib.PurePosixPath(name).relative_to('frontend')
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_bytes(subprocess.check_output(['git', 'show', f'{ref}:{name}']))
```

Установить зависимости baseline по его lockfile, выполнить baseline проверки и build, скопировать проверенный `baseline-source/dist` в `$HOMECLOUD_BROWSER_WORKDIR/baseline-dist`. Ни один тестовый static каталог нельзя удалять и создавать заново, пока он подключён к контейнеру: обновлять содержимое либо перезапускать только собственный fixture и обновлять его порты.

```sh
export HOMECLOUD_BROWSER_WORKDIR=/private/tmp/homecloud-browser-own-run
node backend/test/frontend-ssd-browser/start.cjs
node backend/test/frontend-ssd-browser/browser.cjs
node backend/test/frontend-ssd-browser/cleanup.cjs
```

`start.cjs` создаёт только uniquely named временные PostgreSQL/backend контейнеры, Docker network, SSD volumes и схемы. HDD расположен в overlay контейнера, SSD — в отдельном volume; `stat.dev` обязан различаться. SSD ON действует только в одном тестовом процессе. Во втором SSD OFF. Preview, мини-ПК, чужие контейнеры и volumes не используются.

Контролируемые busy/capacity HTTP503 ответы инъецируются middleware только собственного backend-процесса; это проверяет реальную браузерную реакцию на HTTP503. Postcommit HTTP500 возникает после настоящего durable store commit. Тест проверяет автоматический GET completed, UI completed, два complete POST для ограниченного идемпотентного cleanup replay, отсутствие DELETE, один файл и однократное увеличение квоты. Baseline-контекст получает отдельный fixture cookie и неизменённый baseline frontend из собственного backend static handler; его SSD ON admission обязан вернуть 400 из-за отсутствующего whole digest.

`fixture-private.json` содержит эфемерный control key. Его нельзя доставлять или коммитить. Cleanup проверяет точный собственный ID, удаляет только перечисленные собственные ресурсы, записывает публичный cleanup отчёт и удаляет private manifest. Публичный `browser-e2e.json` не содержит токенов и паролей. При неуспешном прогоне сохраняются предыдущий JSON и снимок ошибки. Не повторять идентичный неуспешный подход больше двух раз; сначала установить причину.

Этот тест использует небольшие payloads: он не квалифицирует 50+ ГиБ, RSS, физические SSD/HDD, power loss или эксплуатацию на мини-ПК. Исходный успешный прогон выполнен файлами `evidence/executed-server.cjs` и `evidence/executed-browser.cjs`; packaged вариант отличается только размещением путей и обязательным внешним workdir, поэтому не заявляется побайтово исполненным оригиналом.

## Nested-folder HDD gate (candidate CI; do not run the old Docker-overlay start script)

`run-folder-browser-on-guest.sh` is the Linux **guest** entry point for a separate, one-use check. It builds candidate frontend and backend from their committed Dockerfiles (including their image and dependency locks), guards the exact Git checkout SHA, and imports the pinned PostgreSQL image from production Compose read-only. It does not create a release, send an update request, require a GitHub token, or use TEST/RELEASE catalogs. **Do not run it on an existing HomeCloud host.**

### KVM host / guest boundary

Use the pre-qualified Ubuntu hosted nested-KVM approach (live `/dev/kvm`, QEMU overlay boot, no fallback pretending to be KVM). Do not extend or dispatch the signed update workflow for this check: it has different authority. An eventual **separate** workflow for the exact authorized candidate fixture checkout only needs **contents: read**. Do not copy publisher environments, signing keys, deployment tokens, or the `id-token` permission. A one-use Linux guest can also execute this entry point manually when authorized.

Provision a fresh Linux guest with Docker, Node supported by the project, a pinned Playwright installation with compatible Chromium and functional Chromium sandbox, `findmnt`, Bash, OpenSSL and curl. Allow public downloads for registered build dependencies only; test traffic inside guest is loopback/owned Docker network. Avoid host VM ports outside loopback. Keep the fixture source tree clean and verify its commit before execution. If the hosted KVM preflight fails, or Chromium cannot run with sandboxing, fail this gate. No changes to crypto/update guards, Docker privileged mode, host clipboard or user sessions.

From the already-provisioned disposable guest, attach **three new blank images** apart from the OS disk. Identify all three from exact hypervisor-provided serials before formatting; never select disks by `/dev/vdX` order alone. Create independent ext4/XFS filesystems and mount at:

```
/mnt/hc-folder-qa-<32-lowercase-hex-nonce>/hdd
/mnt/hc-folder-qa-<32-lowercase-hex-nonce>/ssd
/mnt/hc-folder-qa-<32-lowercase-hex-nonce>/postgres
```

On each root store a read-only marker (one line) `homecloud-folder-qa:<same-nonce>:<role>`. Make the three mount roots writable to the dedicated fixture operator as needed; the runner refuses otherwise. It checks actual mount points, ext4/XFS and distinct kernel device numbers, re-verifies HDD and SSD from inside the backend fixture and the PG filesystem from inside the actual DB container. PostgreSQL data directory is **not** mounted into the backend. No extra storage for VM100/VM104 is used.

```bash
export HOMECLOUD_FOLDER_TEST_SHA='<exact authorized commit of the clean candidate with this harness applied>'
export HOMECLOUD_FOLDER_GUEST_MARK='<32-lowercase-hex-nonce>'
export HOMECLOUD_BROWSER_WORKDIR='/tmp/new-hc-folder-qa-output'  # must not exist yet
export HOMECLOUD_PLAYWRIGHT_DIR='/absolute/pinned/playwright/module'
# Optional pinned Chromium binary via HOMECLOUD_CHROMIUM_BINARY.
backend/test/frontend-ssd-browser/run-folder-browser-on-guest.sh
```

The runner uses the old dedicated Nest/HTTP static fixture, never the older Mac `start.cjs` / overlay HDD setup. Fixture module execution is explicitly opt-in Linux UID 1001 and private test database; the existing transient fixture control key is scoped to the guest and removed from the output on cleanup. Runtime product code is not patched, and the fixture does not monkey-patch the SSD finalizer in this mode. This is native application upload/finalizer logic in the established test module, **not** validation of the production ingress installation or signed updater.

### PASS / receipts

- Chromium really signs in as a synthetic ordinary user, selects 146 generated files inside a folder with 37 directories (two 19/33 MiB files), then reselects that same folder after reloading the tab. Controlled, loopback-only browser interception drops successful official mkdir and session create responses; replays must use the same key and same object ID. Large multipart chunks go through Chromium natively. After the first chunk is durably accepted the browser is interrupted/reloaded, and that accepted chunk must not be sent again.
- One synthetic 429 proves `Retry-After` timing; successful SSD completion response is deliberately lost and bounded same-session replay must occur. The exact owner tree/receipt/session inventory must match, every registered object must have completed+cleaned its native finalization, and every byte must match the generated digest when read from the actual separate HDD. No extra owner sessions, copies or file names accepted.
- Exit 0 plus JSON `ok:true`, three devices, all branch checks and native HDD hash inventory required. Save only `folder-browser-result.json` and sanitized gate statuses. Never export private bootstrap manifest, DB data, profile, route URLs/keys or browser network logs. Guest provisioner owns teardown.
- `node --test folder-hdd-proof.test.cjs` exercises hard failure on non-ext4 or duplicate devices, false receipts/symlink/substituted file bytes and extra files. Passing this is a fixture unit receipt, not a browser run. Separate TCG HTTP qualification on fresh actual ext4 devices proved small stock uploads and native HDD commit, but is not a pass of this browser gate.

The folder runner refuses ambient Docker endpoint settings and verifies all
three marker-owned mounts before creating any fixture directory. The explicit
rootful guest Unix socket is used for setup and cleanup. The browser intercepts
all request origins, allows only the documented local routes and synthetic
folder/file names, and never opens fixture control routes. Run Chromium inside
the disposable guest, with no route to real HomeCloud services. The final HDD
walk checks the entire synthetic owner's namespace (no exclusions), and owner
quota delta must equal the exact payload byte count; SSD session workspaces
must be absent after completed finalization.

Reviewed browser API surface for the fixture: login and token refresh write
only auth requests; the file workspace loads current owner, folder/file
lists and storage quota. Folder preflight and queue read upload limits;
reload lists upload sessions and reads the selected session's receipt.
Only synthetic folder creation, session creation, chunk and complete are
upload writes. This scenario uses text files, never enters preview, account,
trash, administrative screens, or gestures requiring cancellation or removal.
