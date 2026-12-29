#!/usr/bin/env python3
"""Exercise real restore preflight/failure cleanup with fake Docker only.

Every invocation is a shell function: this suite cannot connect to a daemon.
SQL semantics are tested separately against an explicitly owned disposable DB.
"""
import gzip
import json
import io
import tarfile
import os
import re
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
CORE = 'users files folders share_links upload_sessions refresh_tokens migrations'
COPY_CURRENT = CORE + ' upload_chunks download_capabilities storage_locations upload_workspaces ssd_finalization_operations ssd_finalization_chunks public_share_operations archive_download_capabilities file_copy_admission file_copy_operations'
PREVIEW = COPY_CURRENT + ' user_deletion_operations'
VIEWER = PREVIEW + ' viewer_capabilities'
PREVIOUS = VIEWER + ' public_share_appearance public_folder_showcase external_libraries external_library_nodes external_library_acl external_library_links external_library_uploads owner_admission_receipts upload_admission_settings user_favorites nfs_append_operations file_activity recent_files file_versions file_version_operations file_version_cleanup'
HISTORY = PREVIOUS + ' external_library_management_operations external_library_management_refusals external_library_replacement_captures storage_history_samples'
CURRENT = HISTORY + ' private_share_grants ssd_owner_cancellation_requests'
MIGRATIONS = []
for path in sorted((ROOT / 'backend/src/migrations').glob('*.ts')):
    timestamp = path.name.split('-', 1)[0]
    match = re.search(r'export class\s+([A-Za-z0-9]+)', path.read_text())
    if not match or not match.group(1).endswith(timestamp):
        raise AssertionError('Unexpected migration source: ' + path.name)
    MIGRATIONS.append(timestamp + ':' + match.group(1))
if len(MIGRATIONS) != 66 or MIGRATIONS[-25:] != [
    "1792832400000:PublicShareAppearance1792832400000",
    "1792832500000:FinalizeOwnerSsdFilename1792832500000",
    "1792832600000:PublicFolderShowcase1792832600000",
    "1792832700000:CreateExternalLibraries1792832700000",
    "1792832800000:ExternalLibraryDeliveries1792832800000",
    "1792832900000:OwnerAdmissionReceipts1792832900000",
    "1792833000000:UploadAdmissionSettings1792833000000",
    "1792833100000:NativeDownloadContinuation1792833100000",
    "1792833200000:ActiveSessionManagement1792833200000",
    "1792833300000:CreateUserFavorites1792833300000",
    "1792833400000:CreateNfsAppendOperations1792833400000",
    "1792833500000:SearchMetadataIndexes1792833500000",
    "1792833600000:CreateFileActivity1792833600000",
    "1792833700000:CreateFileVersions1792833700000",
    "1792833710000:EnableSsdVersionPublication1792833710000",
    "1792833800000:StorageAnalyzerIndexes1792833800000",
    "1792833900000:ExternalLibraryEnabled1792833900000",
    "1792834000000:ExternalLibraryManagement1792834000000",
    "1792834100000:ExternalLibraryReplacement1792834100000",
    "1792834200000:ExternalLibraryReplacementCapture1792834200000",
    "1792834300000:CreateStorageHistorySamples1792834300000",
    "1792834400000:CreatePrivateShareGrants1792834400000",
    "1792834500000:AddNfsResumableCapture1792834500000",
    "1792834600000:AddTrashGeneration1792834600000",
    "1792834700000:EnableOwnerSsdCancellation1792834700000",
]:
    raise AssertionError("Expected cover, SSD filename guard and showcase after 41 source migrations")
if MIGRATIONS[30] != '1792831300000:FileCopyAdmission1792831300000':
    raise AssertionError('Unexpected copy migration')
if MIGRATIONS[31] != '1792831400000:AddUserRolesAndSessionVersion1792831400000':
    raise AssertionError('Unexpected administrative users migration')
if MIGRATIONS[32] != '1792831500000:RevokeLegacyRefreshTokens1792831500000':
    raise AssertionError('Unexpected session migration')
if MIGRATIONS[33] != '1792831600000:NormalizeUserEmails1792831600000':
    raise AssertionError('Unexpected email migration')
if MIGRATIONS[34] != '1792831700000:UserDeletionCleanup1792831700000':
    raise AssertionError('Unexpected user deletion migration')
if MIGRATIONS[35] != '1792831800000:PreviewContentIdentity1792831800000':
    raise AssertionError('Unexpected preview identity migration')
if MIGRATIONS[36] != '1792831900000:CreateViewerCapabilities1792831900000':
    raise AssertionError('Unexpected viewer capability migration')
if MIGRATIONS[37] != '1792832000000:BindViewerAuthFamilies1792832000000':
    raise AssertionError('Unexpected viewer auth-family migration')
if MIGRATIONS[38] != '1792832100000:EnableSsdUploadBinding1792832100000':
    raise AssertionError('Unexpected SSD upload binding migration')
if MIGRATIONS[39] != '1792832200000:EnablePublicSsdUploadBinding1792832200000':
    raise AssertionError('Unexpected public SSD upload binding migration')
if MIGRATIONS[40] != '1792832300000:CancelPublicSsdFinalization1792832300000':
    raise AssertionError('Unexpected public SSD cancellation migration')

PREVIEW_CATALOG = 'columns:5:9d2ea79030765c18eb1ca2aff649a01a21e8527b44adb3d277f78bdd5903a215\nfunctions:3:42ba0214ed2269b8282a56c88d151a2fdb6ce05d76c5bed8147c626c9eca248a\ntriggers:6:806b97a9d0d89b3c3e55902c0d3cbcb4b4f7b80c980972d7a6e99039f308b096'

RELEASE_CATALOG = "e686745983fc79b4c0b186d865765b32000375136e6c692123603193551e7d8a"
HOTFIX_CATALOG = "bd394379cfed8ee41ac3350d569f0fa84ea3378806216f3771939e7575465b2c"
RELEASE_PREVIEW_CATALOG = PREVIEW_CATALOG.replace("42ba0214ed2269b8282a56c88d151a2fdb6ce05d76c5bed8147c626c9eca248a", "32c8541ea71e180f556af0339894f8a8d6398a3336a451044e0c3c2da937a0f9")

def inventory(rows):
    return json.dumps([
        len(rows),
        [row.split(':', 1) for row in rows],
    ])

COPY_MIGRATIONS = MIGRATIONS[:31]
ADMIN_MIGRATIONS = MIGRATIONS[:32]
SESSION_MIGRATIONS = MIGRATIONS[:33]

class RestorePreflight(unittest.TestCase):
    def run_fixture(self, tables=None, replay_fail=False, pending_fail=False,
                    destructive=False, final_rc=0, ownership_fail=False,
                    migration_fail=False, columns_fail=False, backend_volumes=False,
                    legacy_copy=False, legacy_admin=False, legacy_session=False,
                    legacy_preview=False, legacy_viewer=False, legacy_bound_viewer=False, legacy_112=False, legacy_history=False, private_grant_catalog_fail=False,
                    missing_ssd_migration=False,
                    preview_catalog_fail=False, viewer_reset_fail=False, external_reset_fail=False):
        if tables is None:
            tables = PREVIEW if legacy_preview else VIEWER if legacy_viewer or legacy_bound_viewer else PREVIOUS if legacy_112 else HISTORY if legacy_history else CURRENT
        source = (ROOT / 'scripts/restore.sh').read_text()
        start = source.index('# The dump is SQL, not a list of table names.')
        end = source.index('# Security: scan a storage', start)
        block = source[start:end]
        with tempfile.TemporaryDirectory(prefix='d1-restore-') as tmp:
            directory = Path(tmp)
            dump = directory / 'fixture.sql.gz'
            with gzip.open(dump, 'wt') as writer:
                writer.write('CREATE TABLE public.fixture (id integer);\n')
            archive = directory / 'fixture.tar.gz'
            with tarfile.open(archive, 'w:gz') as writer:
                entry = tarfile.TarInfo('user/file')
                entry.size = 4
                writer.addfile(entry, io.BytesIO(b'data'))
            env = dict(os.environ, TEST_ARCHIVE=str(archive), TEST_TMP=tmp, TEST_DUMP=str(dump),
                       TEST_SCRIPT_DIR=str(ROOT / 'scripts'),
                       TEST_TABLES=(COPY_CURRENT if legacy_copy or legacy_admin or
                                    legacy_session else tables),
                       TEST_MIGRATIONS=inventory((MIGRATIONS[:40] + MIGRATIONS[-1:]) if missing_ssd_migration else MIGRATIONS),
                       TEST_CURRENT=CURRENT,
                       TEST_HISTORY_MIGRATIONS=inventory(MIGRATIONS[:62]),
                       TEST_PRIVATE_GRANT_CATALOG_FAIL=str(int(private_grant_catalog_fail)),
                       TEST_PRIOR_RELEASE_MIGRATIONS=inventory(MIGRATIONS[:58]),
                       TEST_MANAGEMENT_MIGRATIONS=inventory(MIGRATIONS[:59]),
                       TEST_REPLACEMENT_MIGRATIONS=inventory(MIGRATIONS[:60]),
                       TEST_PREVIEW_CATALOG=PREVIEW_CATALOG,
                       TEST_RELEASE_PREVIEW_CATALOG=RELEASE_PREVIEW_CATALOG, TEST_RELEASE_CATALOG=RELEASE_CATALOG, TEST_HOTFIX_CATALOG=HOTFIX_CATALOG,
                       TEST_PREVIEW_CATALOG_FAIL=str(int(preview_catalog_fail)),
                       TEST_VIEWER_RESET_FAIL=str(int(viewer_reset_fail)),
                       TEST_EXTERNAL_RESET_FAIL=str(int(external_reset_fail)),
                       TEST_INITIAL_MIGRATIONS=inventory(
                           COPY_MIGRATIONS if legacy_copy else
                           ADMIN_MIGRATIONS if legacy_admin else
                           SESSION_MIGRATIONS if legacy_session else
                           MIGRATIONS[:35] if legacy_preview else
                           MIGRATIONS[:37] if legacy_viewer else
                           MIGRATIONS[:38] if legacy_bound_viewer else
                           MIGRATIONS[:58] if legacy_112 else MIGRATIONS[:62] if legacy_history else MIGRATIONS
                       ),
                       TEST_REPLAY_FAIL=str(int(replay_fail)), TEST_PENDING_FAIL=str(int(pending_fail)),
                       TEST_OWNERSHIP_FAIL=str(int(ownership_fail)), TEST_MIGRATION_FAIL=str(int(migration_fail)),
                       TEST_COLUMNS_FAIL=str(int(columns_fail)), TEST_BACKEND_VOLUMES=str(int(backend_volumes)))
            shim = r'''set -euo pipefail
log() { printf '%s\n' "$*"; }
err() { printf '%s\n' "$*" >&2; }
die() { err "$*"; exit 1; }
random_hex() { printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n'; }
DB_USER=fixture
DB_NAME=fixture
CORE_TABLE_NAMES="users files folders share_links upload_sessions refresh_tokens migrations"
PG_DUMP_FILE="$TEST_DUMP"
SCRIPT_DIR="$TEST_SCRIPT_DIR"
BACKEND_IMAGE=fixture-backend
STORAGE_PATH=/storage
STORAGE_ARCHIVE="$TEST_ARCHIVE"
MOCK_MIGRATED=0
docker() {
  printf '%s\n' "$*" >> "$TEST_TMP/docker.log"
  case "$*" in
    "compose config --format json") printf '{"services":{"db":{"image":"fixture-postgres"}}}\n' ;;
    "image inspect -f {{.Id}} fixture-postgres") printf 'sha256:fixtureimage\n' ;;
    "image inspect -f {{json .Config.Volumes}} sha256:fixtureimage") printf '{"/var/lib/postgresql/data":{}}\n' ;;
    "image inspect -f {{.Id}} fixture-backend") printf 'sha256:backendimage\n' ;;
    "image inspect -f {{json .Config.Volumes}} sha256:backendimage")
      if [ "$TEST_BACKEND_VOLUMES" = 1 ]; then printf '{"/storage":{}}\n'; else printf 'null\n'; fi ;;
    run*) cat > "$TEST_TMP/archive-metadata"; [ "$TEST_MIGRATION_FAIL" = 0 ] || return 9
      touch "$TEST_TMP/migrated" ;;
    create*) ;;
    start*) ;;
    "inspect -f"*) [ "$TEST_OWNERSHIP_FAIL" = 0 ] && printf '%s\n' "$VALIDATION_TOKEN" || printf 'foreign-token\n' ;;
    "rm -fv homecloud-restore-validation-"*) ;;
    "exec "*" pg_isready "*) ;;
    "exec -i "*|"compose exec -T db psql "*)
      case "$*" in
        *"SELECT count(*) FROM information_schema.tables"*) if [ -f "$TEST_TMP/migrated" ]; then set -- $TEST_CURRENT; else set -- $TEST_TABLES; fi; printf '%s\n' "$#" ;;
        *"SELECT 1 FROM information_schema.tables"*)
          local available="$TEST_TABLES"
          if [ -f "$TEST_TMP/migrated" ]; then available="$TEST_CURRENT"; fi
          for table in $available; do
            if [[ "$*" == *"table_name='$table'"* ]]; then printf '1\n'; return; fi
          done ;;
        *"SELECT jsonb_build_array(count(*)"*)
          if [ -f "$TEST_TMP/migrated" ]; then
            printf '%s\n' "$TEST_MIGRATIONS"
          else
            printf '%s\n' "$TEST_INITIAL_MIGRATIONS"
          fi ;;
        *"WITH column_catalog AS"*)
          if [ "$TEST_PREVIEW_CATALOG_FAIL" = 1 ] &&
             [ -f "$TEST_TMP/migrated" ]; then
            printf 'invalid\n'
          else
            if [ -f "$TEST_TMP/migrated" ] || [ "$TEST_INITIAL_MIGRATIONS" = "$TEST_MIGRATIONS" ] || [ "$TEST_INITIAL_MIGRATIONS" = "$TEST_PRIOR_RELEASE_MIGRATIONS" ] || [ "$TEST_INITIAL_MIGRATIONS" = "$TEST_HISTORY_MIGRATIONS" ]; then
              printf '%s\n' "$TEST_RELEASE_PREVIEW_CATALOG"
            else printf '%s\n' "$TEST_PREVIEW_CATALOG"; fi
          fi ;;
        *"WHERE false"*) [ "$TEST_COLUMNS_FAIL" = 0 ] || return 10 ;;
        *"SELECT count(*) FROM public.migrations"*) printf '1\n' ;;
        *"SELECT string_agg"*) printf 'id,storagePath\n' ;;
        *"-qAt -f -") cat >/dev/null; printf 't\n' ;;
        *"Exact private share grant catalog"*) if [ "$TEST_PRIVATE_GRANT_CATALOG_FAIL" = 1 ]; then printf 'invalid\n'; else printf 'c038c45c9e5380b228c2835ab81ff219fe9fab10fdc60116bb10ddc5e117c151\n'; fi ;;
        *"Exact HomeCloud 1.1.3 storage history catalog"*) printf '6ee13eb7661ff314facca604102a8599d9ddc2eceec99d87cc830ac19528b560\n' ;;
        *"Exact HomeCloud 1.1.2 activity and version catalog"*) if [ -f "$TEST_TMP/migrated" ] || [ "$TEST_INITIAL_MIGRATIONS" = "$TEST_MIGRATIONS" ]; then printf '%s\n' "$TEST_HOTFIX_CATALOG"; else printf '%s\n' "$TEST_RELEASE_CATALOG"; fi ;;
        *"Exact active session management catalog"*) printf 't\n' ;;
        *"Exact NFS append operation catalog"*) if [ -f "$TEST_TMP/migrated" ] || [ "$TEST_INITIAL_MIGRATIONS" = "$TEST_MIGRATIONS" ]; then printf '54961118c1428da9a1c79dab6f5a9ef1735893028391aa7e499294c5a0c51574\n'; else printf '06098d614802f1690eeca6a1f554ffd19947c2249bfee730cae1f22b037c2514\n'; fi ;;
        *"Exact user favorites catalog"*) printf '758e7c3f76c05f5de3a1c8756e6696e7360950ee8ee88d46210167228ba0f590\n' ;;
        *"Exact native download continuation catalog"*) printf 't\n' ;;
        *"Exact upload admission settings catalog"*) printf 'eb8c4d756d1f2584b8e76937409b7679833d252074de0a5ca652f86b9d4896c2\n' ;;
        *"Exact upload admission settings singleton"*) printf 't\n' ;;
        *"Exact owner admission receipt catalog"*) printf '1bdfd91f551015019257a4e953cbeb8fca8f7327107d3862661ccb7908c5fc78\n' ;;
        *"Exact external library delivery catalog"*) printf 'c42e9f3ec3bc8d97128fce83ed5e907fcbc468a9e457defbae18e669f6179b6a\n' ;;
        *"Exact external library catalog"*)
          if [ -f "$TEST_TMP/migrated" ] || [ "$TEST_INITIAL_MIGRATIONS" = "$TEST_MIGRATIONS" ] || [ "$TEST_INITIAL_MIGRATIONS" = "$TEST_HISTORY_MIGRATIONS" ]; then
            printf '7e8f316bac6d715604ba0e86a2a33175b72f9b6fa27067c8cf56b0d46d588ef3\n'
          elif [ "$TEST_INITIAL_MIGRATIONS" = "$TEST_REPLACEMENT_MIGRATIONS" ]; then printf '4b8c54543474795200e25f7d9a3e573c3467c04138f358efdc46b4e00fb9b237\n'
          elif [ "$TEST_INITIAL_MIGRATIONS" = "$TEST_MANAGEMENT_MIGRATIONS" ]; then printf 'f80f6e717d52f97d541bff8fd892357db430b478c3519da649cb30ce08ffe951\n'
          elif [ "$TEST_INITIAL_MIGRATIONS" = "$TEST_PRIOR_RELEASE_MIGRATIONS" ]; then printf '99cc02af58d2c6aa780605f7475f63750133c0050439683b90134ce56d29d888\n'
          else printf '2affeac02c1006ccd33a9e1db6adce990b070606297535b3ba0509a94dd4e895\n'; fi ;;
        *"Exact public folder showcase catalog"*) printf 't\n' ;;
        *"Exact SSD final filename guard"*) printf 't\n' ;;
        *"pg_catalog.pg_attribute"*"public.viewer_capabilities"*) printf 't\n' ;;
        *"SELECT NOT EXISTS (SELECT 1 FROM public.viewer_capabilities)"*) printf 't\n' ;;
        *'UPDATE public.refresh_tokens SET "authFamilyId" = NULL'*)
          if [ "$TEST_VIEWER_RESET_FAIL" = 1 ]; then printf 'f\n'; else printf 't\n'; fi ;;
        *"UPDATE public.external_library_acl"*"SET upload_users=CASE"*)
          if [ "$TEST_EXTERNAL_RESET_FAIL" = 1 ]; then printf 'f\n'; else printf 't\n'; fi ;;
        *"SELECT count(*) FROM users"*) printf '0\n' ;;
        *) local sql; sql=$(cat)
           if [[ "$sql" == *'DO $recovery_pending$'* ]]; then
             [ "$TEST_PENDING_FAIL" = 0 ] || return 7
           else [ "$TEST_REPLAY_FAIL" = 0 ] || return 8; fi ;;
      esac ;;
    "compose stop ingress frontend backend") ;;
    *) printf 'Unexpected Docker fixture call: %s\n' "$*" >&2; return 99 ;;
  esac
}
'''
            action = '\nvalidate_dump_in_isolated_database\n'
            if destructive:
                action = f'\nRESTORE_DESTRUCTIVE=1\nexit {final_rc}\n'
            result = subprocess.run(['bash', '-c', shim + block + action], env=env,
                                    text=True, capture_output=True)
            calls = (directory / 'docker.log').read_text().splitlines() if (directory / 'docker.log').exists() else []
            return result, calls

    def assert_no_production_changes(self, calls):
        self.assertFalse(any(call.startswith('compose stop') or call.startswith('compose up')
                             or call.startswith('compose exec') for call in calls), calls)

    def test_current_schema_preflight_is_isolated_and_owned_cleanup(self):
        result, calls = self.run_fixture()
        self.assertEqual(result.returncode, 0, result.stderr)
        create = next(call for call in calls if call.startswith('create '))
        for flag in ['--network none', '--read-only', '--tmpfs /var/lib/postgresql/data:',
                     '--pids-limit 128', '--memory 512m', '--cpus 1', '--security-opt no-new-privileges']:
            self.assertIn(flag, create)
        self.assertNotIn(' -v ', create)
        self.assertNotIn(' --mount ', create)
        self.assertNotIn(' -p ', create)
        self.assertTrue(any(call.startswith('rm -fv homecloud-restore-validation-') for call in calls))
        self.assert_no_production_changes(calls)

    def test_migration_replay_is_isolated_and_pinned(self):
        result, calls = self.run_fixture()
        self.assertEqual(result.returncode, 0, result.stderr)
        migration = next((call for call in calls if call.startswith('run ')), '')
        self.assertTrue(migration, 'migration replay is missing')
        for flag in ['--network container:homecloud-restore-validation-', '--pull=never',
                     '--read-only', '--memory 512m', '--pids-limit 128',
                     '--tmpfs /storage:', '--tmpfs /tmp:', 'sha256:backendimage']:
            self.assertIn(flag, migration)
        self.assertIn('migration:run', '\n'.join(calls))
        self.assertNotIn(' -v ', migration)
        self.assertNotIn(' --volumes-from ', migration)
        self.assert_no_production_changes(calls)

    def test_legacy_copy_schema_migrates_to_admin_users_schema(self):
        result, calls = self.run_fixture(legacy_copy=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(any(call.startswith('run ') for call in calls))
        self.assert_no_production_changes(calls)

    def test_admin_schema_migrates_to_session_revocation_schema(self):
        result, calls = self.run_fixture(legacy_admin=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(any(call.startswith('run ') for call in calls))
        self.assert_no_production_changes(calls)

    def test_session_schema_migrates_to_canonical_email_schema(self):
        result, calls = self.run_fixture(legacy_session=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(any(call.startswith('run ') for call in calls))
        self.assert_no_production_changes(calls)

    def test_previous_preview_schema_migrates_in_isolation(self):
        result, calls = self.run_fixture(legacy_preview=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(any(call.startswith('run ') for call in calls))
        self.assert_no_production_changes(calls)

    def test_previous_viewer_schema_migrates_in_isolation(self):
        result, calls = self.run_fixture(legacy_viewer=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(any(call.startswith('run ') for call in calls))
        self.assert_no_production_changes(calls)

    def test_bound_viewer_schema_must_reach_ssd_binding_in_isolation(self):
        for missing in (False, True):
            with self.subTest(missing=missing):
                result, calls = self.run_fixture(
                    legacy_bound_viewer=True, missing_ssd_migration=missing,
                )
                self.assertTrue(any(call.startswith('run ') for call in calls))
                if missing:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('migration set differs', result.stderr)
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)
                self.assert_no_production_changes(calls)

    def test_damaged_preview_catalog_blocks_before_production(self):
        result, calls = self.run_fixture(
            legacy_preview=True, preview_catalog_fail=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('preview catalog differs', result.stderr)
        self.assertTrue(any(call.startswith('run ') for call in calls))
        self.assert_no_production_changes(calls)

    def test_migration_error_blocks_before_production(self):
        result, calls = self.run_fixture(migration_fail=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('migration', result.stderr.lower())
        self.assert_no_production_changes(calls)

    def test_incomplete_viewer_family_reset_blocks_before_production(self):
        result, calls = self.run_fixture(viewer_reset_fail=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Viewer authorization families must be cleared', result.stderr)
        self.assert_no_production_changes(calls)

    def test_external_delivery_reset_is_required_before_production(self):
        result, calls = self.run_fixture(external_reset_fail=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('External library delivery must be disabled', result.stderr)
        self.assert_no_production_changes(calls)

    def test_external_delivery_reset_precedes_restore_completion(self):
        source = (ROOT / 'scripts/restore.sh').read_text()
        action = source[source.index('disable_restored_external_delivery() {'):
                        source.index('remove_restore_migration_container() {')]
        self.assertNotIn('SET revoked_at', action)
        self.assertIn("SET deposit_resume_at=GREATEST(deposit_resume_at,clock_timestamp()+interval '24 hours')", action)
        fenced = source[source.index('log "  Migrations: OK"'):]
        self.assertLess(fenced.index('disable_restored_external_delivery'),
                        fenced.index('complete "$RESTORE_TOKEN"'))

    def test_current_missing_required_columns_blocks_before_production(self):
        result, calls = self.run_fixture(columns_fail=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('column', result.stderr.lower())
        self.assert_no_production_changes(calls)

    def test_backend_volume_declaration_blocks_helper_creation(self):
        result, calls = self.run_fixture(backend_volumes=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(call.startswith('run ') for call in calls))
        self.assert_no_production_changes(calls)

    def test_historical_schema_preflight(self):
        result, calls = self.run_fixture(tables=CORE)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_no_production_changes(calls)

    def test_previous_test_112_replays_library_enabled_migration(self):
        result, calls = self.run_fixture(legacy_112=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(any(call.startswith('run ') for call in calls))
        self.assert_no_production_changes(calls)

    def test_historical_39_table_schema_replays_private_grants(self):
        result, calls = self.run_fixture(legacy_history=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assert_no_production_changes(calls)

    def test_private_grant_catalog_tamper_blocks_before_production(self):
        result, calls = self.run_fixture(private_grant_catalog_fail=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Private share grant catalog differs', result.stderr)
        self.assert_no_production_changes(calls)

    def test_sql_error_blocks_before_production(self):
        result, calls = self.run_fixture(replay_fail=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('dump rejected', result.stderr)
        self.assert_no_production_changes(calls)

    def test_unknown_schema_blocks_before_production(self):
        result, calls = self.run_fixture(tables=CURRENT + ' unexpected')
        self.assertNotEqual(result.returncode, 0)
        self.assert_no_production_changes(calls)

    def test_pending_ssd_blocks_before_production(self):
        result, calls = self.run_fixture(pending_fail=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Unsupported pending SSD', result.stderr)
        self.assert_no_production_changes(calls)

    def test_cleanup_refuses_foreign_container(self):
        result, calls = self.run_fixture(ownership_fail=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(call.startswith('rm ') for call in calls))
        self.assert_no_production_changes(calls)

    def test_destructive_failures_fence_writers_and_preserve_status(self):
        for code in [1, 7, 130, 143]:
            with self.subTest(code=code):
                result, calls = self.run_fixture(destructive=True, final_rc=code)
                self.assertEqual(result.returncode, code)
                self.assertEqual(calls, ['compose stop ingress frontend backend'])
                self.assertIn('writers remain fenced', result.stderr)

    def test_owned_migration_writer_cleanup_and_foreign_refusal(self):
        source=(ROOT/'scripts/restore.sh').read_text()
        start=source.index('remove_restore_migration_container() {')
        end=source.index('remove_validation_container() {',start)
        block=source[start:end]
        for actual_token in ('own-token','foreign-token'):
            shim='''set -euo pipefail
RESTORE_TOKEN=own-token
RESTORE_MIGRATION_CONTAINER=own-migration
err() { :; }
docker() {
  case "$1" in
    inspect) printf '%s\n' "$TEST_TOKEN" ;;
    rm) printf 'REMOVED_OWN_MIGRATION\n' >&2 ;;
    *) return 99 ;;
  esac
}
'''
            result=subprocess.run(['bash','-c',shim+block+'\nremove_restore_migration_container\n'],env=dict(os.environ,TEST_TOKEN=actual_token),capture_output=True,text=True)
            self.assertEqual(result.returncode,0 if actual_token=='own-token' else 1)
            self.assertEqual('REMOVED_OWN_MIGRATION' in result.stderr,actual_token=='own-token')

    def test_success_cleanup_does_not_stop_services(self):
        result, calls = self.run_fixture(destructive=True, final_rc=0)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(calls, [])

if __name__ == '__main__':
    unittest.main()
