# HomeCloud 1.0.3 — план внешних библиотек

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans.

**Goal:** Add an existing local directory as a read-only library with inherited folder permissions and no file copies.

**Architecture:** Keep external nodes and policies separate from managed files. The backend accepts only preapproved operator-configured sources and authorizes listing and download through the same policy. Index generations are published only after a complete scan of the verified source.

**Tech Stack:** NestJS, TypeScript, PostgreSQL, React, Linux.

**Spec:** [Design](../specs/2026-12-16-external-libraries-design.md)

## Global constraints and review focus

- No changes to existing PRs or the semantics of existing managed-folder sharing, uploads, quotas or backup ownership. Never write to the source. User identities come from authenticated sessions.
- No fallback directory, path supplied by API clients, hidden metadata in accessible parent listings, or reuse of an old grant for a replacement folder.
- Do not attach outputs to public sharing, global search or previews in this slice. Alternate filesystems and NAS require separate acceptance.

### 1. Permission model
- [ ] In `backend/src/external-libraries/library-access.spec.ts`, exercise deny by default, inherited access, private override inside a shared tree, explicitly open branches under closed parents, no leak of closed ancestors/siblings, and fail-closed unresolved folder identity.
- [ ] Implement `LibraryAccess` in `backend/src/external-libraries/library-access.ts` with `canRead(folderId, userId)`, `visibleChildren(folderId, userId)`, `entryPoints(userId)`. Its input is a validated server-side snapshot of folder identities and optional explicit rules.
- [ ] Run targeted Jest, lint and TypeScript. Commit before the next task.

### 2. Source verification, scanning and persistence
- [ ] Set up a Linux read-only source boundary in `backend/src/external-libraries/library-source.ts`. Review the existing native descriptor adapter before choosing reuse; do not use general-purpose legacy path reads. Tests: source offline/replaced before a scan or read, allowed directory confinement and rejection of unsupported objects. Require exact configured mount identity without markers written to originals.
- [ ] Add PostgreSQL migration for libraries, generation metadata, indexed nodes, and folder grants. Implement `ExternalLibraryIndex` in `backend/src/external-libraries/library-index.ts`. Test scan limits, interrupted/invalid scan never changing the active generation, concurrent rescan, and preserved grants only for the same folder identity. Integrate with restore schema acceptance before rollout.

### 3. Application integration
- [ ] Add authenticated list/folder/download endpoints and admin routes for enrollment, scan and grants in `backend/src/external-libraries/external-libraries.controller.ts`; wire the module in `backend/src/app.module.ts`. Test no cross-user metadata, fresh authorization after policy changes, file identity before streaming, no cache of private content and operator-only source selection.
- [ ] Add a library view and admin panel within `frontend/src/external-libraries/` and register in `frontend/src/App.tsx` using existing frontend patterns. Test the read-only UI, accessible entry points, offline state and admin access changes.
- [ ] Add an operator runbook and qualify the supported signed deployment and update path. Prove real mounts, two users with distinct grants, disconnect/reconnect, no changes to originals and UI update on VM100. Independent review before release.

### 4. Optional create-only upload (approved for 1.0.3)
- [ ] Extend `LibraryFolderPolicy` with `uploadUserIds` and `LibraryAccess.canUpload(folderId, userId)`: default deny, inherit nearest explicit upload allowlist, empty explicit list denies, a deeper rule may replace it, always require current read permission. Tests: inherited grant, explicit deny, deeper override, closed/self-hidden branch, anonymous use, suspended folder and revocation.
- [ ] Add operator-approved publisher separate from the read-only reader and default it off. Persist stable destination and folder identity with the per-folder allowlist; require transacted configuration version fencing and verify live destination before admitting or publishing.
- [ ] Integrate limited upload staging, no-replace atomic publication inside the verified folder, audit receipt and index refresh. Two writes to the same name must not clobber and interrupted attempts cannot expose partial files. Test no room, invalid source, cancellation, revocation, conflict, failed index refresh and retry with provenance.
- [ ] Add a folder permission editor and upload entry point only when current service capabilities and grant allow it. Run real end-to-end admission, publishing, update and recovery on VM100; qualify read-only and upload-enabled installations separately.

### 5. Public-share compatibility and approved external guest links
- [ ] Compare existing managed-folder links with this branch: no-account upload when explicitly enabled, read-only link, password, expiry and revocation. Test browser HTTP with no authenticated account and use a disposable target: three existing HTTP suites passed 14/14 before the new storage was wired.
- [ ] Implement a distinct external guest link policy in `backend/src/external-libraries/library-guest-access.ts`: opt-in read/deposit capabilities and bound enrolled target identity. Legacy link targets stay disjoint. Password, expiry, revocation and mount replacement are enforced before sensitive response and again at finalization when appropriate.
- [ ] Integrate external link administration and public viewer/deposit UI. Deposit is allowed only in the selected folder and must not reveal other files in deposit-only mode. Apply separate rate/size/volume guards and use the no-clobber publisher. Verify behavior in VM100 on a disposable disk: missing account, separate modes and both together, closed child branch, invalid credentials, target offline or replaced, partial/retried submission, expiry and revoke during upload. Confirm original checksums, and rerun all managed-link regressions.
- [ ] Verify share stability for managed in-place rename and move, and that leaving a folder share removes visibility through its parent link. Moving across internal/external storage is not implemented as part of this acceptance; never rebind an old link to a copy or bypass target policy.
