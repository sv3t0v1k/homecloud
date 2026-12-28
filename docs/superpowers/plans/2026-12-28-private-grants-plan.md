# Private grants Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Authenticated read-only sharing without copying original files or granting owner capabilities.

**Architecture:** New private-share module with separate grant authority and read credentials, reuse secure original-read path only after scoped admission; integrate existing design primitives and strict recovery schema gates. Keep owner/public/external semantics unchanged.
**Tech Stack:** NestJS/TypeORM/PostgreSQL 16, TS/React/Vite/Vitest, Python restore gate, Linux ext4.
**Spec:** docs/superpowers/specs/2026-12-28-private-grants-design.md.

## Global constraints
- Base a9a532f2fcad6a03cc023246ca90e4898794588e; no production/server mutation. READ grants only, quota owner only, no NAS/version access/public capability reuse.
- Every new request checks authenticated intended recipient, live grant and owner visibility; no owner impersonation or bypass. Secure open under admission transaction. No arbitrary path in DTO or secrets in URL.
- Revocation permanent for grant ID; regrant new ID. Owner account deletion blocked until explicit revoke; recipient deletion never deletes other users' files.
- Keep existing signed/backup/restore/CI; 62/39 historical exact. Test first and commit focused steps; no new dependencies unless necessary.
- Owner-generation isolation and shared UI tokens; 320/390/620/1360. Existing preview only if actually supported; don't fake current state.

## Review focus
- Recipient swaps grantId/fileId/folderId and requests sibling outside root: all read endpoints deny and list excludes.
- Race owner trash/move/replace, grant revoke, account disable/delete with read admission: no new access after commit, active viewer rechecked; no bypass via renewed cookie/range.
- Credential from prior user/previous grant/session cannot be reused; no use of owner routes, tokens not leaked, cross-origin rejection and bounded resources.
- Recovery with earlier schema and actual catalog restored: exact known historical migration and schema, strict new schema, rejects tampered columns/index/checks.
- Owner/recipient switch while metadata or data pending: no stale rows/requests, no owner analytics or mutations.

### Task 1: Schema and grant authority
**Files:** create backend/src/private-sharing/{private-sharing.service.ts,private-sharing.controller.ts,private-sharing.module.ts,private-sharing.postgres.spec.ts}, backend/src/migrations/1792834400000-CreatePrivateShareGrants.ts (adjust related separate migration only if required). Register module, DTO allowlist; update restore gates/tests and historical schema. 
**API contract:** POST /private-shares {fileId:number,recipientEmail:string}; GET /private-shares/outgoing?fileId=; DELETE /private-shares/:grantId; GET /private-shares/incoming?cursor=&query=; GET /private-shares/:grantId/children?folderId=&cursor=&query=. Return typed, bounded pagination {items,nextCursor}; grant row {id,ownerName,recipientName?,fileId,folderId?,name,isFolder,mimeType,size,updatedAt,createdAt,revokedAt?}; no internal paths/token. If recipient email is displayed only in owner's outgoing row, using DTO projection. Canonical IDs, exact normalized email. Grant authority internal authorize(grantId, recipientUserId, fileId, manager) checks both users and root visibility; folder child query only direct parent under root and verified mirror. 
- [ ] RED real PG tests create, duplicate idempotence, wrong owner/self/inactive/email, listing isolation, direct child/mirror conflict/moved descendant, soft-delete, revoke/regrant.
- [ ] GREEN implement scope locking + DTO + pagination + appropriate uniqueness and limits; prove query bound.
- [ ] RED fixture restore gate migration exact old and new, tamper; GREEN strict schema and migration catalog, actual PostgreSQL dump/replay. Commit.

### Task 2: Scoped read admission and native streams
**Files:** private-sharing read capability/service/controller files and real PG + HTTP tests; reuse secure storage/files stream helpers, existing safe preview probe or adapter. 
**API:** POST /private-shares/:grantId/files/:fileId/prepare with purpose 'download'|'preview', JWT + auth family, response opaque sessionId/contentPath/metadata; no token returned. GET/HEAD /private-shares/:grantId/files/:fileId/:sessionId/content HttpOnly scoped cookie; renew & close for preview with current recipient session. If native download design uses separate prepare/handoff path preserve same-origin cookie-only and bounded resume/if-range; coordinate exact API via frontend API adapter and document. Any preview conversion endpoint uses same grant checks before delivering bytes and no unsafe original type.
- [ ] RED HTTP+PG wrong credential, copied URL, guessed ID, resume/range/revoke/disabled/restored moved-out, auth-family logout, owner/current content fingerprint change, limits, disconnection/no descriptor leaks; native attachment actual fixture SHA/range.
- [ ] GREEN separate credentials and live grant under admission; no owner token, no owner recent ledger writes. Valid preview uses safe existing renderer/admission; unsupported affordance absent. Commit.

### Task 3: Account deletion boundary
**Files:** admin-user-deletion.service.ts and tests, account management controller/read-only aggregate UI contract; private revoke-all admin endpoint guarded by current admin/locking, action confirms scope explicitly. 
- [ ] RED PG deletion with outgoing active grant blocked prior to journal/storage cleanup; explicit admin revoke removes access then existing deletion flow; recipient deletion preserves original; race with grant creation and timeouts.
- [ ] GREEN conflict code PRIVATE_SHARES_ACTIVE, admin action explicit no file browsing, no automatic transfer or deletion. Commit.

### Task 4: UI
**Files:** frontend/src/private-sharing/*, frontend/src/sharing/ShareDialog.tsx, route/root entry integration in existing App/FileBrowser, account admin deletion UI, typed adapters, tests; use canonical Liquid Glass controls, existing preview components and separate scope transport. 
- [ ] RED Vitest: tabs and public unchanged, strict form/disabled states, recipient row owner/name and actions based actual capability, browse back/root/refresh/filter, revoked/403, hover only preview, owner switch while pending, no mutation or hidden public share.
- [ ] GREEN show two modes; exact-email POST; outgoing owner list/revoke; separate received workspace with only safe actions. Admin explicit revoke before owner deletion. Reuse shared components, no second theme. Commit.
- [ ] Full frontend lint/build/test + four viewport synthetic browser tests, three accounts, 320/390/620/1360.

### Task 5: Integration qualification
- [ ] Full Linux PG16/ext4 backend lint/build/tests, actual migration advance, strict recovery old/current replay and tampered catalog rejection. Actual signed runner copy/recovery qualification.
- [ ] Independent security and functional review, targeted fixes TDD plus full regression. Changelog, DESIGN, roadmap and evidence update only after exact tests.
- [ ] Report exact commit and results. Do not push or deploy until root confirms qualification and user authorization; no PROD.
