# Управление внешними библиотеками — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax.

**Goal:** Реализовать явный режим управления без замены оригиналов, с восстановимой корзиной, для локальных дисков и доверенного NAS.
**Architecture:** Backend остаётся read-only. Выделенная непривилегированная authority с собственным журналом работает непосредственно с проверенным ext4/XFS корнем; NFS читает этот же корень, а операции выполняются через аутентифицированную серверную authority.
**Tech Stack:** Linux amd64, Python 3 (stdlib, ctypes native syscalls), Node/Nest/TypeORM/PostgreSQL, React, TLS, systemd/Compose.
**Spec:** docs/superpowers/specs/2026-12-27-external-library-write-management-design.md

## Global Constraints
- Не менять существующие v1/v2/v3 профили и не выдавать новые права автоматически.
- Не использовать обычный rename или copy-delete fallback. Только Linux RENAME_NOREPLACE; никаких версий NFS, overwrite, cross-volume transfer, постоянного удаления/auto-purge.
- Хостовый allowlist, отдельный root identity, защищённый скрытый trash, эксклюзивный контроль записи. Любое неоднозначное состояние блокирует изменения.
- Не расширять полномочия backend, внешнего ingress или NAS по умолчанию. Не трогать PROD и чужие данные.
- Тесты до кода; AGENTS.md; независимый аудит security и штатное обновление TEST только после отдельного разрешения.

## Review focus
1. Два разных запроса на одно имя и потеря ACK после rename: победитель один, исходный файл второго не изменён.
2. Устаревший путь, подмена inode, symlink/переход на другой FS: никакой мутации.
3. Смена прав, скан и отключение при pending journal: не допустить новую операцию или публикацию stale index.
4. Перемещение папки с закрытым потомком: не повысить доступ, не перенести права по одному имени.
5. Корзина не видна через индекс, гостевые ссылки, preview или прямое скачивание; восстановление не перезаписывает.

### Task 1. Native authority
Files: deploy/library-manager/authority.py, test_authority.py, runbook.
Interfaces: Authority(root, journal, pinned_identity) exclusively owns one source. execute(request) -> {operationId,state,identity}; request contains operationId (UUID), operation (mkdir/move/trash/restore), source (path array or null), destination (path array or null), expected source identity and parent identity, revision and generation. Only trusted coordinator may supply requests; root and trash paths are host configured. inspect(operationId) returns terminal/pending/ambiguous state, never retries an unknown mutation. Identities must be based on verified local statx inode/birthtime and mount identity; use explicit source binding, avoid relying on NFS client inode equivalence.
- [ ] Write Linux tests for no-clobber rename, duplicate retry, changed source, protected trash, path validation, symlink, nested mount, missing root, mkdir, restoration conflicts, fsync, interruption pre/post syscall and journal restart.
- [ ] Run python -m unittest with tests named test_authority; prove failures before implementation.
- [ ] Implement descriptor-relative openat2 (RESOLVE_NO_XDEV|NO_SYMLINKS|BENEATH), statx identity, mkdirat and renameat2 with RENAME_NOREPLACE. Journal durable intent before mutation and exact result after fsync. No direct unlink of user data. Enforce exclusive writer root deployment, reserve trash basename and journal outside user access; fence ambiguous and restore only recorded trash entries.
- [ ] Run on isolated genuine Linux ext4, add tests on XFS where available; prove no-clobber and exact SHA.
- [ ] Commit task paths in Russian. Do not activate service.

### Task 2. PostgreSQL admission and catalogue
Files: backend/src/migrations/1792834000000-ExternalLibraryManagement.ts, library-access.ts, library-store.ts, external-libraries.service.ts, library-navigation.ts, management/management-admission.ts and PostgreSQL specs.
Interfaces: canManage(folderId,userId) default-deny with read; canManageSubtree source and destination and all descendants, prohibit ACL-bearing moves if subtree policy cannot be preserved. Separate manageUsers policy with source capability, expected identity, revision, generation; browse canManage boolean only when live authority verified. Persist operation UUID, library/source identity, actor, source/destination paths and identities, revision, generation, phase in SQL. Admission returns exact trusted authority request, preflight must refetch active auth, all path constraints and lifecycle, operation conflicts under library lock. Pending operations fence index, disable, upload, update; publish index only after durable receipt and fresh scan. Stale identity links/favorites fail closed; restore only identity-bound same path and valid current permission, never transfer authority by name.
- [ ] Add failing ACL inheritance/denial and fresh real PG migration tests (existing db fixture and migration registry); no grant on upgrade, guest deny; pending operation disables conflicting mutations.
- [ ] Implement migration, query, parser, service and fencing; no external API mutation until transport proof; historical migration untouched. Update schema backup/recovery preflight.
- [ ] Run targeted Jest/PG, lint, build; commit.
 
### Task 3. Transport and enrollment
Files: deploy/library-manager/server.py, integration/test_server.py, signed profile/deployment generator and worker, new backend management-client.ts, controller plus tests.
Interfaces: mutual TLS with pinned peer cert and fixed host-approved endpoint; only bounded JSON operation envelopes and inspect, no arbitrary path endpoint. Local service Unix socket with private permissions or identical pinned mTLS. Profile verifies same exported root with independent marker/identity; read-only projections do not expose private trash; enroll only exclusive RW authority and coordinate append admission (no legacy alternate writer). Service absent, wrong certificate, stale generation or root -> disabled/error. DB admission creates pending before dispatch; receipt validates exact id/identity/phase and reconciles index; lost ACK inspect, never replay unchecked. Operation endpoints POST /external-libraries/:id/manage and GET /external-libraries/:id/manage/:operationId, GET /external-libraries/:id/trash; JWT, no guests. Body {operationId,operation,sourceId?,destinationFolderId?,name?,trashId?,expectedGeneration}; server translates IDs to bounded paths, not client path. Admin policy manageUsers and read-only capability view.
- [ ] Tests: TLS mismatch, unapproved endpoint, root marker mismatch, transport timeout, replay, malformed request, NFS client ROS and server no-clobber, mount/remount, host updater compatibility.
- [ ] Implement and run on separate isolated native Linux test NAS and client; verify no port or root change to existing VM100/104. Sign payload only after compatibility proof.
- [ ] Commit and document prerequisites; if real NFS authority identity or durability proof cannot be established leave feature unavailable and report blocker.

### Task 4. UX
Files: frontend/src/external-libraries/{ExternalLibrariesPage,LibraryDirectory,LibraryFolderDialog}.tsx, matching API/types/styles/tests; actual file paths confirmed during implementation.
- [ ] RED tests: management capability false -> existing UI same; true -> new folder, rename, move only authorized folder, trash and restore; conflict dialog no overwrite; transfer pending and retry state; mobile/desktop.
- [ ] Implement transparently with Liquid Glass design system; use separate management permission; read/add/manage mode badge; no permanent delete, no NFS versions; guest remains unchanged. API only via trusted backend operation IDs, not user path.
- [ ] Full targeted frontend test, lint, build, snapshots 320/390/820/1360; commit.

### Task 5. Full qualification
- [ ] Native race and crash tests on real Linux and PostgreSQL migration/backup/restore; test NFSv4.2 real mounts and isolated NAS server with explicit root policy, test stale links/ACL, all hashes before/after; document actual failures.
- [ ] Full applicable regression, lint/build, independent security/functional review, fix findings, final diff/status, changelog and runbooks.
- [ ] Evidence from native Linux + user walkthrough in browser; only then propose PR and signed TEST roll-out, user presses button as requested. No PROD/RELEASE.
