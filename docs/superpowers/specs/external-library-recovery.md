# Ordinary recovery with enrolled external libraries

**Decision on exact protected 9b82bdb4:** ordinary signed recovery for SSD ON is a separate operator action, not an update transaction. Keep the existing signed generation and anchors, local Docker authority, both inherited OFDs, operation/restore journal, and writer fences. Existing SSD OFF and update-checkpoint calls stay isolated. TEST and RELEASE use the same signed runtime contract; channel trust anchors are never interchangeable.

An ordinary app generation contains encrypted internal PostgreSQL and ordinary data, plus a bounded authenticated reference to the separately captured external source manifest. External byte backup is operator-owned and encrypted with the existing age tooling. It is generated from a pinned, independently approved stable read-only snapshot or a proven offline source, not a mutable live scan presented as recoverable. The reference ties its generation, verified ciphertext/content digests and logical source selection to the app generation, never authorizes a path; offsite proof is required before claiming protection. A backup can preserve current files without pretending a filesystem mounted read-only prevents other processes writing the same device. Before authorizing a combined ordinary generation, verify the agreed sidecar against every live pathname, type, and actual byte under the same application writer fence that protects the PostgreSQL and ordinary data cut. A changed target refuses success; the operator must exclude any other host writers throughout the cut. The scan is linear in source bytes and needs a planned maintenance window; offsite stream verification itself never creates a second plaintext copy.

Restore first qualifies the current signed runtime and loads pinned backup generations into private staging. When restoring on the same approved original library disks, preserve newer external bytes rather than rewinding them with the app database. Atomically invalidate the restored catalogue generation and quarantine publish/upload grants before startup; the completion receipt requires explicit Admin reindex and subsequent regrant. Do not serve a stale snapshot as the current external catalogue. It never writes to the original external source during app/DB restore or overwrites the trusted guest registry. A missing/wrong physical mount on an enrolled target is a pre-write refusal. Explicit replacement is a separate operator-approved flow: independently qualify an empty new source distinct from all other data/mounts, restore the selected byte snapshot there with descriptor-relative no-overwrite writes, verify exact readback against the accepted manifest, enroll the approved target and reindex. The app does not inherit old read/publish/upload rights or guest URLs across physical identity changes; grant access and issue new links deliberately. Observably approved extents only; no formatting, no transactional rewrite of another process's mount.

The independent registry retains issued/revoked/request-reservation evidence, including evidence newer than the DB snapshot. No registry bytes or records are rolled back, deleted, or replaced by DB/file restore. Links on the original safely confirmed source only regain access after reconciliation/regrant and existing live registry checks; recorded revocation, absent evidence, and unknown operation outcomes remain closed. If the registry is lost, old public URLs do not recover from a stale registry copy; a new approved empty registry permits new links after reconciliation. Restored deliveries remain disabled through startup and require a minimum 24h restored quota window plus append-only dedup. Never accept a duplicate payload for an already recorded request merely because restored PostgreSQL lacks its row.

The steady-state proof is a full synthetic offsite-only backup → validate-only → destructive application recovery on disposable signed guests, plus a fresh separately approved replacement filesystem and readable source bytes by hash. Verify failed restore leaves the target unchanged before destructive authority and retains fencing and durable receipts for interrupted mutation. This does not authorize or mutate the live systems, does not include physical disaster recovery after loss of both source backup and guest registry, and does not change standard UI-based product updates.

## Explicit replacement with no old device

The installed signed amd64 Linux worker provides the separate root operator
command `/usr/local/sbin/homecloud-user-update recovery-replace <source-generation> <source-key>`.
This is not a normal UI update, an app-database rollback, a format operation,
or a way to make TEST/RELEASE accept a different signing key.

Before the operation:

- Retain the selected source export's authentication receipt in
  `/etc/homecloud/recovery-verified/sources/<source-key>/<source-generation>.json`
  and its external ciphertext in independently qualified offsite storage.
  Continue excluding independently controlled writers throughout the operation.
- Retain the exact previous root-owned profile and its derived overlay even
  though the retired disk is physically absent. Current source UUIDs and the
  independent guest journal must still qualify; no recovered metadata chooses
  a destination.
- A separately verified local operator prepares an independent empty full
  ext4/XFS extent, with root directory `1001:65533` mode `0700`, at
  `/mnt/homecloud-replacement/<source-key>`. The original canonical
  `/mnt/homecloud-external/<source-key>` directory must be vacant and
  root-managed. Both nearest containing mount boundaries must be private.
  The persistent mount table must select the exact new UUID at the canonical
  path, without aliases, bind, read-only or noauto. Linux amd64, the permanent
  signed launcher, native fd-only MOVE and the existing SSD ON protections
  are required. No undeclared host writer or privately stored signing key is
  accepted as a substitute for these prerequisites.
- Root-owned directory `/etc/homecloud/replacement-plans/<source-key>` holds
  files mode `0600`: `previous-profile.json`, `previous-overlay.json`,
  `desired-profile.json`, and `request.json`. Preserve the two previous
  files byte-for-byte; the desired profile changes only the selected source's
  stable physical identity. The canonical sorted compact ASCII JSON request
  (trailing LF) specifies `format: homecloud-replacement-request-v1`,
  `attempt` (32 lowercase hex), `channel`, `project`, `manifest_sha256`,
  `runtime_sha256`, `generation`, `source_key`, `old_profile_sha256`,
  `old_overlay_sha256`, `desired_profile_sha256`, and `source_receipt_sha256`.
  It may be created only by the operator who has verified the actual disks.

The worker holds the exact installed signature and both operation locks. Its
pending journal binds the independently checked inputs before writer shutdown.
It drains and proves the given Docker project, excludes other writable
container mounts, retains its own durable maintenance marker, and locks only
the application and SSD writer roots. It copies bytes only to a separately
admitted, empty descriptor; on interruption it can recognize an already
complete exact copy, but never overwrites or erases partial contents. Actual
same-descriptor MOVE is followed by full byte/ownership verification. Only
then may the profile and signed-derived overlay be exchanged. Each publication
is recorded; after interruption both exact admissible mixed states roll forward,
not back to the lost disk. Catalogues/ACL and old links for the retired source
are quarantined in one idempotent PostgreSQL transaction, not separately
published. The independent guest journal is never rewritten.

Service activation requires a durable authorization after final readback,
quarantine and verification of the newly prepared exact backend, before
clearing the owned marker. A missing marker before this authorization is a
refusal, not permission to start. Only then start the exact roles in dependency
order and require health. The same request checks an already completed result
without copying again. After completion the administrator explicitly enrolls
and indexes the newly identified source, grants access again and issues new
links. Old active/revoked links never rebind. Keep the independent journal;
the same-source ordinary restore separately enforces the rolling 24-hour hold
and request replay protection.

If interrupted, invoke the identical explicitly approved command only. The
same boot must retain the exact mount ID; a real later boot requires actual
physical requalification with identical persistent identity and binds the new
mount ID once for that boot. If the mount table placed the pending device at
its final path **before** the durable MOVING phase, the worker refuses. Restore
only the exact approved extent to the private staging path while retaining the
inhibitor; do not strip/rename the old profile or marker, format another disk,
or edit a receipt. A changed backing-device number, partial tree, uncertain
Docker state, unrelated pending operation, or unavailable independent registry
leaves the service fenced. A simultaneous loss of the live application database
and retired external disk is not silently treated as a supported same-source
app restore into this fresh authority.

Qualification still requires both protected, disposable signed KVM channel
evidence and separate normal UI signed-upgrade evidence. The checked-in KVM
workflow stops before guest provisioning until an independently reviewed exact
official signed candidate pin is supplied. Synthetic tests and the local Linux
namespace MOVE probe are not release approval.
