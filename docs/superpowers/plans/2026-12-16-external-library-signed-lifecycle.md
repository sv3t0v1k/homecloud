# Signed updates with external libraries: implementation plan

**Goal:** Keep an operator-enrolled external library, its ACL and guest-link journal on the same approved devices during normal signed update and recovery.

**Current state:** An unsigned lab-only Compose overlay exists. Even after the reboot identity fix, an installed worker will not admit this topology. Do not edit the installed signed deployment or append the lab overlay. Upgrade against the signed artifact with the profile absent first.

## 1. Host enrollment and stable versus live identity

- Persist one canonical, bounded, root-owned profile outside the signed project and database backup, under the same release-operation lock. Its strict schema is version, source key and filesystem UUID, filesystem root/type, root inode and birth time, explicit write-key subset, and optional independently approved registry identity. It contains no externally supplied Compose paths, environment names, aliases, or arbitrary options.
- Implement enrollment and requalification in the signed host planner. From the approved UUID, verify the exact host mount and filesystem identity, then derive current device numbers and mount sources. Do not persist these transient values as library/database IDs. Check that the library and registry devices do not overlap one another's roles or host/DB/managed-file/SSD authority. Check registry UID, 0700, actual filesystem root, writable exact mount, no submounts, and exclusion from database/file rollback.
- Reject duplicate or ambiguous UUID decisions, malformed JSON, file symlinks, untrusted ownership/modes, wrong inode/birth, and a mount replaced during an operation. For changed numbering after an ordinary reboot, requalify the same approved UUID and rebuild live parameters; refuse a changed filesystem. Never create missing mount directories as a fallback. No automatic formatting, remounting or registry replacement.

## 2. Integrate the exact rendered model with the signed worker

- In `deploy/user/update-worker.py`, use one loader for the new receipt. Construct only known backend bind targets (/external-libraries/KEY, /external-deposits/KEY and /external-link-registry) and the existing three backend-only enrollment environment keys. Keep `RELEASE_COMPOSE_FILES`, signed-source verification and the SSD contract unchanged. With no profile, behavior and arguments remain identical.
- In `deploy/user/update-compatibility.py`, validate exact external mounts and environment against the independently qualified receipt for both generations, then remove only those known fields for the existing compatibility comparison. Verify every other role, bind, image, mode, option and source as before. Do not globally ignore bind mounts or environment prefixes.
- Bind profile hash, live identity and derived model hash to the durable operation receipt. Revalidate under the same lock before applying or resuming; explicitly pass the receipt to lifecycle actions including recovery inspection and migration/start. Review each backend recreation path, not just `compose_command`. Refuse missing/disconnected or altered required mounts before touching services, and keep the original recovery path available without silently detaching approved content. Refuse downgrades to workers that cannot preserve an enrolled profile.
- Assertions: profile absent; profile identical with signed artifacts and both SSD modes; rejected missing/stale mount; rejected changed/extra volume or env role; no update interruption or unsafe partial qualification; same verified profile after resume and rollback; ordinary host restart with changed device numbering.

## 3. Restore and VM100 qualification

- First publish a signed TEST candidate, then update the existing VM100 through UI without external disks. Run standard health, disk-mode and file-hash checks. Only then attach a disposable pre-populated ext4/XFS and a separate registry disk. Test import, ACL inheritance, both guest modes, intentional read-only drives and recovery after lost mount.
- With enrollment active, restart the host and repeat checks against the same directory handles and URLs. Try a genuinely different test disk under the same mount path; existing authorization must remain closed. The separate user's archive is not used.
- Exercise signed A→B via UI with enrollment active. Exercise rollback/resume and restore against an earlier backup with the independent ledger kept forward-only. A confirmed old active URL survives verified regrant; a revoked URL and a repeated deposit never revive, and deposit hold is not shortened. Verify ledger-full or lost conditions and that normal HomeCloud service remains usable without the feature.
- No production approval until both signed UI scenarios pass on VM100. Record exact commits and receipts independently.
