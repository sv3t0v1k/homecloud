# NFS RW v3: изолированное host-доказательство и projection contract

База 2d26bb9c967785347559efd67059dbbbfab58563. Ядро, durable operation
store и writer IPC — отдельные предыдущие блоки. Здесь новый host planner
и recovery evidence, а НЕ разрешение запуска v3 в уже опубликованном
HomeCloud. Прежние local v1 и RO v2, TEST/PROD не изменены. Старый signed
coordinator сознательно отказывает при наличии активной v3 profile или
activation journal; pending profile не активирует ничего автоматически.

## Explicit enrollment и projection

Профиль v3 допускает один явно выбранный NFSv4.2 export на доверенной
сети, canonical IPv4, точные root/marker (FH и SHA), staging FH и один
контролируемый upload directory FH. UID1001:GID65533, private stage 0700,
target service-owned без group/world write. Top-level root-owned
approval требует две явные attestations:
serverDurability=operator-confirmed-sync; exportIsolation=
operator-confirmed-no-alias. Это подтверждения оператора реальных
настроек сервера, не вывод из fsync на клиенте.

Нельзя включить RW v3 на том же IPv4 сервере, где используется RO v2,
даже при разных lexical pseudo-export paths. Старый v2 reader не знает
private staging, а сервер может представить пересекающиеся каталоги
под разными именами/адресами. Отдельно deny одинаковый root/marker и
live runtime device alias любого существующего v2; enrollment требует
его реального distinct mount. Допускаются ранее одобренные независимые
RO v2 серверы и local v1, ничего не отключается автоматически.
Cross-IP aliases невозможно доказать только по client mount table —
root-approved независимость topology обязательна, а privileged NAS
admin, меняющий её параллельно, вне supported trust model.
Ordinary qualification после уже одобренного enrollment допускает
offline wrappers, но не разрешает читать/писать локальный underlay.

Явные host mount paths:
- RW: /mnt/homecloud-external-rw/<key>/export, VFS rw, NFS superblock rw.
- Reader: /mnt/homecloud-external-append-read/<key>/export, отдельный
  ФИЗИЧЕСКИЙ readonly bind той же NFS mount, VFS ro, superblock rw.
  Не полагаться на рекурсивный Docker readonly над RW child. Оба
  mount ID различны, device/export/root FH/marker/stage/target одинаковы.
- IPC: /run/homecloud-nfs-append/transport, локальный root-owned wrapper,
  terminal UID1001:GID65533 mode0700. Не открывать чужой socket или
  удалять stale socket без доказанного retirement прежнего поколения.

Перед явной активацией оператор на root Linux хосте устанавливает
`/etc/tmpfiles.d/homecloud-nfs-append.conf` (root:root, 0644, без ACL/xattr)
с **точно** такими двумя строками, завершающимися LF:

```text
d /run/homecloud-nfs-append 0755 root root -
d /run/homecloud-nfs-append/transport 0700 1001 65533 -
```

Штатный `systemd-tmpfiles-setup.service` должен выполняться до запуска
Docker. Создать текущие каталоги можно явной командой
`systemd-tmpfiles --create /etc/tmpfiles.d/homecloud-nfs-append.conf`.
Активация проверяет точный root-owned recipe и текущие локальные каталоги;
не создаёт произвольные systemd units и не монтирует NAS. Парные NFS/bind
mounts с сохранённым approved source оператор настраивает отдельно на
постоянный запуск, без блокирования обычного локального HomeCloud при
offline NAS. Если mount отсутствовал при старте и rprivate bind не увидел
возврат, требуется явная остановка/retirement существующего writer и
реактивация того же profile (не автоматическое принятие нового mount ID).
Archive timer **никогда** не создаёт отсутствующий writer: он только
регистрирует exact уже running/healthy после Docker cold boot. Явная
команда retire-only сохраняет writer остановленным; повторный запуск —
через утверждённые activation/recovery и проверку прежней authority.

В подписанной preflight проекции backend получает только RO bind и
RO локальный IPC dir. Writer service получает исключительно отдельный
RW wrapper и RW IPC dir, network_mode none, cap_drop ALL, no-new-privs,
user1001:65533, readonly rootfs. Image определяется подписанным
RELEASE_BACKEND_IMAGE; точный entrypoint запускает writer Node script,
не общий backend entrypoint. Все mounts create_host_path false.
Raw profiles передаются writer/reader отдельно, derived readRoot
не меняет идентичность v3. Текущее приложение не регистрирует эту
проекцию. Writer IPC commit 650ac71d4fca40dbd06c1a4c59589e2cde556b28
готовит тот же contract отдельно.

## Native host proof

Существующий подписанный bounded child/lock framework используется
повторно. Ordinary qualification читает только локальную mount table,
root-owned wrapper, его directory names и локальный IPC; не делает
NFS export stat/open. На явном enrollment capless child физически
сверяет обе стороны, marker содержимое и FH, stage/target FH/ownership,
re-resolve names и fresh absolute wrapper. Внутри private staging
одноразовые случайные scratch names O_EXCL, FD-bound LINK, EEXIST
на другом sentinel, file+dir fsync, exact FH/bytes, только собственные
scratch names удаляются после закрытия file FD и fresh proof.
Никаких user final paths, fallback rename или broad cleanup. Неизвестный
scratch при ошибке остаётся quarantined и enrollment отказывает.
Capability проверяет LINK на том же export в private staging; реальный
upload directory ACL могут отказать в LINK, writer fail-closed. Нет
обещания физического power-loss/любого стороннего NAS.

Синтетическая disposable VM9110, NFSv4.2 hard, sync, root_squash,
ext4 backing, два private network & mount namespace. Actual RO bind
дал EROFS при CREATE от service UID. Точные persistent FH пары +
scratch LINK/no-clobber/fsync PASS. После реального hard veth outage
ordinary plan совпал байт-в-байт за 0.070s, без чтения export. После
обоих unmount тот же plan, stage пуст, ровно один untouched existing.bin.
Exit0, NFS_APPEND_HOST_NATIVE_LAB_PASS и CLEANUP_CONFIRMED.
Independent cleanup: нет host wrapper /run IPC /etc synthetic config,
нет namespaces и слушателей 111/2049. VM отдана родителю.

Actual native proof source/hash:
| Witness | SHA256 |
|---|---|
| preflight.py executed | cf84dbf489a45f00e2c865f910abb3b63231805bd7de59d2b50ef6cd533cfcb0 |
| run-nfs-append-host-native-lab.sh executed | 2d88050402042060261a507f8057fb5b6f1c5b60d734e690013465748e7684b0 |
| native.log | 6ffd283a6ce2991464ae4d17691876f465738de1d5513acb3089c4c2d168c1a1 |
| plan.json | 8148c6d520ccf71cd9dfc9f1e7b723ed5337fc6e0edf19a65fd5f520813cf6b9 |
| approved profile receipt | 40647d0e4ac4e6b891439c73d2b7affbc73ab7b08315ce6070c60481b9029bb5 |
| export-options | 271a9f72db81e4b79a92020b1eb7ed20517b00278c7b517e0f80dec887cbf3f1 |

После native первоначального proof независимый reviewer подтвердил
same-server pseudo-path overlap. Поменялась только чистая проверка
topology и raw approval/fixture metadata, не физический child или
mount/FD операции: финальный preflight SHA
db082569f3f018749b9661f8c0c90cc927aeed80b37cc3efcadd45ee9781a519;
embedded append program SHA
02f2dfa6e29e7376d2944d9389e55bd55b916b1df05acebba65d3ec73ddfb3b3.
RED 3 exact failures (same endpoint distinct pseudo paths, missing
attestation, old offline RO at enrollment), GREEN stricter checks;
не повторяли уже завершённый native физический сценарий ради pure delta.
Финальный fixture SHA cc97927f9dcb33388b0ddfa60dbde4ddfaf778cb209b662650a7c8c4ceaca602.

## Backup/update reference-only fence

Новая v3 application external reference evidence содержит exact combined
authority, прежние независимые NFS RO refs (может быть пусто) и отдельный
nfs_append_sources с exact nfs-append-v1 identity, contents=reference-only.
Не включает содержимое NAS. Pure trusted coordinator helper проверяет
exact paired mounts/writer spec и closed admission, retired generation,
all children actually reaped, zero unresolved operations, source identity
и authority. Fence runtime proof не переносится из архива и не принимается
из user input: реальное acquisition должно быть в signed host/PG gate.
Старые recovery path отказывают v3 до подключения полного coordinator,
не воспринимают wrapper как локальный byte source. В v1/v2 archive
formats ничего не меняется. Никакого отката NAS содержимого через DB
restore и автоприменения старых publish intents.

## Проверки и следующий этап

Python targeted: 27 host (15 новых v3, 12 v2), 20 recovery (6 v3,
11 v2, 3 restore coordinator), 44 signed worker/compatibility. TS targeted
98/98 включая новый v3 reader VFS ro/superblock rw и прежний writer/v2;
lint 0 ошибок, backend build успешен. Native evidence выше. Полный общий
backend suite не запускали в этом изолированном host layer.

Осталось для пользовательского приложения:
1. Интегрировать signed activation journal/combined authority для raw
   v3 approval + existing v1/v2 + writer service; совместимость
   rendered Compose, health/readiness и lifecycle writer generations.
   Реальный PG migration/admission/drain и trusted generation retirement
   с закрытием всех старых процессов. Пока guard не снимается.
2. Реальный отдельный v3 reader worker/adapter/index, no-stage/pending FH
   visibility (уже есть pure policy), ACL + upload create-only API/UI.
   Старый v2 не используется для RW export.
3. Подключить v3 reference-only coordinator и настоящий durable
   write fence к backup/restore/update; unresolved stage/intent hold
   без автоматического удаления. Проверить stock signed transition.
4. Actual pinned Node24 Alpine/musl Docker+PG+HTTP mixed proof, real
   writer outage/close/recovery и idle/no-overlay compatibility.
   Только затем обычный signed TEST, отдельно разрешение PROD.

Никаких публикаций или изменения действующих сервисов в этой ветке.
