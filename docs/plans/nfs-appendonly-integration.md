# Интеграция NFS append-only

> **Для исполнителей:** TDD и независимый review каждого критического слоя; никакой публикации частичной функции.

Цель: создание нового файла в явно утверждённой NFSv4.2 upload directory с независимой RO-проекцией; никакой перезаписи, удаления пользовательского файла, move или гостевой записи.

Контракты: [host](nfs-appendonly-host.md), [writer](nfs-appendonly-writer-ipc.md). v1/v2 без изменений, исторический upgrade из подписанного 1.1.0, только isolated ветка.

## A. PostgreSQL и admission

- [ ] Canonical `ownerId`: decimal string 1..2147483647 at trusted app/worker boundary, integer DB column, operation/claim/generation remain UUID; no deletion cascade of unresolved records. RED validation/replay/isolation tests, then implementation.
- [ ] Migration #52 immutable schema, exact restore catalog compatibility 51→52, deny unresolved rows for ordinary archive and downgrade; own PostgreSQL fixture (no live DB). Preserve unresolved records on user removal. Record timestamps and index pending stage handles/source owner budget.
- [ ] Trusted DB-only owner auth/session family + library source/target revision + existing ACL (role upload explicit, same directory FH) + admission limits. Reserve takes existing shared maintenance lock, rejects new reservation while paused; authorized existing operation completes under drain; stage/raw LINK recheck current owner and ACL, no remote work under transaction. CAS remains as reviewed. Pending all nonterminal incl held count for manual site and updater drain. Distinct ops independent, no global whole-file queue. Test actual PG concurrent pause, ACL revocation and no writer mutation opened on denial.

## B. Reader (independent worktree)

- [ ] Explicit profile v3, pinned RO mount ID + exact root/marker/stage/target FH. Worker never exposes private stage or marker (including aliases), root shadow and path rechecks. pendingVisibility proof before/after remote read and before index publication; no remote I/O under SQL locks; preserve v2 APIs/read limits. Favorites, preview/download stale identity, ACL and outage regressions via synthetic native NFS.

## C. Host: lifecycle and recovery

- [ ] Signed activation journal and combined authority; approved paired launch spec only. No automatic migration or adoption. Exact writer image/entrypoint/capless/runtime bind, generation lifecycle retirement proof (stop old exact container/cgroup, prove all descendants gone, no future launches; stale socket cleanup only afterward). Host liveness/readiness independent of NAS.
- [ ] Freeze new reservations via existing shared admission fence, pending=0 before retiring verified writer, no orphan claim acceptance without trusted proof; backup/restore/update reference-only v3 include same profile/source authority, refuse restore through unresolved operation or profile change. Native pinned Node24 Alpine/musl Docker+PG combined synthetic fixture and old no-overlay update.

## D. Owner UI/API (independent after A contract)

- [ ] Explicit approved target only; full SHA and bounded bytes, stable operation UUID for retries; clear conflict/uncertain state, exact recover/reconcile, cannot overwrite. Use existing file-picker/upload queue design and admin permissions. New write source opt-in only after host v3 activation. No guest/public deposit, move, remove, replace, hidden staging UI. Browser tests on desktop/mobile and HTTP/PG end-to-end.

## E. Single final acceptance

- [ ] Merge reviewed exact commits once, native mixed HTTP/PG+NFS synthetic export, existing same-name unchanged and one new file, actual lost ACK/outage/reboot/recovery, stage invisible/ACL, maintenance backup/restore, unchanged local v1 and RO v2, no changes to user data. Signed publication separate explicit parent/user approval.
