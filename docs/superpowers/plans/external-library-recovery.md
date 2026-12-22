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

## Native acceptance handoff (not yet run)

Use one disposable signed guest per required starting generation, never a permanent second TEST or existing VM100/PROD. Use real PostgreSQL and separate host-visible ext4/XFS devices for internal files, SSD workspace, original library, independent guest registry, private staging and offsite; dummy directories on one device do not prove physical isolation. Use synthetic fixtures only. Pin the source/target commits, signed manifests and exact release-image digests separately from application receipts.

1. Exercise normal installation, enabled SSD workspace, signed enrolment of the original library and valid scoped grants. Seed an internal object and two external links. Record actual content hashes, not tokens or private URLs.
2. Produce an approved byte generation and ordinary combined backup. Reject a stale source selection while all test state stays intact, and prove no approved receipt survives a late source/application artifact mismatch. Make an additional legitimate external change after backup to distinguish preservation from rollback.
3. On the same approved devices, validate then restore the selected app generation using the signed worker. Confirm internal SQL/file rollback, live newer external bytes unchanged, external catalogues inactive until real Admin reindex, rights withheld until explicit regrant, actual revoked link unavailable and the same guest request ID not published a second time. Assert a real 24h deposit hold; demonstrate dedup independently after that hold without treating a fixture-only clock adjustment as production evidence.
4. Fresh-source cutover remains blocked until there is signed replacement-specific writer inhibition that does not require the dead original mount, and a native proof of transferring the same prepopulated mount into its vacant final approved location. The read-only before/after verifier now retains the original directory description and rejects a reopened alias or a different mount ID. This is not a mount-transfer command and its fixtures simulate the actual MOVE. Do not mount an unknown device in the active profile, treat an old profile as new authority, strip the profile, or silently retry an interrupted journal. Verify exact replacement UID/GID/access as signed deployment dictates, original contents by hash, original guest links denied on the new physical source, and only explicit new enrolment and grants working. If registry custody is lost, old public URLs fail closed.
5. Interrupt phase boundaries on isolated storage: before DB writes, with DB_IN_FLIGHT, between profile/overlay receipts, and before startup acknowledgement. Assert the exact owned maintenance hold remains after uncertainty, no cross-device writes, and no retry of destructive work or startup on disagreement.
6. Only after these independent proofs, qualify the normal signed RELEASE UI update from the exact published v1.0.6 baseline and the already-enrolled SSD test path separately. Neither fixture Docker mocks nor the earlier signed TEST default-profile update proves this scenario. Do not advise updating the production installation until the signed release, complete recovery and UI evidence all pass.

## Signed replacement implementation and remaining acceptance

- [x] Add an exact installed-signed root recovery command with independent
  historical/desired/ciphertext input pins, physical and persistence checks,
  both operation locks, real SQL drain and an exact owned writer marker.
- [x] Admit only a detached original and an independently qualified empty
  replacement. Compare the exact verified byte manifest before and after the
  descriptor-only native MOVE. Preserve the journal and all unrelated grants.
- [x] Add forward-only idempotent journal recovery: refuse an unresolved partial
  byte copy, finish only proven exact publication states, durably authorize
  activation before releasing the marker, and check signed service health in
  dependency order. A genuine new boot records its mount ID once; same-boot
  remount is refused. Pre-MOVE mount at the canonical final path after reboot
  remains blocked until the same approved extent is returned to staging.
- [x] Add a protected owner-only hosted workflow that prepares one fresh
  disposable KVM, captures actual signed fixture backup and registry byte
  evidence, boots that same guest without old or snapshot disks, tests the
  wrong empty disk before writes, interrupts the native operation with the
  product's real PUBLISHING receipt, and repeats the exact approved operation.
  It requires stock link/authenticated API checks after replacement and hashes
  the new independently granted guest reads. There is no private KVM fallback,
  unsigned fixture installer, signature bypass, production connection or
  alternate catalogue.
- [ ] Pin the exact independently reviewed signed TEST candidate in
  `replacement-native-host.py::APPROVED` using its official manifest identity.
  Run the protected workflow once, retain all closed receipts, then rerun the
  same product behavior on a separately approved exact signed RELEASE candidate.
  Neither pin is supplied by the unsigned pull request or dispatch fields.
- [ ] Execute the ordinary **same-source** app restore and the **replacement**
  cut as independently proven cases, and verify the standard UI upgrade from
  official v1.0.6. Disclose absent or interrupted native evidence explicitly.

### Final fixture ordering before pinning

1. Stock signed install; real source export and application backup, then actual
   admin inspect, isolated SQL validation and same-source restore against the
   original approved extent. Confirm newer external bytes survive, the internal
   file is readable, guest journal stays byte-identical, links do not work
   before explicit reindex/grant, and the restored old deposit is held.
2. Power off; next boot physically omits original and snapshot disks. Refuse an
   independently prepared wrong empty disk before writing; with the correct
   disk observe same-ID MOVE. On this disposable guest only, use strace's
   exit-delay for the signed worker's first `renameat2` and kill the own
   process group **only after independent reads prove new profile + old
   overlay and the owned maintenance marker**. The product binary and result
   of the syscall are unmodified. Cleanly power off with the pending operation
   and mixed pair; this is not abrupt power-loss durability proof.
3. Boot the identical disposable OS again without the old disks. Prove the
   real new boot, private mount boundaries created before the persistent
   exact new UUID mounts, retained journal and inhibitor, no active
   application writer and still-mixed exact configuration. Resume the same
   signed request and reverify bytes, API grants, denied old links and registry,
   and idempotent terminal query. Evidence is valid only if all three
   distinct boot receipts and clean guest exits occur.
4. The host checks all twelve reviewed signed runtime source hashes against the
   official candidate lock before provisioning. Candidate pins are independent
   from the workflow inputs, and TEST cannot substitute for RELEASE or UI
   update qualification.

The first boot also performs a real post-backup authenticated upload. Native
same-source restore must return 404 for that later file and its download while
the earlier canary still returns the exact bytes; preserving an unchanged
canary alone is not evidence that the application state actually rolled back.
