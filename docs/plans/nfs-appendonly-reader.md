# NFS v3: изолированное чтение

База 61a2139665b691d56aa740f80c98be474b035a2c. Существующий v2 reader и local v1 сохраняют wire-формат, identity и семантику доступа. Новый signed v3 профиль поступает только из отдельного env `HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_SOURCES`; читаем readRoot и строго RO bind поверх RW superblock. Никаких изменений writer/PG migration/host, no production deployment.

- [x] RED/GREEN профиль и reader identity: отдельный type, стабильный каталог FH+scope; v3 stored identity `nfs-append-node-v1:<sha(FH)>:<sha(metadata-bound)>`. Не raw FH. Адрес writer никогда не используется reader.
- [x] RED/GREEN worker: имя staging, signed stage/marker FH и aliases/descendants недоступны; fresh root/marker/stage/target proofs per call; nlink>1 скрывается при перечислении (bounded metadata precheck in child, native strict read prevents races). v2 unchanged, 2MiB read cap.
- [x] RED/GREEN registry/SQL flow: отдельный v3 env и post-I/O pendingVisibility с текущей ACL/generation; scan filters page and final snapshot; browse/favorites/download reject hidden/stale binding; no locks across NFS, no schema churn. V3 local read only, no guest/write routes from this slice.
- [x] Actual PG/HTTP synthetic fixture (no live NAS), regress v2/local; build/lint, exact commit; integrated native Linux/NFS qualification separate.

## Результат локальной квалификации

* RED worker: v3 не принимался старым парсером; RED HTTP/PG: enroll v3 = 404. GREEN: 96/96, 9 suites, реальные JWT/HTTP + PostgreSQL 16 private Unix socket, включая v2, local favorite, navigation/store. Синтетический descriptor transport (не настоящий NAS).
* Новый target читается только через RO projection, source root/marker/stage/target FH проверяются заново. Worker не открывает staging descendants, отбрасывает aliases и nlink>1. Native linkedFile is only a bounded listing skip hint; original read FDs still require exact nlink1, O_RDONLY + mount proof, no C/native changes.
* v3 pending FH появляется после успешного remote proof: stale indexed row не попадает в browse, прежнее избранное недоступно, нативная выдача не отправляет байты; scan при появлении pending FH непосредственно перед публикацией оставляет прежнюю generation. Переход через user entry points проверен. Не держим SQL locks при NFS; fixture параллельно берёт owner/library FOR UPDATE NOWAIT/150ms.
* Cached pending set scoped to one RR SQL snapshot (favorites initial and final have separate cuts), no raw FH or remote path exposed on public API. Final scan uses parent-ordered map and complete pending cut (not O(n²) repeated 50k-element sets). Existing file identity metadata digest and v2 scope unchanged.
* Админка v3 по-прежнему read-only. Стандартные guest/deposit/write routes отказывают даже при устаревшем ACL; D отдельно будет добавлять owner create-only и точный подписанный upload target. Ни автоматической регистрации/активации, ни production DB migration, ни host change в этой ветке нет.
* Чистая сборка backend, штатные dist/main.js и dist/external-libraries/nfs/nfs-worker-entry.js подтверждены, ESLint изменённых файлов без ошибок. Native Linux paired read/write, actual host integration and signed TEST/update are separate acceptance gates. Temporary PG stopped; no live TEST/PROD or remote changes.

A/B integration: pure function `nfsAppendDirectoryIdentity(profile,handleSha256)` is temporarily implemented in nfs-reader-profile.ts to keep this branch independently buildable. A’s shared `nfs-append-directory-identity.ts` must replace this with a re-export of the identical formula after merge.
