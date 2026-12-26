# Storage diagnostics implementation plan

**Goal:** Read-only private admin overview of local volumes, NAS and upload workflow evidence.
**Architecture:** existing root authority → separate statfs worker; existing NAS probe → cached aggregate observation; existing successful commit boundaries and HTTP completion → bounded process-local telemetry; authenticated/coalesced GET → LG2 Settings section.
**Tech stack:** NestJS/TypeScript, PostgreSQL aggregate SELECT, Node worker_threads/statfs, React.
**Spec:** docs/superpowers/specs/2026-12-26-storage-diagnostics.md

- [x] Test fixed-window telemetry (startup, repeat/expiry, category allowlist), capacity mapping and deadline/coalescing. Implement only passive metrics and safe statfs lane.
- [x] Test live admin/session authorization before/after cached data, DB degraded states, NFS aggregate without probe, HTTP private GET. Implement controller and service; no mutation endpoints.
- [x] Test admin-only settings tab and loading/partial/unavailable/error displays; render real browser synthetic snapshot with existing CSS. Build and verify relevant existing paths.
- [x] Update draft changelog and runbook with exact semantics/limits; commit isolated cumulative branch, no push/deploy/release.
