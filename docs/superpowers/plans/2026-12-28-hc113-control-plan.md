# HomeCloud 1.1.3 — Implementation Plan
> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development or superpowers:executing-plans; test-first.

**Goal:** единый центр передач, персональный менеджер публичных ссылок, история диагностики.
**Architecture:** три независимых workstream на exact TEST e425cd3, integration via reviewed commits. Transfer queue remains canonical; sharing owner-specific; diagnostics bounded process-local measured sources persisted independently.
**Tech stack:** React/TypeScript, NestJS/PostgreSQL, existing Docker/Linux integration and signed TEST.
**Spec:** docs/superpowers/specs/2026-12-28-hc113-control-design.md

## Global constraints
No collections or Cmd+K. No code drift from DESIGN.md or permission changes. Existing APIs backward-compatible. No PROD/TEST writes without release qualification and separate rollout. No synthetic measurements presented as actual. Respect owner-only data and no secrets in logs. No new dependencies unless necessary.

## Review focus
- Owner switch/expired credential during in-flight transfer or request: clear state, prevent stale response.
- File uploaded bytes 100% but durable commit unresolved: show saving, not success.
- Native browser download handoff not completed: no progress or completion claim.
- Share expired/revoked/object deleted/library inaccessible: fail closed, no reusable URL for inactive or hash-only.
- Telemetry restart/clock shift/incomplete bucket/failed sample: null gap, no duplicate counters and bounded retention.

### Task A — transfers UI
Files: frontend/src/app/App or App.tsx (actual owner), frontend/src/files/FileBrowserPage.tsx, shared dedicated modal component and tests, upload-dock.css.
- [ ] RED: opening from global owner scope preserves route, selection, queue state; pause/resume; durable wait honest; reduced motion.
- [ ] Green: reuse canonical queue + row manager, one entrance desktop/mobile, no extra queue; external registrations only reliable and route-safe; native downloads handoff labelled.
- [ ] Verify own focused tests, existing upload/resume/owner tests, lint/build, synthetic desktop/mobile.
- [ ] Commit task branch.

### Task B — personal links
Files: backend/src/sharing existing controller/service/evidence, separate management DTO/query, external library link integration contract; frontend sharing modal/API/test. No AccountDialog modifications unless agreed with integrator.
- [ ] RED owner isolation/expiry/limit/revoked/soft deleted/disabled and paging; token hashes never disclosed; no recoverable external raw token.
- [ ] Green add bounded owner-only management listing, existing revoke authority, no fake counters; UI search/status/actions, confirm, canonical modal entry.
- [ ] Verify PostgreSQL integration and frontend focused/revoke/owner cases.
- [ ] Commit task branch.

### Task C — diagnostics
Files: backend/src/diagnostics existing controller/service, independent bounded sample writer and migration as needed; frontend/src/account/StorageDiagnosticsSection.tsx/CSS/test.
- [ ] RED gaps, sampling delta/restart, retention, admin double auth, failed persistence not blocking upload, no fake zeros.
- [ ] Green time-series API and history chart, no host privileges; explicit CPU process/RSS, null missing values.
- [ ] Verify real PG and Linux, admin route/no-store, frontend responsive/accessible chart with legend and axes.
- [ ] Commit task branch.

### Integration
- [ ] Review each commit independently and reconcile only explicit overlaps.
- [ ] Full backend Linux and frontend; build/lint, security tests; browser all specified widths including narrow Mac; migrations qualified backup/restore.
- [ ] Update README, CHANGELOG, ROADMAP, PROJECT-STATE with evidence not forecasts. Submit review, then separate signed TEST if authorised. No PROD by default.
