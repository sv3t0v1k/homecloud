#!/usr/bin/env python3
"""
HomeCloud Restore Reconciliation — Phase 5.2

Reports DB ↔ storage consistency AFTER a restore.
Does NOT auto-heal; exits non-zero only if CRITICAL discrepancies are found.

Usage:
  python3 scripts/reconcile.py \
    --db-user homecloud \
    --db-name homecloud \
    --storage-volume homecloud_storage_data \
    --backend-image homecloud-backend

Environment:
  SKIP_RECONCILE=1  — skip reconciliation entirely (for testing)
"""

import argparse
import subprocess
import sys
import os
import re
from recovery_config import load_config, compose_command, ConfigError
from recovery_storage import resolve_storage, checked_storage, storage_command, StorageError
import json

CRITICAL_ISSUES = "CRITICAL"
WARNING_ISSUES = "WARNING"
OK = "OK"


def validate_storage_path(rel_path):
    """Reject paths that can escape the storage root."""
    if not isinstance(rel_path, str) or not rel_path or rel_path in {".", "/storage"}:
        return False
    if rel_path.startswith("/") or "\\" in rel_path:
        return False
    parts = rel_path.split("/")
    if any(part in {"", ".", ".."} for part in parts) or parts[0] in {".tmp", ".homecloud-storage-identity"} or parts[0].startswith(".hc-probe-") or parts[0].startswith(".restore-") or "\x00" in rel_path:
        return False
    return True


def sanitize_storage_path(rel_path):
    """Validate and return storage path, or None if invalid."""
    if validate_storage_path(rel_path):
        return rel_path
    return None


def psql(query, db_user, db_name):
    """Run a SQL query against the DB container via docker compose."""
    cmd = [
        *compose_command(), "exec", "-T", "db", "psql",
        "-U", db_user, "-d", db_name, "-tA", "-c", query,
    ]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        raise StorageError("database reconciliation query failed")
    return r.stdout.strip()


def list_storage_files(snapshot, backend_image):
    """Read actual backend storage; inspection or archive errors fail closed."""
    target = snapshot['target']
    cmd = storage_command(snapshot, 'ro', backend_image, [
        'sh', '-c',
        'find "$1" \\( -path "$1/.tmp" -o -path "$1/.restore-swap" '
        '-o -path "$1/.restore-staging" \\) -prune -o '
        '-type f -exec stat -c "%s %n" {} +',
        'reconcile-storage', target,
    ])
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    if r.returncode:
        raise StorageError('storage reconciliation enumeration failed')
    files = {}
    for line in r.stdout.splitlines():
        parts = line.split(None, 1)
        if len(parts) != 2 or not parts[1].startswith(target + '/'):
            raise StorageError('invalid storage reconciliation enumeration')
        size_str, full_path = parts
        rel_path = full_path[len(target) + 1:]
        if not validate_storage_path(rel_path):
            continue
        try:
            size = int(size_str)
            if size < 0:
                raise ValueError()
            files[rel_path] = size
        except ValueError:
            raise StorageError('invalid storage reconciliation file size') from None
    return files


def get_file_size(snapshot, backend_image, rel_path):
    """Read one validated path without interpolating it into shell source."""
    if not validate_storage_path(rel_path):
        raise StorageError('invalid reconciliation object key')
    cmd = storage_command(snapshot, 'ro', backend_image, [
        'python3', '-c',
        'import os, sys; p = os.path.join(sys.argv[1], sys.argv[2]); '
        'print(os.path.getsize(p) if os.path.isfile(p) else 0)',
        snapshot['target'], rel_path,
    ])
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
    if r.returncode:
        raise StorageError('storage reconciliation stat failed')
    try:
        return int(r.stdout.strip())
    except (ValueError, TypeError):
        raise StorageError('invalid reconciliation stat result') from None


def file_records_query(snapshot, versions=False):
    # The selected root is validated by recovery_storage, then SQL-quoted.
    # PostgreSQL concatenation checks the same root sealed by migration 515.
    root = snapshot['target'].replace("'", "''")
    current = f"""
        SELECT CASE WHEN location."machineKey" = 'legacy-storage'
                         AND location."mountKey" = 'legacy-storage'
                         AND file."storagePath" = '{root}/' || file."relativeObjectKey"
                    THEN file."relativeObjectKey" ELSE '' END,
               file.size, file."userId"
        FROM files file
        LEFT JOIN storage_locations location ON location.id = file."storageLocationId"
        WHERE file."isFolder" = false
        """
    if not versions:
        return current + ' AND file."isDeleted" = false'
    # With versioned storage the archive must account for *all* retained
    # objects, including both a trashed current file and its history.
    return current + f"""
        UNION ALL
        SELECT CASE WHEN location."machineKey" = 'legacy-storage'
                         AND location."mountKey" = 'legacy-storage'
                         AND version."storagePath" = '{root}/' || version."relativeObjectKey"
                    THEN version."relativeObjectKey" ELSE '' END,
               version.size, file."userId"
        FROM file_versions version
        JOIN files file ON file.id = version."fileId"
        LEFT JOIN storage_locations location ON location.id = version."storageLocationId"
        """


def versioned_schema(query, db_user, db_name):
    status = query("""
      SELECT CASE count(*) WHEN 0 THEN 'legacy' WHEN 3 THEN 'versions' ELSE 'invalid' END
      FROM (VALUES (to_regclass('public.file_versions')),
                   (to_regclass('public.file_version_operations')),
                   (to_regclass('public.file_version_cleanup'))) AS objects(relation)
      WHERE relation IS NOT NULL
      """, db_user, db_name)
    if status == 'legacy':
        return False
    if status != 'versions' or query("""
      SELECT count(*) FROM public.migrations
      WHERE timestamp=1792833700000 AND name='CreateFileVersions1792833700000'
      """, db_user, db_name) != '1':
        raise StorageError('file version reconciliation schema invalid')
    return True


def usage_query(versions=False):
    if versions:
        return """
        SELECT u.id AS user_id, COALESCE(SUM(obligation.size),0) AS actual_usage,
               u."storageUsed" AS reported_usage
        FROM users u LEFT JOIN (
          SELECT f."userId", f.size FROM files f WHERE f."isFolder" = false
          UNION ALL SELECT f."userId", v.size FROM file_versions v JOIN files f ON f.id=v."fileId"
          UNION ALL SELECT c."userId", c.size FROM file_version_cleanup c WHERE c."quotaHeld"
        ) obligation ON obligation."userId"=u.id
        GROUP BY u.id, u."storageUsed"
        """
    return """
        SELECT u.id AS user_id, COALESCE(SUM(f.size), 0) AS actual_usage,
               u."storageUsed" AS reported_usage
        FROM users u
        LEFT JOIN files f ON f."userId" = u.id
            AND f."isFolder" = false
            AND f."isDeleted" = false
        GROUP BY u.id, u."storageUsed"
        """


def main():
    parser = argparse.ArgumentParser(description="HomeCloud restore reconciliation")
    parser.add_argument("--db-user", required=True)
    parser.add_argument("--db-name", required=True)
    parser.add_argument("--storage-volume", help="optional assertion; must match the actual backend mount")
    parser.add_argument("--backend-image", required=True)
    args = parser.parse_args()

    try:
        os.environ.update(load_config())
        if args.db_user != os.environ["DB_USER"] or args.db_name != os.environ["DB_NAME"]:
            raise ConfigError("CLI DB identifiers must match recovery configuration")
    except ConfigError as exc:
        print("ERROR: recovery configuration: " + str(exc), file=sys.stderr)
        return 2

    if os.environ.get("SKIP_RECONCILE") == "1":
        print("RECONCILE: skipped (SKIP_RECONCILE=1)")
        sys.exit(0)

    try:
        if args.storage_volume:
            configured = os.environ.get('STORAGE_VOLUME', '')
            if configured and configured != args.storage_volume:
                raise StorageError('CLI volume assertion conflicts with recovery configuration')
            os.environ['STORAGE_VOLUME'] = args.storage_volume
        prior = os.environ.get('RECOVERY_STORAGE_SNAPSHOT')
        snapshot = checked_storage(json.loads(prior)) if prior else resolve_storage()
    except (StorageError, ValueError, KeyError):
        print('RECONCILE: storage identity validation failed', file=sys.stderr)
        return 1

    return reconcile_snapshot(snapshot,args.db_user,args.db_name,args.backend_image)


def reconcile_snapshot(snapshot, db_user, db_name, backend_image, *, query=psql,
                       enumerate_files=list_storage_files, detailed=True, report_stream=None):
    """Compare the selected storage and database, without repairing anything.

    The legacy report goes to stdout unless a caller selects another stream.
    """
    errors = []   # critical
    warnings = []  # non-critical

    # --- 1. Get DB file records ---
    versions = versioned_schema(query, db_user, db_name)
    db_rows = query(file_records_query(snapshot, versions), db_user, db_name)
    db_files = {}
    if db_rows:
        for line in db_rows.split("\n"):
            line = line.strip()
            if not line:
                continue
            parts = line.split("|")
            if len(parts) >= 3:
                raw_path = parts[0]
                path = sanitize_storage_path(raw_path)
                if path is None:
                    errors.append("  INVALID_PLACEMENT: DB row has unsafe or inconsistent logical placement")
                    continue
                size_str = parts[1]
                uid_str = parts[2]
                try:
                    size = int(size_str) if size_str else 0
                except ValueError:
                    size = 0
                try:
                    uid = int(uid_str) if uid_str else 0
                except ValueError:
                    uid = 0
                if path in db_files:
                    errors.append("  INVALID_PLACEMENT: duplicate logical object placement")
                    continue
                db_files[path] = (size, uid)

    # --- 2. Get physical files with sizes ---
    try:
        phys_files = enumerate_files(snapshot, backend_image)
    except (StorageError, OSError, subprocess.TimeoutExpired):
        print('RECONCILE: storage enumeration failed', file=sys.stderr)
        return 1

    # --- 3. Build sets for comparison ---
    db_paths = set(db_files.keys())
    phys_paths = set(phys_files.keys())

    # --- 4. Dangling rows: DB records without physical file (CRITICAL) ---
    dangling = []
    for path in sorted(db_paths - phys_paths):
        size, uid = db_files[path]
        dangling.append("  DANGLING: DB row for '%s' (user %s, size %d) has no physical file" % (path, uid, size))
    if dangling:
        errors.extend(dangling[:10])

    # --- 5. Orphan files: physical files without DB row (WARNING) ---
    orphans = []
    for path in sorted(phys_paths - db_paths):
        orphans.append("  ORPHAN: physical file '%s' (size %d) has no DB record" % (path, phys_files[path]))
    if orphans:
        warnings.extend(orphans[:10])

    # --- 6. Size mismatch: DB size != actual file size (CRITICAL) ---
    size_mismatch = []
    for path in sorted(db_paths & phys_paths):
        db_size, _ = db_files[path]
        actual_size = phys_files.get(path, 0)
        if actual_size != db_size:
            size_mismatch.append(
                "  SIZE_MISMATCH: '%s' db_size=%d actual_size=%d" % (path, db_size, actual_size)
            )
    if size_mismatch:
        errors.extend(size_mismatch[:10])

    # --- 7. storageUsed drift per user (WARNING) ---
    usage_rows = query(usage_query(versions), db_user, db_name)
    drift_count = 0
    if usage_rows:
        for line in usage_rows.split("\n"):
            line = line.strip()
            if not line:
                continue
            parts = line.split("|")
            if len(parts) >= 3:
                try:
                    actual = int(parts[1]) if parts[1] else 0
                    reported = int(parts[2]) if parts[2] else 0
                except ValueError:
                    continue
                if actual != reported:
                    drift_count += 1
                    if drift_count <= 5:
                        warnings.append(
                            "  USAGE_DRIFT: user %s actual=%d reported=%d" % (parts[0], actual, reported)
                        )

    # --- 8. Broken share links (WARNING) ---
    broken_shares = query(
        """
        SELECT count(*) FROM share_links s
        LEFT JOIN files f ON f.id = s."fileId"
        WHERE f.id IS NULL
        """,
        db_user, db_name,
    )
    broken_shares_count = 0
    if broken_shares and broken_shares.strip().isdigit():
        broken_shares_count = int(broken_shares.strip())
    if broken_shares_count > 0:
        warnings.append("  BROKEN_SHARE_LINKS: %d share links reference non-existent files" % broken_shares_count)

    # --- 9. Stale upload sessions (WARNING) ---
    stale_sessions = query(
        """
        SELECT count(*) FROM upload_sessions
        WHERE status != 'completed'
        """,
        db_user, db_name,
    )
    stale_count = 0
    if stale_sessions and stale_sessions.strip().isdigit():
        stale_count = int(stale_sessions.strip())
    if stale_count > 0:
        warnings.append("  STALE_UPLOAD_SESSIONS: %d incomplete upload session(s) in DB" % stale_count)

    # --- 10. Summary statistics ---
    total_tables = query(
        "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'",
        db_user, db_name,
    )
    total_users = query("SELECT count(*) FROM users", db_user, db_name)
    total_files_db = query("SELECT count(*) FROM files WHERE \"isFolder\"=false AND \"isDeleted\"=false", db_user, db_name)

    # --- Output report ---
    def report(*parts):
        print(*parts, file=report_stream)

    report("Reconciliation Report")
    report("=" * 60)
    report("Database tables:    %s" % (total_tables or "N/A"))
    report("DB users:           %s" % (total_users or "N/A"))
    report("DB file records:    %s" % (total_files_db or "N/A"))
    report("Physical files:     %d" % len(phys_files))
    report()
    report("DB file paths with no physical file: %d  [CRITICAL]" % len(dangling))
    report("Physical files with no DB record:    %d  [WARNING]" % len(orphans))
    report("Size mismatches:                    %d  [CRITICAL]" % len(size_mismatch))
    report("Storage usage drift:                %d  [WARNING]" % drift_count)
    report("Broken share links:                 %d  [WARNING]" % broken_shares_count)
    report("Stale upload sessions:              %d  [WARNING]" % stale_count)
    report()
    if detailed and errors:
        report("Critical issues:")
        for e in errors:
            report(e)
    if detailed and warnings:
        report("Warnings:")
        for w in warnings:
            report(w)

    if errors:
        report()
        report("RECONCILE_STATUS: CRITICAL")
        return 1
    else:
        report()
        report("RECONCILE_STATUS: OK")
        return 0


ORDINARY_RESTORE_QUARANTINE_SQL = """
SET LOCAL search_path = pg_catalog;
LOCK TABLE public.refresh_tokens, public.external_libraries,
           public.external_library_acl, public.external_library_links IN SHARE ROW EXCLUSIVE MODE;
DO $quarantine$
DECLARE
    selected_at timestamptz := clock_timestamp();
    resume_at timestamptz := selected_at + interval '24 hours';
BEGIN
    -- Physical external bytes are not rolled back with the application DB.
    -- Invalidate its restored catalogue until an operator explicitly reindexes.
    UPDATE public.external_libraries
        SET generation = NULL, revision = revision + 1
        WHERE generation IS NOT NULL;
    UPDATE public.refresh_tokens
        SET "authFamilyId" = NULL WHERE "authFamilyId" IS NOT NULL;
    UPDATE public.external_library_links
        SET deposit_resume_at = GREATEST(deposit_resume_at,resume_at)
        WHERE can_deposit AND revoked_at IS NULL AND expires_at > selected_at;
    UPDATE public.external_library_acl
        SET upload_users = CASE WHEN upload_users IS NULL THEN NULL ELSE '{}'::integer[] END,
            publish_users = CASE WHEN publish_users IS NULL THEN NULL ELSE '{}'::integer[] END
        WHERE cardinality(upload_users) > 0 OR cardinality(publish_users) > 0;
    IF EXISTS (SELECT 1 FROM public.external_libraries WHERE generation IS NOT NULL)
        OR EXISTS (SELECT 1 FROM public.refresh_tokens WHERE "authFamilyId" IS NOT NULL)
        OR EXISTS (SELECT 1 FROM public.external_library_acl
                   WHERE cardinality(upload_users)>0 OR cardinality(publish_users)>0)
        OR EXISTS (SELECT 1 FROM public.external_library_links
                   WHERE can_deposit AND revoked_at IS NULL AND expires_at > selected_at
                     AND (deposit_resume_at IS NULL OR deposit_resume_at < resume_at))
    THEN
        RAISE EXCEPTION 'Restored delivery quarantine refused';
    END IF;
END
$quarantine$;
"""


def ordinary_replacement_quarantine_sql(source_key, operation_id, *, old_source):
    """Build the mutation for one retired physical source; caller holds the signed fence.

    `old_source` is the approved historical source identity, not a probe of the
    newly mounted disk. The operation label binds the returned statement to
    its caller's journal receipt; this leaf does not create persistent state.
    Execute under the controller's single transaction on the verified DB.
    """
    import hashlib

    from recovery_config import _replacement_stable_source

    if (type(source_key) is not str or re.fullmatch(r'[a-z0-9][a-z0-9-]{0,62}', source_key) is None
            or type(operation_id) is not str or re.fullmatch(r'[a-f0-9]{32}', operation_id) is None):
        raise ConfigError('invalid replacement reconciliation scope')
    _replacement_stable_source(old_source, replacement=False)

    # Keep the byte sequence identical to library-catalog.ts's JSON.stringify
    # array. The logical key cannot by itself select any database library row.
    identity = hashlib.sha256(json.dumps([
        source_key, '/external-libraries/' + source_key,
        old_source['filesystemUuid'], old_source['filesystemRoot'],
        old_source['filesystemType'], old_source['inode'], old_source['birthtimeNs'],
    ], ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest()

    # Only strictly validated hex enters SQL besides the constant statements.
    return f"""
-- HomeCloud replacement operation {operation_id}
SET LOCAL search_path = pg_catalog;
DO $replacement$
DECLARE
    retired_ids uuid[];
BEGIN
    SELECT ARRAY(
        SELECT id FROM public.external_libraries
        WHERE source_identity = '{identity}' ORDER BY id FOR UPDATE
    ) INTO retired_ids;

    IF EXISTS (
        SELECT 1 FROM public.external_library_uploads
        WHERE library_id = ANY(retired_ids)
          AND state IN ('capturing', 'prepared', 'uncertain')
    ) THEN
        RAISE EXCEPTION 'Replacement source has unresolved external uploads';
    END IF;

    UPDATE public.external_libraries l
    SET generation = NULL, revision = revision + 1
    WHERE l.id = ANY(retired_ids)
      AND (l.generation IS NOT NULL OR EXISTS (
          SELECT 1 FROM public.external_library_acl a WHERE a.library_id = l.id
      ));

    DELETE FROM public.external_library_acl WHERE library_id = ANY(retired_ids);
    UPDATE public.external_library_links SET revoked_at = clock_timestamp()
    WHERE library_id = ANY(retired_ids) AND revoked_at IS NULL;

    IF EXISTS (
        SELECT 1 FROM public.external_libraries
        WHERE id = ANY(retired_ids) AND generation IS NOT NULL
    ) OR EXISTS (
        SELECT 1 FROM public.external_library_acl WHERE library_id = ANY(retired_ids)
    ) OR EXISTS (
        SELECT 1 FROM public.external_library_links
        WHERE library_id = ANY(retired_ids) AND revoked_at IS NULL
    ) THEN
        RAISE EXCEPTION 'Replacement source quarantine refused';
    END IF;
END
$replacement$;
"""


def _ordinary_restore_fence(snapshot, *, approved, ordinary_restore_binding,
                             verify_inhibition, db_container):
    """Bind operations to the process-local signed scope and exact owned receipt."""
    from recovery_config import checked_ordinary_command_scope
    from recovery_storage import checked_storage
    from restore_maintenance import checked_ordinary_restore_binding

    if (type(approved) is not dict or type(ordinary_restore_binding) is not dict
            or not callable(verify_inhibition) or type(db_container) is not str
            or not re.fullmatch(r'[0-9a-f]{64}',db_container)):
        raise StorageError('ordinary restore reconciliation authority refused')
    try:
        # Capture immutable binding; callers may not mutate the supplied dict.
        binding = json.dumps(ordinary_restore_binding,sort_keys=True,separators=(',',':'))
        selected = json.dumps(snapshot,sort_keys=True,separators=(',',':'))
        intent = approved['intent']
        configuration = approved['configuration']
        argv = tuple(approved['compose_argv'])
        if (intent['action'] != 'restore' or tuple(configuration[key] for key in ('DB_USER','DB_NAME'))
                != ('homecloud','homecloud') or snapshot['project'] != intent['project']
                or ordinary_restore_binding['policy_sha256'] != approved['policy_sha256']
                or any(ordinary_restore_binding[key] != intent[key] for key in
                       ('project','channel','generation','runtime_sha256','manifest_sha256','external'))):
            raise StorageError('ordinary restore reconciliation authority differs')
    except (KeyError,TypeError):
        raise StorageError('ordinary restore reconciliation authority malformed') from None

    def check():
        try:
            if (checked_ordinary_restore_binding() != json.loads(binding)
                    or ordinary_restore_binding != json.loads(binding)
                    or snapshot != json.loads(selected)
                    or checked_ordinary_command_scope() != argv
                    or checked_storage(snapshot) != snapshot
                    or os.environ.get('SKIP_RECONCILE') == '1'):
                raise StorageError('ordinary restore reconciliation scope changed')
            receipt = verify_inhibition()
            if (receipt['ordinary'] != json.loads(binding) or receipt['snapshot'] != snapshot
                    or receipt['phase'] not in ('DB_RESTORED','STORAGE_SWITCHED','SCHEMA_VERIFIED','RECONCILED')
                    or receipt['services']['db']['Id'] != db_container):
                raise StorageError('ordinary restore reconciliation inhibition differs')
            return json.dumps(receipt,sort_keys=True,separators=(',',':'))
        except (KeyError,TypeError,ConfigError):
            raise StorageError('ordinary restore reconciliation inhibition refused') from None

    initial = check()

    def verify():
        if check() != initial:
            raise StorageError('ordinary restore reconciliation receipt changed')

    return verify


def _ordinary_restore_psql(db_container, verify, sql, *, write=False):
    from recovery_config import user_docker_command

    verify()
    command = [*user_docker_command('exec','-i',db_container,'psql'),
               '-X','-v','ON_ERROR_STOP=1','-U','homecloud','-d','homecloud','-qAt']
    if write:
        command.append('--single-transaction')
    else:
        sql = "BEGIN READ ONLY; SET LOCAL search_path=pg_catalog,public; " + sql + "; COMMIT;"
    result = subprocess.run([*command,'-c',sql],capture_output=True,text=True,timeout=120)
    verify()
    if result.returncode:
        raise StorageError('ordinary restore database check refused')
    return result.stdout.strip()


def quarantine_ordinary_restore(snapshot, *, approved, ordinary_restore_binding,
                                verify_inhibition, db_container):
    """Fixed SQL only; no external bytes/registry mutation or application restart."""
    verify = _ordinary_restore_fence(snapshot,approved=approved,
        ordinary_restore_binding=ordinary_restore_binding,verify_inhibition=verify_inhibition,
        db_container=db_container)
    if _ordinary_restore_psql(db_container,verify,ORDINARY_RESTORE_QUARANTINE_SQL,write=True):
        raise StorageError('ordinary restore quarantine result refused')
    verify()


def reconcile_ordinary_restore(snapshot, *, approved, ordinary_restore_binding,
                               verify_inhibition, db_container):
    """Reconcile within the signed restore process; never invoke legacy intake."""
    verify = _ordinary_restore_fence(snapshot,approved=approved,
        ordinary_restore_binding=ordinary_restore_binding,verify_inhibition=verify_inhibition,
        db_container=db_container)
    def query(sql,_db_user,_db_name):
        return _ordinary_restore_psql(db_container,verify,sql)

    def enumerate_bound(selected,image):
        verify()
        result = list_storage_files(selected,image)
        verify()
        return result

    # The producer's stdout is the signed worker's one-JSON receipt channel.
    result = reconcile_snapshot(snapshot,'homecloud','homecloud',snapshot['image_id'],
                                query=query,enumerate_files=enumerate_bound,detailed=False,
                                report_stream=sys.stderr)
    verify()
    if result != 0:
        raise StorageError('ordinary restore reconciliation failed')


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (StorageError, OSError, subprocess.TimeoutExpired):
        print('RECONCILE: required database/storage inspection failed', file=sys.stderr)
        sys.exit(1)
