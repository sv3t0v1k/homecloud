# External Library Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:executing-plans or superpowers:subagent-driven-development, with RED→GREEN per boundary.

**Goal:** prove ordinary encrypted SSD ON backup, validation and restore with enrolled external libraries before RELEASE.

**Architecture:** app restore remains separate from independently approved encrypted source bytes and append-only guest journal. Authority comes from the signed active worker and local physical targets, never from an archive. The internal restore transaction remains fenced with existing durable recovery machinery.

**Tech Stack:** Python 3 host/recovery scripts, existing Compose and PostgreSQL, age, TypeScript/PostgreSQL delivery acceptance, ext4/XFS fixtures.

**Spec:** `docs/superpowers/specs/external-library-recovery.md`.

## Global constraints
- Product feature branch from exact `9b82bdb4d605e96254ab17b402122b226587c00d`; no refs, live hosts or signing changes in this branch.
- Do not add a required runtime file outside stock v1.0.6 bootstrap's fixed extraction list. Retain the existing signed deployment and update/rollback paths.
- Synthetic fixtures only. A successful mock-unit contract is not a successful ordinary RELEASE restore.
- Keep metadata, externally protected source bytes, and never-rolled-back independent journal distinct. Replacement cannot silently acquire old rights.

## Review focus
- A normal backup, validation, or restore must never be accepted as candidate update checkpoint evidence or use checkpoint authority.
- Scope mismatch, queued update, missing lock, changed mount/registry/SSD workspace or unexpected staging stops before the first live write.
- Different filesystem UUID or mount even if files match cannot act as the current enrolled source; explicit replacement is separately identified.
- Post-backup revoke/reserve remains authoritative after older DB restore; restoring an empty or stale registry does not reopen old links.
- Crash after fencing/SQL, tampered encrypted archive, missing separate byte generation or byte/hash mismatch must not restart unsafe writers or emit success.

## Stage 1. Signed manual intent and read-only admission
- [x] RED unit tests in `scripts/tests/test-recovery-config.py::ManualSSDIntentTests` proving exact action/generation, channel shape, source target fingerprint binding, legacy absence, duplicate keys/oversize and no checkpoints/locks bypass.
- [x] GREEN `scripts/recovery_config.py::read_manual_ssd_recovery_intent(environment, *, action=None, generation=None)`, canonical bounded proof, inherited operation and installer OFDs. No operational routing in this commit.
- [x] RED/GREEN qualified ON/externals compose, physical, lock and signed-channel identity checks in `scripts/recovery_config.py` / `scripts/recovery_storage.py`, keep both old paths unchanged. Compare manual payload to signed plan, not the other way round.
- [x] RED/GREEN shared real worker `recovery-admission` ON read-only window in `deploy/user/update-worker.py`, verified launcher, matching installed deployment, no queued/update/restore operations, exact runtime/SQL/Docker and ext authority. No writes or maintenance until signed ordinary coordinator checks.

## Stage 2. Ordinary app backup, validate and restore fences
- [x] Signed recovery-inspect is **archive-only** and emits sql_validated: false; it never stops a service or writes to deployment storage. It verifies a root-held independent application/sidecar receipt under both locks and uses pinned age, verified offsite paths and a private disposable stage.
- [x] Test separately approved empty workspace flock, healthy pre-maintenance readiness, physical offsite disjointness and ordinary intent isolation locally. These components do not by themselves admit live backup or restore.
- [x] Wire signed SSD ON recovery-validate to a sealed local app staging lease, strict artifact/sidecar verification, and the isolated PostgreSQL adapter with exact current migration history and pending-state checks. Native Docker replay is still a qualification gate; local tests mock the Docker daemon and never admit a live restore.
- [x] Wire signed SSD ON recovery-backup to exact operator-selected external source sidecars, independent native drain and owned writer inhibition, app stream capture and service restart before encrypted offsite publication/readback. Local fixture coverage only; actual signed Docker role/physical integration still required. The exact approved tree and bytes must match live enrolled sources under the same DB/application writer fence; do not infer consistency from a mounted-device ID. All non-HomeCloud host writers must remain blocked explicitly. Earlier sidecars are verified streaming without staging a second copy.
- [x] Wire ordinary SSD ON restore for the **same currently approved external profile**. Keep exact readonly artifacts through sealed isolated native SQL preflight, durably record DB_IN_FLIGHT before data replacement, reconcile under held signed authority, preserve independently mounted bytes/journal, invalidate stale external catalogues and require explicit reindex/regrant, and only then allow the original deployment service set to restart. Real PostgreSQL proves the commit/rollback/quarantine primitives; the coordinator remains fixture-qualified, not a signed deployment qualification.
- [ ] RED/GREEN route official existing `recovery-backup`, `recovery-validate`, `recovery-restore` actions; verify exact operation and generation in coordinator against parent sealed intent before tools, and proof that drain transfers to writer inhibition in the ordinary operation without a checkpoint.
- [ ] Hold existing process/advisory/root and physical SSD flock authority through quiesced backup and durable restore, including continuous mount/registry checks and independently supported pending SQL guard. Only exact completion/health restarts; any ambiguous interrupted destructive phase retains maintenance and receipt.
- [ ] Encrypted ordinary preflight/backup/restore treats external inventory as authenticated data. Absence of required verified byte backup ref on a declared external profile is a closed refusal; legacy artifacts continue only for legacy scope.

## Stage 3. Independent encrypted external bytes and reprovision
- [x] Verify real age app/sidecar framing against independently selected expected originals; synthetic offsite-only, actual original bytes removed, missing/wrong references and changed target mount identity refuse replacement writes. This is not a native PostgreSQL or physical-device drill.
- [x] Wire separately scoped signed recovery-export-source to approved immutable physical snapshot intake, append-only offsite real-age readback, and a distinct root-private source verification receipt. It is not application DB backup or replacement enrollment. Full physical mount/custody qualification remains required.
- [ ] Produce source byte generation from approved stable source authority using signed existing recovery helpers. Protect/apply closed file inventory, fixed sizes/counts, output digest and provable offsite readback. Never archive journal/keys or accept absolute/alias/special paths as restore authority.
- [x] Local guarded replacement prepopulation proves contents on only a separately approved empty extent. Static profile approval comparison proves exactly one logical source changes, preserving remaining libraries, writer roles and independent registry. Inert append-only typed journal rejects foreign or interrupted attempts; it does not activate or auto-resume.
- [ ] Validate target independent emptiness/identity and all file digests before reprovision; stage under pinned descriptors, write no replacement/overlap, stop on swap or changed root; confirm actual readable replacement bytes after operator enrollment and reindex.
- [ ] Preserve independent journal monotonicity and app reconciliation: reuse restored ACL/24h SQL, verify against real PostgreSQL and actual app endpoints. Source still approved preserves active link only after regrant. Replacement always requires new authorization; lost journal never authorizes old URL.

## Stage 4. Verification and release gate
- [ ] Portable checks in `deploy/user/test_update_worker.py` and `scripts/tests/test-recovery-config.py`; real Bash/age archive, PostgreSQL, ext4/XFS, and security/read-only/refusal coverage on exact disposable signed artifacts.
- [ ] Whole scenario: actual offsite-only run, original files matched, active/revoked legacy URLs, missing/swap failure before writes, explicit new physical source proven by bytes, <24h and replay/refused duplicate, interruption/retained fence. Verify default OFF/ON without external plus old signed UI updates separately.
- [ ] No RELEASE recommendation until real signed scenario passes and audit/visibility wording is accurate.
