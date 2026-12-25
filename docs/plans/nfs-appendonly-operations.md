# Durable операции NFS RW, изолированный блок

База 1be761eecb01435908afba57d7c96764e9d30765. Никаких изменений TEST/PROD,
регистрации API/конфигурации или production migration; отдельная draft
таблица и контракты. Старые local v1 и RO v2 неизменны. Новый блок не
объединён с опубликованным релизом и не разрешает пользовательскую запись.

## PG и admission

- DB row фиксирует immutable owner / source identity / operation UUID /
  stage name / final name / size / SHA; idempotent reservation до CREATE.
  Concurrent same request возвращает ту же row, разные owner/source или
  изменённые параметры отказывают без раскрытия чужой записи.
- State reserved → prepared → publishing → done. Revision CAS под короткой
  транзакцией; один durable claim на операцию, не глобальная очередь.
  Prepared receipt структурно связана с reservation, immutable publish
  intent включает точный FH и ACL admission. Authorization callback
  выполняется внутри короткой DB-only транзакции. Никаких NFS I/O в SQL lock.
  CREATE тоже требует доверенной DB-only ACL/quota/maintenance проверки
  каждый раз, в т.ч. после verified missing; отсутствие callback = отказ.
  Резервация DB metadata сама не даёт разрешения на запись.
- Stage и LINK admission расходуются ДО dispatch. В случае потери ответа
  нельзя запустить CREATE/LINK повторно, пока exact inspect/reconcile и
  actual child reap не подтверждены. Missing stage может заново разрешить
  CREATE только с новой проверкой admission. Partial/unknown/conflict
  сохранены, без удаления stage/final. LINK retry только после
  retry-exact-intent и новой DB ACL admission при том же intent digest.
- LINK admission привязана к конкретному worker generation. Если процесс
  сменил поколение до использования admission, новое поколение обязано
  reconcile и заново получить ACL разрешение, не использовать старое.
  Intent не заменяется; final/stage/bytes остаются неизменными.
- Reconcile done принимает только actual child close witness и связанный
  receipt (claim, owner, operation, source, intent digest). Malformed,
  cross-claim, nonzero exit, timeout, overflow = unknown outcome, никогда
  done. При реальном выходе worker разрешается восстановление, не слепой
  повтор. Не передавать JSON user request как worker receipt.

## Ограниченный процессный fence

Supervisor Node запускает отдельный child без shell, с bounded metadata
(64 KiB input/output) и timeout. Actual close после process exit/stdio,
не только kill или timer, создаёт внутренний неизменяемый witness (WeakSet;
копия/JSON не является свидетельством). Hard-blocked child держит slot и
durable claim до реального reap. Independent operation может выполняться
параллельно. Никакого общего file queue, пока не подключён отдельный
ограниченный per-source writer pool.

One-shot внутри generation: claim ID расходуется ДО spawn, spent set и
per-operation high-water revision не стираются по TTL/close. Даже если
первый receipt ещё не записан в PG, повтор claim/revision отклоняется.
Память ограничена 100k claims/generation: будущий host обязан планово
drain/retire generation до границы, не эвиктить spent IDs. Runtime gen
private field. После crash old durable claim не освобождается по времени;
только заранее внедрённый доверенный host verifier (не callback от
пользователя) может удостоверить, что прежнее поколение окончательно retired,
ни один child/descendant не жив и больше не будет запущен. Verify вне SQL
lock, затем CAS exact claim+revision. Здесь реальный host verifier ещё
не реализован; tests инъецируют положительный/отрицательный contract.

Future worker spec должен быть фиксированным signed executable, exact
claim/intent IPC, без произвольного spawn target/args из UI. Нельзя
позволять worker порождать NFS descendants вне управляемого поколения.
Direct close witness доказывает конкретный child, не произвольное дерево.
Full file streaming/backpressure, per-source cap, hard outage product
supervision потребуют следующего отдельного блока. Не считать текущий
metadata transport полной NFS загрузкой.

## Отдельная v3 read projection policy

После актуального remote worker descriptor proof, в одном коротком ACL
DB snapshot запросить полную source-bound pending visibility (только
FH unfinished prepared/publishing, без private names/owners). Policy
отказывает при неверном источнике/неполной выборке, marker/staging
компонентах пути, FH и ancestor aliases, неподтверждённой ancestry.
Regular files только nlink1, а exact unresolved own FH скрыт даже при
nlink1 после unlink до durable done, включая aliases. При name conflict
чужой уже существующий file FH не скрывается. Source profile нельзя
менять пока unresolved operations не выведены безопасно.

Не подключать один RW export через существующий RO v2 reader: его
правила не знают .homecloud-nfs-staging. Host должен запретить overlap
export и использовать отдельную v3 signed RO projection/worker. Private
stage доступен только доверенному service UID, hard link aliases
файлов nlink2 запрещены, directory aliases FH/ancestors исключены;
arbitrary привилегированный NAS admin вне trust model.

## Проверки

Mac, отдельный PostgreSQL 16.15 Homebrew (Unix socket private temp
cluster, listen_addresses пуст, fsync=on, synchronous_commit=on):
- 9 PG tests: concurrent reservation/claim CAS, owner/source separation,
  rejection of forged and replayed receipts; rejection of staging without permission;
  missing, prepared and partial stages; lost LINK ACK, reconcile + fresh ACL, different worker generation,
  trusted orphan contract, source-bound pending visibility.
- 4 tests с реальными Node children: witness после actual close, timeout
  + independent operation, bounded reply/foreign generation, spent
  claim/revision после close. Reviewer независимо воспроизвёл старую
  повторную отправку claim; RED сохранён, исправление GREEN.
- 18 policy tests: name/FH/ancestor/pending guards, nlink, разрешение
  unrelated final и fail-closed incomplete source evidence.
- 153/153 в 10 targeted suites (122 предыдущих + 31 новых), lint 0 ошибок,
  backend build прошёл. Полный общий backend suite не запускали для
  незарегистрированного draft. Никаких NFS/VM/гитхаб операций в этом блоке.
- Draft table.drop проверен, socket+postmaster сняты. Отдельный PG
  остановлен, fixture evidence сохранено.

SHA256 logs:
| Witness | SHA256 |
|---|---|
| isolated postgres.log | 4daaeaa959815480586be8ca287db618f1f26dd187a4ae7071068052ed17ac48 |
| operations RED | 79249d4c8a4900c61b6eeac794cf0f3754a06870a54fb8e93c3204a6690764b7 |
| generation RED | f991f45e8e6cd927bdb4b62b42a7e1e7b1ace1bf6a65492a750bd02e9ac0ef59 |
| stage admission RED | dfec6ed116895d86601e69789dbff9f5c52cc6a0e5621afbed5dc5316ab4bfd4 |
| one-shot dispatch RED | 8d2bb183f8378829c35eba27683484b3b5db041d3ab1f35e83fb7cb089d60635 |

## Следующая интеграция

1. Реальный pinned writer entrypoint + bounded IPC/body streaming,
   per-source slots, exact host generation retire/reap proof, только
   private RW bind в изолированном writer. Не держать SQL locks при NFS.
2. Signed v3 enrollment/RO projection и отдельный индекс/reader,
   enforce этой visibility policy во всех list/preview/download/share
   без утечек UI. ACL+quota+maintenance callbacks, owner create-only.
3. Production migration, backup/restore/drain с unresolved-intent gate,
   reference-only NAS content, операторская работа с partial/conflict
   только по доказанной identity. Не rollback NAS через DB snapshot.
4. Actual pinned Node24 Alpine/musl PG/HTTP/Docker mixed acceptance,
   loss/restore/reconcile/ACL, и только потом подписанный TEST UI update.
   Отдельный PROD approval. Никакого overwrite/delete/move/guest.
