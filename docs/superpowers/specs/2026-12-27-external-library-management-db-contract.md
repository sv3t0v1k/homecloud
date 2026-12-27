# External library management: PostgreSQL contract

Status: internal admission/catalogue implementation. No management operation is
available on an enrolled source until separately approved host authority and
its transport prove exclusive ownership, source identity and native bindings.
No old read/upload/publish grant becomes a management grant, including ADMIN.

- Migration 1792834000000 introduces an explicit opt-in (false on upgrade),
  independent manage_users ACL (null on upgrade), and an append-only durable
  operation journal with one unresolved reservation per library. A row-level
  management_pending fence prevents admission, scan publication, disable,
  policy edits, guest disclosure, new downloads and other reads of potentially
  stale names. The fence is temporary until the exact signed native receipt
  and a fresh catalogue are reconciled. The same shared updater admission
  lock serializes new claims against maintenance.
- Authority preparation requests only ACL-authorized affected source subtree
  and parent/destination candidates. Before reserve, recheck all permissions,
  exact revision/generation, physical identity evidence and active auth. The
  caller must obtain each native identity independently; NFS reader inode
  numbers are not authority identities. A matching repeated operation ID is
  inspect-only, not another native dispatch.
- Folder moves require identical effective policy between source and destination
  parents, management of every descendant, no explicit ACL-bearing subtree
  or ACL-bearing destination path. Receipt reconciliation verifies the whole
  indexed catalogue. Each moved/restored object must retain its proved native
  identity, type and length; local file metadata admits only ctime change.
  Unaffected catalogue rows must remain identical. Old pins are never copied
  onto another indexed path or refreshed by name. Restore only within the
  original verified parent, with a different name if required, never overwrite.
- Management mode (and previously managed source grants/history) disables
  historical deposit/append admissions: a second independent RW authority
  is not allowed. The private management trash namespace is excluded even
  after old database rollback. No physical deletion/versioning.
- HomeCloud ordinary backup includes database metadata, NOT external physical
  data or the native authority's independent journal. Healthy terminal trash
  does not prevent backup/update, but unresolved management does. Destructive
  restore of a managed source/history is refused until separately qualified
  native journal/physical recovery exists. Restored unmanaged schema starts
  with management off and explicit grants cleared. Recovery does not silently
  discard native trash or restore old management authority.
- New PostgreSQL 16 exact external schema digest (four tables):
  fc2d222e20df8aa66905f71b57d7e9274659bb9f6d0507df52145616af49ca5f
  verified fresh migration (59) and pg_dump/pg_restore replay. Historical 57
  and 58 digests remain accepted only as historical migration inputs.
