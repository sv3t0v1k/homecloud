#!/usr/bin/env python3
"""Run the real restore schema gate without stopping services or writing data."""
import os
import json
import re
import sys
from pathlib import Path
import subprocess
import unittest

ROOT = Path(__file__).resolve().parents[2]
BASELINE = '--baseline-root' in sys.argv
if BASELINE:
    marker = sys.argv.index('--baseline-root')
    ROOT = Path(sys.argv[marker + 1])
    del sys.argv[marker:marker + 2]
CORE = {'users', 'files', 'folders', 'share_links', 'upload_sessions', 'refresh_tokens', 'migrations'}
CURRENT_EXTRA = {'upload_chunks', 'download_capabilities', 'storage_locations', 'upload_workspaces',
                 'ssd_finalization_operations', 'ssd_finalization_chunks',
                 'public_share_operations', 'archive_download_capabilities'}

def source_migrations():
    rows = []
    for path in sorted((ROOT / 'backend/src/migrations').glob('*.ts')):
        timestamp = path.name.split('-', 1)[0]
        match = re.search(r'export class\s+([A-Za-z0-9]+)', path.read_text())
        if not match or not match.group(1).endswith(timestamp):
            raise AssertionError('Unexpected migration source: ' + path.name)
        rows.append(timestamp + ':' + match.group(1))
    expected_release = [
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
    ]
    if len(rows) != 66 or rows[-14:] != expected_release:
        raise AssertionError('Unexpected 1.1.4 migration suffix')
    rows = rows[:-14]
    if len(rows) != 52 or rows.pop() != "1792833400000:CreateNfsAppendOperations1792833400000" or rows.pop() != "1792833300000:CreateUserFavorites1792833300000" or rows.pop() != "1792833200000:ActiveSessionManagement1792833200000" or rows.pop() != "1792833100000:NativeDownloadContinuation1792833100000" or rows.pop() != "1792833000000:UploadAdmissionSettings1792833000000" or rows.pop() != "1792832900000:OwnerAdmissionReceipts1792832900000" or rows.pop() != "1792832800000:ExternalLibraryDeliveries1792832800000" or rows.pop() != "1792832700000:CreateExternalLibraries1792832700000" or rows.pop() != "1792832600000:PublicFolderShowcase1792832600000" or rows.pop() != "1792832500000:FinalizeOwnerSsdFilename1792832500000" or rows.pop() != "1792832400000:PublicShareAppearance1792832400000":
        raise AssertionError("Expected cover, SSD filename guard and showcase after 41 source migrations")
    if rows[30] != '1792831300000:FileCopyAdmission1792831300000':
        raise AssertionError('Unexpected copy migration')
    if rows[31] != '1792831400000:AddUserRolesAndSessionVersion1792831400000':
        raise AssertionError('Unexpected admin migration')
    if rows[32] != '1792831500000:RevokeLegacyRefreshTokens1792831500000':
        raise AssertionError('Unexpected session migration')
    if rows[33] != '1792831600000:NormalizeUserEmails1792831600000':
        raise AssertionError('Unexpected email migration')
    if rows[34] != '1792831700000:UserDeletionCleanup1792831700000':
        raise AssertionError('Unexpected user deletion migration')
    if rows[35] != '1792831800000:PreviewContentIdentity1792831800000':
        raise AssertionError('Unexpected preview identity migration')
    if rows[36] != '1792831900000:CreateViewerCapabilities1792831900000':
        raise AssertionError('Unexpected viewer capability migration')
    if rows[37] != '1792832000000:BindViewerAuthFamilies1792832000000':
        raise AssertionError('Unexpected viewer auth-family migration')
    if rows[38] != '1792832100000:EnableSsdUploadBinding1792832100000':
        raise AssertionError('Unexpected SSD upload binding migration')
    if rows[39] != '1792832200000:EnablePublicSsdUploadBinding1792832200000':
        raise AssertionError('Unexpected public SSD upload binding migration')
    if rows[40] != '1792832300000:CancelPublicSsdFinalization1792832300000':
        raise AssertionError('Unexpected public SSD cancellation migration')
    return rows

PREVIEW_CATALOG = 'columns:5:9d2ea79030765c18eb1ca2aff649a01a21e8527b44adb3d277f78bdd5903a215\nfunctions:3:42ba0214ed2269b8282a56c88d151a2fdb6ce05d76c5bed8147c626c9eca248a\ntriggers:6:806b97a9d0d89b3c3e55902c0d3cbcb4b4f7b80c980972d7a6e99039f308b096'

RELEASE_CATALOG = "e686745983fc79b4c0b186d865765b32000375136e6c692123603193551e7d8a"
RELEASE_PREVIEW_CATALOG = PREVIEW_CATALOG.replace("42ba0214ed2269b8282a56c88d151a2fdb6ce05d76c5bed8147c626c9eca248a", "32c8541ea71e180f556af0339894f8a8d6398a3336a451044e0c3c2da937a0f9")

CURRENT_MIGRATIONS = [] if BASELINE else source_migrations()
HISTORICAL_MIGRATIONS = CURRENT_MIGRATIONS[:30]
COPY_MIGRATIONS = CURRENT_MIGRATIONS[:31]
ADMIN_MIGRATIONS = CURRENT_MIGRATIONS[:32]
SESSION_MIGRATIONS = CURRENT_MIGRATIONS[:33]
COPY_EXTRA = {'file_copy_admission', 'file_copy_operations'}
DELETION_EXTRA = {'user_deletion_operations'}
COPY_TABLES = CORE | CURRENT_EXTRA | COPY_EXTRA
PREVIEW_TABLES = COPY_TABLES | DELETION_EXTRA
VIEWER_TABLES = PREVIEW_TABLES | {'viewer_capabilities'}
COVER_TABLES = VIEWER_TABLES | {'public_share_appearance'}
SHOWCASE_TABLES = COVER_TABLES | {'public_folder_showcase'}
EXTERNAL_TABLES = SHOWCASE_TABLES | {'external_libraries', 'external_library_nodes', 'external_library_acl'}
EXTERNAL_DELIVERY_TABLES = EXTERNAL_TABLES | {'external_library_links', 'external_library_uploads'}
OWNER_ADMISSION_TABLES = EXTERNAL_DELIVERY_TABLES | {'owner_admission_receipts'}
NATIVE_TABLES = OWNER_ADMISSION_TABLES | {'upload_admission_settings'}
FAVORITES_TABLES = NATIVE_TABLES | {'user_favorites'}
NFS_APPEND_TABLES = FAVORITES_TABLES | {'nfs_append_operations'}
ENABLED_TABLES = NFS_APPEND_TABLES | {'file_activity','recent_files','file_versions','file_version_operations','file_version_cleanup'}
REPLACEMENT_TABLES = ENABLED_TABLES | {'external_library_management_operations','external_library_management_refusals'}
CAPTURE_TABLES = REPLACEMENT_TABLES | {'external_library_replacement_captures'}
HISTORY_TABLES = CAPTURE_TABLES | {'storage_history_samples'}
CAPTURE_113_TABLES = HISTORY_TABLES | {'private_share_grants'}
CURRENT_TABLES = CAPTURE_113_TABLES | {'ssd_owner_cancellation_requests'}
COVER_MIGRATIONS = CURRENT_MIGRATIONS + ['1792832400000:PublicShareAppearance1792832400000']
FINAL_NAME_MIGRATIONS = COVER_MIGRATIONS + ['1792832500000:FinalizeOwnerSsdFilename1792832500000']
SHOWCASE_MIGRATIONS = FINAL_NAME_MIGRATIONS + ['1792832600000:PublicFolderShowcase1792832600000']

EXTERNAL_MIGRATIONS = SHOWCASE_MIGRATIONS + ['1792832700000:CreateExternalLibraries1792832700000']
EXTERNAL_DELIVERY_MIGRATIONS = EXTERNAL_MIGRATIONS + ['1792832800000:ExternalLibraryDeliveries1792832800000']
OWNER_ADMISSION_MIGRATIONS = EXTERNAL_DELIVERY_MIGRATIONS + ['1792832900000:OwnerAdmissionReceipts1792832900000']
UPLOAD_ADMISSION_MIGRATIONS = OWNER_ADMISSION_MIGRATIONS + ['1792833000000:UploadAdmissionSettings1792833000000']
NATIVE_MIGRATIONS = UPLOAD_ADMISSION_MIGRATIONS + ['1792833100000:NativeDownloadContinuation1792833100000']
ACTIVE_SESSIONS_MIGRATIONS = NATIVE_MIGRATIONS + ['1792833200000:ActiveSessionManagement1792833200000']
FAVORITES_MIGRATIONS = ACTIVE_SESSIONS_MIGRATIONS + ['1792833300000:CreateUserFavorites1792833300000']
NFS_APPEND_MIGRATIONS = FAVORITES_MIGRATIONS + ['1792833400000:CreateNfsAppendOperations1792833400000']
PREVIOUS_RELEASE_MIGRATIONS = NFS_APPEND_MIGRATIONS + [
    "1792833500000:SearchMetadataIndexes1792833500000",
    "1792833600000:CreateFileActivity1792833600000",
    "1792833700000:CreateFileVersions1792833700000",
    "1792833710000:EnableSsdVersionPublication1792833710000",
    "1792833800000:StorageAnalyzerIndexes1792833800000",
]
ENABLED_MIGRATIONS = PREVIOUS_RELEASE_MIGRATIONS + ["1792833900000:ExternalLibraryEnabled1792833900000"]
MANAGEMENT_MIGRATIONS = ENABLED_MIGRATIONS + ["1792834000000:ExternalLibraryManagement1792834000000"]
REPLACEMENT_MIGRATIONS = MANAGEMENT_MIGRATIONS + ["1792834100000:ExternalLibraryReplacement1792834100000"]
CAPTURE_MIGRATIONS = REPLACEMENT_MIGRATIONS + ["1792834200000:ExternalLibraryReplacementCapture1792834200000"]
HISTORY_MIGRATIONS = CAPTURE_MIGRATIONS + ["1792834300000:CreateStorageHistorySamples1792834300000"]
PRIVATE_GRANT_MIGRATIONS = HISTORY_MIGRATIONS + ["1792834400000:CreatePrivateShareGrants1792834400000"]
RELEASE_113_MIGRATIONS = PRIVATE_GRANT_MIGRATIONS + ["1792834500000:AddNfsResumableCapture1792834500000"]
TRASH_MIGRATIONS = RELEASE_113_MIGRATIONS + ["1792834600000:AddTrashGeneration1792834600000"]
RELEASE_MIGRATIONS = TRASH_MIGRATIONS + ["1792834700000:EnableOwnerSsdCancellation1792834700000"]
TRASH_CATALOG = "bdb875061637b724fe723730a2c93748887f15fad83add1686d03407c5ac09a2"
HOTFIX_CATALOG = "bd394379cfed8ee41ac3350d569f0fa84ea3378806216f3771939e7575465b2c"
NFS_RESUME_CATALOG = "54961118c1428da9a1c79dab6f5a9ef1735893028391aa7e499294c5a0c51574"
PRIVATE_GRANT_CATALOG = "c038c45c9e5380b228c2835ab81ff219fe9fab10fdc60116bb10ddc5e117c151"
HISTORY_CATALOG = "6ee13eb7661ff314facca604102a8599d9ddc2eceec99d87cc830ac19528b560"
EXTERNAL_MANAGEMENT_CATALOG = "f80f6e717d52f97d541bff8fd892357db430b478c3519da649cb30ce08ffe951"
EXTERNAL_REPLACEMENT_CATALOG = "4b8c54543474795200e25f7d9a3e573c3467c04138f358efdc46b4e00fb9b237"
EXTERNAL_CAPTURE_CATALOG = "7e8f316bac6d715604ba0e86a2a33175b72f9b6fa27067c8cf56b0d46d588ef3"
EXTERNAL_ENABLED_CATALOG = '99cc02af58d2c6aa780605f7475f63750133c0050439683b90134ce56d29d888'
EXTERNAL_DELIVERY_CATALOG = 'c42e9f3ec3bc8d97128fce83ed5e907fcbc468a9e457defbae18e669f6179b6a'
EXTERNAL_CATALOG = '2affeac02c1006ccd33a9e1db6adce990b070606297535b3ba0509a94dd4e895'

class RestoreSchema(unittest.TestCase):
    def test_hotfix_accepts_only_exact_41_table_schema_and_historical_64_65(self):
        for history in (RELEASE_113_MIGRATIONS, TRASH_MIGRATIONS):
            self.assertEqual(self.gate(CAPTURE_113_TABLES, migrations=history).returncode, 0)
            self.assertNotEqual(self.gate(CAPTURE_113_TABLES, current=True, migrations=history).returncode, 0)
        self.assertEqual(self.gate(CURRENT_TABLES, current=True, migrations=RELEASE_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(CAPTURE_113_TABLES, migrations=RELEASE_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES, migrations=TRASH_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES, migrations=RELEASE_MIGRATIONS, release_catalog=False).returncode, 0)
        self.assertNotEqual(self.gate(CAPTURE_113_TABLES, migrations=TRASH_MIGRATIONS, release_catalog=False).returncode, 0)

    def test_resumable_capture_requires_exact_catalog_and_accepts_prior_as_history(self):
        self.assertEqual(self.gate(CAPTURE_113_TABLES,migrations=PRIVATE_GRANT_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(CAPTURE_113_TABLES,current=True,migrations=PRIVATE_GRANT_MIGRATIONS).returncode,0)
        self.assertEqual(self.gate(CURRENT_TABLES,current=True,migrations=RELEASE_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(CURRENT_TABLES,current=True,migrations=RELEASE_MIGRATIONS,append_catalog=False).returncode,0)

    def test_private_grants_requires_current_schema_and_exact_catalog(self):
        previous = HISTORY_TABLES
        current = CURRENT_TABLES
        migrations = RELEASE_MIGRATIONS
        self.assertEqual(self.gate(previous,migrations=HISTORY_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(previous,current=True,migrations=HISTORY_MIGRATIONS).returncode,0)
        self.assertEqual(self.gate(current,current=True,migrations=migrations).returncode,0)
        self.assertNotEqual(self.gate(current,migrations=HISTORY_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(previous,migrations=migrations).returncode,0)
        self.assertNotEqual(self.gate(previous|{'unexpected'},migrations=migrations).returncode,0)
        self.assertNotEqual(self.gate(current,current=True,migrations=migrations,private_grant_catalog=False).returncode,0)
        self.assertNotEqual(self.gate(previous,migrations=HISTORY_MIGRATIONS,history_catalog=False).returncode,0)

    def test_history_schema_preserves_historical_capture_and_requires_exact_catalog(self):
        self.assertEqual(self.gate(CAPTURE_TABLES,migrations=CAPTURE_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(CAPTURE_TABLES,current=True,migrations=CAPTURE_MIGRATIONS).returncode,0)
        self.assertEqual(self.gate(CURRENT_TABLES,current=True,migrations=RELEASE_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(CURRENT_TABLES,current=True,history_catalog=False).returncode,0)
        self.assertNotEqual(self.gate(CURRENT_TABLES,migrations=CAPTURE_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(CAPTURE_TABLES,migrations=RELEASE_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(CURRENT_TABLES-{'storage_history_samples'}|{'unexpected'}).returncode,0)

    def test_release_schema_requires_exact_inventory_and_new_catalog(self):
        result = self.gate(CURRENT_TABLES,current=True,migrations=RELEASE_MIGRATIONS)
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(self.gate(NFS_APPEND_TABLES,migrations=NFS_APPEND_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(NFS_APPEND_TABLES,current=True,migrations=NFS_APPEND_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(CURRENT_TABLES,migrations=RELEASE_MIGRATIONS[:-2] + RELEASE_MIGRATIONS[-1:]).returncode,0)
        self.assertNotEqual(self.gate(CURRENT_TABLES,current=True,release_catalog=False).returncode,0)
        self.assertNotEqual(self.gate(CURRENT_TABLES,migrations=NFS_APPEND_MIGRATIONS).returncode,0)

    def test_replacement_migration_preserves_historical_management_schema_gate(self):
        self.assertEqual(self.gate(REPLACEMENT_TABLES,migrations=MANAGEMENT_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(REPLACEMENT_TABLES,current=True,migrations=MANAGEMENT_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(REPLACEMENT_TABLES,migrations=MANAGEMENT_MIGRATIONS,external_catalog_override=EXTERNAL_REPLACEMENT_CATALOG).returncode,0)
        self.assertNotEqual(self.gate(CURRENT_TABLES,migrations=RELEASE_MIGRATIONS,external_catalog_override=EXTERNAL_MANAGEMENT_CATALOG).returncode,0)

    def test_capture_schema_accepts_only_exact_migration_and_catalog(self):
        self.assertEqual(self.gate(CURRENT_TABLES,current=True,migrations=RELEASE_MIGRATIONS).returncode,0)
        self.assertEqual(self.gate(REPLACEMENT_TABLES,migrations=REPLACEMENT_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(REPLACEMENT_TABLES,current=True,migrations=REPLACEMENT_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(CURRENT_TABLES,migrations=REPLACEMENT_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(REPLACEMENT_TABLES,migrations=RELEASE_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(CURRENT_TABLES,migrations=RELEASE_MIGRATIONS,external_catalog_override=EXTERNAL_REPLACEMENT_CATALOG).returncode,0)
        self.assertNotEqual(self.gate(REPLACEMENT_TABLES,migrations=REPLACEMENT_MIGRATIONS,external_catalog_override=EXTERNAL_CAPTURE_CATALOG).returncode,0)

    def test_library_enabled_migration_requires_matching_catalog_and_accepts_prior_test_backup(self):
        previous, new = PREVIOUS_RELEASE_MIGRATIONS, RELEASE_MIGRATIONS
        self.assertEqual(self.gate(ENABLED_TABLES, migrations=previous).returncode, 0)
        self.assertEqual(self.gate(ENABLED_TABLES, migrations=ENABLED_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(ENABLED_TABLES, current=True, migrations=ENABLED_MIGRATIONS).returncode, 0)
        self.assertEqual(self.gate(CURRENT_TABLES, current=True, migrations=new).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES, current=True, migrations=new, external_catalog_override=EXTERNAL_CATALOG).returncode, 0)
        self.assertNotEqual(self.gate(ENABLED_TABLES, migrations=previous, external_catalog_override=EXTERNAL_ENABLED_CATALOG).returncode, 0)

    def test_project_showcase_schema_generation(self):
        new_migrations = SHOWCASE_MIGRATIONS
        new_tables = SHOWCASE_TABLES
        result = self.gate(new_tables, migrations=new_migrations)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotEqual(self.gate(new_tables, migrations=new_migrations, showcase_catalog=False).returncode, 0)
        self.assertNotEqual(self.gate(new_tables, migrations=FINAL_NAME_MIGRATIONS).returncode, 0)
        self.assertEqual(self.gate(new_tables - {'public_folder_showcase'}, migrations=FINAL_NAME_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(new_tables - {'public_folder_showcase'}, current=True, migrations=FINAL_NAME_MIGRATIONS).returncode, 0)

    def test_external_libraries_schema_is_required_after_migration(self):
        self.assertEqual(self.gate(CURRENT_TABLES, current=True).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES, current=True, external_catalog=False).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES, current=True, migrations=SHOWCASE_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(SHOWCASE_TABLES, current=True, migrations=SHOWCASE_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES - {'external_library_acl'} | {'unexpected'}, current=True).returncode, 0)

    def test_owner_admission_current_and_historical_gates(self):
        self.assertEqual(self.gate(CURRENT_TABLES, current=True).returncode, 0)
        self.assertEqual(self.gate(CURRENT_TABLES, current=True, restored_owner_catalog=True).returncode, 0)
        self.assertEqual(self.gate(EXTERNAL_DELIVERY_TABLES).returncode, 0)
        self.assertNotEqual(self.gate(EXTERNAL_DELIVERY_TABLES, current=True).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES, migrations=EXTERNAL_DELIVERY_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES, owner_catalog=False).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES, current=True, delivery_catalog=False).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES - {'owner_admission_receipts'} | {'unexpected'}, current=True).returncode, 0)

    def test_upload_maintenance_current_and_historical_schema(self):
        previous_tables = EXTERNAL_DELIVERY_TABLES | {'owner_admission_receipts'}
        tables = previous_tables | {'upload_admission_settings'}
        migrations = OWNER_ADMISSION_MIGRATIONS + ['1792833000000:UploadAdmissionSettings1792833000000']
        self.assertEqual(self.gate(tables, migrations=migrations).returncode, 0)
        self.assertNotEqual(self.gate(tables, current=True, migrations=migrations).returncode, 0)
        self.assertEqual(self.gate(tables, migrations=NATIVE_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(tables, current=True, migrations=NATIVE_MIGRATIONS).returncode, 0)
        self.assertEqual(self.gate(CURRENT_TABLES, current=True, migrations=RELEASE_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES, current=True, favorites_catalog=False).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES, current=True, migrations=RELEASE_MIGRATIONS, native_catalog=False).returncode, 0)
        self.assertEqual(self.gate(previous_tables, migrations=OWNER_ADMISSION_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(previous_tables, current=True, migrations=OWNER_ADMISSION_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(tables, migrations=OWNER_ADMISSION_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES, current=True, migrations=RELEASE_MIGRATIONS, maintenance_catalog=False).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES, current=True, migrations=RELEASE_MIGRATIONS, maintenance_row=False).returncode, 0)
        self.assertNotEqual(self.gate(tables - {'upload_admission_settings'} | {'unexpected'}, current=True, migrations=migrations).returncode, 0)

    def test_active_session_catalog_and_history(self):
        self.assertEqual(self.gate(NATIVE_TABLES, migrations=NATIVE_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(NATIVE_TABLES, current=True, migrations=NATIVE_MIGRATIONS).returncode, 0)
        self.assertEqual(self.gate(NATIVE_TABLES, migrations=ACTIVE_SESSIONS_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(NATIVE_TABLES, current=True, migrations=ACTIVE_SESSIONS_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(NATIVE_TABLES, migrations=ACTIVE_SESSIONS_MIGRATIONS, session_catalog=False).returncode, 0)
        self.assertEqual(self.gate(CURRENT_TABLES, current=True, migrations=RELEASE_MIGRATIONS).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES, current=True, session_catalog=False).returncode, 0)

    def test_nfs_append_requires_exact_schema_and_historical_51(self):
        self.assertEqual(self.gate(CURRENT_TABLES,current=True).returncode,0)
        self.assertNotEqual(self.gate(CURRENT_TABLES,current=True,append_catalog=False).returncode,0)
        self.assertEqual(self.gate(FAVORITES_TABLES,migrations=FAVORITES_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(FAVORITES_TABLES,current=True,migrations=FAVORITES_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(CURRENT_TABLES,migrations=FAVORITES_MIGRATIONS).returncode,0)
        self.assertNotEqual(self.gate(FAVORITES_TABLES,migrations=NFS_APPEND_MIGRATIONS).returncode,0)

    def test_delivery_tables_require_precise_schema(self):
        self.assertEqual(self.gate(CURRENT_TABLES,current=True).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES,current=True,delivery_catalog=False).returncode, 0)
        self.assertEqual(self.gate(EXTERNAL_TABLES).returncode, 0)
        self.assertNotEqual(self.gate(EXTERNAL_TABLES,current=True).returncode, 0)

    def gate(self, tables, count=None, query_fail=False, views=(), current=False,
             migrations=None, missing_columns='', pending=False, trigger_count=6,
             catalog_failure='', inventory_count=None, viewer_empty=True, viewer_catalog=True, cover_catalog=True, ssd_filename_catalog=True, showcase_catalog=True, external_catalog=True, delivery_catalog=True, owner_catalog=True, restored_owner_catalog=False, maintenance_catalog=True, maintenance_row=True, native_catalog=True, session_catalog=True, favorites_catalog=True, append_catalog=True, release_catalog=True, external_catalog_override=None, history_catalog=True, private_grant_catalog=True):
        source = (ROOT / 'scripts/restore.sh').read_text()
        if BASELINE:
            start = source.index('TABLE_COUNT=$(docker compose exec')
            end = source.index('# --- Storage restore', start)
            block = source[start:end]
        else:
            start = source.index('validate_restored_database() {')
            end = source.index('remove_validation_container() {', start)
            block = source[start:end] + ('\nvalidate_restored_database current\n' if current else '\nvalidate_restored_database\n')
        if migrations is None:
            migrations = (
                RELEASE_MIGRATIONS if len(tables) == 41 else RELEASE_113_MIGRATIONS if len(tables) == 40 else HISTORY_MIGRATIONS if len(tables) == 39 else CAPTURE_MIGRATIONS if len(tables) == 38 else REPLACEMENT_MIGRATIONS if len(tables) == 37 else ENABLED_MIGRATIONS if len(tables) == 35 else NFS_APPEND_MIGRATIONS if len(tables) == 30 else FAVORITES_MIGRATIONS if len(tables) == 29 else ACTIVE_SESSIONS_MIGRATIONS if len(tables) == 28 else OWNER_ADMISSION_MIGRATIONS if len(tables) == 27 else EXTERNAL_DELIVERY_MIGRATIONS if len(tables) == 26 else EXTERNAL_MIGRATIONS if len(tables) == 24 else SHOWCASE_MIGRATIONS if len(tables) == 21 else FINAL_NAME_MIGRATIONS if len(tables) == 20 else CURRENT_MIGRATIONS if len(tables) == 19
                else HISTORICAL_MIGRATIONS
            )
        env = dict(os.environ, TEST_TABLES=' '.join(tables),
                   TEST_COUNT=str(len(tables) if count is None else count),
                   TEST_QUERY_FAIL='1' if query_fail else '0', TEST_VIEWS=' '.join(views),
                   TEST_SCRIPT_DIR=str(ROOT / 'scripts'),
                   TEST_MIGRATIONS=json.dumps([
                       len(migrations) if inventory_count is None else inventory_count,
                       [row.split(':', 1) for row in migrations]
                   ]),
                   TEST_COVER_CATALOG='t' if cover_catalog else 'f',
                   TEST_SSD_FILENAME_CATALOG='t' if ssd_filename_catalog else 'f',
                   TEST_SHOWCASE_CATALOG='t' if showcase_catalog else 'f',
                   TEST_EXTERNAL_CATALOG=external_catalog_override or ((EXTERNAL_CAPTURE_CATALOG if migrations in (RELEASE_MIGRATIONS,TRASH_MIGRATIONS,RELEASE_113_MIGRATIONS,PRIVATE_GRANT_MIGRATIONS,HISTORY_MIGRATIONS,CAPTURE_MIGRATIONS) else EXTERNAL_REPLACEMENT_CATALOG if migrations==REPLACEMENT_MIGRATIONS else EXTERNAL_MANAGEMENT_CATALOG if migrations==MANAGEMENT_MIGRATIONS else EXTERNAL_ENABLED_CATALOG if migrations==ENABLED_MIGRATIONS else EXTERNAL_CATALOG) if external_catalog else 'wrong'),
                   TEST_OWNER_ADMISSION_CATALOG=(
                       '87d4a1982a6ff3a63bdc28191a5b385f8d72b960381dbb4df77cde8f80495f31' if restored_owner_catalog
                       else '1bdfd91f551015019257a4e953cbeb8fca8f7327107d3862661ccb7908c5fc78' if owner_catalog else 'wrong'
                   ),
                   TEST_EXTERNAL_DELIVERY_CATALOG=EXTERNAL_DELIVERY_CATALOG if delivery_catalog else 'wrong',
                   TEST_NATIVE_CATALOG='t' if native_catalog else 'f',
                   TEST_SESSION_CATALOG='t' if session_catalog else 'f',
                   TEST_RELEASE_CATALOG=(HOTFIX_CATALOG if migrations==RELEASE_MIGRATIONS else TRASH_CATALOG if migrations==TRASH_MIGRATIONS else RELEASE_CATALOG) if release_catalog else "invalid",
                   TEST_HISTORY_CATALOG=HISTORY_CATALOG if history_catalog else "invalid",
                   TEST_PRIVATE_GRANT_CATALOG=PRIVATE_GRANT_CATALOG if private_grant_catalog else "invalid",
                   TEST_NFS_APPEND_CATALOG=(NFS_RESUME_CATALOG if migrations in (RELEASE_MIGRATIONS, TRASH_MIGRATIONS, RELEASE_113_MIGRATIONS) else '06098d614802f1690eeca6a1f554ffd19947c2249bfee730cae1f22b037c2514') if append_catalog else 'invalid',
                   TEST_FAVORITES_CATALOG='758e7c3f76c05f5de3a1c8756e6696e7360950ee8ee88d46210167228ba0f590' if favorites_catalog else 'invalid',
                   TEST_MAINTENANCE_CATALOG='eb8c4d756d1f2584b8e76937409b7679833d252074de0a5ca652f86b9d4896c2' if maintenance_catalog else 'wrong',
                   TEST_MAINTENANCE_ROW='t' if maintenance_row else 'f',
                   TEST_VIEWER_EMPTY='t' if viewer_empty else 'f',
                   TEST_VIEWER_BOUND='true' if len(migrations) >= 38 else 'false',
                   TEST_VIEWER_CATALOG='t' if viewer_catalog else 'f',
                   TEST_MISSING_COLUMNS=missing_columns, TEST_PENDING='1' if pending else '0',
                    TEST_PREVIEW_CATALOG=(RELEASE_PREVIEW_CATALOG if migrations in (PREVIOUS_RELEASE_MIGRATIONS, ENABLED_MIGRATIONS, MANAGEMENT_MIGRATIONS, REPLACEMENT_MIGRATIONS, CAPTURE_MIGRATIONS, HISTORY_MIGRATIONS, PRIVATE_GRANT_MIGRATIONS, RELEASE_113_MIGRATIONS, TRASH_MIGRATIONS, RELEASE_MIGRATIONS) else PREVIEW_CATALOG).replace(
                        'triggers:6:', f'triggers:{trigger_count}:'
                    ).replace(
                        catalog_failure + ':', catalog_failure + ':invalid:'
                    ) if catalog_failure else (RELEASE_PREVIEW_CATALOG if migrations in (PREVIOUS_RELEASE_MIGRATIONS, ENABLED_MIGRATIONS, MANAGEMENT_MIGRATIONS, REPLACEMENT_MIGRATIONS, CAPTURE_MIGRATIONS, HISTORY_MIGRATIONS, PRIVATE_GRANT_MIGRATIONS, RELEASE_113_MIGRATIONS, TRASH_MIGRATIONS, RELEASE_MIGRATIONS) else PREVIEW_CATALOG).replace(
                        'triggers:6:', f'triggers:{trigger_count}:'
                    ))
        script = '''set -euo pipefail
DB_USER=fixture
DB_NAME=fixture
CORE_TABLE_NAMES="users files folders share_links upload_sessions refresh_tokens migrations"
EXPECTED_TABLE_NAMES="$CORE_TABLE_NAMES"
docker() { validation_psql "$@"; }
SCRIPT_DIR="$TEST_SCRIPT_DIR"
log() { printf '%s\\n' "$*"; }
err() { printf '%s\\n' "$*" >&2; }
die() { err "$*"; exit 1; }
validation_psql() {
  if [ "$#" = 0 ]; then cat >/dev/null; [ "$TEST_PENDING" = 0 ]; return; fi
  case "$*" in
    *"SELECT count(*) FROM information_schema.tables"*)
      [ "$TEST_QUERY_FAIL" = 0 ] || return 1
      printf '%s\\n' "$TEST_COUNT" ;;
    *"SELECT 1 FROM information_schema.tables"*)
      local table
      for table in $TEST_TABLES; do
        if [[ "$*" == *"table_name='$table'"* ]]; then printf '1\\n'; return; fi
      done
      if [[ "$*" != *"table_type='BASE TABLE'"* ]]; then
        for table in $TEST_VIEWS; do
          if [[ "$*" == *"table_name='$table'"* ]]; then printf '1\\n'; return; fi
        done
      fi ;;
    *"SELECT string_agg(column_name"*) printf 'id,storagePath\\n' ;;
    "-qAt -f -") cat >/dev/null; printf '%s\n' "$TEST_COVER_CATALOG" ;;
    *"Exact private share grant catalog"*) printf '%s\n' "$TEST_PRIVATE_GRANT_CATALOG" ;;
    *"Exact HomeCloud 1.1.3 storage history catalog"*) printf '%s\n' "$TEST_HISTORY_CATALOG" ;;
    *"Exact HomeCloud 1.1.2 activity and version catalog"*) printf '%s\\n' "$TEST_RELEASE_CATALOG" ;;
    *"Exact active session management catalog"*) printf '%s\\n' "$TEST_SESSION_CATALOG" ;;
    *"Exact NFS append operation catalog"*) printf '%s\n' "$TEST_NFS_APPEND_CATALOG" ;;
    *"Exact user favorites catalog"*) printf '%s\n' "$TEST_FAVORITES_CATALOG" ;;
    *"Exact native download continuation catalog"*) printf '%s\\n' "$TEST_NATIVE_CATALOG" ;;
    *"Exact upload admission settings catalog"*) printf '%s\\n' "$TEST_MAINTENANCE_CATALOG" ;;
    *"Exact upload admission settings singleton"*) printf '%s\\n' "$TEST_MAINTENANCE_ROW" ;;
    *"Exact owner admission receipt catalog"*) printf '%s\n' "$TEST_OWNER_ADMISSION_CATALOG" ;;
    *"Exact external library delivery catalog"*) printf '%s\n' "$TEST_EXTERNAL_DELIVERY_CATALOG" ;;
    *"Exact external library catalog"*) printf '%s\n' "$TEST_EXTERNAL_CATALOG" ;;
    *"Exact public folder showcase catalog"*) printf '%s\n' "$TEST_SHOWCASE_CATALOG" ;;
    *"Exact SSD final filename guard"*) printf '%s\n' "$TEST_SSD_FILENAME_CATALOG" ;;
    *"pg_catalog.pg_attribute"*"public.viewer_capabilities"*)
      [[ "$*" == *"SELECT $TEST_VIEWER_BOUND AS bound"* ]] || return 1
      printf '%s\n' "$TEST_VIEWER_CATALOG" ;;
    *"SELECT NOT EXISTS (SELECT 1 FROM public.viewer_capabilities)"*) printf '%s\n' "$TEST_VIEWER_EMPTY" ;;
    *"SELECT count(*) FROM users"*) printf '0\\n' ;;
    *"SELECT jsonb_build_array(count(*)"*) printf '%s\\n' "$TEST_MIGRATIONS" ;;
    *"WITH column_catalog AS"*) printf '%s\\n' "$TEST_PREVIEW_CATALOG" ;;
    *"FROM public."*"WHERE false"*)
      [[ "$*" != *"FROM public.$TEST_MISSING_COLUMNS WHERE false"* || -z "$TEST_MISSING_COLUMNS" ]] ;;
    "compose up -d") printf 'RECOVERY_START\\n' ;;
    *) printf 'UNEXPECTED_DOCKER_CALL\\n' >&2; return 99 ;;
  esac
}
'''
        return subprocess.run(['bash','-c',script + block],env=env,text=True,capture_output=True)

    def test_viewer_data_cannot_be_restored(self):
        for current in (False, True):
            result = self.gate(CURRENT_TABLES, current=current, viewer_empty=False)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('Viewer capabilities must be empty', result.stderr)

    def test_rejects_malformed_viewer_schema_and_wrong_table_inventory(self):
        wrong_catalog = self.gate(CURRENT_TABLES, viewer_catalog=False)
        self.assertNotEqual(wrong_catalog.returncode, 0)
        self.assertIn('viewer capability catalog differs', wrong_catalog.stderr)
        self.assertNotEqual(self.gate(PREVIEW_TABLES, migrations=CURRENT_MIGRATIONS).returncode, 0)

    def test_accepts_previous_preview_schema_only_before_migration(self):
        previous = CURRENT_MIGRATIONS[:36]
        self.assertEqual(self.gate(PREVIEW_TABLES, migrations=previous).returncode, 0)
        self.assertNotEqual(self.gate(PREVIEW_TABLES, migrations=previous, current=True).returncode, 0)

    def test_requires_auth_family_migration_for_current_viewer_schema(self):
        legacy_viewer = CURRENT_MIGRATIONS[:37]
        result = self.gate(VIEWER_TABLES, migrations=legacy_viewer)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotEqual(self.gate(VIEWER_TABLES, migrations=legacy_viewer, current=True).returncode, 0)
        result = self.gate(CURRENT_TABLES, current=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_bound_viewer_schema_only_before_ssd_binding_migration(self):
        bound = CURRENT_MIGRATIONS[:38]
        result = self.gate(VIEWER_TABLES, migrations=bound)
        self.assertEqual(result.returncode, 0, result.stderr)
        for kwargs, message in (
            ({'current': True}, 'migration set differs'),
            ({'viewer_catalog': False}, 'viewer capability catalog differs'),
            ({'viewer_empty': False}, 'Viewer capabilities must be empty'),
            ({'catalog_failure': 'functions'}, 'preview catalog differs'),
        ):
            with self.subTest(kwargs=kwargs):
                result = self.gate(VIEWER_TABLES, migrations=bound, **kwargs)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)

    def test_owner_only_ssd_inventory_is_historical(self):
        rows = CURRENT_MIGRATIONS[:39]
        result = self.gate(VIEWER_TABLES, migrations=rows)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotEqual(self.gate(VIEWER_TABLES, migrations=rows, current=True).returncode, 0)

    def test_public_ssd_inventory_before_cancellation_is_historical(self):
        rows = CURRENT_MIGRATIONS[:40]
        result = self.gate(VIEWER_TABLES, migrations=rows)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotEqual(self.gate(VIEWER_TABLES, migrations=rows, current=True).returncode, 0)

    def test_ssd_binding_migration_requires_exact_inventory(self):
        for rows in (
            CURRENT_MIGRATIONS[:37] + CURRENT_MIGRATIONS[38:],
            CURRENT_MIGRATIONS[:38] + CURRENT_MIGRATIONS[39:],
            CURRENT_MIGRATIONS[:39] + CURRENT_MIGRATIONS[40:],
            CURRENT_MIGRATIONS[:40] + ['1792832300000:Unexpected1792832300000'],
            CURRENT_MIGRATIONS[:39] + ['1792832200000:Unexpected1792832200000'],
            CURRENT_MIGRATIONS[:38] + ['1792832100000:Unexpected1792832100000'],
            CURRENT_MIGRATIONS[:38] + ['1792832100001:EnableSsdUploadBinding1792832100000'],
        ):
            for current in (False, True):
                with self.subTest(last=rows[-1], current=current):
                    result = self.gate(VIEWER_TABLES, migrations=rows, current=current)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('migration set differs', result.stderr)

    def test_ssd_inventory_before_public_share_appearance_is_historical(self):
        accepted = self.gate(VIEWER_TABLES, migrations=CURRENT_MIGRATIONS)
        self.assertEqual(accepted.returncode, 0, accepted.stderr)
        self.assertNotEqual(self.gate(VIEWER_TABLES, current=True).returncode, 0)
        self.assertNotEqual(self.gate(CURRENT_TABLES, migrations=CURRENT_MIGRATIONS).returncode, 0)

    def test_cover_schema_requires_exact_inventory_and_catalog(self):
        cover_without_ssd = CURRENT_MIGRATIONS[:38] + COVER_MIGRATIONS[-1:]
        combined_without_cancel = CURRENT_MIGRATIONS[:40] + COVER_MIGRATIONS[-1:]
        for rows in (cover_without_ssd, combined_without_cancel, COVER_MIGRATIONS[::-1]):
            with self.subTest(rows=rows):
                rejected = self.gate(CURRENT_TABLES, current=True, migrations=rows)
                self.assertNotEqual(rejected.returncode, 0)
                self.assertIn('migration set differs', rejected.stderr)
        wrong = self.gate(CURRENT_TABLES, cover_catalog=False)
        self.assertNotEqual(wrong.returncode, 0)
        self.assertIn('appearance catalog differs', wrong.stderr)

    def test_ssd_final_name_requires_exact_guard_and_current_migration(self):
        accepted = self.gate(COVER_TABLES, migrations=COVER_MIGRATIONS)
        self.assertEqual(accepted.returncode, 0, accepted.stderr)
        rejected = self.gate(COVER_TABLES, current=True, migrations=COVER_MIGRATIONS)
        self.assertNotEqual(rejected.returncode, 0)
        self.assertIn('migration set differs', rejected.stderr)
        wrong = self.gate(CURRENT_TABLES, current=True, ssd_filename_catalog=False)
        self.assertNotEqual(wrong.returncode, 0)
        self.assertIn('SSD final filename guard differs', wrong.stderr)

    def test_known_schema_generations(self):
        for extra in [set(), {'upload_chunks'}, {'upload_chunks', 'download_capabilities'}, {'upload_chunks', 'download_capabilities', 'storage_locations'}, {'upload_chunks', 'download_capabilities', 'storage_locations', 'upload_workspaces'}]:
            with self.subTest(extra=extra):
                result = self.gate(CORE | extra)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn('All expected tables present: OK', result.stdout)
                self.assertNotIn('RECOVERY_START', result.stdout)

    def test_current_journal_schema_is_accepted(self):
        result = self.gate(CORE | {'upload_chunks', 'download_capabilities', 'storage_locations', 'upload_workspaces', 'ssd_finalization_operations', 'ssd_finalization_chunks'})
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_historical_fifteen_table_backup(self):
        tables = CORE | CURRENT_EXTRA
        result = self.gate(tables)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotEqual(self.gate(tables, current=True).returncode, 0)

    def test_current_nineteen_table_schema(self):
        for current in (False, True):
            with self.subTest(current=current):
                result = self.gate(CURRENT_TABLES, current=current)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_current_copy_tables_and_columns(self):
        for table in COPY_EXTRA:
            with self.subTest(table=table):
                self.assertNotEqual(
                    self.gate(CURRENT_TABLES - {table} | {'unexpected'}).returncode, 0
                )
                self.assertNotEqual(
                    self.gate(CURRENT_TABLES, current=True,
                              missing_columns=table).returncode, 0
                )

    def test_previous_user_deletion_schema_only_allowed_before_migration(self):
        old = CURRENT_MIGRATIONS[:35]
        self.assertEqual(
            self.gate(PREVIEW_TABLES, migrations=old).returncode, 0
        )
        self.assertNotEqual(
            self.gate(PREVIEW_TABLES, migrations=old, current=True).returncode, 0
        )

    def test_preview_schema_requires_identity_and_visibility(self):
        for table in ('files', 'users'):
            for current in (False, True):
                with self.subTest(table=table, current=current):
                    self.assertNotEqual(
                        self.gate(CURRENT_TABLES, current=current,
                                  missing_columns=table).returncode, 0
                    )

    def test_preview_schema_requires_all_six_triggers(self):
        for count in (0, 5, 7):
            for current in (False, True):
                with self.subTest(count=count, current=current):
                    result = self.gate(CURRENT_TABLES, current=current,
                                       trigger_count=count)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('preview catalog differs', result.stderr)

    def test_preview_catalog_requires_exact_definitions(self):
        for category in ('columns', 'functions', 'triggers'):
            for current in (False, True):
                with self.subTest(category=category, current=current):
                    result = self.gate(
                        CURRENT_TABLES, current=current,
                        catalog_failure=category,
                    )
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn('preview catalog differs', result.stderr)

    def test_migration_inventory_rejects_embedded_newline(self):
        forged = CURRENT_MIGRATIONS[:-2] + [
            CURRENT_MIGRATIONS[-2] + '\n' + CURRENT_MIGRATIONS[-1]
        ]
        for current in (False, True):
            with self.subTest(current=current):
                result = self.gate(
                    CURRENT_TABLES, current=current, migrations=forged,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('migration set differs', result.stderr)

    def test_migration_inventory_requires_physical_record_count(self):
        for count in (*range(37, len(NFS_APPEND_MIGRATIONS)), len(NFS_APPEND_MIGRATIONS) + 1):
            with self.subTest(count=count):
                result = self.gate(
                    CURRENT_TABLES, current=True,
                    inventory_count=count,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('migration set differs', result.stderr)

    def test_current_copy_migration_inventory(self):
        for migrations in (
            HISTORICAL_MIGRATIONS,
            CURRENT_MIGRATIONS[:-1] + ['1792831600000:Unexpected1792831600000'],
            CURRENT_MIGRATIONS[:-1] + [CURRENT_MIGRATIONS[-2]],
            CURRENT_MIGRATIONS + ['1792831300001:Unexpected1792831300001'],
        ):
            with self.subTest(migrations=migrations):
                self.assertNotEqual(
                    self.gate(CURRENT_TABLES, migrations=migrations).returncode, 0
                )

    def test_legacy_copy_schema_accepted_before_migration(self):
        self.assertEqual(
            self.gate(COPY_TABLES, migrations=COPY_MIGRATIONS).returncode, 0
        )
        self.assertNotEqual(
            self.gate(COPY_TABLES, migrations=COPY_MIGRATIONS,
                      current=True).returncode, 0
        )

    def test_admin_schema_before_session_revocation_migration(self):
        self.assertEqual(
            self.gate(COPY_TABLES, migrations=ADMIN_MIGRATIONS).returncode,
            0,
        )
        self.assertNotEqual(
            self.gate(COPY_TABLES, migrations=ADMIN_MIGRATIONS,
                      current=True).returncode,
            0,
        )
        self.assertNotEqual(
            self.gate(COPY_TABLES, migrations=ADMIN_MIGRATIONS,
                      missing_columns='users').returncode,
            0,
        )

    def test_session_schema_before_email_normalization(self):
        self.assertEqual(
            self.gate(COPY_TABLES, migrations=SESSION_MIGRATIONS).returncode,
            0,
        )
        self.assertNotEqual(
            self.gate(COPY_TABLES, migrations=SESSION_MIGRATIONS,
                      current=True).returncode,
            0,
        )
        self.assertNotEqual(
            self.gate(COPY_TABLES, migrations=SESSION_MIGRATIONS,
                      missing_columns='users').returncode,
            0,
        )

    def test_admin_schema_requires_user_role_and_session_columns(self):
        for current in (False, True):
            with self.subTest(current=current):
                result = self.gate(CURRENT_TABLES, current=current,
                                   missing_columns='users')
                self.assertNotEqual(result.returncode, 0)

    def test_current_pending_state_rejected(self):
        self.assertNotEqual(
            self.gate(CURRENT_TABLES, pending=True).returncode, 0
        )

    def test_fifteen_table_replacements_are_rejected(self):
        for missing in ('public_share_operations', 'archive_download_capabilities', 'users'):
            with self.subTest(missing=missing):
                self.assertNotEqual(self.gate((CORE | CURRENT_EXTRA) - {missing} | {'unexpected'}).returncode, 0)

    def test_current_schema_requires_both_new_table_columns(self):
        for table in ('public_share_operations', 'archive_download_capabilities'):
            with self.subTest(table=table):
                self.assertNotEqual(self.gate(CORE | CURRENT_EXTRA, missing_columns=table).returncode, 0)

    def test_fifteen_table_schema_requires_exact_migrations(self):
        variants = [HISTORICAL_MIGRATIONS[:-1],
                    HISTORICAL_MIGRATIONS[:-1] + ['1792831200000:Unexpected1792831200000'],
                    HISTORICAL_MIGRATIONS[:-1] + [HISTORICAL_MIGRATIONS[-2]],
                    HISTORICAL_MIGRATIONS[:-1] + ['1792831200001:CreateArchiveDownloadCapabilities1792831200000']]
        for migrations in variants:
            with self.subTest(last=migrations[-1]):
                self.assertNotEqual(self.gate(CORE | CURRENT_EXTRA, migrations=migrations).returncode, 0)

    def test_pending_ssd_state_still_rejects_fifteen_tables(self):
        self.assertNotEqual(self.gate(CORE | CURRENT_EXTRA, pending=True).returncode, 0)

    def test_current_mode_rejects_old_thirteen_tables(self):
        self.assertNotEqual(self.gate(CORE | CURRENT_EXTRA - {'public_share_operations', 'archive_download_capabilities'}, current=True).returncode, 0)

    def test_destructive_restore_checks_final_schema_before_reconciliation(self):
        source = (ROOT / 'scripts/restore.sh').read_text()
        migration = source.index('log "  Migrations: OK"')
        current = source.index('validate_restored_database current', migration)
        reconciliation = source.index('echo "[6/6] Reconciling DB and storage..."', migration)
        self.assertLess(migration, current)
        reset = source.index('clear_restored_viewer_auth_families', current)
        self.assertLess(current, reset)
        self.assertLess(reset, reconciliation)

    def test_unknown_schema_never_restarts_writers(self):
        result = self.gate(CORE | {'unexpected'}, count=12)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn('RECOVERY_START', result.stdout)

    def test_workspace_cannot_replace_storage_location(self):
        self.assertNotEqual(self.gate(CORE | {'upload_chunks', 'download_capabilities', 'upload_workspaces'}).returncode, 0)

    def test_unknown_eleventh_table_is_rejected(self):
        self.assertNotEqual(self.gate(CORE | {'upload_chunks', 'download_capabilities', 'storage_locations', 'unexpected'}).returncode, 0)

    def test_unknown_extra_table_is_rejected(self):
        result = self.gate(CORE | {'upload_chunks','download_capabilities','unexpected'})
        self.assertNotEqual(result.returncode,0)

    def test_wrong_eighth_table_is_rejected(self):
        self.assertNotEqual(self.gate(CORE | {'download_capabilities'}).returncode,0)

    def test_missing_current_table_with_extra_is_rejected(self):
        result = self.gate(CORE | {'upload_chunks','unexpected'})
        self.assertNotEqual(result.returncode,0)

    def test_missing_core_table_even_with_same_count_is_rejected(self):
        result = self.gate((CORE - {'users'}) | {'unexpected'})
        self.assertNotEqual(result.returncode,0)

    def test_view_cannot_replace_expected_base_table(self):
        result = self.gate((CORE - {'users'}) | {'unexpected'}, views={'users'})
        self.assertNotEqual(result.returncode,0)

    def test_partial_schema_is_rejected(self):
        self.assertNotEqual(self.gate(CORE - {'files'}).returncode,0)

    def test_failed_count_query_is_rejected(self):
        self.assertNotEqual(self.gate(CORE, query_fail=True).returncode,0)

    def test_invalid_count_output_is_rejected(self):
        self.assertNotEqual(self.gate(CORE, count='invalid').returncode,0)

if __name__ == '__main__': unittest.main()
