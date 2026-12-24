# Изолированное ядро добавления файлов в NFS v3

База 791b54590b492cb9df0154f29c60030968507587. Исследовательский native spike
a6da55c263f40f23ea0596490325ed604cc2705f лежит отдельно. Ветка ядра НЕ
зарегистрирована в API, migration registry, Compose, host updater или
native/build.sh. Никаких изменений существующих local v1 / RO v2, TEST или
PROD. Это proof ядра, а не поддерживаемая функция.

## Реализовано

- Строгий отдельный v3 nfs4-appendonly: root/marker (FH и SHA), private
  staging FH, один явно утверждённый непосредственный upload-directory FH,
  service UID1001:GID65533; отдельный RW mount contract
  hard,NFSv4.2,lookupcache=none,nosuid,nodev,noexec. Не использовать как
  разрешение произвольного пути или автоматического подключения NAS.
- Immutable reservation, prepared (точный FH), publish intent с digest
  binding operation/owner/source/stage/final/bytes/admission. Положительные
  evidence отделены от unavailable. Эти объекты ещё НЕ являются БД,
  разрешением ACL или долговечной записью. Caller обязан сохранять
  резервацию ДО CREATE, prepared после fsync и publish intent ДО LINK,
  с единственным активным worker и новой ACL-проверкой.
- Синхронный worker core для отдельного процесса. Stage streaming <=2 MiB
  на порцию, SHA полного источника и независимый readback, O_EXCL stage
  0600, fsync stage и каталога. Точный FD-bound LINK без замены;
  нет rename/truncate/final unlink, guest uploads, arbitrary write paths,
  overwrite/delete/move. Wrong/foreign FH не читается целиком.
- Reconcile только exact FH/SHA/size/nlink; после unlink собственной
  stage закрываются ВСЕ file FD, затем fsync stage + свежая проверка
  final nlink1 и полный SHA. При неизвестном результате сохранить intent,
  не перезаписывать или удалять final. Повтор terminal идемпотентен.
- Recovery при lost prepare ACK до durable Prepared: только candidate
  inspection exact ранее сохранённой reservation и при exclusive
  operation fence/истинной private stage, предыдущий child reaped. Полный
  SHA, FH, UID/GID, mode0600, nlink1, file+dir fsync и свежая named proof.
  Иначе hold, verified ENOENT отдельно missing. Никакого auto-adopt
  чужого имени/содержимого, без удаления partial stage. Только после
  durable записи candidate и новой ACL возможен publish intent.
- Authority повторно разрешает stage/target и marker name после content
  proof, затем fresh absolute root+mount visibility. Перед mutation
  проверяет последний pinned и fresh named descriptor относительно
  полного хэша; никакого доверия уже скрытому mountinfo row. Обязателен
  controlled namespace: POSIX LINK не может атомарно исключить произвольного
  привилегированного NAS admin, меняющего топологию между syscalls.

## Проверки

Mac: RED/GREEN profile/intent, worker, deferred unlink, pre-intent recovery,
late root/marker/target replacement, late source bytes/stage-name and
pre-cleanup bytes. 122/122 targeted (61 новых, 61 ранее существовавших
NFS profile/core/client/supervisor), новый TS lint 0 ошибок, backend
npm run build успешно. Полный backend/PG suite на этом не подключённом
ядре не запускался. Независимый reviewer воспроизвёл реальные TS side
effects с поздней подменой до исправления (LINK уже создавал final, хотя
post-check отказал); после исправления linkCalls=0, final отсутствует,
FD закрыты.

VM9110 hc110-nfs-lab, Linux x86_64, ext4/sync NFSv4.2 root_squash, namespaces
network + mount, только veth 10.77.0.1/30–10.77.0.2/30. glibc addon
собран gcc -std=c11 -O2 -fPIC -shared -Wall -Wextra -Werror, Node18.19.1,
cap-drop ALL/NoNewPrivs, UID1001:GID65533. Реальный race двух Node writer
одного final имени: один LINK, другой EEXIST. Существующий sentinel
неизменён. Lost prepare ACK requalified, incomplete stage retained,
lost LINK ACK reconciled, exact SHA содержимого, final nlink1,
repeat terminal idempotent. Local underlay denied до/после mount,
symlink/bad FD refused.

Первый запуск доказал race, но тест ошибочно дописал PASS к child receipt.
Во втором реальный NFS выявил deferred silly-rename: stage unlink при
открытых FD оставлял nlink2 до их закрытия. Не ослабляли проверку; сужены
FD scope + retained RED regression. Третий запуск на точном исправленном
ядре exit 0, NFS_APPEND_NATIVE_CORE_PASS, NFS_APPEND_CORE_CLEANUP_CONFIRMED.
Независимый server-local аудит: 4 exact finals + 3 retained stages
(2 conflict, 1 incomplete), все nlink1, SHA всех payload совпали, иных файлов
нет. Нет mount, namespaces, слушателей 111/2049 в домашней сети.

Свидетельства synthetic VM:
| Артефакт | SHA256 |
|---|---|
| core-first/native.log | 072cfa6f1c13dd4e494e416474baa4d1d90a16a5fd414328cf7d0dfa64b79481 |
| core-second/native.log | 3c09ea0aa7d17c54021ad1d128cf15b35158068386f83e3a4c7ad4f8e9c34b01 |
| final/native.log | fe5d16a820191d4118915fa1d43971f812115126d8d0dc1518f769e9b8b4e8aa |
| native/nfs-append.c | 2d55eb1786dddf333e521e59002667f0627d717c8c6617211227e46b28332804 |
| native/nfs-append.node (glibc) | 0c256e4eae09ec5a6694eb0977163fa6f85ae35f40a489968901a374d00657ee |
| compiled worker-core.js | 0acf8f9a771ef2e4442492c21cabfadefbc9836912ef00ed5f520e8f9311560d |
| compiled intent.js | 2bf3319cfe332c6f6a6488707f20141bd28c06f946f56af91dde9de0e5f0b328 |
| compiled native-port.js | 8b4523a1098bcca698b6362a10bb3c2c0265c901dde8a526e30df82417b87cb1 |
| compiled profile.js | 336b7598f33255cd46f46161061076dde5fd7f5e065caf57171d63c95e56c0a6 |
| test/nfs-append-native.cjs | 043a84d190f1285892e71625bed322db84287265201b80fbf29a77b324e05887 |
| test/run-nfs-append-native-lab.sh | a7af1e5709d05b9d834bf66ef892c2365c29130737ae7e253ee11040c9129f16 |

Тест product core здесь выполнен glibc/Node18: exact pinned Node24 Alpine
musl build/runtime и default Docker seccomp ещё нужно пройти при встраивании.
Никакой гарантии arbitrary NAS, hard power-loss, произвольных concurrent
rename/delete, всеобщей поддержки NFSv4.2 RW. Native synthetic lab ранее
доказал 3.065s hard outage, same intent recovery, clean NFS restart
23.175s с persistent FH; writer product subprocess supervision ещё не готов.

## Следующий узкий integration slice

1. Durable per-operation row (PG, уникальные UUID/owner/source/stage,
   неизменяемые final name, size, SHA, профиль/ACL generation): reservation →
   prepared → publishing → terminal; неопределённые/конфликтные/partial
   hold отдельно. Сохранять reservation до CREATE и atomic admission
   publish intent до LINK короткими транзакциями, не держать SQL locks
   на NFS RPC. CAS state transitions, quota и deny новых writes при
   unavailable/maintenance. Истёкший lease НЕ доказывает гибель worker:
   не допускать новый stage/cleanup до actual reap прежнего child/изоляции
   старого поколения; повтор всегда тот же intent, не новое имя.
   Тестировать падения до/после DB commit и lost response. Удаление
   неизвестных partial/foreign stage не делать автоматически.
2. Отдельная v3 read projection, только подтверждённый источник.
   .homecloud-nfs-staging целиком исключить из index/list/preview/download
   по имени + FH/descendant, deny aliases, промежуточный final nlink2
   не публикуется. Byte-compatible local v1 и RO v2 остаются неизменными.
3. Bounded writer admission/IPC (только owner create-only), отдельный
   изолированный процесс с RW bind; API/reader не монтирует RW path.
   Stream backpressure + inactivity/total deadline, keep slot until reap,
   fresh authority, fail closed. Перед host enrollment никаких новых
   API-кнопок; без overwrite/delete/move/guest.
4. После этого signed v3 host enrollment (строго controlled directory/
   private staging, sync durable NAS, no overlap export), reference-only
   backup/restore + drain запрещают unresolved publish; собственный NAS
   backup отдельно. Actual Node24/musl/PG/HTTP mixed end-to-end, затем
   обычный signed TEST UI transition. Отдельный stock PROD approval.

В этой ветке нет этих integration изменений; нельзя выдавать core
за пользовательский RW релиз.
