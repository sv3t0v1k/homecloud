# NAS enrollment UI implementation plan

**Goal:** Add a NAS via the administrator UI on LG 2.0 without manual Compose or changing the tested NFS authorities.

**Architecture:** one strict, bounded typed host job using the existing mutually exclusive updater inlet, using root-owned policy and status, verified installed signed generation and established NFS profile activation. Backend authorizes and publishes typed requests, not mounts.

**Spec:** docs/superpowers/specs/2026-12-25-nas-enrollment-ui-design.md.

## Shared contract (v1)

- Operator policy file /etc/homecloud/nas-enrollment-policy.json (root:root 0600), exact private IPv4 list. No API for editing policy. Missing policy = disabled.
- Host inlet /var/lib/homecloud-update/inbox/request.json (existing directory and path watcher, request 1001:65533 0600, atomic exclusive publication, max 4096 bytes for NAS only); backend uses the existing inbox bind /run/homecloud-update/inbox/request.json. Discriminate exact NAS format from existing update request without changing ordinary update validation.
- Host receipt /var/lib/homecloud-update/status/nas-enrollment.json (root:65533 0640, atomic, versioned, bounded; backend read-only via existing status mount). Format 'homecloud-nas-enrollment-status-v1'. Fields:
  - enabled: boolean; state: disabled|idle|queued|probing|verified|activating|connected|failed|manual-recovery-required
  - allowedServers: string[] (approved IPv4 only)
  - requestId, sourceKey, server, exportPath, mode, markerSha256, uploadDirectory, receiptSha256, reasonCode, updatedAt: strings or null. mode read-only|append-only|null; uploadDirectory only for append. Do not expose paths other than the approved user-provided export, secrets or subprocess output.
  - reasonCode enum POLICY_DISABLED, ADDRESS_NOT_ALLOWED, INVALID_SOURCE, SOURCE_CONFLICT, MOUNT_FAILED, IDENTITY_MISMATCH, UPLOADS_BUSY, HOST_BUSY, PROBE_TIMEOUT, ACTIVATION_FAILED, RECOVERY_REQUIRED, STALE_RECEIPT, PROBE_FAILED, CANCELLED, NETWORK_UNREACHABLE, NAS_PREPARATION_REQUIRED, UNAVAILABLE (or null).
- /external-libraries/admin/nas: GET returns normalized status. POST /probe receives mode, sourceKey, server, exportPath, markerSha256, and ONLY append-only: uploadDirectory, serverDurability='operator-confirmed-sync', exportIsolation='operator-confirmed-no-alias'. Backend generates requestId(UUIDv4) and adds format='homecloud-nas-enrollment-v1', action='probe'. POST /activate or /cancel receives requestId, receiptSha256, backend adds format and action. All responses same status shape. Use configured signed updater admin ID + live DB administrator access; do not authorize stateless role claims alone. Missing/unsafe bridge fails closed. Probe only idle/connected/failed (terminal states only after host consumed request); activate/cancel only verified and exact receipt. No arbitrary path or options. No duplicate job.
- Human workflow: check (no existing file writes/active-profile mutation); show result and independent marker/attestation; explicitly activate (or cancel); polling must tolerate maintenance, no blind resubmission; connected source then existing registration/name, index and ACL.
- Neither worker nor app accepts new authorization just from a known previous hash: verify current mounted authority. Root policy exact private IPv4; preserve local v1, NFS4.2 RO v2 and one append v3. No access to PROD in tests; no stable publication.

## Tasks
1. Strict host request + policy parsing and original profile regression: RED→GREEN completed 94ca642. Add profile merge and receipt digest tests, reject collsions/overlapping export, prove immutable previous authorities and independent marker.
2. Backend typed request bridge + dedicated admin routes: secure file type/ownership/symlink/size checks and exclusive publication; exact current receipt; no shell or secrets; tests for role, policy and repeated/invalid submissions. Production module wiring, no fake fallback.
3. LG2 frontend NAS section: accessible fields, trusted IP list, modes, marker and explicit v3 confirmations; meaningful states and two-step workflow; tests for disabled/verified/submit-once/conflict/recover/connected refresh. No broad CSS changes.
4. Host operation state machine: root policy, exact verified installed signed generation, job receipt and durable own mount journal, fixed mount commands and safe existing NFS observations. Deny refusal without mutation, one job, bounded child, root-only pending/active distinction; cancellation only exact owned staged paths. A failure cannot automatically overwrite active authority or remove an unrelated mount.
5. Wire signed launcher/systemd path and status provision into existing lifecycle; prove normal update unchanged. Root activation: coordinate release lock + SSD admission lock, short maintenance, quiescent writes, use existing signed profile activation/physical proofs/activation journal and edge. Recover failure preserving old data; no direct Docker socket from app.
6. Actual isolated Linux NFS: probe success/failure, explicit activate, real read/append with hash, existing unchanged, outage/return, signed UI update on test. Browser on actual TEST; only then stable release decision.
