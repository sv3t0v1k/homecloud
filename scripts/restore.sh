#!/usr/bin/env bash
set +x
set -euo pipefail

# ===========================================================================
# HomeCloud Restore (Safe / Fail-Closed) — Phase 5.2
#
# Restores PostgreSQL dump + Docker named-volume storage from a backup in
# $BACKUP_DIR. Storage is restored DIRECTLY into the Docker named volume that
# backs the backend's /storage mount (NOT into a host /storage path).
#
# Safety guarantees:
#   - Old storage data is NEVER deleted before new data is verified in staging.
#   - Storage switch uses atomic rename (mv) on the same filesystem.
#   - DB restore is fail-closed: ON_ERROR_STOP=1, schema wipe, post-restore
#     validation (known 7/8/9/10/11/13/15/17/18/19/20/21/24/26/27/28/29/30/35-table schemas, column and pending-SSD checks).
#   - Checksum/size mismatches, malformed .meta, unsupported format_version
#     all abort BEFORE any destructive operation.
#   - Migration failure aborts restore (no WARNING+continue).
#   - Post-restore reconciliation reports DB↔storage discrepancies.
#   - Exit code is non-zero for ANY failure; zero only when every gate passes.
#
# Environment overrides:
#   BACKUP_DIR       - directory holding backups (default: ./backups)
#   STORAGE_VOLUME   - explicit Docker named volume to restore storage into.
#   BACKEND_IMAGE    - Docker image for throwaway extraction container
#                      (default: homecloud-backend)
#   DB_NAME / DB_USER / DB_PASSWORD - explicit recovery configuration
#
# Operation phases:
#   Phase A: pre-validation — production read-only; dump replay in isolated tmpfs DB.
#   Phase B: confirmation prompt (skipped with --yes).
#   Phase C: destructive restore (stop → db → storage → migrate →
#            reconcile → health).
# ===========================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
SUPPORTED_FORMAT_VERSIONS="1 2"
CORE_TABLE_NAMES="users files folders share_links upload_sessions refresh_tokens migrations"

# ---------------------------------------------------------------------------
# Argument parsing
# ---------------------------------------------------------------------------
FORCE_YES=0
VALIDATE_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --yes|-y) FORCE_YES=1 ;;
    --validate-only) VALIDATE_ONLY=1 ;;
    --help|-h)
      echo "Usage: $0 [--yes|-y] [--validate-only]"
      echo "  --yes, -y   Skip interactive confirmation (for automated use)"
      echo "  --validate-only  Run Phase A validation only; exit before destructive operations"
      exit 0
      ;;
    *) err "Unknown argument: $arg"; exit 2 ;;
  esac
done

# ---------------------------------------------------------------------------
# Explicit external recovery configuration (shared with coordinator/reconcile).
# ---------------------------------------------------------------------------
source "$SCRIPT_DIR/recovery-config.sh"
source "$SCRIPT_DIR/recovery-storage.sh"
if [ "${HOMECLOUD_CONFIG_MODE:-}" = user-recovery-v1 ]; then
  [ -n "${BACKUP_DIR:-}" ] || {
    echo "ERROR: verified recovery staging required" >&2
    exit 2
  }
fi
BACKUP_DIR="${BACKUP_DIR:-$PROJECT_ROOT/backups}"

DB_NAME="${DB_NAME:-homecloud}"
DB_USER="${DB_USER:-homecloud}"
BACKEND_IMAGE="${BACKEND_IMAGE:-homecloud-backend}"

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
log()  { printf '%s\n' "$*"; }
err()  { printf 'ERROR: %s\n' "$*" >&2; }
die()  { err "$*"; exit 1; }

# stat size helper (bsd/gnu compatible)
file_size() {
  stat -f%z "$1" 2>/dev/null || stat -c%s "$1" 2>/dev/null || echo 0
}

# Portable SHA-256 helper (GNU sha256sum / BSD shasum / python3 fallback)
sha256_hex() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    python3 -c "
import hashlib, sys
h = hashlib.sha256()
with open(sys.argv[1], 'rb') as f:
    for chunk in iter(lambda: f.read(8192), b''):
        h.update(chunk)
print(h.hexdigest())
" "$1"
  fi
}

# Cryptographically random hex; fail closed if no entropy source is usable.
random_hex() {
  local nbytes="$1"
  python3 -c "import secrets; print(secrets.token_hex($nbytes))" 2>/dev/null
}

# Remove only a regular file or a symlink itself; never follow a symlink.
safe_remove_file() {
  local path="$1"
  [ -e "$path" ] || [ -L "$path" ] || return 0
  if [ -L "$path" ] || [ -f "$path" ]; then
    rm -f -- "$path" 2>/dev/null || return 1
    [ ! -e "$path" ] && [ ! -L "$path" ] || return 1
    return 0
  fi
  err "Refusing to remove non-regular path: $path" >&2
  return 1
}

# Remove a directory tree without following symlinks or using rm -rf.
safe_remove_dir() {
  local path="$1"
  [ -e "$path" ] || [ -L "$path" ] || return 0
  if [ -L "$path" ] || [ ! -d "$path" ]; then
    err "Refusing to remove non-directory path: $path" >&2
    return 1
  fi
  find -P "$path" -depth -type f -exec rm -f -- {} + 2>/dev/null || return 1
  find -P "$path" -depth -type l -exec rm -f -- {} + 2>/dev/null || return 1
  find -P "$path" -depth -type d -exec rmdir -- {} + 2>/dev/null || return 1
  [ ! -e "$path" ] && [ ! -L "$path" ] || return 1
}

# Remove an exact lock directory and its two known files.
safe_remove_lock_dir() {
  local lock_dir="$1"
  [ -e "$lock_dir" ] || [ -L "$lock_dir" ] || return 0
  if [ -L "$lock_dir" ] || [ ! -d "$lock_dir" ]; then
    err "Unsafe lock path: $lock_dir" >&2
    return 1
  fi
  safe_remove_file "$lock_dir/LOCK_PID" || return 1
  safe_remove_file "$lock_dir/LOCK_TOKEN" || return 1
  rmdir "$lock_dir" 2>/dev/null || return 1
}

# Reject group/other write bits portably on BSD and GNU stat output.
assert_safe_mode() {
  local path="$1" mode digits perm group_bit other_bit
  mode="$(stat -f%Lp "$path" 2>/dev/null || stat -c%a "$path" 2>/dev/null || echo "")"
  digits="$(printf '%s' "$mode" | tr -cd '0-7')"
  if [ "${#digits}" -lt 3 ]; then
    die "Cannot determine permissions for $path"
  fi
  perm="${digits: -3}"
  group_bit="${perm:1:1}"
  other_bit="${perm:2:1}"
  case "$group_bit$other_bit" in
    *[2367]*) die "$path has unsafe permissions (mode=$mode); expected no group/other write" ;;
  esac
}


# The dump is SQL, not a list of table names. Execute it in a disposable DB
# with no production mounts/network before stopping or modifying the stack.
# The configured DB image must already exist; never pull an arbitrary image.
validation_psql() {
  if [ -n "${VALIDATION_CONTAINER:-}" ]; then
    docker exec -i "$VALIDATION_CONTAINER" psql -X -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" "$@"
  else
    docker compose exec -T db psql -X -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" "$@"
  fi
}

validate_restored_database() {
  local HC_PRIVATE_GRANTS=false EXPECTED_PRIVATE_GRANT_MIGRATIONS PRIVATE_GRANT_CATALOG
  local HC_NFS_CAPTURE=false EXPECTED_NFS_CAPTURE_MIGRATIONS
  local HC_TRASH_GENERATION=false HC_OWNER_CANCEL=false EXPECTED_TRASH_MIGRATIONS EXPECTED_HOTFIX_MIGRATIONS EXPECTED_RELEASE_CATALOG
  local HC113=false EXPECTED_HISTORY_MIGRATIONS HISTORY_CATALOG HC112=false HC112_LIBRARY_ENABLED=false HC112_MANAGEMENT=false HC112_REPLACEMENT=false HC112_CAPTURE=false EXPECTED_REPLACEMENT_MIGRATIONS EXPECTED_MANAGEMENT_MIGRATIONS EXPECTED_ENABLED_MIGRATIONS EXPECTED_RELEASE_BASE_MIGRATIONS EXPECTED_RELEASE_MIGRATIONS RELEASE_CATALOG
  local TABLE_COUNT EXPECTED_TABLE_NAMES t EXISTS FILES_COLS USERS_COUNT MIGRATIONS MIGRATION_JSON EXPECTED_CURRENT_MIGRATIONS EXPECTED_ADMIN_MIGRATIONS EXPECTED_SESSION_MIGRATIONS EXPECTED_EMAIL_MIGRATIONS EXPECTED_DELETION_MIGRATIONS EXPECTED_PREVIEW_MIGRATIONS EXPECTED_VIEWER_MIGRATIONS EXPECTED_HISTORICAL_MIGRATIONS
  TABLE_COUNT=$(validation_psql -tAc \
    "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'" | tr -d '[:space:]')
  EXPECTED_TABLE_NAMES="$CORE_TABLE_NAMES"
  case "$TABLE_COUNT" in
    7) ;;
    8) EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES upload_chunks" ;;
    9) EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES upload_chunks download_capabilities" ;;
    10) EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES upload_chunks download_capabilities storage_locations" ;;
    11) EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES upload_chunks download_capabilities storage_locations upload_workspaces" ;;
    13) EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES upload_chunks download_capabilities storage_locations upload_workspaces ssd_finalization_operations ssd_finalization_chunks" ;;
    15) EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES upload_chunks download_capabilities storage_locations upload_workspaces ssd_finalization_operations ssd_finalization_chunks public_share_operations archive_download_capabilities" ;;
    17) EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES upload_chunks download_capabilities storage_locations upload_workspaces ssd_finalization_operations ssd_finalization_chunks public_share_operations archive_download_capabilities file_copy_admission file_copy_operations" ;;
    18|19|20|21|24|26|27|28|29|30|35|37|38|39|40|41) EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES upload_chunks download_capabilities storage_locations upload_workspaces ssd_finalization_operations ssd_finalization_chunks public_share_operations archive_download_capabilities file_copy_admission file_copy_operations user_deletion_operations" ;;
    *) die "Database validation failed: expected a known 7/8/9/10/11/13/15/17/18/19/20/21/24/26/27/28/29/30/35/37/38/39/40/41-table schema, found $TABLE_COUNT" ;;
  esac
  if [ "$TABLE_COUNT" -ge 19 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES viewer_capabilities"
  fi
  if [ "$TABLE_COUNT" -ge 20 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES public_share_appearance"
  fi
  if [ "$TABLE_COUNT" -ge 21 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES public_folder_showcase"
  fi
  if [ "$TABLE_COUNT" -ge 24 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES external_libraries external_library_nodes external_library_acl"
  fi
  if [ "$TABLE_COUNT" -ge 26 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES external_library_links external_library_uploads"
  fi
  if [ "$TABLE_COUNT" -ge 27 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES owner_admission_receipts"
  fi
  if [ "$TABLE_COUNT" -ge 28 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES upload_admission_settings"
  fi
  if [ "$TABLE_COUNT" -ge 29 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES user_favorites"
  fi
  if [ "$TABLE_COUNT" -ge 30 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES nfs_append_operations"
  fi
  if [ "$TABLE_COUNT" -ge 35 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES file_activity recent_files file_versions file_version_operations file_version_cleanup"
  fi
  if [ "$TABLE_COUNT" -ge 37 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES external_library_management_operations external_library_management_refusals"
  fi
  if [ "$TABLE_COUNT" -ge 38 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES external_library_replacement_captures"
  fi
  if [ "$TABLE_COUNT" -ge 39 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES storage_history_samples"
  fi
  if [ "$TABLE_COUNT" -ge 40 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES private_share_grants"
  fi
  if [ "$TABLE_COUNT" = 41 ]; then
    EXPECTED_TABLE_NAMES="$EXPECTED_TABLE_NAMES ssd_owner_cancellation_requests"
  fi
  for t in $EXPECTED_TABLE_NAMES; do
    EXISTS=$(validation_psql -tAc \
      "SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='$t' AND table_type='BASE TABLE'" | tr -d '[:space:]')
    [ "$EXISTS" = "1" ] || die "Database validation failed: table '$t' missing after restore"
  done
  if [ "$TABLE_COUNT" -ge 15 ]; then
    # Confirm both new tables and the exact migration set before running any
    # migration against an isolated or target database.
    validation_psql -tAc 'SELECT id, "shareLinkId", "shareRootFolderId", "userId", kind, "idempotencyKey", "requestSha256", "resultFolderId", "resultUploadSessionId", "createdAt", "expiresAt" FROM public.public_share_operations WHERE false' >/dev/null \
      || die "Current schema public share operation columns are missing"
    validation_psql -tAc 'SELECT id, "tokenHash", "userId", manifest, "expiresAt" FROM public.archive_download_capabilities WHERE false' >/dev/null \
      || die "Current schema archive capability columns are missing"
    EXPECTED_CURRENT_MIGRATIONS='1746824900000:CreateUsersTable1746824900000
1746824910000:CreateFoldersTable1746824910000
1746824920000:CreateFilesTable1746824920000
1746824930000:CreateShareLinksTable1746824930000
1746824940000:CreateUploadSessionsTable1746824940000
1746825000000:CreateRefreshTokensTable1746825000000
1746825010000:AddMissingIndexes1746825010000
1746825020000:AddStorageUsedCheck1746825020000
1746825030000:AddParentIdForeignKeys1746825030000
1746825040000:ShareLinksTokenUnique1746825040000
1746825050000:UploadSessionStatusCheck1746825050000
1746825060000:AddNameNotEmptyCheck1746825060000
1746825070000:UploadedChunksJsonb1746825070000
1746825080000:AddFileUploadId1746825080000
1746825090000:AddShareMaxDownloads1746825090000
1746825100000:AddShareFailedAttempts1746825100000
1746825110000:AddFileFolderIdMirrorLink1746825110000
1746825120000:ShareLockedUntilTimestamptz1746825120000
1746825130000:DurableUploadChunks1746825130000
1746825140000:CreateDownloadCapabilities1746825140000
1746825150000:LegacyStoragePlacement1746825150000
1746825160000:UploadWorkspaceBinding1746825160000
1746825170000:PrepareSsdUploadWorkspace1746825170000
1746825180000:IsolatedSsdFinalizationJournal1746825180000
1746825190000:SsdFinalizationRecovery1746825190000
1746825200000:DurableUploadWholeSha2561746825200000
1746825210000:PublicFolderShareBinding1746825210000
1746825220000:PublicShareOperationReceipts1746825220000
1746825230000:PublicUploadParentInvalidation1746825230000
1792831200000:CreateArchiveDownloadCapabilities1792831200000'

    if [ "$TABLE_COUNT" -ge 17 ]; then
      EXPECTED_CURRENT_MIGRATIONS="$EXPECTED_CURRENT_MIGRATIONS
1792831300000:FileCopyAdmission1792831300000"
    fi

    MIGRATION_JSON=$(validation_psql -qAt -c "
      SET search_path = pg_catalog;
      SELECT jsonb_build_array(count(*),
        COALESCE(
          jsonb_agg(jsonb_build_array(timestamp::text, name)
                    ORDER BY timestamp, name),
          '[]'::jsonb
        )
      )::text
      FROM public.migrations
    ") || die "Current schema migration metadata unavailable"

    MIGRATIONS=$(printf '%s' "$MIGRATION_JSON" | python3 -c '
import json
import re
import sys

try:
    value = json.load(sys.stdin)

    if type(value) is not list or len(value) != 2:
        raise ValueError("Invalid inventory envelope")

    count, rows = value

    if type(count) is not int or type(rows) is not list or count != len(rows):
        raise ValueError("Invalid inventory count")

    result = []

    for row in rows:
        if type(row) is not list or len(row) != 2:
            raise ValueError("Invalid inventory row")

        timestamp, name = row

        if type(timestamp) is not str or not re.fullmatch(r"[0-9]{13}", timestamp):
            raise ValueError("Invalid migration timestamp")

        if type(name) is not str or not re.fullmatch(r"[A-Za-z][A-Za-z0-9]*", name):
            raise ValueError("Invalid migration name")

        result.append(timestamp + ":" + name)

    if len(set(result)) != count:
        raise ValueError("Duplicate migration record")

    print("\n".join(result))

except (ValueError, TypeError):
    sys.exit(1)
') || die "Schema migration set differs from confirmed inventory"
    if [ "$TABLE_COUNT" -ge 17 ]; then
      EXPECTED_ADMIN_MIGRATIONS="$EXPECTED_CURRENT_MIGRATIONS
1792831400000:AddUserRolesAndSessionVersion1792831400000"

      EXPECTED_SESSION_MIGRATIONS="$EXPECTED_ADMIN_MIGRATIONS
1792831500000:RevokeLegacyRefreshTokens1792831500000"

      EXPECTED_EMAIL_MIGRATIONS="$EXPECTED_SESSION_MIGRATIONS
1792831600000:NormalizeUserEmails1792831600000"

      if [ "$TABLE_COUNT" -ge 18 ]; then
        EXPECTED_DELETION_MIGRATIONS="$EXPECTED_EMAIL_MIGRATIONS
1792831700000:UserDeletionCleanup1792831700000"
        EXPECTED_PREVIEW_MIGRATIONS="$EXPECTED_DELETION_MIGRATIONS
1792831800000:PreviewContentIdentity1792831800000"
        EXPECTED_VIEWER_MIGRATIONS="$EXPECTED_PREVIEW_MIGRATIONS
1792831900000:CreateViewerCapabilities1792831900000"
        local EXPECTED_BOUND_VIEWER_MIGRATIONS="$EXPECTED_VIEWER_MIGRATIONS
1792832000000:BindViewerAuthFamilies1792832000000"
        local EXPECTED_SSD_BINDING_MIGRATIONS="$EXPECTED_BOUND_VIEWER_MIGRATIONS
1792832100000:EnableSsdUploadBinding1792832100000"
        local EXPECTED_PUBLIC_SSD_MIGRATIONS="$EXPECTED_SSD_BINDING_MIGRATIONS
1792832200000:EnablePublicSsdUploadBinding1792832200000"
        local EXPECTED_CANCEL_SSD_MIGRATIONS="$EXPECTED_PUBLIC_SSD_MIGRATIONS
1792832300000:CancelPublicSsdFinalization1792832300000"

        local EXPECTED_COVER_MIGRATIONS="$EXPECTED_CANCEL_SSD_MIGRATIONS
1792832400000:PublicShareAppearance1792832400000"
        local EXPECTED_SSD_FILENAME_MIGRATIONS="$EXPECTED_COVER_MIGRATIONS
1792832500000:FinalizeOwnerSsdFilename1792832500000"

        local EXPECTED_SHOWCASE_MIGRATIONS="$EXPECTED_SSD_FILENAME_MIGRATIONS
1792832600000:PublicFolderShowcase1792832600000"

        local EXPECTED_EXTERNAL_MIGRATIONS="$EXPECTED_SHOWCASE_MIGRATIONS
1792832700000:CreateExternalLibraries1792832700000"

        local EXPECTED_EXTERNAL_DELIVERY_MIGRATIONS="$EXPECTED_EXTERNAL_MIGRATIONS
1792832800000:ExternalLibraryDeliveries1792832800000"

        local EXPECTED_OWNER_ADMISSION_MIGRATIONS="$EXPECTED_EXTERNAL_DELIVERY_MIGRATIONS
1792832900000:OwnerAdmissionReceipts1792832900000"
        local EXPECTED_UPLOAD_ADMISSION_MIGRATIONS="$EXPECTED_OWNER_ADMISSION_MIGRATIONS
1792833000000:UploadAdmissionSettings1792833000000"
        local EXPECTED_NATIVE_MIGRATIONS="$EXPECTED_UPLOAD_ADMISSION_MIGRATIONS
1792833100000:NativeDownloadContinuation1792833100000"
        local EXPECTED_ACTIVE_SESSIONS_MIGRATIONS="$EXPECTED_NATIVE_MIGRATIONS
1792833200000:ActiveSessionManagement1792833200000"
        local EXPECTED_FAVORITES_MIGRATIONS="$EXPECTED_ACTIVE_SESSIONS_MIGRATIONS
1792833300000:CreateUserFavorites1792833300000"
        local EXPECTED_NFS_APPEND_MIGRATIONS="$EXPECTED_FAVORITES_MIGRATIONS
1792833400000:CreateNfsAppendOperations1792833400000"
        EXPECTED_RELEASE_BASE_MIGRATIONS="$EXPECTED_NFS_APPEND_MIGRATIONS
1792833500000:SearchMetadataIndexes1792833500000
1792833600000:CreateFileActivity1792833600000
1792833700000:CreateFileVersions1792833700000
1792833710000:EnableSsdVersionPublication1792833710000
1792833800000:StorageAnalyzerIndexes1792833800000"
        EXPECTED_ENABLED_MIGRATIONS="$EXPECTED_RELEASE_BASE_MIGRATIONS
1792833900000:ExternalLibraryEnabled1792833900000"
        EXPECTED_MANAGEMENT_MIGRATIONS="$EXPECTED_ENABLED_MIGRATIONS
1792834000000:ExternalLibraryManagement1792834000000"
        EXPECTED_REPLACEMENT_MIGRATIONS="$EXPECTED_MANAGEMENT_MIGRATIONS
1792834100000:ExternalLibraryReplacement1792834100000"
        EXPECTED_RELEASE_MIGRATIONS="$EXPECTED_REPLACEMENT_MIGRATIONS
1792834200000:ExternalLibraryReplacementCapture1792834200000"
        EXPECTED_HISTORY_MIGRATIONS="$EXPECTED_RELEASE_MIGRATIONS
1792834300000:CreateStorageHistorySamples1792834300000"
        EXPECTED_PRIVATE_GRANT_MIGRATIONS="$EXPECTED_HISTORY_MIGRATIONS
1792834400000:CreatePrivateShareGrants1792834400000"
        EXPECTED_NFS_CAPTURE_MIGRATIONS="$EXPECTED_PRIVATE_GRANT_MIGRATIONS
1792834500000:AddNfsResumableCapture1792834500000"
        EXPECTED_TRASH_MIGRATIONS="$EXPECTED_NFS_CAPTURE_MIGRATIONS
1792834600000:AddTrashGeneration1792834600000"
        EXPECTED_HOTFIX_MIGRATIONS="$EXPECTED_TRASH_MIGRATIONS
1792834700000:EnableOwnerSsdCancellation1792834700000"
        if [ "$TABLE_COUNT" -ge 35 ] || [ "$MIGRATIONS" = "$EXPECTED_RELEASE_MIGRATIONS" ] || [ "$MIGRATIONS" = "$EXPECTED_ENABLED_MIGRATIONS" ] || [ "$MIGRATIONS" = "$EXPECTED_RELEASE_BASE_MIGRATIONS" ]; then
          case "$MIGRATIONS" in
            "$EXPECTED_HOTFIX_MIGRATIONS") [ "$TABLE_COUNT" = 41 ] || die "Schema migration set differs from confirmed inventory"; HC112_LIBRARY_ENABLED=true; HC112_MANAGEMENT=true; HC112_REPLACEMENT=true; HC112_CAPTURE=true; HC113=true; HC_PRIVATE_GRANTS=true; HC_NFS_CAPTURE=true; HC_TRASH_GENERATION=true; HC_OWNER_CANCEL=true ;;
            "$EXPECTED_TRASH_MIGRATIONS") [ "$TABLE_COUNT" = 40 ] || die "Schema migration set differs from confirmed inventory"; HC112_LIBRARY_ENABLED=true; HC112_MANAGEMENT=true; HC112_REPLACEMENT=true; HC112_CAPTURE=true; HC113=true; HC_PRIVATE_GRANTS=true; HC_NFS_CAPTURE=true; HC_TRASH_GENERATION=true ;;
            "$EXPECTED_NFS_CAPTURE_MIGRATIONS") [ "$TABLE_COUNT" = 40 ] || die "Schema migration set differs from confirmed inventory"; HC112_LIBRARY_ENABLED=true; HC112_MANAGEMENT=true; HC112_REPLACEMENT=true; HC112_CAPTURE=true; HC113=true; HC_PRIVATE_GRANTS=true; HC_NFS_CAPTURE=true ;;
            "$EXPECTED_PRIVATE_GRANT_MIGRATIONS") [ "$TABLE_COUNT" = 40 ] || die "Schema migration set differs from confirmed inventory"; HC112_LIBRARY_ENABLED=true; HC112_MANAGEMENT=true; HC112_REPLACEMENT=true; HC112_CAPTURE=true; HC113=true; HC_PRIVATE_GRANTS=true ;;
            "$EXPECTED_HISTORY_MIGRATIONS") [ "$TABLE_COUNT" = 39 ] || die "Schema migration set differs from confirmed inventory"; HC112_LIBRARY_ENABLED=true; HC112_MANAGEMENT=true; HC112_REPLACEMENT=true; HC112_CAPTURE=true; HC113=true ;;
            "$EXPECTED_RELEASE_MIGRATIONS") [ "$TABLE_COUNT" = 38 ] || die "Schema migration set differs from confirmed inventory"; HC112_LIBRARY_ENABLED=true; HC112_MANAGEMENT=true; HC112_REPLACEMENT=true; HC112_CAPTURE=true ;;
            "$EXPECTED_REPLACEMENT_MIGRATIONS") [ "$TABLE_COUNT" = 37 ] || die "Schema migration set differs from confirmed inventory"; HC112_LIBRARY_ENABLED=true; HC112_MANAGEMENT=true; HC112_REPLACEMENT=true ;;
            "$EXPECTED_MANAGEMENT_MIGRATIONS") [ "$TABLE_COUNT" = 37 ] || die "Schema migration set differs from confirmed inventory"; HC112_LIBRARY_ENABLED=true; HC112_MANAGEMENT=true ;;
            "$EXPECTED_ENABLED_MIGRATIONS") [ "$TABLE_COUNT" = 35 ] || die "Schema migration set differs from confirmed inventory"; HC112_LIBRARY_ENABLED=true ;;
            "$EXPECTED_RELEASE_BASE_MIGRATIONS") [ "$TABLE_COUNT" = 35 ] || die "Schema migration set differs from confirmed inventory" ;;
            *) die "Schema migration set differs from confirmed inventory" ;;
          esac
          HC112=true
          # Exact 1.1.2 inventory is proven before projecting the migration
          # prefix to reviewed 1.1.1 checks below; complete the new catalog
          # check after those gates. No mutation occurs during validation.
          MIGRATIONS="$EXPECTED_NFS_APPEND_MIGRATIONS"
        fi

        local WITH_UPLOAD_ADMISSION=false
        if [ "$MIGRATIONS" = "$EXPECTED_UPLOAD_ADMISSION_MIGRATIONS" ] || [ "$MIGRATIONS" = "$EXPECTED_NATIVE_MIGRATIONS" ] || [ "$MIGRATIONS" = "$EXPECTED_ACTIVE_SESSIONS_MIGRATIONS" ] || [ "$MIGRATIONS" = "$EXPECTED_FAVORITES_MIGRATIONS" ] || [ "$MIGRATIONS" = "$EXPECTED_NFS_APPEND_MIGRATIONS" ]; then
          WITH_UPLOAD_ADMISSION=true
        fi
        if [ "$MIGRATIONS" = "$EXPECTED_NATIVE_MIGRATIONS" ] || [ "$MIGRATIONS" = "$EXPECTED_ACTIVE_SESSIONS_MIGRATIONS" ] || [ "$MIGRATIONS" = "$EXPECTED_FAVORITES_MIGRATIONS" ] || [ "$MIGRATIONS" = "$EXPECTED_NFS_APPEND_MIGRATIONS" ]; then
          local NATIVE_CATALOG
          NATIVE_CATALOG=$(validation_psql -qAt -c "$(cat <<'NATIVE_SQL'
/* Exact native download continuation catalog */
WITH cols AS (
  SELECT attname::text AS name, format_type(atttypid, atttypmod) AS typ,
         attnotnull OR atthasdef OR attidentity<>'' OR attgenerated<>'' AS changed
  FROM pg_catalog.pg_attribute
  WHERE attrelid='public.download_capabilities'::regclass AND attnum>0 AND NOT attisdropped
    AND attname IN ('authFamilyId','sessionVersion','resumeETag')
)
SELECT (SELECT count(*)=3 AND NOT bool_or(changed) AND bool_and((name,typ) IN
  (('authFamilyId','uuid'),('sessionVersion','bigint'),('resumeETag','character varying(66)'))) FROM cols)
  AND EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid='public.download_capabilities'::regclass AND conname='native_download_session_scope'
      AND contype='c' AND convalidated AND NOT connoinherit
      AND encode(sha256(convert_to(pg_catalog.pg_get_constraintdef(oid),'UTF8')),'hex')
          ='f80cd12dfa3417af5116357fb7dacf22e3754447b32c218c61212aeb80c64f71')
  AND NOT EXISTS (SELECT 1 FROM public.download_capabilities);
NATIVE_SQL
          )") || die "Native download continuation catalog check failed"
          [ "$NATIVE_CATALOG" = t ] || die "Native download catalog differs or transient grants were restored"
        fi
        if [ "$MIGRATIONS" = "$EXPECTED_ACTIVE_SESSIONS_MIGRATIONS" ] || [ "$MIGRATIONS" = "$EXPECTED_FAVORITES_MIGRATIONS" ] || [ "$MIGRATIONS" = "$EXPECTED_NFS_APPEND_MIGRATIONS" ]; then
          local SESSION_CATALOG
          SESSION_CATALOG=$(validation_psql -qAt -c "$(cat <<'SESSION_SQL'
/* Exact active session management catalog */
WITH cols AS (
  SELECT a.attrelid AS rel, a.attname AS name, format_type(a.atttypid,a.atttypmod) AS typ,
         a.attnotnull AS required, a.attidentity = '' AND a.attgenerated = '' AS ordinary,
         pg_get_expr(d.adbin,d.adrelid,false) AS def
  FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
  WHERE a.attnum>0 AND NOT a.attisdropped AND (
    (a.attrelid='public.users'::regclass AND a.attname='legacyAccessRevoked') OR
    (a.attrelid='public.refresh_tokens'::regclass AND a.attname='deviceLabel'))
)
SELECT count(*)=2 AND COALESCE(bool_and(ordinary AND (
  (rel='public.users'::regclass AND typ='boolean' AND required AND def IS NOT DISTINCT FROM 'false') OR
  (rel='public.refresh_tokens'::regclass AND typ='character varying(64)' AND NOT required AND def IS NULL)
)),false) FROM cols;
SESSION_SQL
          )") || die "Active session management catalog check failed"
          [ "$SESSION_CATALOG" = t ] || die "Active session management catalog differs from confirmed schema"
        fi
        if [ "$MIGRATIONS" = "$EXPECTED_FAVORITES_MIGRATIONS" ] || [ "$MIGRATIONS" = "$EXPECTED_NFS_APPEND_MIGRATIONS" ]; then
          local FAVORITES_CATALOG
          FAVORITES_CATALOG=$(validation_psql -qAt -c "$(cat <<'FAVORITES_SQL'
/* Exact user favorites catalog */
SET search_path=pg_catalog;
WITH inventory AS (
 SELECT 'c:'||attname||':'||format_type(atttypid, atttypmod)||':'||attnotnull::text||':'||atthasdef::text||':'||attidentity::text||':'||attgenerated::text AS item
 FROM pg_attribute WHERE attrelid='public.user_favorites'::regclass AND attnum>0 AND NOT attisdropped
 UNION ALL SELECT 'k:'||conname||':'||pg_get_constraintdef(oid)||':'||convalidated::text||':'||condeferrable::text
 FROM pg_constraint WHERE conrelid='public.user_favorites'::regclass
 UNION ALL SELECT 'i:'||pg_get_indexdef(indexrelid)||':'||indisvalid::text||':'||indisready::text
 FROM pg_index WHERE indrelid='public.user_favorites'::regclass
 UNION ALL SELECT 't:'||tgname||':'||pg_get_triggerdef(oid)||':'||tgenabled::text
 FROM pg_trigger WHERE tgrelid='public.user_favorites'::regclass AND NOT tgisinternal
)
SELECT encode(sha256(convert_to(string_agg(item,E'\n' ORDER BY item COLLATE "C"),'UTF8')),'hex') FROM inventory;
FAVORITES_SQL
          )") || die "Favorites catalog check failed"
          [ "$FAVORITES_CATALOG" = "758e7c3f76c05f5de3a1c8756e6696e7360950ee8ee88d46210167228ba0f590" ] || die "Favorites catalog differs from confirmed schema"
        fi
        if [ "$MIGRATIONS" = "$EXPECTED_NFS_APPEND_MIGRATIONS" ]; then
          local NFS_APPEND_CATALOG
          NFS_APPEND_CATALOG=$(validation_psql -qAt -c "$(cat <<'NFS_APPEND_SQL'
/* Exact NFS append operation catalog */
SET search_path=pg_catalog;
WITH t AS (
  SELECT c.oid,c.relname,c.relkind,c.relpersistence,c.relispartition,c.relrowsecurity,c.relforcerowsecurity
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname='nfs_append_operations'
), inventory AS (
 SELECT jsonb_build_array('table',relname,relkind,relpersistence,relispartition,relrowsecurity,relforcerowsecurity)::text AS line FROM t
 UNION ALL SELECT jsonb_build_array('column',a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid,false))::text
 FROM t JOIN pg_attribute a ON a.attrelid=t.oid LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attnum>0 AND NOT a.attisdropped
 UNION ALL SELECT jsonb_build_array('constraint',conname,pg_get_constraintdef(k.oid,false),convalidated,condeferrable,condeferred,connoinherit)::text FROM t JOIN pg_constraint k ON k.conrelid=t.oid
 UNION ALL SELECT jsonb_build_array('index',pg_get_indexdef(i.indexrelid,0,false),i.indisvalid,i.indisready,i.indislive)::text FROM t JOIN pg_index i ON i.indrelid=t.oid
 UNION ALL SELECT jsonb_build_array('trigger',g.tgname,pg_get_triggerdef(g.oid,false),g.tgenabled)::text FROM t JOIN pg_trigger g ON g.tgrelid=t.oid WHERE NOT g.tgisinternal
 UNION ALL SELECT jsonb_build_array('trigger-function',pg_get_functiondef(g.tgfoid))::text FROM t JOIN pg_trigger g ON g.tgrelid=t.oid WHERE NOT g.tgisinternal
 UNION ALL SELECT jsonb_build_array('policy',p.polname,p.polcmd,p.polpermissive,p.polroles,pg_get_expr(p.polqual,p.polrelid,false),pg_get_expr(p.polwithcheck,p.polrelid,false))::text FROM t JOIN pg_policy p ON p.polrelid=t.oid
 UNION ALL SELECT jsonb_build_array('rule',r.rulename,r.ev_enabled,pg_get_ruledef(r.oid,false))::text FROM t JOIN pg_rewrite r ON r.ev_class=t.oid
 UNION ALL SELECT jsonb_build_array('inheritance',i.inhseqno)::text FROM t JOIN pg_inherits i ON i.inhrelid=t.oid OR i.inhparent=t.oid
)
SELECT CASE WHEN (SELECT count(*) FROM t)=1 THEN encode(sha256(convert_to(string_agg(line,E'\n' ORDER BY line COLLATE "C"),'UTF8')),'hex') ELSE 'incomplete' END FROM inventory;
NFS_APPEND_SQL
          )") || die "NFS append catalog check failed"
          if [ "$HC_NFS_CAPTURE" = true ]; then
            [ "$NFS_APPEND_CATALOG" = "54961118c1428da9a1c79dab6f5a9ef1735893028391aa7e499294c5a0c51574" ] || die "NFS capture catalog differs from confirmed schema"
          else
            [ "$NFS_APPEND_CATALOG" = "06098d614802f1690eeca6a1f554ffd19947c2249bfee730cae1f22b037c2514" ] || die "NFS append catalog differs from confirmed schema"
          fi
        fi
        if { [ "$TABLE_COUNT" -ge 30 ] && [ "$MIGRATIONS" = "$EXPECTED_NFS_APPEND_MIGRATIONS" ]; } || {
          [ "$TABLE_COUNT" = 29 ] && [ "${1:-historical}" != current ] &&
            [ "$MIGRATIONS" = "$EXPECTED_FAVORITES_MIGRATIONS" ];
        } || {
          [ "$TABLE_COUNT" = 28 ] && [ "${1:-historical}" != current ] &&
            [ "$MIGRATIONS" = "$EXPECTED_ACTIVE_SESSIONS_MIGRATIONS" ];
        } || {
          [ "$TABLE_COUNT" = 28 ] && [ "${1:-historical}" != current ] &&
            [ "$MIGRATIONS" = "$EXPECTED_NATIVE_MIGRATIONS" ];
        } || {
          [ "$TABLE_COUNT" = 28 ] && [ "${1:-historical}" != current ] &&
            [ "$MIGRATIONS" = "$EXPECTED_UPLOAD_ADMISSION_MIGRATIONS" ];
        } || {
          [ "$TABLE_COUNT" = 27 ] && [ "${1:-historical}" != current ] &&
            [ "$MIGRATIONS" = "$EXPECTED_OWNER_ADMISSION_MIGRATIONS" ];
        } || {
          [ "$TABLE_COUNT" = 26 ] && [ "${1:-historical}" != current ] &&
            [ "$MIGRATIONS" = "$EXPECTED_EXTERNAL_DELIVERY_MIGRATIONS" ];
        } || {
          [ "$TABLE_COUNT" = 24 ] && [ "${1:-historical}" != current ] &&
            [ "$MIGRATIONS" = "$EXPECTED_EXTERNAL_MIGRATIONS" ];
        } || {
          [ "$TABLE_COUNT" = 21 ] && [ "${1:-historical}" != current ] &&
            [ "$MIGRATIONS" = "$EXPECTED_SHOWCASE_MIGRATIONS" ];
        } || {
          [ "$TABLE_COUNT" = 20 ] && [ "${1:-historical}" != current ] && {
            [ "$MIGRATIONS" = "$EXPECTED_SSD_FILENAME_MIGRATIONS" ] ||
            [ "$MIGRATIONS" = "$EXPECTED_COVER_MIGRATIONS" ];
          };
        } || {
          [ "$TABLE_COUNT" = 19 ] && [ "${1:-historical}" != current ] && {
              [ "$MIGRATIONS" = "$EXPECTED_CANCEL_SSD_MIGRATIONS" ] ||
              [ "$MIGRATIONS" = "$EXPECTED_PUBLIC_SSD_MIGRATIONS" ] ||
              [ "$MIGRATIONS" = "$EXPECTED_SSD_BINDING_MIGRATIONS" ] ||
              [ "$MIGRATIONS" = "$EXPECTED_BOUND_VIEWER_MIGRATIONS" ] ||
              [ "$MIGRATIONS" = "$EXPECTED_VIEWER_MIGRATIONS" ];
          };
        }; then
          local VIEWER_CATALOG VIEWER_BOUND=false
          if [ "$MIGRATIONS" != "$EXPECTED_VIEWER_MIGRATIONS" ]; then
            VIEWER_BOUND=true
          fi
          VIEWER_CATALOG=$(validation_psql -qAt -c "WITH generation AS (SELECT $VIEWER_BOUND AS bound),
$(cat <<'VIEWER_SCHEMA_SQL'
viewer_columns AS (
  SELECT attnum, attname, atttypid, atttypmod, attnotnull
  FROM pg_catalog.pg_attribute
  WHERE attrelid = 'public.viewer_capabilities'::regclass
    AND attnum > 0 AND NOT attisdropped
), viewer_constraints AS (
  SELECT * FROM pg_catalog.pg_constraint
  WHERE conrelid = 'public.viewer_capabilities'::regclass AND convalidated
), single_btree_indexes AS (
  SELECT indrelid, indkey[0] AS attnum, indisunique, indpred
  FROM pg_catalog.pg_index
  JOIN pg_catalog.pg_class ON oid = indexrelid
  JOIN pg_catalog.pg_am ON pg_am.oid = relam
  WHERE indrelid IN ('public.viewer_capabilities'::regclass, 'public.refresh_tokens'::regclass)
    AND amname = 'btree' AND indisvalid AND indisready AND indislive
    AND indnatts = 1 AND indnkeyatts = 1 AND indexprs IS NULL
), auth_family_refresh_column AS (
  SELECT attnum, atttypid, attnotnull
  FROM pg_catalog.pg_attribute
  WHERE attrelid = 'public.refresh_tokens'::regclass
    AND attname = 'authFamilyId' AND NOT attisdropped
)
SELECT COALESCE((
  SELECT array_agg(attname::text || ':' || pg_catalog.format_type(atttypid, atttypmod)
      ORDER BY attname::text COLLATE "C") =
    CASE WHEN bound THEN ARRAY['authFamilyId:uuid'] ELSE ARRAY[]::text[] END || ARRAY[
    'epoch:uuid', 'expiresAt:timestamp with time zone', 'fileId:integer',
    'id:uuid', 'identity:character(64)', 'mimeType:text', 'sessionVersion:bigint',
    'tokenHash:character(64)', 'userId:integer', 'visibilityVersion:bigint'
  ] AND bool_and(attnotnull)
  FROM viewer_columns
), false) AND EXISTS (
  SELECT 1 FROM viewer_constraints
  WHERE contype = 'p' AND pg_catalog.pg_get_constraintdef(oid) = 'PRIMARY KEY (id)'
) AND NOT EXISTS (
  SELECT 1
  FROM (VALUES ('userId', 'public.users'::regclass), ('fileId', 'public.files'::regclass))
    AS required(column_name, referenced_table)
  WHERE NOT EXISTS (
    SELECT 1 FROM viewer_constraints AS fk
    JOIN viewer_columns AS source ON source.attname = required.column_name
    JOIN pg_catalog.pg_attribute AS target
      ON target.attrelid = required.referenced_table AND target.attname = 'id' AND NOT target.attisdropped
    WHERE fk.contype = 'f' AND fk.confrelid = required.referenced_table AND fk.confdeltype = 'c'
      AND fk.conkey = ARRAY[source.attnum] AND fk.confkey = ARRAY[target.attnum]
  )
) AND NOT EXISTS (
  SELECT 1
  FROM (VALUES ('("sessionVersion" > 0)'), ('("visibilityVersion" >= 0)')) AS required(expression)
  WHERE NOT EXISTS (
    SELECT 1 FROM viewer_constraints
    WHERE contype = 'c' AND pg_catalog.pg_get_expr(conbin, conrelid) = required.expression
  )
) AND NOT EXISTS (
  SELECT 1 FROM unnest(
    ARRAY['expiresAt', 'userId', 'fileId'] ||
    CASE WHEN bound THEN ARRAY['authFamilyId'] ELSE ARRAY[]::text[] END
  ) AS required(column_name)
  WHERE NOT EXISTS (
    SELECT 1 FROM single_btree_indexes AS idx
    JOIN viewer_columns AS col ON col.attnum = idx.attnum AND col.attname = required.column_name
    WHERE idx.indrelid = 'public.viewer_capabilities'::regclass
      AND NOT idx.indisunique AND idx.indpred IS NULL
  )
) AND CASE WHEN bound THEN EXISTS (
  SELECT 1 FROM auth_family_refresh_column AS col
  JOIN single_btree_indexes AS idx ON idx.attnum = col.attnum
  WHERE col.atttypid = 'pg_catalog.uuid'::regtype AND NOT col.attnotnull
    AND idx.indrelid = 'public.refresh_tokens'::regclass AND idx.indisunique
    AND pg_catalog.pg_get_expr(idx.indpred, idx.indrelid) = '(("authFamilyId" IS NOT NULL) AND (revoked = false))'
) ELSE NOT EXISTS (SELECT 1 FROM auth_family_refresh_column) END
FROM generation;
VIEWER_SCHEMA_SQL
          )") || die "Current schema viewer capability catalog unavailable"
          [ "$VIEWER_CATALOG" = t ] || die "Current schema viewer capability catalog differs"
          [ "$(validation_psql -tAc 'SELECT NOT EXISTS (SELECT 1 FROM public.viewer_capabilities)')" = t ] \
            || die "Viewer capabilities must be empty after database replay"
        elif [ "$TABLE_COUNT" != 18 ] || [ "${1:-historical}" = current ] || {
          [ "$MIGRATIONS" != "$EXPECTED_PREVIEW_MIGRATIONS" ] &&
          [ "$MIGRATIONS" != "$EXPECTED_DELETION_MIGRATIONS" ];
        }; then
          die "Schema migration set differs from confirmed inventory"
        fi

        if [ "$MIGRATIONS" = "$EXPECTED_COVER_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_SSD_FILENAME_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_SHOWCASE_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_EXTERNAL_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_EXTERNAL_DELIVERY_MIGRATIONS" ] ||
           { [ "$MIGRATIONS" = "$EXPECTED_OWNER_ADMISSION_MIGRATIONS" ] || [ "$WITH_UPLOAD_ADMISSION" = true ]; }; then
          local COVER_CATALOG
          COVER_CATALOG=$(validation_psql -qAt -f - <<'COVER_SCHEMA_SQL'
-- Exact catalog contract for PublicShareAppearance1792832400000.
WITH cover_columns AS (
  SELECT attnum, attname, atttypid, atttypmod, attnotnull, atthasdef, attidentity, attgenerated
  FROM pg_catalog.pg_attribute
  WHERE attrelid = 'public.public_share_appearance'::regclass
    AND attnum > 0 AND NOT attisdropped
), cover_constraints AS (
  SELECT * FROM pg_catalog.pg_constraint
  WHERE conrelid = 'public.public_share_appearance'::regclass
)
SELECT COALESCE((
  SELECT array_agg(attname::text || ':' || pg_catalog.format_type(atttypid, atttypmod)
      || ':' || attnotnull::text ORDER BY attnum) =
    ARRAY['id:integer:true', 'shareId:integer:false', 'preset:text:false', 'cover:bytea:false']
    AND bool_and(NOT atthasdef AND attidentity = '' AND attgenerated = '')
  FROM cover_columns
), false)
AND (SELECT count(*) = 4 AND bool_and(convalidated AND NOT condeferrable) FROM cover_constraints)
AND EXISTS (
  SELECT 1 FROM cover_constraints WHERE contype = 'p'
    AND pg_catalog.pg_get_constraintdef(oid, false) = 'PRIMARY KEY (id)'
)
AND EXISTS (
  SELECT 1 FROM cover_constraints WHERE contype = 'u'
    AND pg_catalog.pg_get_constraintdef(oid, false) = 'UNIQUE ("shareId")'
)
AND EXISTS (
  SELECT 1 FROM cover_constraints AS fk
  JOIN cover_columns AS source ON source.attname = 'shareId'
  JOIN pg_catalog.pg_attribute AS target ON target.attrelid = 'public.share_links'::regclass
    AND target.attname = 'id' AND NOT target.attisdropped
  WHERE fk.contype = 'f' AND fk.confrelid = target.attrelid
    AND fk.confdeltype = 'c' AND fk.confupdtype = 'a' AND fk.confmatchtype = 's'
    AND fk.conkey = ARRAY[source.attnum] AND fk.confkey = ARRAY[target.attnum]
)
AND EXISTS (
  SELECT 1 FROM cover_constraints WHERE contype = 'c'
    AND pg_catalog.pg_get_constraintdef(oid, false) =
    $expected$CHECK ((((id = 0) AND ("shareId" IS NULL) AND (preset IS NOT NULL) AND (preset = ANY (ARRAY['bay'::text, 'night-city'::text, 'graphite'::text])) AND (cover IS NULL)) OR ((id > 0) AND ("shareId" IS NOT NULL) AND ("shareId" = id) AND (preset IS NULL) AND (cover IS NOT NULL) AND ((octet_length(cover) >= 1) AND (octet_length(cover) <= 1048576)))))$expected$
);
COVER_SCHEMA_SQL
          ) || die "Public share appearance catalog check failed"
          [ "$COVER_CATALOG" = t ] || die "Public share appearance catalog differs from confirmed schema"
        fi

        if [ "$MIGRATIONS" = "$EXPECTED_SSD_FILENAME_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_SHOWCASE_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_EXTERNAL_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_EXTERNAL_DELIVERY_MIGRATIONS" ] ||
           { [ "$MIGRATIONS" = "$EXPECTED_OWNER_ADMISSION_MIGRATIONS" ] || [ "$WITH_UPLOAD_ADMISSION" = true ]; }; then
          local SSD_FILENAME_CATALOG
          SSD_FILENAME_CATALOG=$(validation_psql -qAt -c "
-- Exact SSD final filename guard.
SELECT EXISTS (
  SELECT 1 FROM pg_catalog.pg_trigger t
  JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
  WHERE t.tgrelid='public.ssd_finalization_operations'::regclass
    AND t.tgname='TR_ssd_finalization_update' AND t.tgenabled='O'
    AND t.tgtype=19 AND NOT t.tgisinternal AND t.tgnargs=0
    AND p.oid='public.guard_ssd_finalization_operation()'::regprocedure
    AND NOT p.prosecdef AND p.proconfig IS NULL
    AND p.prorettype='trigger'::regtype
    AND p.prolang=(SELECT oid FROM pg_catalog.pg_language WHERE lanname='plpgsql')
    AND encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') =
      '4ec5922319bc6e22f1e711c895d3243869bde689dcc7d2051fb045405648855e'
);") || die "SSD final filename catalog check failed"
          [ "$SSD_FILENAME_CATALOG" = t ] || die "SSD final filename guard differs from confirmed schema"
        fi

        if [ "$MIGRATIONS" = "$EXPECTED_SHOWCASE_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_EXTERNAL_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_EXTERNAL_DELIVERY_MIGRATIONS" ] ||
           { [ "$MIGRATIONS" = "$EXPECTED_OWNER_ADMISSION_MIGRATIONS" ] || [ "$WITH_UPLOAD_ADMISSION" = true ]; }; then
          local SHOWCASE_CATALOG
          SHOWCASE_CATALOG=$(validation_psql -qAt -c "$(cat <<'SHOWCASE_SCHEMA_SQL'
-- Exact public folder showcase catalog.
WITH cols AS (
  SELECT attnum, attname, atttypid, atttypmod, attnotnull, atthasdef, attidentity, attgenerated
  FROM pg_catalog.pg_attribute
  WHERE attrelid = 'public.public_folder_showcase'::regclass
    AND attnum > 0 AND NOT attisdropped
), constraints AS (
  SELECT * FROM pg_catalog.pg_constraint
  WHERE conrelid = 'public.public_folder_showcase'::regclass
)
SELECT COALESCE((
  SELECT array_agg(attname::text || ':' || pg_catalog.format_type(atttypid, atttypmod) || ':' || attnotnull::text ORDER BY attnum)
    = ARRAY['shareId:integer:true', 'intro:character varying(280):false', 'featuredFileId:integer:false']
    AND bool_and(NOT atthasdef AND attidentity = '' AND attgenerated = '') FROM cols
), false)
AND (SELECT count(*) = 3 AND bool_and(convalidated AND NOT condeferrable) FROM constraints)
AND EXISTS (SELECT 1 FROM constraints WHERE contype = 'p'
  AND pg_catalog.pg_get_constraintdef(oid, false) = 'PRIMARY KEY ("shareId")')
AND EXISTS (SELECT 1 FROM constraints WHERE contype = 'c'
  AND pg_catalog.pg_get_constraintdef(oid, false) = 'CHECK (("featuredFileId" > 0))')
AND EXISTS (
  SELECT 1 FROM constraints AS fk JOIN cols ON cols.attname = 'shareId'
  JOIN pg_catalog.pg_attribute AS target ON target.attrelid = 'public.share_links'::regclass
    AND target.attname = 'id' AND NOT target.attisdropped
  WHERE fk.contype = 'f' AND fk.confrelid = target.attrelid
    AND fk.confdeltype = 'c' AND fk.confupdtype = 'a' AND fk.confmatchtype = 's'
    AND fk.conkey = ARRAY[cols.attnum] AND fk.confkey = ARRAY[target.attnum]
);
SHOWCASE_SCHEMA_SQL
          )") || die "Public folder showcase catalog check failed"
          [ "$SHOWCASE_CATALOG" = t ] || die "Public folder showcase catalog differs from confirmed schema"
        fi

        if [ "$MIGRATIONS" = "$EXPECTED_EXTERNAL_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_EXTERNAL_DELIVERY_MIGRATIONS" ] ||
           { [ "$MIGRATIONS" = "$EXPECTED_OWNER_ADMISSION_MIGRATIONS" ] || [ "$WITH_UPLOAD_ADMISSION" = true ]; }; then
          local EXTERNAL_CATALOG
          EXTERNAL_CATALOG=$(validation_psql -qAt -c "$(cat <<'EXTERNAL_SCHEMA_SQL'
SET search_path = pg_catalog;
SET quote_all_identifiers = off;
-- Exact external library catalog: columns, constraints, indexes and triggers, not names alone.
WITH tables AS (
  SELECT c.oid, c.relname, c.relkind, c.relpersistence, c.relrowsecurity, c.relforcerowsecurity, c.relreplident
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public' AND c.relname IN ('external_libraries','external_library_nodes','external_library_acl','external_library_management_operations','external_library_management_refusals','external_library_replacement_captures')
), evidence AS (
  SELECT jsonb_build_array('table',t.relname,t.relkind,t.relpersistence,t.relrowsecurity,t.relforcerowsecurity,t.relreplident)::text AS line FROM tables t
  UNION ALL
  SELECT jsonb_build_array('column',t.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),
    a.attnotnull,a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid,false))::text
    FROM tables t JOIN pg_attribute a ON a.attrelid=t.oid
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attnum>0 AND NOT a.attisdropped
  UNION ALL
  SELECT jsonb_build_array('constraint',t.relname,c.conname,c.convalidated,c.condeferrable,c.condeferred,pg_get_constraintdef(c.oid,false))::text
    FROM tables t JOIN pg_constraint c ON c.conrelid=t.oid
  UNION ALL
  SELECT jsonb_build_array('index',t.relname,i.indisvalid,i.indisready,i.indislive,pg_get_indexdef(i.indexrelid,0,false))::text
    FROM tables t JOIN pg_index i ON i.indrelid=t.oid
  UNION ALL
  SELECT jsonb_build_array('trigger',t.relname,g.tgname,g.tgenabled,pg_get_triggerdef(g.oid,false))::text
    FROM tables t JOIN pg_trigger g ON g.tgrelid=t.oid WHERE NOT g.tgisinternal
  UNION ALL
  SELECT jsonb_build_array('policy',t.relname,p.polname,p.polcmd,p.polpermissive,p.polroles,
    pg_get_expr(p.polqual,p.polrelid,false),pg_get_expr(p.polwithcheck,p.polrelid,false))::text
    FROM tables t JOIN pg_policy p ON p.polrelid=t.oid
)
SELECT CASE WHEN (SELECT count(*) FROM tables) IN (3,5,6)
THEN encode(sha256(convert_to(string_agg(line,E'\n' ORDER BY line COLLATE "C"),'UTF8')),'hex')
ELSE 'incomplete' END FROM evidence;
EXTERNAL_SCHEMA_SQL
          )") || die "External library catalog check failed"
          local EXPECTED_EXTERNAL_CATALOG='2affeac02c1006ccd33a9e1db6adce990b070606297535b3ba0509a94dd4e895'
          if [ "$HC112_LIBRARY_ENABLED" = true ]; then
            # Trusted PostgreSQL 16 UTF-8 migration and pg_dump replay: exact
            # enabled boolean NOT NULL DEFAULT true, with all prior constraints.
            EXPECTED_EXTERNAL_CATALOG='99cc02af58d2c6aa780605f7475f63750133c0050439683b90134ce56d29d888'
          fi
          if [ "$HC112_MANAGEMENT" = true ]; then
            EXPECTED_EXTERNAL_CATALOG='f80f6e717d52f97d541bff8fd892357db430b478c3519da649cb30ce08ffe951'
          fi
          if [ "$HC112_REPLACEMENT" = true ]; then
            # PostgreSQL 16 isolated migration: exact extended operation constraint.
            EXPECTED_EXTERNAL_CATALOG='4b8c54543474795200e25f7d9a3e573c3467c04138f358efdc46b4e00fb9b237'
          fi
          if [ "$HC112_CAPTURE" = true ]; then
            # PostgreSQL 16 isolated migration and schema pg_dump/replay.
            EXPECTED_EXTERNAL_CATALOG='7e8f316bac6d715604ba0e86a2a33175b72f9b6fa27067c8cf56b0d46d588ef3'
          fi
          [ "$EXTERNAL_CATALOG" = "$EXPECTED_EXTERNAL_CATALOG" ] \
            || die "External library catalog differs from confirmed schema"
        fi

        if [ "$MIGRATIONS" = "$EXPECTED_EXTERNAL_DELIVERY_MIGRATIONS" ] ||
           { [ "$MIGRATIONS" = "$EXPECTED_OWNER_ADMISSION_MIGRATIONS" ] || [ "$WITH_UPLOAD_ADMISSION" = true ]; }; then
          local EXTERNAL_DELIVERY_CATALOG
          EXTERNAL_DELIVERY_CATALOG=$(validation_psql -qAt -c "$(cat <<'EXTERNAL_DELIVERY_SQL'
SET search_path = pg_catalog;
SET quote_all_identifiers = off;
-- Exact external library delivery catalog: columns, constraints, indexes and triggers, not names alone.
WITH tables AS (
  SELECT c.oid, c.relname, c.relkind, c.relpersistence, c.relrowsecurity, c.relforcerowsecurity, c.relreplident
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public' AND c.relname IN ('external_library_links','external_library_uploads')
), evidence AS (
  SELECT jsonb_build_array('table',t.relname,t.relkind,t.relpersistence,t.relrowsecurity,t.relforcerowsecurity,t.relreplident)::text AS line FROM tables t
  UNION ALL
  SELECT jsonb_build_array('column',t.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),
    a.attnotnull,a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid,false))::text
    FROM tables t JOIN pg_attribute a ON a.attrelid=t.oid
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attnum>0 AND NOT a.attisdropped
  UNION ALL
  SELECT jsonb_build_array('constraint',t.relname,c.conname,c.convalidated,c.condeferrable,c.condeferred,pg_get_constraintdef(c.oid,false))::text
    FROM tables t JOIN pg_constraint c ON c.conrelid=t.oid
  UNION ALL
  SELECT jsonb_build_array('index',t.relname,i.indisvalid,i.indisready,i.indislive,pg_get_indexdef(i.indexrelid,0,false))::text
    FROM tables t JOIN pg_index i ON i.indrelid=t.oid
  UNION ALL
  SELECT jsonb_build_array('trigger',t.relname,g.tgname,g.tgenabled,pg_get_triggerdef(g.oid,false))::text
    FROM tables t JOIN pg_trigger g ON g.tgrelid=t.oid WHERE NOT g.tgisinternal
  UNION ALL
  SELECT jsonb_build_array('policy',t.relname,p.polname,p.polcmd,p.polpermissive,p.polroles,
    pg_get_expr(p.polqual,p.polrelid,false),pg_get_expr(p.polwithcheck,p.polrelid,false))::text
    FROM tables t JOIN pg_policy p ON p.polrelid=t.oid
)
SELECT CASE WHEN (SELECT count(*) FROM tables)=2
THEN encode(sha256(convert_to(string_agg(line,E'\n' ORDER BY line COLLATE "C"),'UTF8')),'hex')
ELSE 'incomplete' END FROM evidence;
EXTERNAL_DELIVERY_SQL
          )") || die "External library delivery catalog check failed"
          [ "$EXTERNAL_DELIVERY_CATALOG" = "c42e9f3ec3bc8d97128fce83ed5e907fcbc468a9e457defbae18e669f6179b6a" ] \
            || die "External library delivery catalog differs from confirmed schema"
        fi

        if { [ "$MIGRATIONS" = "$EXPECTED_OWNER_ADMISSION_MIGRATIONS" ] || [ "$WITH_UPLOAD_ADMISSION" = true ]; }; then
          local OWNER_ADMISSION_CATALOG
          OWNER_ADMISSION_CATALOG=$(validation_psql -qAt -c "$(cat <<'OWNER_ADMISSION_SQL'
SET search_path = pg_catalog;
SET quote_all_identifiers = off;
-- Exact owner admission receipt catalog: columns, constraints, indexes and triggers, not names alone.
WITH tables AS (
  SELECT c.oid, c.relname, c.relkind, c.relpersistence, c.relrowsecurity, c.relforcerowsecurity, c.relreplident
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public' AND c.relname='owner_admission_receipts'
), evidence AS (
  SELECT jsonb_build_array('table',t.relname,t.relkind,t.relpersistence,t.relrowsecurity,t.relforcerowsecurity,t.relreplident)::text AS line FROM tables t
  UNION ALL
  SELECT jsonb_build_array('column',t.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),
    a.attnotnull,a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid,false))::text
    FROM tables t JOIN pg_attribute a ON a.attrelid=t.oid
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attnum>0 AND NOT a.attisdropped
  UNION ALL
  SELECT jsonb_build_array('constraint',t.relname,c.conname,c.convalidated,c.condeferrable,c.condeferred,pg_get_constraintdef(c.oid,false))::text
    FROM tables t JOIN pg_constraint c ON c.conrelid=t.oid
  UNION ALL
  SELECT jsonb_build_array('index',t.relname,i.indisvalid,i.indisready,i.indislive,pg_get_indexdef(i.indexrelid,0,false))::text
    FROM tables t JOIN pg_index i ON i.indrelid=t.oid
  UNION ALL
  SELECT jsonb_build_array('trigger',t.relname,g.tgname,g.tgenabled,pg_get_triggerdef(g.oid,false))::text
    FROM tables t JOIN pg_trigger g ON g.tgrelid=t.oid WHERE NOT g.tgisinternal
  UNION ALL
  SELECT jsonb_build_array('policy',t.relname,p.polname,p.polcmd,p.polpermissive,p.polroles,
    pg_get_expr(p.polqual,p.polrelid,false),pg_get_expr(p.polwithcheck,p.polrelid,false))::text
    FROM tables t JOIN pg_policy p ON p.polrelid=t.oid
  UNION ALL
  SELECT jsonb_build_array('rule',t.relname,r.rulename,r.ev_enabled,pg_get_ruledef(r.oid,false))::text
    FROM tables t JOIN pg_rewrite r ON r.ev_class=t.oid
  UNION ALL
  SELECT jsonb_build_array('inheritance',t.relname,i.inhseqno)::text
    FROM tables t JOIN pg_inherits i ON i.inhrelid=t.oid OR i.inhparent=t.oid
)
SELECT CASE WHEN (SELECT count(*) FROM tables)=1
THEN encode(sha256(convert_to(string_agg(line,E'\n' ORDER BY line COLLATE "C"),'UTF8')),'hex')
ELSE 'incomplete' END FROM evidence;
OWNER_ADMISSION_SQL
          )") || die "Owner admission receipt catalog check failed"
          # PostgreSQL 16 pg_dump/pg_restore deparses the same kind CHECK
          # with per-element varchar casts instead of a whole-array cast.
          case "$OWNER_ADMISSION_CATALOG" in
            1bdfd91f551015019257a4e953cbeb8fca8f7327107d3862661ccb7908c5fc78|87d4a1982a6ff3a63bdc28191a5b385f8d72b960381dbb4df77cde8f80495f31) ;;
            *) die "Owner admission receipt catalog differs from confirmed schema" ;;
          esac
        fi

        if [ "$WITH_UPLOAD_ADMISSION" = true ]; then
          local UPLOAD_ADMISSION_CATALOG UPLOAD_ADMISSION_ROW
          UPLOAD_ADMISSION_CATALOG=$(validation_psql -qAt -c "$(cat <<'UPLOAD_ADMISSION_SQL'
SET search_path = pg_catalog;
SET quote_all_identifiers = off;
-- Exact upload admission settings catalog: columns, constraints, indexes and triggers, not names alone.
WITH tables AS (
  SELECT c.oid, c.relname, c.relkind, c.relpersistence, c.relrowsecurity, c.relforcerowsecurity, c.relreplident
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public' AND c.relname='upload_admission_settings'
), evidence AS (
  SELECT jsonb_build_array('table',t.relname,t.relkind,t.relpersistence,t.relrowsecurity,t.relforcerowsecurity,t.relreplident)::text AS line FROM tables t
  UNION ALL
  SELECT jsonb_build_array('column',t.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),
    a.attnotnull,a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid,false))::text
    FROM tables t JOIN pg_attribute a ON a.attrelid=t.oid
    LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attnum>0 AND NOT a.attisdropped
  UNION ALL
  SELECT jsonb_build_array('constraint',t.relname,c.conname,c.convalidated,c.condeferrable,c.condeferred,pg_get_constraintdef(c.oid,false))::text
    FROM tables t JOIN pg_constraint c ON c.conrelid=t.oid
  UNION ALL
  SELECT jsonb_build_array('index',t.relname,i.indisvalid,i.indisready,i.indislive,pg_get_indexdef(i.indexrelid,0,false))::text
    FROM tables t JOIN pg_index i ON i.indrelid=t.oid
  UNION ALL
  SELECT jsonb_build_array('trigger',t.relname,g.tgname,g.tgenabled,pg_get_triggerdef(g.oid,false))::text
    FROM tables t JOIN pg_trigger g ON g.tgrelid=t.oid WHERE NOT g.tgisinternal
  UNION ALL
  SELECT jsonb_build_array('policy',t.relname,p.polname,p.polcmd,p.polpermissive,p.polroles,
    pg_get_expr(p.polqual,p.polrelid,false),pg_get_expr(p.polwithcheck,p.polrelid,false))::text
    FROM tables t JOIN pg_policy p ON p.polrelid=t.oid
  UNION ALL
  SELECT jsonb_build_array('rule',t.relname,r.rulename,r.ev_enabled,pg_get_ruledef(r.oid,false))::text
    FROM tables t JOIN pg_rewrite r ON r.ev_class=t.oid
  UNION ALL
  SELECT jsonb_build_array('inheritance',t.relname,i.inhseqno)::text
    FROM tables t JOIN pg_inherits i ON i.inhrelid=t.oid OR i.inhparent=t.oid
)
SELECT CASE WHEN (SELECT count(*) FROM tables)=1
THEN encode(sha256(convert_to(string_agg(line,E'\n' ORDER BY line COLLATE "C"),'UTF8')),'hex')
ELSE 'incomplete' END FROM evidence;
UPLOAD_ADMISSION_SQL
          )") || die "Upload admission settings catalog check failed"
          [ "$UPLOAD_ADMISSION_CATALOG" = "eb8c4d756d1f2584b8e76937409b7679833d252074de0a5ca652f86b9d4896c2" ] \
            || die "Upload admission settings catalog differs from confirmed schema"
          UPLOAD_ADMISSION_ROW=$(validation_psql -qAt -c '/* Exact upload admission settings singleton */ SELECT count(*)=1 AND COALESCE(bool_and(id=1 AND manual_paused IS NOT NULL),false) FROM public.upload_admission_settings') \
            || die "Upload admission settings singleton check failed"
          [ "$UPLOAD_ADMISSION_ROW" = t ] || die "Upload admission settings singleton missing or invalid"
        fi

        if { [ "$MIGRATIONS" = "$EXPECTED_OWNER_ADMISSION_MIGRATIONS" ] || [ "$WITH_UPLOAD_ADMISSION" = true ]; } ||
           [ "$MIGRATIONS" = "$EXPECTED_EXTERNAL_DELIVERY_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_EXTERNAL_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_SHOWCASE_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_SSD_FILENAME_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_COVER_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_CANCEL_SSD_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_PUBLIC_SSD_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_SSD_BINDING_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_BOUND_VIEWER_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_VIEWER_MIGRATIONS" ] ||
           [ "$MIGRATIONS" = "$EXPECTED_PREVIEW_MIGRATIONS" ]; then
          validation_psql -tAc 'SELECT "contentGeneration", "contentSha256", "contentSize", "previewBinding" FROM public.files WHERE false' >/dev/null \
            || die "Current schema preview identity columns are missing"
          validation_psql -tAc 'SELECT "previewVisibilityVersion" FROM public.users WHERE false' >/dev/null \
            || die "Current schema preview visibility columns are missing"

          # Канонический контракт PreviewContentIdentity1792831800000.
          # Эталон получен из доверенной миграции на PostgreSQL 16.16.
          # Проверяются определения, а не только имена объектов.
          local PREVIEW_CATALOG EXPECTED_PREVIEW_CATALOG PREVIEW_SQL
          EXPECTED_PREVIEW_CATALOG='columns:5:9d2ea79030765c18eb1ca2aff649a01a21e8527b44adb3d277f78bdd5903a215
functions:3:42ba0214ed2269b8282a56c88d151a2fdb6ce05d76c5bed8147c626c9eca248a
triggers:6:806b97a9d0d89b3c3e55902c0d3cbcb4b4f7b80c980972d7a6e99039f308b096'
          if [ "$HC112" = true ]; then
            EXPECTED_PREVIEW_CATALOG='columns:5:9d2ea79030765c18eb1ca2aff649a01a21e8527b44adb3d277f78bdd5903a215
functions:3:32c8541ea71e180f556af0339894f8a8d6398a3336a451044e0c3c2da937a0f9
triggers:6:806b97a9d0d89b3c3e55902c0d3cbcb4b4f7b80c980972d7a6e99039f308b096'
          fi
          PREVIEW_SQL=$(cat <<'PREVIEW_SCHEMA_SQL'
SET search_path = pg_catalog;
SET quote_all_identifiers = off;
SET standard_conforming_strings = on;

WITH column_catalog AS (
  SELECT jsonb_agg(
    jsonb_build_array(
      c.relname,
      a.attname,
      format_type(a.atttypid, a.atttypmod),
      a.atttypmod,
      a.attnotnull,
      pg_get_expr(d.adbin, d.adrelid, false),
      a.attidentity,
      a.attgenerated
    )
    ORDER BY c.relname, a.attname
  ) AS definition
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_attrdef d
    ON d.adrelid = a.attrelid
    AND d.adnum = a.attnum
  JOIN (VALUES
    ('files', 'contentGeneration'),
    ('files', 'contentSha256'),
    ('files', 'contentSize'),
    ('files', 'previewBinding'),
    ('users', 'previewVisibilityVersion')
  ) expected(relation, column_name)
    ON c.relname = expected.relation
    AND a.attname = expected.column_name
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND a.attnum > 0
    AND NOT a.attisdropped
),
trigger_catalog AS (
  SELECT jsonb_agg(
    jsonb_build_array(
      c.relname,
      t.tgname,
      pn.nspname,
      p.proname,
      -- pg_dump разворачивает вложенный OR в плоский OR.
      -- Допускаются только два подтверждённых эквивалентных определения.
      CASE pg_get_triggerdef(t.oid, false)
        WHEN 'CREATE TRIGGER preview_files_visibility_update AFTER UPDATE ON public.files FOR EACH ROW WHEN (((old."userId" IS DISTINCT FROM new."userId") OR (old."parentId" IS DISTINCT FROM new."parentId") OR (old."isDeleted" IS DISTINCT FROM new."isDeleted"))) EXECUTE FUNCTION public.preview_object_visibility()'
        THEN 'CREATE TRIGGER preview_files_visibility_update AFTER UPDATE ON public.files FOR EACH ROW WHEN ((((old."userId" IS DISTINCT FROM new."userId") OR (old."parentId" IS DISTINCT FROM new."parentId")) OR (old."isDeleted" IS DISTINCT FROM new."isDeleted"))) EXECUTE FUNCTION public.preview_object_visibility()'
        WHEN 'CREATE TRIGGER preview_folders_visibility_update AFTER UPDATE ON public.folders FOR EACH ROW WHEN (((old."userId" IS DISTINCT FROM new."userId") OR (old."parentId" IS DISTINCT FROM new."parentId") OR (old."isDeleted" IS DISTINCT FROM new."isDeleted"))) EXECUTE FUNCTION public.preview_object_visibility()'
        THEN 'CREATE TRIGGER preview_folders_visibility_update AFTER UPDATE ON public.folders FOR EACH ROW WHEN ((((old."userId" IS DISTINCT FROM new."userId") OR (old."parentId" IS DISTINCT FROM new."parentId")) OR (old."isDeleted" IS DISTINCT FROM new."isDeleted"))) EXECUTE FUNCTION public.preview_object_visibility()'
        ELSE pg_get_triggerdef(t.oid, false)
      END,
      t.tgtype,
      t.tgenabled,
      t.tgisinternal,
      t.tgattr::text,
      t.tgnargs,
      encode(t.tgargs, 'hex'),
      t.tgconstraint = 0,
      t.tgdeferrable,
      t.tginitdeferred,
      t.tgconstrrelid = 0,
      t.tgconstrindid = 0,
      t.tgparentid = 0,
      t.tgoldtable,
      t.tgnewtable
    )
    ORDER BY c.relname, t.tgname
  ) AS definition
  FROM pg_trigger t
  JOIN pg_class c ON c.oid = t.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_proc p ON p.oid = t.tgfoid
  JOIN pg_namespace pn ON pn.oid = p.pronamespace
  JOIN (VALUES
    ('files', 'preview_file_generation'),
    ('files', 'preview_files_visibility_update'),
    ('files', 'preview_files_visibility_delete'),
    ('folders', 'preview_folders_visibility_update'),
    ('folders', 'preview_folders_visibility_delete'),
    ('users', 'preview_user_visibility')
  ) expected(relation, trigger_name)
    ON c.relname = expected.relation
    AND t.tgname = expected.trigger_name
  WHERE n.nspname = 'public'
),
function_catalog AS (
  SELECT jsonb_agg(
    jsonb_build_array(
      p.proname,
      pg_get_function_identity_arguments(p.oid),
      pg_get_function_result(p.oid),
      l.lanname,
      pg_get_functiondef(p.oid),
      p.prokind,
      p.prosecdef,
      p.proconfig,
      p.provolatile,
      p.proisstrict,
      p.proparallel,
      p.proleakproof,
      p.proretset
    )
    ORDER BY p.proname,
      pg_get_function_identity_arguments(p.oid)
  ) AS definition
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN pg_language l ON l.oid = p.prolang
  WHERE n.nspname = 'public'
    AND p.proname IN (
      'preview_file_generation',
      'preview_object_visibility',
      'preview_user_visibility'
    )
),
catalogs AS (
  SELECT 'columns' AS category, definition FROM column_catalog
  UNION ALL
  SELECT 'triggers', definition FROM trigger_catalog
  UNION ALL
  SELECT 'functions', definition FROM function_catalog
)
SELECT category || ':' ||
  COALESCE(jsonb_array_length(definition), 0)::text || ':' ||
  COALESCE(
    encode(sha256(convert_to(definition::text, 'UTF8')), 'hex'),
    'missing'
  )
FROM catalogs
ORDER BY category;
PREVIEW_SCHEMA_SQL
)
          PREVIEW_CATALOG=$(validation_psql -qAt -c "$PREVIEW_SQL") \
            || die "Current schema preview catalog unavailable"
          [ "$PREVIEW_CATALOG" = "$EXPECTED_PREVIEW_CATALOG" ] \
            || die "Current schema preview catalog differs from trusted definition"

        elif [ "$MIGRATIONS" = "$EXPECTED_DELETION_MIGRATIONS" ] &&
             [ "${1:-historical}" != current ]; then
          # Предыдущая подписанная схема допускается только до миграции.
          :
        else
          die "Schema migration set differs from confirmed inventory"
        fi
        validation_psql -tAc 'SELECT id, role, "sessionVersion" FROM public.users WHERE false' >/dev/null \
          || die "Current schema administrative users columns are missing"
        validation_psql -tAc 'SELECT "userId", payload, "createdAt" FROM public.user_deletion_operations WHERE false' >/dev/null \
          || die "Current schema user deletion journal columns are missing"
      elif [ "$MIGRATIONS" = "$EXPECTED_EMAIL_MIGRATIONS" ] || {
        [ "${1:-historical}" != current ] && {
          [ "$MIGRATIONS" = "$EXPECTED_ADMIN_MIGRATIONS" ] ||
          [ "$MIGRATIONS" = "$EXPECTED_SESSION_MIGRATIONS" ];
        };
      }; then
        validation_psql -tAc 'SELECT id, role, "sessionVersion" FROM public.users WHERE false' >/dev/null \
          || die "Current schema administrative users columns are missing"
      elif [ "$MIGRATIONS" = "$EXPECTED_CURRENT_MIGRATIONS" ] && [ "${1:-historical}" != current ]; then
        :
      else
        die "Schema migration set differs from confirmed inventory"
      fi
    else
      # Historical schema without copy-journal tables: все миграции ветки,
      # кроме FileCopyAdmission (таблицы и строка инвентаря отсутствуют).
      EXPECTED_HISTORICAL_MIGRATIONS="$EXPECTED_CURRENT_MIGRATIONS
1792831400000:AddUserRolesAndSessionVersion1792831400000
1792831500000:RevokeLegacyRefreshTokens1792831500000
1792831600000:NormalizeUserEmails1792831600000"
      { [ "$MIGRATIONS" = "$EXPECTED_CURRENT_MIGRATIONS" ] ||
        [ "$MIGRATIONS" = "$EXPECTED_HISTORICAL_MIGRATIONS" ]; } \
        || die "Schema migration set differs from confirmed inventory"
    fi
  fi
  if [ "$HC112" = true ]; then
          # Regenerate only from a trusted UTF-8 PostgreSQL 16 migration +
          # pg_dump replay (both fingerprints must agree). Extract the named
          # HC112_SCHEMA_SQL and PREVIEW_SCHEMA_SQL heredocs verbatim into psql
          # -X -v ON_ERROR_STOP=1 -qAt; never trust a candidate backup's hash.
          RELEASE_CATALOG=$(validation_psql -qAt -c "$(cat <<'HC112_SCHEMA_SQL'
/* Exact HomeCloud 1.1.2 activity and version catalog. */
SET search_path=pg_catalog;
WITH t AS (
  SELECT c.oid,c.relname,c.relkind,c.relpersistence,c.relispartition,c.relrowsecurity,c.relforcerowsecurity
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
    AND c.relname IN ('file_activity','recent_files','file_versions','file_version_operations','file_version_cleanup',
                      'files','folders','users','upload_sessions','ssd_finalization_operations','ssd_owner_cancellation_requests')
), f AS (
  SELECT p.* FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND (
    starts_with(p.proname,'exact_version_') OR starts_with(p.proname,'exact_ssd_version_')
    OR starts_with(p.proname,'exact_legacy_version_') OR p.proname IN (
      'reject_file_version_update','guard_file_version_operation_update','lock_file_version_placement','check_file_version_placement',
      'guard_file_version_target_mutation','guard_file_version_folder_mutation','guard_file_version_cleanup_update','check_version_session_terminal','release_aborted_version_session',
      'guard_ssd_reserved_file','guard_ssd_file_assignment','guard_ssd_cancellation','check_ssd_cancellation','guard_ssd_owner_cancel_request','guard_ssd_owner_cancel_commit','preview_file_generation'))
), inventory AS (
 SELECT jsonb_build_array('table',relname,relkind,relpersistence,relispartition,relrowsecurity,relforcerowsecurity)::text AS line FROM t
 UNION ALL SELECT jsonb_build_array('column',relname,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid,false))::text
 FROM t JOIN pg_attribute a ON a.attrelid=t.oid LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attnum>0 AND NOT a.attisdropped
 UNION ALL SELECT jsonb_build_array('constraint',relname,conname,pg_get_constraintdef(k.oid,false),convalidated,condeferrable,condeferred,connoinherit)::text FROM t JOIN pg_constraint k ON k.conrelid=t.oid
 UNION ALL SELECT jsonb_build_array('index',relname,pg_get_indexdef(i.indexrelid,0,false),i.indisvalid,i.indisready,i.indislive)::text FROM t JOIN pg_index i ON i.indrelid=t.oid
 UNION ALL SELECT jsonb_build_array('trigger',relname,g.tgname,pg_get_triggerdef(g.oid,false),g.tgenabled,g.tgdeferrable,g.tginitdeferred)::text FROM t JOIN pg_trigger g ON g.tgrelid=t.oid WHERE NOT g.tgisinternal AND (g.tgfoid IN (SELECT oid FROM f) OR relname IN ('file_activity','recent_files','file_versions','file_version_operations','file_version_cleanup','ssd_owner_cancellation_requests'))
 UNION ALL SELECT jsonb_build_array('policy',relname,p.polname,p.polcmd,p.polpermissive,p.polroles,pg_get_expr(p.polqual,p.polrelid,false),pg_get_expr(p.polwithcheck,p.polrelid,false))::text FROM t JOIN pg_policy p ON p.polrelid=t.oid
 UNION ALL SELECT jsonb_build_array('rule',relname,r.rulename,r.ev_enabled,pg_get_ruledef(r.oid,false))::text FROM t JOIN pg_rewrite r ON r.ev_class=t.oid
 UNION ALL SELECT jsonb_build_array('inheritance',relname,i.inhseqno)::text FROM t JOIN pg_inherits i ON i.inhrelid=t.oid OR i.inhparent=t.oid
 UNION ALL SELECT jsonb_build_array('function',proname,pg_get_function_identity_arguments(oid),pg_get_functiondef(oid),prosecdef,proconfig,provolatile,proisstrict,proparallel,proleakproof)::text FROM f
)
-- PostgreSQL pg_dump/replay deparses the following exact arrays as
-- individual text casts; normalize only the allowlisted equivalent forms.
, normalized AS (SELECT replace(replace(replace(replace(replace(replace(replace(replace(replace(line,$replay$ARRAY[('ADMIN'::character varying)::text, ('USER'::character varying)::text]$replay$,$source$(ARRAY['ADMIN'::character varying, 'USER'::character varying])::text[]$source$),$replay$ARRAY[('assembling'::character varying)::text, ('verified'::character varying)::text, ('publishing'::character varying)::text, ('published'::character varying)::text, ('committed'::character varying)::text, ('cancelling'::character varying)::text, ('cancelled'::character varying)::text]$replay$,$source$(ARRAY['assembling'::character varying, 'verified'::character varying, 'publishing'::character varying, 'published'::character varying, 'committed'::character varying, 'cancelling'::character varying, 'cancelled'::character varying])::text[]$source$),$replay$ARRAY[('cancelling'::character varying)::text, ('cancelled'::character varying)::text]$replay$,$source$(ARRAY['cancelling'::character varying, 'cancelled'::character varying])::text[]$source$),$replay$ARRAY[('committed'::character varying)::text, ('cancelled'::character varying)::text]$replay$,$source$(ARRAY['committed'::character varying, 'cancelled'::character varying])::text[]$source$),$replay$ARRAY[('owner'::character varying)::text, ('public'::character varying)::text]$replay$,$source$(ARRAY['owner'::character varying, 'public'::character varying])::text[]$source$),$replay$ARRAY[('pending'::character varying)::text, ('uploading'::character varying)::text, ('completed'::character varying)::text, ('aborted'::character varying)::text]$replay$,$source$(ARRAY['pending'::character varying, 'uploading'::character varying, 'completed'::character varying, 'aborted'::character varying])::text[]$source$),$replay$ARRAY[('replace'::character varying)::text, ('restore'::character varying)::text, ('delete'::character varying)::text]$replay$,$source$(ARRAY['replace'::character varying, 'restore'::character varying, 'delete'::character varying])::text[]$source$),$replay$ARRAY[('reserved'::character varying)::text, ('committed'::character varying)::text, ('cancelled'::character varying)::text]$replay$,$source$(ARRAY['reserved'::character varying, 'committed'::character varying, 'cancelled'::character varying])::text[]$source$),$replay$ARRAY[('upload'::character varying)::text, ('public-upload'::character varying)::text, ('move'::character varying)::text, ('share-create'::character varying)::text, ('share-revoke'::character varying)::text, ('replace'::character varying)::text, ('restore'::character varying)::text]$replay$,$source$(ARRAY['upload'::character varying, 'public-upload'::character varying, 'move'::character varying, 'share-create'::character varying, 'share-revoke'::character varying, 'replace'::character varying, 'restore'::character varying])::text[]$source$) AS line FROM inventory)
SELECT CASE WHEN (SELECT count(*) FROM t) IN (10,11) THEN encode(sha256(convert_to(string_agg(line,E'\n' ORDER BY line COLLATE "C"),'UTF8')),'hex') ELSE 'incomplete' END FROM normalized;
HC112_SCHEMA_SQL
          )") || die "HomeCloud 1.1.2 catalog check failed"
          # Verified on PostgreSQL 16 from exact migration sources and
          # independent schema-only pg_dump replay at every supported boundary.
          EXPECTED_RELEASE_CATALOG="e686745983fc79b4c0b186d865765b32000375136e6c692123603193551e7d8a"
          if [ "$HC_OWNER_CANCEL" = true ]; then
            EXPECTED_RELEASE_CATALOG="bd394379cfed8ee41ac3350d569f0fa84ea3378806216f3771939e7575465b2c"
          elif [ "$HC_TRASH_GENERATION" = true ]; then
            EXPECTED_RELEASE_CATALOG="bdb875061637b724fe723730a2c93748887f15fad83add1686d03407c5ac09a2"
          fi
          [ "$RELEASE_CATALOG" = "$EXPECTED_RELEASE_CATALOG" ] || die "HomeCloud 1.1.2 catalog differs from trusted definition"
  fi
  if [ "$HC113" = true ]; then
    # PostgreSQL 16 trusted migration and independent pg_dump/replay agree.
    HISTORY_CATALOG=$(validation_psql -qAt -c "$(cat <<'HC113_HISTORY_SQL'
/* Exact HomeCloud 1.1.3 storage history catalog. */
SET search_path=pg_catalog;
SET quote_all_identifiers=off;
WITH t AS (
 SELECT c.oid,c.relname,c.relkind,c.relpersistence,c.relispartition,c.relrowsecurity,c.relforcerowsecurity,c.relreplident,c.reloptions
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relname='storage_history_samples'
), inventory AS (
 SELECT jsonb_build_array('table',relname,relkind,relpersistence,relispartition,relrowsecurity,relforcerowsecurity,relreplident,reloptions)::text AS line FROM t
 UNION ALL SELECT jsonb_build_array('column',relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid,false))::text
 FROM t JOIN pg_attribute a ON a.attrelid=t.oid LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attnum>0 AND NOT a.attisdropped
 UNION ALL SELECT jsonb_build_array('constraint',relname,conname,pg_get_constraintdef(k.oid,false),convalidated,condeferrable,condeferred,connoinherit)::text FROM t JOIN pg_constraint k ON k.conrelid=t.oid
 UNION ALL SELECT jsonb_build_array('index',relname,pg_get_indexdef(i.indexrelid,0,false),i.indisvalid,i.indisready,i.indislive)::text FROM t JOIN pg_index i ON i.indrelid=t.oid
 UNION ALL SELECT jsonb_build_array('trigger',relname,g.tgname,pg_get_triggerdef(g.oid,false),g.tgenabled,g.tgdeferrable,g.tginitdeferred)::text FROM t JOIN pg_trigger g ON g.tgrelid=t.oid WHERE NOT g.tgisinternal
 UNION ALL SELECT jsonb_build_array('policy',relname,p.polname,p.polcmd,p.polpermissive,p.polroles,pg_get_expr(p.polqual,p.polrelid,false),pg_get_expr(p.polwithcheck,p.polrelid,false))::text FROM t JOIN pg_policy p ON p.polrelid=t.oid
 UNION ALL SELECT jsonb_build_array('rule',relname,r.rulename,r.ev_enabled,pg_get_ruledef(r.oid,false))::text FROM t JOIN pg_rewrite r ON r.ev_class=t.oid
 UNION ALL SELECT jsonb_build_array('inheritance',relname,i.inhseqno)::text FROM t JOIN pg_inherits i ON i.inhrelid=t.oid OR i.inhparent=t.oid
)
SELECT CASE WHEN (SELECT count(*) FROM t)=1 THEN encode(sha256(convert_to(string_agg(line,E'\n' ORDER BY line COLLATE "C"),'UTF8')),'hex') ELSE 'incomplete' END FROM inventory;
HC113_HISTORY_SQL
    )") || die "Storage history catalog check failed"
    [ "$HISTORY_CATALOG" = "6ee13eb7661ff314facca604102a8599d9ddc2eceec99d87cc830ac19528b560" ] || die "Storage history catalog differs from trusted definition"
  fi
  if [ "$HC_PRIVATE_GRANTS" = true ]; then
    # Fingerprint from trusted PostgreSQL16 migration and independent dump/replay.
    PRIVATE_GRANT_CATALOG=$(validation_psql -qAt -c "$(cat <<'PRIVATE_GRANT_SCHEMA_SQL'
/* Exact private share grant catalog. */
SET search_path=pg_catalog;
SET quote_all_identifiers=off;
WITH t AS (
 SELECT c.oid,c.relname,c.relkind,c.relpersistence,c.relispartition,c.relrowsecurity,c.relforcerowsecurity,c.relreplident,c.reloptions
 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relname='private_share_grants'
), inventory AS (
 SELECT jsonb_build_array('table',relname,relkind,relpersistence,relispartition,relrowsecurity,relforcerowsecurity,relreplident,reloptions)::text AS line FROM t
 UNION ALL SELECT jsonb_build_array('column',relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid,false))::text
 FROM t JOIN pg_attribute a ON a.attrelid=t.oid LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attnum>0 AND NOT a.attisdropped
 UNION ALL SELECT jsonb_build_array('constraint',relname,conname,pg_get_constraintdef(k.oid,false),convalidated,condeferrable,condeferred,connoinherit)::text FROM t JOIN pg_constraint k ON k.conrelid=t.oid
 UNION ALL SELECT jsonb_build_array('index',relname,pg_get_indexdef(i.indexrelid,0,false),i.indisvalid,i.indisready,i.indislive)::text FROM t JOIN pg_index i ON i.indrelid=t.oid
 UNION ALL SELECT jsonb_build_array('trigger',relname,g.tgname,pg_get_triggerdef(g.oid,false),g.tgenabled,g.tgdeferrable,g.tginitdeferred)::text FROM t JOIN pg_trigger g ON g.tgrelid=t.oid WHERE NOT g.tgisinternal
 -- PostgreSQL allocates fresh OIDs/names to internal FK triggers on replay.
 -- Compare their stable identity and enablement on both referencing and
 -- referenced tables, not generated RI_ConstraintTrigger_* names.
 UNION ALL SELECT jsonb_build_array('foreign-key-trigger',k.conname,cn.nspname,ct.relname,g.tgfoid::regprocedure::text,g.tgtype,g.tgenabled,g.tgdeferrable,g.tginitdeferred)::text
 FROM t JOIN pg_constraint k ON k.conrelid=t.oid AND k.contype='f' JOIN pg_trigger g ON g.tgconstraint=k.oid AND g.tgisinternal
 JOIN pg_class ct ON ct.oid=g.tgrelid JOIN pg_namespace cn ON cn.oid=ct.relnamespace
 UNION ALL SELECT jsonb_build_array('policy',relname,p.polname,p.polcmd,p.polpermissive,p.polroles,pg_get_expr(p.polqual,p.polrelid,false),pg_get_expr(p.polwithcheck,p.polrelid,false))::text FROM t JOIN pg_policy p ON p.polrelid=t.oid
 UNION ALL SELECT jsonb_build_array('rule',relname,r.rulename,r.ev_enabled,pg_get_ruledef(r.oid,false))::text FROM t JOIN pg_rewrite r ON r.ev_class=t.oid
 UNION ALL SELECT jsonb_build_array('inheritance',relname,i.inhseqno)::text FROM t JOIN pg_inherits i ON i.inhrelid=t.oid OR i.inhparent=t.oid
)
SELECT CASE WHEN (SELECT count(*) FROM t)=1 THEN encode(sha256(convert_to(string_agg(line,E'\n' ORDER BY line COLLATE "C"),'UTF8')),'hex') ELSE 'incomplete' END FROM inventory;
PRIVATE_GRANT_SCHEMA_SQL
    )") || die "Private share grant catalog check failed"
    [ "$PRIVATE_GRANT_CATALOG" = "c038c45c9e5380b228c2835ab81ff219fe9fab10fdc60116bb10ddc5e117c151" ] || die "Private share grant catalog differs from trusted definition"
  fi
  log "  All expected tables present: OK ($TABLE_COUNT tables)"
  # Verify key columns against the existing historical gate.
  FILES_COLS=$(validation_psql -tAc \
    "SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_name='files' AND table_schema='public'" | tr -d '[:space:]')
  [ "${FILES_COLS%%,*}" = "id" ] || die "Database validation failed: files table columns unexpected ($FILES_COLS)"
  USERS_COUNT=$(validation_psql -tAc "SELECT count(*) FROM users" | tr -d '[:space:]')
  case "$USERS_COUNT" in ''|*[!0-9]*) die "Database validation failed: invalid users row count" ;; esac
  { printf "SET homecloud.management_restore = 'on';\n"; cat "$SCRIPT_DIR/recovery-pending.sql"; } | validation_psql >/dev/null || die "Unsupported pending SSD/copy state or failed recovery check; refusing restore"
  if [ "${1:-historical}" = current ]; then
    [ "$HC_OWNER_CANCEL" = true ] && [ "$TABLE_COUNT" = 41 ] || die "Migration compatibility failed: expected current 41-table schema"
    # These are the fields consumed by reconciliation and the current recovery
    # gate. This deliberately does not claim complete constraint/type parity.
    validation_psql -tAc 'SELECT id, "storagePath", "storageLocationId", "relativeObjectKey", size, "userId", "isFolder", "isDeleted" FROM public.files WHERE false' >/dev/null \
      || die "Current schema required files columns are missing"
    validation_psql -tAc 'SELECT id, "storageUsed", role, "sessionVersion" FROM public.users WHERE false' >/dev/null \
      || die "Current schema required users columns are missing"
    validation_psql -tAc 'SELECT id, "machineKey", "mountKey" FROM public.storage_locations WHERE false' >/dev/null \
      || die "Current schema required storage location columns are missing"
    validation_psql -tAc 'SELECT "fileId" FROM public.share_links WHERE false' >/dev/null \
      || die "Current schema required share columns are missing"
    validation_psql -tAc 'SELECT id, status, "workspaceId", "tempPath", "expectedSha256" FROM public.upload_sessions WHERE false' >/dev/null \
      || die "Current schema required upload columns are missing"
    validation_psql -tAc 'SELECT id, state, "cleanupState", "cancellationTransaction", "cancellationBytes", "mimeType", "mimeTypeCheckpointed", "targetArtifactDevice", "targetArtifactInode" FROM public.ssd_finalization_operations WHERE false' >/dev/null \
      || die "Current schema required journal columns are missing"
    validation_psql -tAc 'SELECT id FROM public.file_copy_admission WHERE false' >/dev/null \
      || die "Current schema copy admission columns are missing"
    validation_psql -tAc 'SELECT id, "userId", "sourceFileId", "storageLocationId", "relativeObjectKey", bytes, state, "resultFileId", "cleanupClaimId", "createdAt", "updatedAt" FROM public.file_copy_operations WHERE false' >/dev/null \
      || die "Current schema copy journal columns are missing"
    validation_psql -tAc 'SELECT id, timestamp, name FROM public.migrations WHERE false' >/dev/null \
      || die "Current schema migration metadata columns are missing"
  fi
  log "  Database validation: OK (users=$USERS_COUNT; no unsupported pending SSD/copy state)"
}

clear_restored_viewer_auth_families() {
  local cleared
  cleared=$(validation_psql -qAt --single-transaction \
    -c 'UPDATE public.refresh_tokens SET "authFamilyId" = NULL WHERE "authFamilyId" IS NOT NULL' \
    -c 'SELECT NOT EXISTS (SELECT 1 FROM public.refresh_tokens WHERE "authFamilyId" IS NOT NULL)') \
    || die "Could not clear restored viewer authorization families"
  [ "$cleared" = t ] || die "Viewer authorization families must be cleared after database replay"
}

# The external bytes do not participate in this database rollback.
# Leave journal evidence intact; require an operator to reconcile and regrant
# delivery explicitly instead of trusting an old permission. Links retain
# their address but must pass the independent registry and new ACL.
disable_restored_external_delivery() {
  local disabled
  disabled=$(validation_psql -qAt --single-transaction \
    -c "UPDATE public.external_library_links
        SET deposit_resume_at=GREATEST(deposit_resume_at,clock_timestamp()+interval '24 hours')
        WHERE can_deposit AND revoked_at IS NULL AND expires_at>clock_timestamp()" \
    -c "UPDATE public.external_libraries SET management_enabled=false WHERE management_enabled" \
    -c "UPDATE public.external_library_acl
        SET upload_users=CASE WHEN upload_users IS NULL THEN NULL ELSE '{}'::integer[] END,
            publish_users=CASE WHEN publish_users IS NULL THEN NULL ELSE '{}'::integer[] END,
            manage_users=CASE WHEN manage_users IS NULL THEN NULL ELSE '{}'::integer[] END
        WHERE cardinality(upload_users)>0 OR cardinality(publish_users)>0 OR cardinality(manage_users)>0" \
    -c "SELECT NOT EXISTS (SELECT 1 FROM public.external_libraries WHERE management_enabled)
        AND NOT EXISTS (SELECT 1 FROM public.external_library_acl
          WHERE cardinality(upload_users)>0 OR cardinality(publish_users)>0 OR cardinality(manage_users)>0)
        AND NOT EXISTS (SELECT 1 FROM public.external_library_links
          WHERE can_deposit AND revoked_at IS NULL AND expires_at>clock_timestamp()
            AND deposit_resume_at<clock_timestamp()+interval '23 hours 59 minutes')") \
    || die "Could not disable restored external library delivery"
  [ "$disabled" = t ] || die "External library delivery must be disabled after database replay"
}

remove_restore_migration_container() {
  [ -n "${RESTORE_MIGRATION_CONTAINER:-}" ] || return 0
  local token
  if token=$(docker inspect -f '{{ index .Config.Labels "homecloud.restore.migration" }}' "$RESTORE_MIGRATION_CONTAINER" 2>/dev/null); then
    [ "$token" = "$RESTORE_TOKEN" ] || return 1
    docker rm -f "$RESTORE_MIGRATION_CONTAINER" >/dev/null || return 1
  fi
}

remove_validation_container() {
  [ -n "${VALIDATION_CONTAINER:-}" ] || return 0
  local token helper
  helper="$VALIDATION_CONTAINER-migrations"
  if token=$(docker inspect -f '{{ index .Config.Labels "homecloud.restore.validation" }}' "$helper" 2>/dev/null); then
    [ "$token" = "$VALIDATION_TOKEN" ] || return 1
    docker rm -fv "$helper" >/dev/null || return 1
  fi
  token=$(docker inspect -f '{{ index .Config.Labels "homecloud.restore.validation" }}' "$VALIDATION_CONTAINER" 2>/dev/null) || return 1
  [ "$token" = "$VALIDATION_TOKEN" ] || return 1
  docker rm -fv "$VALIDATION_CONTAINER" >/dev/null || return 1
  VALIDATION_CONTAINER=""
}

restore_cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  remove_restore_migration_container || {
    err "CRITICAL: could not remove owned migration writer; operator must fence it"
    [ "$rc" -ne 0 ] || rc=1
  }
  # Any failed destructive attempt (including partial start/health failure)
  # leaves application writers stopped. A DB/storage rollback is NOT promised.
  if [ "$rc" -ne 0 ] && [ "${RESTORE_DESTRUCTIVE:-0}" = 1 ]; then
    if [ "${RESTORE_ADMITTED:-0}" = 1 ]; then
      python3 -B "$SCRIPT_DIR/restore_maintenance.py" retain "$RESTORE_TOKEN" \
        || err "CRITICAL: verify restore maintenance inhibitor manually"
    fi
    if docker compose stop ingress frontend backend >/dev/null 2>&1; then
      err "Restore failed; application writers remain fenced. Review DB/storage before restarting."
    else
      err "CRITICAL: could not fence application services; operator must stop writers and review DB/storage"
    fi
  fi
  remove_validation_container || { err "Could not remove owned validation DB container"; [ "$rc" -ne 0 ] || rc=1; }
  if [ "${RESTORE_HOLDS_LOCK:-0}" = 1 ] && [ -d "$BACKUP_LOCK_DIR" ] && [ ! -L "$BACKUP_LOCK_DIR" ]; then
    local lock_token
    lock_token="$(cat "$BACKUP_LOCK_DIR/LOCK_TOKEN" 2>/dev/null || true)"
    if [ "$lock_token" = "$RESTORE_TOKEN" ]; then
      safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || err "Could not release restore lock: $BACKUP_LOCK_DIR"
    fi
  fi
  exit "$rc"
}
trap restore_cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

validate_dump_in_isolated_database() {
  local image image_id backend_image_id validation_url ready i
  image=$(docker compose config --format json | python3 -c 'import json,sys; print(json.load(sys.stdin)["services"]["db"]["image"])') || die "Could not resolve configured DB image for validation"
  [ -n "$image" ] || die "Configured DB image is empty"
  image_id=$(docker image inspect -f '{{.Id}}' "$image") || die "Configured DB image is unavailable locally; refusing restore"
  [ -n "$image_id" ] || die "Configured DB image identity is empty"
  # Docker image VOLUME declarations would otherwise create anonymous disks.
  # Every declared path must be overridden by one of our explicit tmpfs mounts.
  docker image inspect -f '{{json .Config.Volumes}}' "$image_id" | python3 -c '
import json,sys
paths = json.load(sys.stdin) or {}
allowed = {"/var/lib/postgresql/data", "/var/run/postgresql", "/tmp"}
if not isinstance(paths, dict) or not set(paths).issubset(allowed):
    raise SystemExit("Unsupported DB image volumes: refuse implicit anonymous volume creation")
' || die "Configured DB image declares storage outside isolated tmpfs paths"
  VALIDATION_TOKEN=$(random_hex 16) || die "Cannot generate validation DB identity"
  VALIDATION_CONTAINER="homecloud-restore-validation-$VALIDATION_TOKEN"
  docker create --name "$VALIDATION_CONTAINER" --label "homecloud.restore.validation=$VALIDATION_TOKEN" \
    --network none --read-only --security-opt no-new-privileges \
    --memory 512m --cpus 1 --pids-limit 128 \
    --tmpfs /var/lib/postgresql/data:rw,noexec,nosuid,size=1073741824 \
    --tmpfs /var/run/postgresql:rw,noexec,nosuid,size=16777216 \
    --tmpfs /tmp:rw,noexec,nosuid,size=16777216 \
    -e PGDATA=/var/lib/postgresql/data -e "POSTGRES_USER=$DB_USER" \
    -e "POSTGRES_DB=$DB_NAME" -e "POSTGRES_PASSWORD=$VALIDATION_TOKEN" \
    "$image_id" postgres -c "listen_addresses=127.0.0.1" >/dev/null || die "Could not create isolated validation DB"
  docker start "$VALIDATION_CONTAINER" >/dev/null || die "Could not start isolated validation DB"
  ready=0
  for i in $(seq 1 30); do
    # The image's temporary init server has no TCP listener. Waiting for loopback
    # avoids racing that server's shutdown before the final postgres exec.
    if docker exec "$VALIDATION_CONTAINER" pg_isready -h 127.0.0.1 -U "$DB_USER" -d "$DB_NAME" >/dev/null 2>&1; then ready=1; break; fi
    sleep 1
  done
  [ "$ready" = 1 ] || die "Isolated validation DB did not become ready"
  gunzip -c "$PG_DUMP_FILE" | validation_psql >/dev/null || die "PostgreSQL dump rejected by isolated validation DB (no production changes)"
  validate_restored_database
  # Before any target mutation, prove all retained and corresponding current
  # generations against bytes in the original archive (not sparse fixtures).
  python3 -B "$SCRIPT_DIR/restore_storage.py" version-manifest-sql \
    | validation_psql -qAt -v archive_root="${STORAGE_PATH:-/storage}" \
    | python3 -B "$SCRIPT_DIR/restore_storage.py" verify-version-archive "$STORAGE_ARCHIVE" \
    || die "Retained generation storage archive mismatch; no target changes performed"
  backend_image_id=$(docker image inspect -f '{{.Id}}' "$BACKEND_IMAGE") \
    || die "Backend image unavailable locally for migration validation"
  [ -n "$backend_image_id" ] || die "Backend image identity is empty"
  docker image inspect -f '{{json .Config.Volumes}}' "$backend_image_id" | python3 -c '
import json,sys
volumes = json.load(sys.stdin)
if volumes not in (None, {}):
    raise SystemExit("Migration image VOLUME declarations are unsupported")
' || die "Backend migration image could create implicit volumes; refusing restore"
  validation_url=$(python3 - "$DB_USER" "$VALIDATION_TOKEN" "$DB_NAME" <<'PYURL'
import sys
from urllib.parse import quote
print("postgres://%s:%s@127.0.0.1:5432/%s" % tuple(quote(s, safe="") for s in sys.argv[1:]))
PYURL
) || die "Could not construct isolated migration DB configuration"
  # Migrations 515/516 inspect paths and sizes without reading object bytes.
  # Sparse files in private tmpfs reproduce that metadata, without copying the
  # payload or allocating memory proportional to its total size. This proves
  # migration path/size compatibility, not per-object payload integrity.
  if ! python3 -B "$SCRIPT_DIR/restore_storage.py" sparse-metadata "$STORAGE_ARCHIVE" | docker run --rm --pull=never --name "$VALIDATION_CONTAINER-migrations" \
    --label "homecloud.restore.validation=$VALIDATION_TOKEN" \
    --network "container:$VALIDATION_CONTAINER" --read-only --security-opt no-new-privileges \
    --memory 512m --cpus 1 --pids-limit 128 --user root -i --entrypoint node \
    --tmpfs /tmp:rw,noexec,nosuid,size=16777216 \
    --tmpfs "${STORAGE_PATH:-/storage}:rw,noexec,nosuid,size=1073741824" \
    -e "DATABASE_URL=$validation_url" -e "STORAGE_PATH=${STORAGE_PATH:-/storage}" \
    -e npm_config_cache=/tmp/npm-cache \
    "$backend_image_id" -e '
const fs=require("fs"), path=require("path"), readline=require("readline"), cp=require("child_process");
const root=process.env.STORAGE_PATH;
// Docker tmpfs defaults to mode 1777; the registry requires service-owned roots.
fs.chmodSync(root,0o700);
fs.mkdirSync(path.join(root,".tmp"),{recursive:true,mode:0o700});
const lines=readline.createInterface({input:process.stdin});
lines.on("line",line=>{
  const entry=JSON.parse(line);
  if(typeof entry.name!=="string" || !Number.isSafeInteger(entry.size) || entry.size<0)
    throw Error("Invalid sparse archive metadata");
  const name=entry.name.replace(/^\.\//,"");
  if(path.isAbsolute(name) || name.split("/").some(p=>p==="..") || name.includes("\\"))
    throw Error("Unsafe sparse archive path");
  const file=path.resolve(root,name);
  if(!file.startsWith(root+path.sep)) throw Error("Sparse archive escapes storage root");
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const fd=fs.openSync(file,"wx");
  try { fs.ftruncateSync(fd,entry.size); } finally { fs.closeSync(fd); }
});
lines.on("close",()=>{
  // Provision only this container-private tmpfs, then drop privilege and
  // use the same native supervisor/FD contract as production migrations.
  const own=entry=>{
    const info=fs.lstatSync(entry);
    if(!info.isFile() && !info.isDirectory()) throw Error("Unsafe sparse fixture entry");
    fs.chownSync(entry,1001,65533);
    if(info.isDirectory()) for(const child of fs.readdirSync(entry)) own(path.join(entry,child));
  };
  own(root);
  process.setgroups([]);
  process.setgid(65533);
  process.setuid(1001);
  const result=cp.spawnSync(process.execPath,["docker/copy-root-fence-supervisor.cjs","--operator-cli","node","./node_modules/typeorm/cli.js","migration:run","-d","dist/data-source.js","--transaction","all"],{stdio:"inherit"});
  process.exit(result.status===null ? 1 : result.status);
});' >/dev/null; then
    die "Isolated backend migration replay failed; no target changes performed"
  fi
  validate_restored_database current
  clear_restored_viewer_auth_families
  disable_restored_external_delivery
  remove_validation_container || die "Could not remove isolated validation DB; refusing destructive restore"
  log "  Isolated PostgreSQL dump replay and compatibility checks: OK"
}

# ---------------------------------------------------------------------------
# Security: scan a storage tar.gz archive BEFORE any destructive operation.
# Rejects: absolute paths, path traversal (".." components), symlink/hardlink
# escape, device files, FIFOs, and sockets.
# ---------------------------------------------------------------------------
scan_storage_archive_security() {
  local archive="$1"
  # Use the same parser for read-only validation and fenced extraction.
  python3 -B "$SCRIPT_DIR/restore_storage.py" scan-archive "$archive" \
    || die "Storage archive failed security scan"
}

# ---------------------------------------------------------------------------
# Parse .meta with a real JSON parser — fail-closed on malformed JSON.
# Outputs: "key=value" lines for required fields.
# ---------------------------------------------------------------------------
parse_meta() {
  local meta_file="$1"
  set +e
  python3 - "$meta_file" <<'PY'
import sys, json

try:
    with open(sys.argv[1]) as f:
        m = json.load(f)
except json.JSONDecodeError as e:
    print("ERROR: malformed .meta JSON: %s" % e, file=sys.stderr)
    sys.exit(1)
except Exception as e:
    print("ERROR: cannot read .meta: %s" % e, file=sys.stderr)
    sys.exit(1)

required = [
    "format_version", "timestamp", "db_dump", "storage_archive",
    "db_dump_sha256", "storage_archive_sha256", "db_dump_size",
    "storage_archive_size", "storage_file_count",
]
for k in required:
    v = m.get(k)
    if v is None:
        print("ERROR: .meta missing required field: %s" % k, file=sys.stderr)
        sys.exit(1)
    if isinstance(v, str) and v == "":
        print("ERROR: .meta field empty: %s" % k, file=sys.stderr)
        sys.exit(1)

for k in required:
    print("%s=%s" % (k, m[k]))
PY
  rc=$?
  set -e
  [ $rc -eq 0 ] || die "Failed to parse .meta file (invalid JSON or missing required fields)"
  return 0
}

# ---------------------------------------------------------------------------
# Resolve only the actual verified mount of an existing backend container.
resolve_storage_volume() {
  recovery_storage_resolve || die "Could not resolve verified backend storage mount"
  log "  Storage mount: $RECOVERY_STORAGE_TYPE $RECOVERY_STORAGE_TARGET (backend $RECOVERY_STORAGE_CONTAINER)"
}

# Resolve and validate the backup root before reading any metadata.
if [ -z "$BACKUP_DIR" ] || [ -L "$BACKUP_DIR" ] || [ ! -d "$BACKUP_DIR" ]; then
  die "BACKUP_DIR is not a safe existing directory: $BACKUP_DIR"
fi
BACKUP_DIR="$(cd -P "$BACKUP_DIR" 2>/dev/null && pwd)" || die "Could not resolve BACKUP_DIR: $BACKUP_DIR"

# ===========================================================================
# Phase A: production read-only — the dump is replayed only inside an owned
# disposable tmpfs DB, without production mounts or networking.
# ===========================================================================

echo "=== HomeCloud Restore (Safe / Fail-Closed) ==="
echo "Supported backup format version(s): $SUPPORTED_FORMAT_VERSIONS"
echo "Backup directory: $BACKUP_DIR"
echo ""

# A0 — Validate backup directory ownership and permissions
assert_safe_mode "$BACKUP_DIR"
log "  Backup directory permissions: OK"

# A1 — Find latest backup metadata
LATEST_META="$(find "$BACKUP_DIR" -name 'homecloud_*.meta' -type f -not -path "*/.staging/*" 2>/dev/null | sort | tail -n 1)"
[ -n "$LATEST_META" ] || die "No backup metadata found in $BACKUP_DIR"
log "Latest backup metadata: $LATEST_META"

# A1.5 — Verify .meta.sha256 sidecar (exact-byte hash of .meta)
META_SHA256_FILE="${LATEST_META}.sha256"
if [ -L "$META_SHA256_FILE" ] || [ ! -f "$META_SHA256_FILE" ]; then
  die "Missing or unsafe .meta.sha256 sidecar: $META_SHA256_FILE"
fi
SIDECAR_LINES=$(wc -l < "$META_SHA256_FILE" 2>/dev/null | tr -d '[:space:]' || echo 0)
if [ "$SIDECAR_LINES" -ne 1 ]; then
  die ".meta.sha256 sidecar must contain exactly one line: $META_SHA256_FILE"
fi
read -r EXPECTED_META_SHA256 SIDECAR_META_NAME SIDECAR_EXTRA < "$META_SHA256_FILE" || \
  die ".meta.sha256 sidecar is empty or unreadable: $META_SHA256_FILE"
SIDECAR_BYTES=$(wc -c < "$META_SHA256_FILE" 2>/dev/null | tr -d '[:space:]' || echo 0)
# Reconstruct the canonical line from the parsed fields and verify byte-for-byte.
# This rejects trailing whitespace, extra spaces, or extra columns while
# still tolerating the standard "hash  filename\n" format produced upstream.
SIDECAR_EXPECTED_BYTES=$(printf '%s\n' "$EXPECTED_META_SHA256  $SIDECAR_META_NAME" | wc -c | tr -d '[:space:]')
if [ "$SIDECAR_BYTES" -ne "$SIDECAR_EXPECTED_BYTES" ]; then
  die ".meta.sha256 sidecar contains extra bytes or unexpected whitespace: $META_SHA256_FILE"
fi
if [ "$SIDECAR_BYTES" -lt 65 ]; then
  die ".meta.sha256 sidecar is too short (expected 64-char hash + 2 spaces + filename): $META_SHA256_FILE"
fi
if [ -n "${SIDECAR_EXTRA:-}" ]; then
  die ".meta.sha256 sidecar is malformed (extra fields): $META_SHA256_FILE"
fi
if [ "${#EXPECTED_META_SHA256}" -ne 64 ]; then
  die ".meta.sha256 hash is not 64 hex characters: $META_SHA256_FILE"
fi
case "$EXPECTED_META_SHA256" in
  *[!0-9a-fA-F]*) die ".meta.sha256 hash contains non-hex characters: $META_SHA256_FILE" ;;
esac
if [ "$SIDECAR_META_NAME" != "$(basename "$LATEST_META")" ]; then
  die ".meta.sha256 sidecar references the wrong metadata file"
fi
ACTUAL_META_SHA256="$(sha256_hex "$LATEST_META")"
[ "$ACTUAL_META_SHA256" = "$EXPECTED_META_SHA256" ] \
  || die ".meta checksum mismatch (sidecar=$EXPECTED_META_SHA256, actual=$ACTUAL_META_SHA256)"
log "  .meta.sha256 verification: OK"

# A2 — Parse .meta with JSON parser (fail-closed on malformed JSON, missing/empty fields)
META_OUTPUT="$(parse_meta "$LATEST_META")"
while IFS='=' read -r key value; do
  case "$key" in
    format_version)        META_FORMAT_VERSION="$value" ;;
    timestamp)             TIMESTAMP="$value" ;;
    db_dump)               PG_DUMP_FILENAME="$value" ;;
    storage_archive)       STORAGE_ARCHIVE_FILENAME="$value" ;;
    db_dump_sha256)        PG_DUMP_SHA256="$value" ;;
    storage_archive_sha256) STORAGE_SHA256="$value" ;;
    db_dump_size)          META_DB_DUMP_SIZE="$value" ;;
    storage_archive_size)  META_STORAGE_SIZE="$value" ;;
    storage_file_count)    META_STORAGE_FILE_COUNT="$value" ;;
  esac
done <<< "$META_OUTPUT"

# Validate archive filenames contain no path separators (path safety)
case "$PG_DUMP_FILENAME" in
  */*|*\\*) die "db_dump filename contains path separator: $PG_DUMP_FILENAME" ;;
esac
case "$STORAGE_ARCHIVE_FILENAME" in
  */*|*\\*) die "storage_archive filename contains path separator: $STORAGE_ARCHIVE_FILENAME" ;;
esac

# Validate numeric metadata fields are non-negative integers
for NUM_FIELD_VAR in META_DB_DUMP_SIZE META_STORAGE_SIZE META_STORAGE_FILE_COUNT; do
  VAL="${!NUM_FIELD_VAR}"
  case "$VAL" in
    ''|*[!0-9]*) die ".meta field ${NUM_FIELD_VAR#META_} is not a non-negative integer: $VAL" ;;
  esac
done

# Validate consumed string fields before constructing paths or invoking tools.
case "$TIMESTAMP" in
  ''|*[!0-9_]*) die ".meta timestamp is malformed: $TIMESTAMP" ;;
esac
if ! printf '%s' "$TIMESTAMP" | grep -Eq '^[0-9]{8}_[0-9]{6}$'; then
  die ".meta timestamp is malformed: $TIMESTAMP"
fi
for CHECKSUM_VAR in PG_DUMP_SHA256 STORAGE_SHA256; do
  CHECKSUM_VALUE="${!CHECKSUM_VAR}"
  if [ "${#CHECKSUM_VALUE}" -ne 64 ]; then
    die ".meta field ${CHECKSUM_VAR#META_} is not a 64-character SHA256"
  fi
  case "$CHECKSUM_VALUE" in
    *[!0-9a-fA-F]*) die ".meta field ${CHECKSUM_VAR#META_} contains non-hex characters" ;;
  esac
done
case "$PG_DUMP_FILENAME" in
  .|..) die "db_dump filename is unsafe: $PG_DUMP_FILENAME" ;;
esac
case "$STORAGE_ARCHIVE_FILENAME" in
  .|..) die "storage_archive filename is unsafe: $STORAGE_ARCHIVE_FILENAME" ;;
esac

log "Backup timestamp : $TIMESTAMP"

# A3 — format_version: only explicitly supported versions are accepted
log "Backup format_version: $META_FORMAT_VERSION"
FORMAT_OK=0
for v in $SUPPORTED_FORMAT_VERSIONS; do
  if [ "$META_FORMAT_VERSION" = "$v" ]; then
    FORMAT_OK=1
    break
  fi
done
[ "$FORMAT_OK" -eq 1 ] \
  || die "Unsupported backup format_version '$META_FORMAT_VERSION' (supported: $SUPPORTED_FORMAT_VERSIONS)"
log "  format_version check: OK (version $META_FORMAT_VERSION)"

# A4 — Artifact existence
PG_DUMP_FILE="$BACKUP_DIR/$PG_DUMP_FILENAME"
STORAGE_ARCHIVE="$BACKUP_DIR/$STORAGE_ARCHIVE_FILENAME"
echo ""
echo "[0/6] Validating backup artifacts and environment (read-only)..."
[ -f "$PG_DUMP_FILE" ]     || die "PostgreSQL dump not found: $PG_DUMP_FILE"
[ -f "$STORAGE_ARCHIVE" ]  || die "Storage archive not found: $STORAGE_ARCHIVE"
log "  Artifact existence: OK"

# A4.5 — Validate artifact ownership and permissions (not group/other writable)
for ARTIFACT in "$LATEST_META" "$META_SHA256_FILE" "$PG_DUMP_FILE" "$STORAGE_ARCHIVE"; do
  if [ -L "$ARTIFACT" ] || [ ! -f "$ARTIFACT" ]; then
    die "Backup artifact is missing or unsafe: $ARTIFACT"
  fi
  assert_safe_mode "$ARTIFACT"
done
log "  Artifact permissions: OK"

# A5 — SHA256 verification (DB) — fail-closed: empty checksum = failure
# parse_meta already rejected empty checksum fields, but double-check:
[ -n "$PG_DUMP_SHA256" ] || die "db_dump_sha256 is empty or missing in .meta"
ACTUAL_DB_SHA256="$(sha256_hex "$PG_DUMP_FILE")"
[ "$ACTUAL_DB_SHA256" = "$PG_DUMP_SHA256" ] \
  || die "PostgreSQL dump checksum mismatch (expected $PG_DUMP_SHA256, got $ACTUAL_DB_SHA256)"
log "  PostgreSQL dump checksum: OK"

# A6 — SHA256 verification (storage) — fail-closed
[ -n "$STORAGE_SHA256" ] || die "storage_archive_sha256 is empty or missing in .meta"
ACTUAL_STOR_SHA256="$(sha256_hex "$STORAGE_ARCHIVE")"
[ "$ACTUAL_STOR_SHA256" = "$STORAGE_SHA256" ] \
  || die "Storage archive checksum mismatch (expected $STORAGE_SHA256, got $ACTUAL_STOR_SHA256)"
log "  Storage archive checksum: OK"

# A7 — Size verification against metadata
DB_SIZE="$(file_size "$PG_DUMP_FILE")"
STOR_SIZE="$(file_size "$STORAGE_ARCHIVE")"
[ "$DB_SIZE" -gt 0 ] || die "PostgreSQL dump file is empty (size=0)"
[ "$STOR_SIZE" -gt 0 ] || die "Storage archive file is empty (size=0)"
if [ "${META_DB_DUMP_SIZE:-0}" -gt 0 ] && [ "$DB_SIZE" != "${META_DB_DUMP_SIZE}" ]; then
  die "PostgreSQL dump size mismatch (meta=$META_DB_DUMP_SIZE, actual=$DB_SIZE)"
fi
if [ "${META_STORAGE_SIZE:-0}" -gt 0 ] && [ "$STOR_SIZE" != "${META_STORAGE_SIZE}" ]; then
  die "Storage archive size mismatch (meta=$META_STORAGE_SIZE, actual=$STOR_SIZE)"
fi
log "  Size verification: OK (db=$DB_SIZE bytes, storage=$STOR_SIZE bytes)"

# A8 — gzip integrity (DB dump)
gzip -t "$PG_DUMP_FILE" || die "PostgreSQL dump gzip integrity check failed"
log "  PostgreSQL dump gzip: OK"

# A9 — SQL structure check (consume all input; avoid pipefail/SIGPIPE on large dumps)
gunzip -c "$PG_DUMP_FILE" | grep -E 'CREATE TABLE|CREATE TABLE IF NOT EXISTS|CREATE EXTENSION' >/dev/null \
  || die "PostgreSQL dump does not contain expected SQL structure (CREATE TABLE)"
log "  PostgreSQL dump structure: OK"

# A10 — tar integrity (storage)
tar -tzf "$STORAGE_ARCHIVE" >/dev/null 2>&1 || die "Storage archive tar integrity check failed"
log "  Storage archive tar integrity: OK"

# A11 — Security scan (extended: path traversal, symlinks, device files, FIFOs)
#       Must run BEFORE file-count check so malicious archives are caught
#       by the security error, not a count mismatch.
scan_storage_archive_security "$STORAGE_ARCHIVE"

# A12 — Storage archive content validation (empty vs corrupted vs valid)
ARCHIVE_FILE_COUNT=$(python3 -c '
import tarfile, sys
try:
    with tarfile.open(sys.argv[1], "r:gz") as tf:
        print(sum(1 for m in tf.getmembers() if m.isfile()))
except Exception:
    print("ERROR", file=sys.stderr)
    sys.exit(1)
' "$STORAGE_ARCHIVE" 2>/dev/null || echo "ERROR")
if [ "$ARCHIVE_FILE_COUNT" = "ERROR" ]; then
  die "Cannot read storage archive for file count verification"
fi
if [ "$ARCHIVE_FILE_COUNT" != "${META_STORAGE_FILE_COUNT:-0}" ]; then
  die "Storage archive file count mismatch (meta=${META_STORAGE_FILE_COUNT:-0}, actual=$ARCHIVE_FILE_COUNT)"
fi
if [ "$ARCHIVE_FILE_COUNT" -eq 0 ]; then
  log "  Storage archive contains 0 files (valid empty storage backup)"
else
  log "  Storage archive file count: OK ($ARCHIVE_FILE_COUNT files)"
fi

# A13 — Disk space pre-check (need at least 2x storage archive size, in KiB)
REQUIRED_SPACE_KB=$(( (STOR_SIZE + 511) / 512 ))
FREE_SPACE_KB=$(df -Pk "$BACKUP_DIR" 2>/dev/null | awk 'NR==2 {print $4}')
if [ -n "$FREE_SPACE_KB" ] && [ "$FREE_SPACE_KB" -gt 0 ] 2>/dev/null; then
  if [ "$REQUIRED_SPACE_KB" -gt "$FREE_SPACE_KB" ]; then
    die "Insufficient disk space: need at least ${REQUIRED_SPACE_KB} KiB, available ${FREE_SPACE_KB} KiB"
  fi
  log "  Disk space check: OK (${FREE_SPACE_KB} KiB available, ${REQUIRED_SPACE_KB} KiB required)"
else
  die "Could not determine free space for BACKUP_DIR; refusing to continue"
fi

# A14 — Resolve + validate Docker storage volume
resolve_storage_volume || die "Could not resolve Docker storage volume"

assert_restore_share_policy() {
  python3 -B "$SCRIPT_DIR/recovery_storage.py" verify-restore-share-policy \
    "$LATEST_META" "$EXPECTED_META_SHA256" || die "Restore share policy compatibility refused"
}

assert_restore_share_policy
log "  Backup share policy compatibility: OK"

# A15 — Verify backend image exists
BACKEND_IMAGE=$(recovery_storage_image "$BACKEND_IMAGE") \
  || die "Backend image must be local and match the actual backend container"
log "  Backend image '$BACKEND_IMAGE': OK"

recovery_storage_assert_clean || die "Retained restore artifacts require operator review before restore"

# A16 — Verify DB credentials are available
[ "${SKIP_RECONCILE:-0}" != 1 ] || die "SKIP_RECONCILE is unsupported for verified restore"
[ -n "$DB_PASSWORD" ] || die "DB_PASSWORD is required in recovery configuration before restore validation"

# A17 — Real SQL replay + schema/pending SSD checks, isolated from production.
validate_dump_in_isolated_database

log "  All pre-validation checks passed."

# --validate-only: exit after Phase A without any destructive operations
if [ "$VALIDATE_ONLY" -eq 1 ]; then
  log "Validation complete (--validate-only; no destructive operations performed)."
  exit 0
fi

# ===========================================================================
# Phase B: confirmation
# ===========================================================================
echo ""
echo "Backup to restore:"
echo "  PostgreSQL dump : $PG_DUMP_FILE"
echo "  Storage archive : $STORAGE_ARCHIVE"
echo "  Storage mount   : $RECOVERY_STORAGE_TYPE $RECOVERY_STORAGE_TARGET"
echo ""
if [ "$FORCE_YES" -eq 0 ]; then
  log "This will OVERWRITE current DB and storage data."
  read -rp "Continue with destructive restore? (yes/no): " CONFIRM
  if [ "$CONFIRM" != "yes" ]; then
    log "Restore cancelled."
    exit 0
  fi
else
  log "Running in --yes mode; skipping confirmation prompt."
fi

# Acquire backup lock to prevent concurrent backup.sh during restore.
BACKUP_LOCK_DIR="$BACKUP_DIR/.backup.lock"
if ! RESTORE_TOKEN="$(random_hex 16)"; then
  die "Cannot generate cryptographically random restore lock token (python3/secrets unavailable)"
fi

# Atomic lock acquisition: mkdir is atomic on most filesystems.
# After mkdir succeeds, verify the path is a real directory (not a symlink
# that was created by a racer between our check and our mkdir).
if mkdir "$BACKUP_LOCK_DIR" 2>/dev/null; then
  # Verify the path is NOT a symlink (race defense)
  if [ -L "$BACKUP_LOCK_DIR" ]; then
    safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || true
    die "Lock path is a symlink after mkdir, refusing to proceed: $BACKUP_LOCK_DIR"
  fi
  printf '%s\n' "$$" > "$BACKUP_LOCK_DIR/LOCK_PID" || {
    safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || true
    die "Could not write lock PID"
  }
  printf '%s\n' "$RESTORE_TOKEN" > "$BACKUP_LOCK_DIR/LOCK_TOKEN" || {
    safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || true
    die "Could not write lock token"
  }
  chmod 700 "$BACKUP_LOCK_DIR" 2>/dev/null || {
    safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || true
    die "Could not set lock permissions"
  }
  chmod 600 "$BACKUP_LOCK_DIR/LOCK_PID" "$BACKUP_LOCK_DIR/LOCK_TOKEN" 2>/dev/null || {
    safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || true
    die "Could not set lock file permissions"
  }
  [ "$(cat "$BACKUP_LOCK_DIR/LOCK_PID" 2>/dev/null)" = "$$" ] || {
    safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || true
    die "Lock PID mismatch after acquisition"
  }
  [ "$(cat "$BACKUP_LOCK_DIR/LOCK_TOKEN" 2>/dev/null)" = "$RESTORE_TOKEN" ] || {
    safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || true
    die "Lock token mismatch after acquisition"
  }
  RESTORE_HOLDS_LOCK=1
else
  # mkdir failed — check if it's a symlink (race condition) or a stale lock
  if [ -L "$BACKUP_LOCK_DIR" ]; then
    die "Lock path is a symlink, refusing to proceed: $BACKUP_LOCK_DIR"
  fi
  if [ -d "$BACKUP_LOCK_DIR" ] && [ ! -L "$BACKUP_LOCK_DIR" ]; then
    EXISTING_TOKEN="$(cat "$BACKUP_LOCK_DIR/LOCK_TOKEN" 2>/dev/null || echo "")"
    EXISTING_PID="$(cat "$BACKUP_LOCK_DIR/LOCK_PID" 2>/dev/null || echo "")"
    if [ -n "$EXISTING_PID" ] && kill -0 "$EXISTING_PID" 2>/dev/null; then
      die "Cannot restore: a backup/restore is currently running (PID $EXISTING_PID)"
    fi
    if [ -z "$EXISTING_PID" ]; then
      # A missing PID can mean another process is still initializing the lock.
      # Fail closed instead of racing it.
      die "Cannot restore: lock is incomplete and has no owner PID"
    fi
    # PID is dead → stale lock. Clean up and acquire atomically.
    safe_remove_lock_dir "$BACKUP_LOCK_DIR" || die "Could not remove stale restore lock"
    if ! mkdir "$BACKUP_LOCK_DIR" 2>/dev/null; then
      die "Cannot acquire backup lock (possible race condition)"
    fi
    # Verify after re-acquisition
    if [ -L "$BACKUP_LOCK_DIR" ]; then
      safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || true
      die "Lock path is a symlink after re-acquisition, refusing to proceed"
    fi
    printf '%s\n' "$$" > "$BACKUP_LOCK_DIR/LOCK_PID" || {
      safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || true
      die "Could not write lock PID"
    }
    printf '%s\n' "$RESTORE_TOKEN" > "$BACKUP_LOCK_DIR/LOCK_TOKEN" || {
      safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || true
      die "Could not write lock token"
    }
    chmod 700 "$BACKUP_LOCK_DIR" 2>/dev/null || {
      safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || true
      die "Could not set lock permissions"
    }
    chmod 600 "$BACKUP_LOCK_DIR/LOCK_PID" "$BACKUP_LOCK_DIR/LOCK_TOKEN" 2>/dev/null || {
      safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || true
      die "Could not set lock file permissions"
    }
    [ "$(cat "$BACKUP_LOCK_DIR/LOCK_PID" 2>/dev/null)" = "$$" ] || {
      safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || true
      die "Lock PID mismatch after acquisition"
    }
    [ "$(cat "$BACKUP_LOCK_DIR/LOCK_TOKEN" 2>/dev/null)" = "$RESTORE_TOKEN" ] || {
      safe_remove_lock_dir "$BACKUP_LOCK_DIR" 2>/dev/null || true
      die "Lock token mismatch after acquisition"
    }
    RESTORE_HOLDS_LOCK=1
  else
    die "Cannot acquire backup lock (unsafe lock path or race condition)"
  fi
fi

# ===========================================================================
# Phase C: destructive restore
# ===========================================================================
echo ""
echo "[1/6] Stopping application services..."
# First check is read-only; repeat after writers stop to close admission races.
{ printf "SET homecloud.management_restore = 'on';\n"; cat "$SCRIPT_DIR/recovery-pending.sql"; } | validation_psql >/dev/null \
  || die "Target pending SSD/copy check failed; refusing destructive restore"
[ "$(sha256_hex "$LATEST_META")" = "$EXPECTED_META_SHA256" ] || die "Metadata changed after preflight"
[ "$(sha256_hex "$PG_DUMP_FILE")" = "$PG_DUMP_SHA256" ] || die "Dump changed after preflight"
[ "$(sha256_hex "$STORAGE_ARCHIVE")" = "$STORAGE_SHA256" ] || die "Storage archive changed after preflight"
# The Bash process owns both inherited kernel descriptors.
recovery_storage_check || die "Storage identity changed before restore"

RESTORE_MAINTENANCE="$SCRIPT_DIR/restore_maintenance.py"

RESTORE_OPERATION_LOCK=$(python3 -B "$RESTORE_MAINTENANCE" prepare) \
  || die "Restore maintenance preparation refused"

if [ "${HOMECLOUD_CONFIG_MODE:-}" = user-recovery-v1 ]; then
  exec 8<&"$HOMECLOUD_RECOVERY_OPERATION_FD" \
    || die "Cannot inherit restore operation lock"
else
  exec 8<"$RESTORE_OPERATION_LOCK" \
    || die "Cannot open restore operation lock"
fi

python3 -B "$RESTORE_MAINTENANCE" lock \
  || die "Restore operation lock unavailable"

# Cleanup must also fence a partially failed admission/shutdown.
RESTORE_ADMITTED=1
RESTORE_DESTRUCTIVE=1

python3 -B "$RESTORE_MAINTENANCE" begin "$RESTORE_TOKEN" \
  || die "Restore writer shutdown refused"

exec 9<"$RECOVERY_STORAGE_SOURCE" \
  || die "Cannot open restore storage root"

python3 -B "$RESTORE_MAINTENANCE" acquire-root "$RESTORE_TOKEN" \
  || die "Restore storage fence refused"
# --- DB restore with fail-closed semantics ---
echo "[2/6] Restoring PostgreSQL..."
# Existing PostgreSQL remains running; never recreate its container.
# wait for db to accept connections
DB_READY=0
for i in $(seq 1 15); do
  if docker compose exec -T db pg_isready -U "$DB_USER" -d "$DB_NAME" >/dev/null 2>&1; then
    DB_READY=1
    break
  fi
  sleep 1
done
[ "$DB_READY" -eq 1 ] || die "PostgreSQL did not become ready within 15s"

# Refuse to overwrite target-side pending SSD state: the archive cannot recover it.
{ printf "SET homecloud.management_restore = 'on';\n"; cat "$SCRIPT_DIR/recovery-pending.sql"; } | \
  docker compose exec -T db psql -X -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" >/dev/null \
  || die "Target pending SSD/copy state or unavailable recovery guard; restore refused"

recovery_storage_assert_clean || die "Retained restore artifacts detected after writer fencing"
[ "$(sha256_hex "$LATEST_META")" = "$EXPECTED_META_SHA256" ] || die "Metadata changed under restore fence"
[ "$(sha256_hex "$PG_DUMP_FILE")" = "$PG_DUMP_SHA256" ] || die "Dump changed under restore fence"
[ "$(sha256_hex "$STORAGE_ARCHIVE")" = "$STORAGE_SHA256" ] || die "Storage archive changed under restore fence"

python3 -B "$RESTORE_MAINTENANCE" check-root "$RESTORE_TOKEN" \
  || die "Restore storage fence lost before SQL mutation"

# Fully validate and durably checkpoint the new storage BEFORE SQL mutation.
python3 -B "$RESTORE_MAINTENANCE" stage \
  "$RESTORE_TOKEN" "$STORAGE_ARCHIVE" "$STORAGE_SHA256" \
  "${META_STORAGE_FILE_COUNT:-0}" \
  || die "Storage staging failed; database and original storage unchanged"

python3 -B "$RESTORE_MAINTENANCE" verify-staged "$RESTORE_TOKEN" \
  || die "Prepared storage changed before SQL mutation"

# Journal the uncertainty before the database sees any destructive command.
python3 -B "$RESTORE_MAINTENANCE" db-apply-begin "$RESTORE_TOKEN" \
  || die "PostgreSQL replay admission refused; maintenance retained"

# Reset and replay in one PostgreSQL transaction.
if ! gunzip -c "$PG_DUMP_FILE" | docker compose exec -T db psql \
    -X -v ON_ERROR_STOP=1 --single-transaction \
    -U "$DB_USER" -d "$DB_NAME" \
    -c "DROP SCHEMA public CASCADE; CREATE SCHEMA public;" -f -; then
  die "PostgreSQL restore failed; maintenance retained"
fi
log "  PostgreSQL restored (ON_ERROR_STOP: enabled)."

# --- Post-DB restore validation ---
echo "[3/6] Validating restored database..."
validate_restored_database

# --- Storage restore under the same host kernel fence ---
python3 -B "$RESTORE_MAINTENANCE" db-restored "$RESTORE_TOKEN" \
  || die "Database restore checkpoint refused"

echo "[4/6] Restoring verified storage..."

python3 -B "$RESTORE_MAINTENANCE" switch \
  "$RESTORE_TOKEN" "$STORAGE_ARCHIVE" "$STORAGE_SHA256" \
  "${META_STORAGE_FILE_COUNT:-0}" \
  || die "Storage restore failed; original storage retained"

# --- Exact maintenance migration; container acquires the same flock ---
echo "[5/6] Running migrations with backend stopped..."

RESTORE_MIGRATION_CONTAINER="homecloud-restore-migration-$RESTORE_TOKEN"

exec 9<&-

python3 -B "$RESTORE_MAINTENANCE" migrate "$RESTORE_TOKEN" \
  || die "Restore migration failed; maintenance retained"

exec 9<"$RECOVERY_STORAGE_SOURCE" \
  || die "Cannot reopen restore storage root"

python3 -B "$RESTORE_MAINTENANCE" acquire-after-migration "$RESTORE_TOKEN" \
  || die "Post-migration storage fence refused"

log "  Migrations: OK"
validate_restored_database current
# Keep restored refresh credentials usable, while invalidating viewer access
# for previously issued access JWTs before lifting the writer fence.
clear_restored_viewer_auth_families
disable_restored_external_delivery

echo "[6/6] Reconciling DB and storage..."

# Revalidate policy before completion lifts the application write inhibitor.
assert_restore_share_policy
python3 -B "$RESTORE_MAINTENANCE" complete "$RESTORE_TOKEN" \
  || die "Restore verification failed; maintenance retained"

exec 9<&-

# Only the existing service set may restart.
recovery_storage_check || die "Storage identity changed before restart"
python3 -B "$RESTORE_MAINTENANCE" restart "$RESTORE_TOKEN" \
  || die "Restore service restart failed"

restore_ack() {
  python3 -B "$RESTORE_MAINTENANCE" ack "$RESTORE_TOKEN"
}

# --- Health check (actual HTTP probe, output captured) ---
echo ""
echo "=== Post-Restore Health Check ==="
BACKEND_HEALTH=""
for i in $(seq 1 30); do
  set +e
  BACKEND_HEALTH=$(echo 'const http=require("http");const deadline=setTimeout(()=>process.exit(1),5000);const q=http.get("http://localhost:3000/api/v1/health/ready",(r)=>{let d="";r.on("data",c=>{d+=c;if(Buffer.byteLength(d)>8192)q.destroy(new Error("response too large"));});r.on("error",()=>process.exit(1));r.on("end",()=>{clearTimeout(deadline);process.stdout.write(d);process.exit(r.statusCode===200?0:1);});});q.setTimeout(5000,()=>q.destroy(new Error("timeout")));q.on("error",()=>process.exit(1));' | \
    docker compose exec -T backend node - 2>/dev/null)
  HEALTH_RC=$?
  set -e
  if [ "$HEALTH_RC" -eq 0 ] && [ -n "$BACKEND_HEALTH" ]; then
    break
  fi
  BACKEND_HEALTH=""
  sleep 2
done

if [ -z "$BACKEND_HEALTH" ]; then
  err "Backend health check failed after restore"
  err "Backend may still be starting. Check: docker compose logs backend"
  exit 1
fi

log "  Backend health response: $BACKEND_HEALTH"
if python3 -c 'import json,sys; body=json.load(sys.stdin); data=body.get("data") if isinstance(body,dict) and body.get("success") is True else None; checks=data.get("checks") if isinstance(data,dict) else None; sys.exit(0 if isinstance(checks,dict) and data.get("status")=="ready" and checks.get("database")=="ok" and checks.get("storage")=="ok" else 1)' <<< "$BACKEND_HEALTH"; then
  log "  Backend health: OK"
else
  err "Backend health check returned unexpected response: $BACKEND_HEALTH"
  exit 1
fi

echo ""
restore_ack || die "Restore completion acknowledgement refused"

log "=== Restore completed successfully ==="
log "Verify:"
log "  - Backend health : http://localhost:3000/api/v1/health"
log "  - Frontend       : http://localhost"
log "  - Restored mount : $RECOVERY_STORAGE_TYPE $RECOVERY_STORAGE_TARGET"
exit 0
