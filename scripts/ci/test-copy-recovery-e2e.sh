#!/usr/bin/env bash
set -euo pipefail

IMAGE="${1:?Provide production runner image}"
PLATFORM="${2:-linux/arm64}"
# Production PostgreSQL digest is architecture-specific.
# Backend remains native ARM64 on Apple Silicon.
PG_PLATFORM="linux/amd64"

PG_IMAGE="ghcr.io/sv3t0v1k/homecloud-sec02c-postgres@sha256:a1a9941e37135c7fd3d0862607713967b1fe83ed7b50d36817935054d2d19b59"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
python3 -B "$SCRIPT_DIR/sec03-provenance.py" --role postgres --reference "$PG_IMAGE"

TOKEN="hc-copy-e2e-$(date +%s)-$$"

NET="${TOKEN}-net"
STORAGE="${TOKEN}-storage"
STATE="${TOKEN}-state"
PGVOL="${TOKEN}-pg"

DB_CID=""
LOCK_CID=""
CREATED_NET=0
CREATED_STORAGE=0
CREATED_STATE=0
CREATED_PGVOL=0

cleanup() {
  rc=$?
  trap - EXIT

  if [ -n "$LOCK_CID" ]; then
    if ! docker rm -f "$LOCK_CID" >/dev/null; then
      echo "ERROR: fixture lock container cleanup failed: $LOCK_CID" >&2
      rc=1
    fi
  fi

  if [ -n "$DB_CID" ]; then
    if ! docker rm -f "$DB_CID" >/dev/null; then
      echo "ERROR: fixture DB container cleanup failed: $DB_CID" >&2
      rc=1
    fi
  fi

  if [ "$CREATED_NET" = 1 ]; then
    if ! docker network rm "$NET" >/dev/null; then
      echo "ERROR: fixture network cleanup failed: $NET" >&2
      rc=1
    fi
  fi

  for entry in \
    "$CREATED_STORAGE:$STORAGE" \
    "$CREATED_STATE:$STATE" \
    "$CREATED_PGVOL:$PGVOL"
  do
    flag="${entry%%:*}"
    volume="${entry#*:}"

    if [ "$flag" = 1 ]; then
      if ! docker volume rm "$volume" >/dev/null; then
        echo "WARNING: test volume retained: $volume"
        rc=1
      fi
    fi
  done

  echo "=== E2E CLEANUP RESULT: exit=$rc ==="
  exit "$rc"
}
trap cleanup EXIT

echo "=== TEST IMAGE IDENTITIES ==="

docker image inspect "$IMAGE" \
  --format 'Backend image: {{.Id}}'

if ! docker image inspect "$PG_IMAGE" \
  >/dev/null 2>&1; then
  docker pull --platform "$PG_PLATFORM" "$PG_IMAGE"
fi

docker image inspect "$PG_IMAGE" \
  --format 'PostgreSQL image: {{.Id}}'

echo "=== CREATE DISPOSABLE RESOURCES ==="

for v in "$STORAGE" "$STATE" "$PGVOL"; do
  if docker volume inspect "$v" >/dev/null 2>&1; then
    echo "STOP: fixture volume already exists: $v"
    exit 1
  fi
done

if docker network inspect "$NET" >/dev/null 2>&1; then
  echo "STOP: fixture network already exists"
  exit 1
fi

docker network create --internal "$NET" >/dev/null
CREATED_NET=1

docker volume create "$STORAGE" >/dev/null
CREATED_STORAGE=1

docker volume create "$STATE" >/dev/null
CREATED_STATE=1

docker volume create "$PGVOL" >/dev/null
CREATED_PGVOL=1

SM="type=volume,src=$STORAGE,dst=/storage"
MM="type=volume,src=$STATE,dst=/run/homecloud/maintenance"

# Credentials belong exclusively to this ephemeral database.
DB_URL="postgres://hc_fixture:hc_fixture_password@db:5432/hc_fixture"

echo "=== START ISOLATED POSTGRESQL ==="

DB_CID="$(
  docker run -d \
    --pull never \
    --platform "$PG_PLATFORM" \
    --network "$NET" \
    --network-alias db \
    --mount "type=volume,src=$PGVOL,dst=/var/lib/postgresql/data" \
    -e POSTGRES_USER=hc_fixture \
    -e POSTGRES_PASSWORD=hc_fixture_password \
    -e POSTGRES_DB=hc_fixture \
    "$PG_IMAGE"
)"

READY=0

for i in $(seq 1 60); do
  if docker exec "$DB_CID" \
    pg_isready \
    -h 127.0.0.1 \
    -U hc_fixture \
    -d hc_fixture \
    >/dev/null 2>&1; then
    READY=1
    break
  fi

  sleep 1
done

if [ "$READY" != 1 ]; then
  docker logs "$DB_CID"
  echo "STOP: PostgreSQL did not become ready"
  exit 1
fi

echo "PASS: disposable PostgreSQL ready"

echo "=== PROVISION TEST STORAGE ==="

docker run --rm \
  --pull never \
  --platform "$PLATFORM" \
  --network none \
  --user 0:0 \
  --mount "$SM" \
  --mount "$MM" \
  --entrypoint sh \
  "$IMAGE" -ec '
    mkdir -p /storage/.tmp

    chown 1001:1001 /storage /storage/.tmp
    chmod 700 /storage /storage/.tmp

    chown 0:0 /run/homecloud/maintenance
    chmod 711 /run/homecloud/maintenance
  '

docker run --rm \
  --pull never \
  --platform "$PLATFORM" \
  --network none \
  --user 1001:1001 \
  --mount "$SM" \
  --entrypoint node \
  "$IMAGE" -e '
    const registry = require(
      "/app/dist/storage/storage-mount-registry.js"
    );
    registry.bootstrapLegacyMarker("/storage");
    console.log("PASS: real storage identity enrolled");
  '

echo "=== APPLY ACTUAL APPLICATION MIGRATIONS ==="

docker run --rm \
  --pull never \
  --platform "$PLATFORM" \
  --network "$NET" \
  --user 1001:1001 \
  --mount "$SM" \
  -e NODE_ENV=production \
  -e STORAGE_PATH=/storage \
  -e DATABASE_URL="$DB_URL" \
  -e UPLOAD_SSD_ENABLED=false \
  -e UPLOAD_SSD_RECOVERY_MODE=manual \
  "$IMAGE" \
  node ./node_modules/typeorm/cli.js \
    migration:run \
    -d dist/data-source.js \
    --transaction all

echo "=== VERIFY COPY JOURNAL EXISTS ==="

sql() {
  docker exec "$DB_CID" \
    psql -X -A -t \
    -v ON_ERROR_STOP=1 \
    -U hc_fixture \
    -d hc_fixture \
    -c "$1"
}

test "$(sql \
  "SELECT count(*) FROM file_copy_admission WHERE id=true")" = 1

echo "PASS: actual copy admission migration applied"

echo "=== CREATE REAL DATABASE FIXTURES ==="

SEED=$(cat <<'JS'
"use strict";

const fs = require("node:fs");
const assert = require("node:assert/strict");

const applicationDatabase = require(
  "/app/dist/data-source.js"
).default;
// Fixture-only seed connection; real migration/recovery use fenced entrypoints.
const database = new (require("typeorm").DataSource)(applicationDatabase.options);

const { UserEntity } = require(
  "/app/dist/entities/user.entity.js"
);

const { FileEntity } = require(
  "/app/dist/entities/file.entity.js"
);

const { LEGACY_STORAGE_ID } = require(
  "/app/dist/storage/storage-mount-registry.js"
);

async function main() {
  await database.initialize();

  try {
    const users = database.getRepository(UserEntity);
    const files = database.getRepository(FileEntity);


    const operations = [
      [
        "11111111-2222-3333-4444-555555555551",
        "absent.bin",
      ],
      [
        "11111111-2222-3333-4444-555555555552",
        "present.bin",
      ],
      [
        "11111111-2222-3333-4444-555555555553",
        "metadata.bin",
      ],
      [
        "11111111-2222-3333-4444-555555555554",
        "locked.bin",
      ],
    ];

    const owners = [];

    for (const [index, [id, filename]]
      of operations.entries()) {

      const owner = await users.save({
        email: `fixture-${index + 1}@example.test`,
        password: "fixture-not-an-account",
        name: `Recovery fixture ${index + 1}`,
        storageQuota: 1000000,
        storageUsed: 1,
      });

      assert.equal(owner.id, index + 1);

      owners.push(owner);

      const directory = `/storage/${owner.id}`;
      const sourcePath = `${directory}/source.bin`;
      const sourceKey = `${owner.id}/source.bin`;
      const targetKey = `${owner.id}/${filename}`;

      fs.mkdirSync(directory, { mode: 0o700 });

      fs.writeFileSync(sourcePath, "X", {
        mode: 0o600,
      });

      const source = await files.save({
        name: "source.bin",
        storagePath: sourcePath,
        storageLocationId: LEGACY_STORAGE_ID,
        relativeObjectKey: sourceKey,
        size: 1,
        mimeType: "application/octet-stream",
        isFolder: false,
        isDeleted: false,
        userId: owner.id,
      });

      await database.query(
        `INSERT INTO file_copy_operations
          (
            id,
            "userId",
            "sourceFileId",
            "storageLocationId",
            "relativeObjectKey",
            bytes,
            state
          )
         VALUES
           ($1::uuid,$2,$3,$4::uuid,$5,$6,'reserved')`,
        [
          id,
          owner.id,
          source.id,
          LEGACY_STORAGE_ID,
          targetKey,
          1,
        ],
      );
    }

    // Scenario 2: destination inode still exists.
    fs.writeFileSync(
      "/storage/2/present.bin",
      "MUST-NOT-BE-DELETED",
      { mode: 0o600 },
    );

    // Scenario 3: metadata still exists even though
    // its physical destination is absent.
    await files.save({
      name: "metadata.bin",
      storagePath: "/storage/3/metadata.bin",
      storageLocationId: LEGACY_STORAGE_ID,
      relativeObjectKey: "3/metadata.bin",
      size: 1,
      mimeType: "application/octet-stream",
      isFolder: false,
      isDeleted: true,
      userId: owners[2].id,
    });

    console.log(
      "PASS: four users / four independent reservations"
    );

  } finally {
    await database.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
JS
)

docker run --rm \
  --pull never \
  --platform "$PLATFORM" \
  --network "$NET" \
  --user 1001:1001 \
  --mount "$SM" \
  -e DATABASE_URL="$DB_URL" \
  --entrypoint node \
  "$IMAGE" -e "$SEED"

test "$(sql \
  "SELECT count(*) FROM file_copy_operations WHERE state='reserved'")" = 4

echo "=== VERIFY FIXTURE ADMISSION INVARIANTS ==="

test "$(sql \
  "SELECT count(DISTINCT \"userId\") FROM file_copy_operations WHERE state='reserved'")" = 4

test "$(sql \
  "SELECT count(*) FROM users")" = 4

test "$(sql \
  "SELECT count(*) FROM files")" = 5

echo "PASS: one active reservation per independent user"

echo "=== ENABLE DURABLE MAINTENANCE ==="

docker run --rm \
  --pull never \
  --platform "$PLATFORM" \
  --network none \
  --user 0:0 \
  --mount "$MM" \
  --entrypoint sh \
  "$IMAGE" -ec '
    umask 077
    printf "homecloud-maintenance-v1\n" \
      > /run/homecloud/maintenance/maintenance.inhibit

    chmod 600 \
      /run/homecloud/maintenance/maintenance.inhibit

    sync
  '

recover() {
  docker run --rm \
    --init \
    --pull never \
    --platform "$PLATFORM" \
    --network "$NET" \
    --user 1001:1001 \
    --mount "$SM" \
    --mount "$MM,readonly" \
    -e NODE_ENV=production \
    -e STORAGE_PATH=/storage \
    -e DATABASE_URL="$DB_URL" \
    -e UPLOAD_SSD_ENABLED=false \
    -e UPLOAD_SSD_RECOVERY_MODE=manual \
    -e HOMECLOUD_MAINTENANCE_REQUIRED=1 \
    --entrypoint node \
    "$IMAGE" \
    dist/files/file-copy-recovery-cli.js "$1"
}

state() {
  sql "SELECT state FROM file_copy_operations WHERE id='$1'::uuid"
}

must_refuse() {
  local out
  local rc=0

  out="$(recover "$1" 2>&1)" || rc=$?

  printf '%s\n' "$out"

  if [ "$rc" != 1 ]; then
    echo "STOP: unexpected recovery exit code: $rc"
    exit 1
  fi

  printf '%s\n' "$out" | grep -Fq \
    "STOP: offline copy recovery failed"

  if printf '%s\n' "$out" | grep -Fxq \
    "COPY_RECOVERY_RELEASED"; then
    echo "BLOCKER: refused recovery reported success"
    exit 1
  fi
}

OP1="11111111-2222-3333-4444-555555555551"
OP2="11111111-2222-3333-4444-555555555552"
OP3="11111111-2222-3333-4444-555555555553"
OP4="11111111-2222-3333-4444-555555555554"

echo "=== CASE 1: PROVEN ABSENCE RELEASES RESERVATION ==="

OUT="$(recover "$OP1")"
printf '%s\n' "$OUT"

printf '%s\n' "$OUT" | grep -Fxq \
  COPY_RECOVERY_RELEASED

test "$(state "$OP1")" = released

echo "PASS: real PostgreSQL transaction released absent destination"

echo "=== CASE 2: EXISTING INODE MUST BLOCK RECOVERY ==="

must_refuse "$OP2"

test "$(state "$OP2")" = reserved

docker run --rm \
  --pull never \
  --platform "$PLATFORM" \
  --network none \
  --user 1001:1001 \
  --mount "$SM,readonly" \
  --entrypoint node \
  "$IMAGE" -e '
    const fs = require("node:fs");
    const assert = require("node:assert/strict");

    assert.equal(
      fs.readFileSync("/storage/2/present.bin", "utf8"),
      "MUST-NOT-BE-DELETED",
    );

    console.log("PASS: destination bytes preserved");
  '

echo "PASS: existing inode retains reservation"

echo "=== CASE 3: SOFT-DELETED METADATA MUST BLOCK ==="

must_refuse "$OP3"

test "$(state "$OP3")" = reserved

test "$(sql \
  "SELECT count(*) FROM files
    WHERE \"storagePath\"='/storage/3/metadata.bin'
      AND \"isDeleted\"=true")" = 1

echo "PASS: soft-deleted metadata remains authoritative"

echo "=== CASE 4: REPEATED RELEASE IS REFUSED ==="

must_refuse "$OP1"

test "$(state "$OP1")" = released

echo "PASS: repeated release fails closed"

echo "=== CASE 5: CONCURRENT ROOT LOCK MUST BLOCK ==="

LOCK_CID="$(
  docker run -d \
    --init \
    --pull never \
    --platform "$PLATFORM" \
    --network none \
    --user 1001:1001 \
    --mount "$SM" \
    --entrypoint node \
    "$IMAGE" -e '
      const fs = require("node:fs");

      const { SecureFilesystem } = require(
        "/app/dist/uploads/secure-filesystem.js"
      );

      const root = "/storage";
      const boundary = new SecureFilesystem(
        root, fs.lstatSync(root),
      );

      const fd = boundary.directory(root);
      boundary.lock(fd);

      console.log("ROOT_LOCK_HELD");

      setInterval(() => {}, 1000);
    '
)"

READY=0

for i in $(seq 1 100); do
  if docker logs "$LOCK_CID" 2>&1 | \
    grep -Fxq ROOT_LOCK_HELD; then
    READY=1
    break
  fi

  sleep 0.1
done

if [ "$READY" != 1 ]; then
  docker logs "$LOCK_CID"
  echo "STOP: competing lock was not established"
  exit 1
fi

must_refuse "$OP4"

test "$(state "$OP4")" = reserved

docker rm -f "$LOCK_CID" >/dev/null
LOCK_CID=""

# Positive control: after the competing lock is gone,
# the exact same operation must be recoverable.
OUT="$(recover "$OP4")"
printf '%s\n' "$OUT"

printf '%s\n' "$OUT" | grep -Fxq \
  COPY_RECOVERY_RELEASED

test "$(state "$OP4")" = released

echo "PASS: recovery requires exclusive storage root lock"

echo "=== FINAL DATABASE INVARIANTS ==="

test "$(sql \
  "SELECT count(*) FROM file_copy_operations WHERE state='released'")" = 2

test "$(sql \
  "SELECT count(*) FROM file_copy_operations WHERE state='reserved'")" = 2

test "$(sql \
  "SELECT count(*) FROM file_copy_operations")" = 4

test "$(sql \
  "SELECT count(*) FROM files")" = 5

test "$(sql \
  "SELECT count(*) FROM users")" = 4

docker run --rm \
  --pull never \
  --platform "$PLATFORM" \
  --network none \
  --user 0:0 \
  --mount "$MM,readonly" \
  --entrypoint sh \
  "$IMAGE" -ec '
    marker=/run/homecloud/maintenance/maintenance.inhibit

    test -f "$marker"
    test ! -L "$marker"

    test "$(stat -c "%u:%g:%a" "$marker")" = "0:0:600"
    test "$(cat "$marker")" = "homecloud-maintenance-v1"

    echo "PASS: maintenance inhibitor retained"
  '


echo "=== SHARED BACKUP / RESTORE GUARD ==="

GUARD_SQL="scripts/recovery-pending.sql"
test -f "$GUARD_SQL"

guard_psql() {
  docker exec -i "$DB_CID" \
    psql -X -A -t \
    -v ON_ERROR_STOP=1 \
    -U hc_fixture \
    -d hc_fixture
}

guard_refuses() {
  local setup="$1"
  local expected="$2"
  local out
  local rc=0

  out="$(
    {
      printf 'BEGIN;\n%s\n' "$setup"
      cat "$GUARD_SQL"
      printf '\nROLLBACK;\n'
    } | guard_psql 2>&1
  )" || rc=$?

  test "$rc" = 3

  if ! printf '%s\n' "$out" | grep -Fq "$expected"; then
    printf '%s\n' "$out"
    echo "STOP: expected refusal: $expected"
    exit 1
  fi

  echo "PASS: $expected"
}

guard_allows() {
  local setup="$1"

  {
    printf 'BEGIN;\n%s\n' "$setup"
    cat "$GUARD_SQL"
    printf '\nROLLBACK;\n'
  } | guard_psql >/dev/null
}

# Test-only SQL changes are enclosed in an isolated
# PostgreSQL transaction; no fixture state is persisted.

echo "=== GUARD CASE 1: RESERVED OPERATIONS ==="

guard_refuses \
  "SELECT 1;" \
  "Unsupported pending file copy operations"

echo "=== GUARD CASE 2: CLEANUP REQUIRED ==="

guard_refuses \
  "UPDATE file_copy_operations SET state='cleanup_required' WHERE state='reserved';" \
  "Unsupported pending file copy operations"

echo "=== GUARD CASE 3: CLEAN COPY JOURNAL ==="

guard_allows \
  "UPDATE file_copy_operations SET state='released' WHERE state='reserved';"

echo "PASS: resolved journal allowed"

echo "=== GUARD CASE 4: INCOMPLETE JOURNAL SCHEMA ==="

guard_refuses \
  "DROP TABLE file_copy_admission;" \
  "Incomplete file copy journal schema"

echo "=== GUARD CASE 5: MIGRATION WITHOUT TABLES ==="

guard_refuses \
  "DROP TABLE file_copy_operations, file_copy_admission;" \
  "File copy migration exists without journal tables"

echo "=== GUARD CASE 6: HISTORICAL SCHEMA ==="

guard_allows \
  "DROP TABLE file_copy_operations, file_copy_admission;
   DELETE FROM migrations WHERE timestamp=1792831300000;"

echo "PASS: pre-copy historical schema allowed"

echo "=== GUARD CASE 7: INVALID ADMISSION SINGLETON ==="

guard_refuses \
  "DELETE FROM file_copy_admission;" \
  "Invalid file copy admission singleton"

echo "=== GUARD CASE 8: INVALID MIGRATION IDENTITY ==="

guard_refuses \
  "UPDATE migrations SET name='InvalidCopyMigration' WHERE timestamp=1792831300000;" \
  "Invalid file copy migration identity"

echo "=== RESUMABLE EXTERNAL REPLACEMENT CAPTURE GUARD ==="
capture_fixture=$(cat <<'CAPTURE_SQL'
UPDATE file_copy_operations SET state='released' WHERE state='reserved';
INSERT INTO external_libraries(id,name,source_identity) VALUES('7b5cf001-bc96-4dfa-886c-5480a0781420','Synthetic capture fixture','native-fixture');
INSERT INTO external_library_replacement_captures(operation_id,library_id,owner_id,source_identity,client_input,request,authority_fingerprint)
VALUES('7b5cf001-bc96-4dfa-886c-5480a0781421','7b5cf001-bc96-4dfa-886c-5480a0781420',1,'native-fixture','{}','{}',repeat('a',64));
CAPTURE_SQL
)
guard_refuses "$capture_fixture" "Unsupported pending external replacement captures"
guard_allows "$capture_fixture UPDATE external_library_replacement_captures SET phase='cancelled' WHERE operation_id='7b5cf001-bc96-4dfa-886c-5480a0781421';"
guard_refuses "$capture_fixture UPDATE external_library_replacement_captures SET phase='finished' WHERE operation_id='7b5cf001-bc96-4dfa-886c-5480a0781421'; SET homecloud.management_restore='on';" "External replacement capture requires separately qualified native journal restore"
guard_refuses "DROP TABLE external_library_replacement_captures;" "Missing external replacement capture journal"
guard_refuses "UPDATE migrations SET name='InvalidReplacementCapture' WHERE timestamp=1792834200000;" "Invalid external replacement capture migration identity"
echo "PASS: resumable external capture guard"

echo "=== PUBLIC SSD CANCELLATION GUARD ==="

# Model inconsistent archives without disabling any triggers on the real
# fixtures. The stand-ins only exist inside the rollback-only guard calls.
cancelled_fixture=$(cat <<'CANCEL_SQL'
UPDATE file_copy_operations SET state='released' WHERE state='reserved';
ALTER TABLE public.ssd_finalization_operations RENAME TO original_ssd_operations;
ALTER TABLE public.upload_sessions RENAME TO original_sessions;
ALTER TABLE public.upload_chunks RENAME TO original_chunks;
ALTER TABLE public.files RENAME TO original_files;
CREATE TABLE public.ssd_finalization_operations AS
  SELECT 'cancelled'::text AS state, 'cleaned'::text AS "cleanupState",
    pg_current_xact_id() AS "cancellationTransaction", '12345678-9999-4444-bbbb-222222222222'::uuid AS id,
    NULL::int AS "fileId", 1 AS "sessionId", 2 AS "userId", 'cancelled-test'::text AS "uploadId",
    repeat('a',64) AS "expectedSha256",
    '{"sourceWorkspaceId":"99ca4521-b94d-4d54-94a8-7c207af52202","sourcePath":"/ssd/cancelled-test",
      "targetStorageId":"f2f5c4b0-8d57-4c49-9f8c-0d095b344601","targetRoot":"/storage",
      "relativeObjectKey":"2/12345678-9999-4444-bbbb-222222222222.ssd-finalized",
      "storagePath":"/storage/2/12345678-9999-4444-bbbb-222222222222.ssd-finalized",
      "temporaryPath":"/storage/2/.12345678-9999-4444-bbbb-222222222222.assembling"}'::jsonb AS binding;
CREATE TABLE public.upload_sessions AS
  SELECT 1 AS id, 2 AS "userId", 'cancelled-test'::text AS "uploadId",
    '/ssd/cancelled-test'::text AS "tempPath",
    '99ca4521-b94d-4d54-94a8-7c207af52202'::uuid AS "workspaceId",
    'aborted'::text AS status, 'public'::text AS origin, repeat('a',64) AS "expectedSha256";
CREATE TABLE public.upload_chunks ("sessionId" int);
CREATE TABLE public.files ("userId" int, "uploadId" text, "storagePath" text,
  "storageLocationId" uuid, "relativeObjectKey" text);
CANCEL_SQL
)
guard_allows "$cancelled_fixture"
for mutation in \
  "UPDATE ssd_finalization_operations SET state='cancelling', \"cleanupState\"='pending';" \
  "UPDATE ssd_finalization_operations SET \"cleanupState\"='pending';" \
  "UPDATE ssd_finalization_operations SET \"fileId\"=1;" \
  "UPDATE ssd_finalization_operations SET \"cancellationTransaction\"=NULL;" \
  "UPDATE ssd_finalization_operations SET binding='{}';" \
  "UPDATE upload_sessions SET status='completed';" \
  "UPDATE upload_sessions SET origin='owner';" \
  "UPDATE upload_sessions SET \"workspaceId\"='87798389-88af-4ea5-a3e7-8e69a3c7bb01';" \
  "INSERT INTO upload_chunks VALUES (1);" \
  "INSERT INTO files (\"userId\",\"uploadId\") VALUES (2,'cancelled-test');" \
  "INSERT INTO files (\"storagePath\") SELECT binding->>'storagePath' FROM ssd_finalization_operations;" \
  "INSERT INTO files (\"relativeObjectKey\") VALUES ('2/.12345678-9999-4444-bbbb-222222222222.assembling');" \
  "DELETE FROM migrations WHERE timestamp=1792832300000;"
do
  guard_refuses "$cancelled_fixture $mutation" "Unsupported pending SSD finalization/cleanup"
done
echo "PASS: public SSD cancellation accepted only after cleanup"

echo "=== VERIFY GUARD TESTS LEFT FIXTURES UNCHANGED ==="

test "$(sql \
  "SELECT count(*) FROM file_copy_operations WHERE state='released'")" = 2

test "$(sql \
  "SELECT count(*) FROM file_copy_operations WHERE state='reserved'")" = 2

test "$(sql \
  "SELECT count(*) FROM file_copy_admission WHERE id=true")" = 1

test "$(sql \
  "SELECT count(*) FROM migrations WHERE timestamp=1792831300000 AND name='FileCopyAdmission1792831300000'")" = 1

echo "PASS: all guard-test transactions rolled back"
echo "=== PASS: 22/22 SHARED RECOVERY GUARD SCENARIOS ==="

echo "=== REAL RESTORE VALIDATOR SCENARIOS ==="

# Use separate databases inside the disposable PostgreSQL
# container. The original recovery fixtures remain unchanged.
VALIDATION_DB="hc_validator"
REPLAY_DB="hc_replay"

sql "CREATE DATABASE hc_validator TEMPLATE hc_fixture;"
sql "CREATE DATABASE hc_replay;"

validator_sql() {
  docker exec -i "$DB_CID" \
    psql -X -A -t \
    -v ON_ERROR_STOP=1 \
    -U hc_fixture \
    -d "$VALIDATION_DB" "$@"
}

# Load ONLY the actual restore validation function.
# Never source restore.sh itself: it has destructive top-level code.

VALIDATOR_SOURCE="$(
  python3 -B - <<'PY_VALIDATOR'
from pathlib import Path

s = Path("scripts/restore.sh").read_text()

start = "validate_restored_database() {"
end = "remove_restore_migration_container() {"

if s.count(start) != 1 or s.count(end) != 1:
    raise SystemExit("Unexpected restore validator boundaries")

body = s.split(start, 1)[1].split(end, 1)[0]

print(start + body)
PY_VALIDATOR
)"

# Capture the complete function before loading it.
# Avoid source/process-substitution incompatibilities on macOS.
if [ -z "$VALIDATOR_SOURCE" ]; then
  echo "STOP: restore validator extraction returned no code"
  exit 1
fi

bash -n <<< "$VALIDATOR_SOURCE"

# The source is the exact locally checked-out restore function,
# not external input or the executable restore.sh top-level body.
eval "$VALIDATOR_SOURCE"

declare -F validate_restored_database >/dev/null

unset VALIDATOR_SOURCE

echo "PASS: original restore validator loaded successfully"

# Dependencies used by the original restore validator.
CORE_TABLE_NAMES="users files folders share_links upload_sessions refresh_tokens migrations"
SCRIPT_DIR="$(pwd)/scripts"

validation_psql() {
  validator_sql "$@"
}

log() {
  printf '%s\n' "$*"
}

die() {
  printf 'ERROR: %s\n' "$*" >&2
  exit 1
}

validator_refuses() {
  local mode="$1"
  local expected="$2"
  local out
  local rc=0

  out="$(validate_restored_database "$mode" 2>&1)" || rc=$?

  if [ "$rc" != 1 ]; then
    printf '%s\n' "$out"
    echo "STOP: unexpected validator exit code: $rc"
    exit 1
  fi

  if ! printf '%s\n' "$out" | grep -Fq "$expected"; then
    printf '%s\n' "$out"
    echo "STOP: expected refusal: $expected"
    exit 1
  fi

  echo "PASS: $expected"
}

echo "=== VALIDATOR CASE 1: PENDING COPY JOURNAL ==="

validator_refuses \
  current \
  "Unsupported pending SSD/copy state"

echo "=== PREPARE CLEAN TEST-ONLY SCHEMA ==="

# This is a disposable fixture DB, NOT a recovery procedure.
# Remove unresolved test records only from the cloned DB.
# The original E2E reservations are never modified.
validator_sql -c "
  DELETE FROM file_copy_operations
  WHERE state IN ('reserved','cleanup_required');
" >/dev/null

test "$(validator_sql -c \
  "SELECT count(*) FROM file_copy_operations WHERE state='released';")" = 2

echo "=== VALIDATOR CASE 2: CURRENT 41-TABLE SCHEMA ==="

validate_restored_database current

echo "PASS: original restore validator accepts current schema"

# Synthetic grants only in the cloned validator DB: verify that a real
# dump/replay preserves both active and revoked identities and target binding.
validator_sql -c "INSERT INTO private_share_grants (id, \"ownerUserId\", \"recipientUserId\", \"targetFileId\", \"createdAt\", \"revokedAt\")
  SELECT '11111111-2222-3333-4444-666666666661'::uuid, 1, 2, id, '2026-01-01 00:00:00+00'::timestamptz, NULL FROM files WHERE \"userId\"=1 AND name='source.bin'" >/dev/null
validator_sql -c "INSERT INTO private_share_grants (id, \"ownerUserId\", \"recipientUserId\", \"targetFileId\", \"createdAt\", \"revokedAt\")
  SELECT '11111111-2222-3333-4444-666666666662'::uuid, 1, 2, id, '2026-01-01 00:00:00+00'::timestamptz, '2026-01-02 00:00:00+00'::timestamptz FROM files WHERE \"userId\"=1 AND name='source.bin'" >/dev/null
PRIVATE_FIXTURE_ROWS="$(validator_sql -c 'SELECT id, "ownerUserId", "recipientUserId", "targetFileId", "createdAt", "revokedAt" FROM private_share_grants ORDER BY id')"
test "$(validator_sql -c 'SELECT count(*) FROM private_share_grants')" = 2

echo "=== VALIDATOR CASE 3: REAL DUMP AND SQL REPLAY ==="

# Actual PostgreSQL dump, actual PostgreSQL replay.
# No application filesystem or production mount is used.

docker exec "$DB_CID" \
  pg_dump \
  -U hc_fixture \
  -d hc_validator \
  --clean \
  --if-exists \
  | docker exec -i "$DB_CID" \
      psql -X \
      -v ON_ERROR_STOP=1 \
      -U hc_fixture \
      -d hc_replay \
      >/dev/null

(
  VALIDATION_DB="$REPLAY_DB"

  validate_restored_database current

  # Only the disposable replay database is modified.
  test "$VALIDATION_DB" = "$REPLAY_DB"
  test "$(validator_sql -c 'SELECT id, "ownerUserId", "recipientUserId", "targetFileId", "createdAt", "revokedAt" FROM private_share_grants ORDER BY id')" = "$PRIVATE_FIXTURE_ROWS"
  echo "PRIVATE_GRANT_ROWS_DUMP_REPLAY_PASS"

  # One original nested predicate and one flattened replay predicate.
  validator_sql -c '
    CREATE OR REPLACE TRIGGER preview_files_visibility_update
    AFTER UPDATE ON public.files FOR EACH ROW
    WHEN (
      (OLD."userId", OLD."parentId", OLD."isDeleted")
      IS DISTINCT FROM
      (NEW."userId", NEW."parentId", NEW."isDeleted")
    )
    EXECUTE FUNCTION public.preview_object_visibility();
  ' >/dev/null

  validate_restored_database current

  echo "PREVIEW_CATALOG_MIXED_REPRESENTATION_PASS"

  # A genuine semantic mutation must still fail closed.
  validator_sql -c '
    CREATE OR REPLACE TRIGGER preview_files_visibility_update
    AFTER UPDATE ON public.files FOR EACH ROW
    WHEN (
      (OLD."userId" IS DISTINCT FROM NEW."userId")
      AND
      (OLD."parentId" IS DISTINCT FROM NEW."parentId")
      OR
      (OLD."isDeleted" IS DISTINCT FROM NEW."isDeleted")
    )
    EXECUTE FUNCTION public.preview_object_visibility();
  ' >/dev/null

  validator_refuses current \
    "Current schema preview catalog differs from trusted definition"

  echo "PREVIEW_CATALOG_CHANGED_BOOLEAN_OPERATOR_REJECTED"

  validator_sql -c '
    CREATE OR REPLACE TRIGGER preview_files_visibility_update
    AFTER UPDATE ON public.files FOR EACH ROW
    WHEN (
      (OLD."userId", OLD."parentId", OLD."isDeleted")
      IS DISTINCT FROM
      (NEW."userId", NEW."parentId", NEW."isDeleted")
    )
    EXECUTE FUNCTION public.preview_object_visibility();
  ' >/dev/null

  validate_restored_database current

  test "$(validator_sql -c \
    "SELECT count(*) FROM migrations;")" = 66

  test "$(validator_sql -c \
    "SELECT count(*) FROM file_copy_operations WHERE state='released';")" = 2

  test "$(validator_sql -c \
    "SELECT count(*) FROM file_copy_admission WHERE id=true;")" = 1

  validator_sql -c 'ALTER TABLE external_libraries ALTER COLUMN enabled SET DEFAULT false' >/dev/null
  validator_refuses current "External library catalog differs from confirmed schema"
  validator_sql -c 'ALTER TABLE external_libraries ALTER COLUMN enabled SET DEFAULT true' >/dev/null
  validate_restored_database current

  # Private grants are enforced by the same strict catalog during restore.
  validator_sql -c 'ALTER TABLE private_share_grants ADD COLUMN unexpected integer' >/dev/null
  validator_refuses current "Private share grant catalog differs from trusted definition"
  validator_sql -c 'ALTER TABLE private_share_grants DROP COLUMN unexpected' >/dev/null
  validator_sql -c 'ALTER TABLE private_share_grants DROP CONSTRAINT private_share_grants_check' >/dev/null
  validator_refuses current "Private share grant catalog differs from trusted definition"
  validator_sql -c 'ALTER TABLE private_share_grants ADD CONSTRAINT private_share_grants_check CHECK ("ownerUserId" <> "recipientUserId")' >/dev/null
  validator_sql -c 'ALTER TABLE private_share_grants DROP CONSTRAINT "private_share_grants_targetFileId_fkey"' >/dev/null
  validator_refuses current "Private share grant catalog differs from trusted definition"
  validator_sql -c 'ALTER TABLE private_share_grants ADD CONSTRAINT "private_share_grants_targetFileId_fkey" FOREIGN KEY ("targetFileId") REFERENCES public.files(id) ON DELETE CASCADE' >/dev/null
  validator_sql -c 'ALTER TABLE private_share_grants DISABLE TRIGGER ALL' >/dev/null
  validator_refuses current "Private share grant catalog differs from trusted definition"
  validator_sql -c 'ALTER TABLE private_share_grants ENABLE TRIGGER ALL' >/dev/null
  validator_sql -c 'DROP INDEX private_share_grants_active_unique' >/dev/null
  validator_refuses current "Private share grant catalog differs from trusted definition"
  validator_sql -c 'CREATE UNIQUE INDEX private_share_grants_active_unique ON private_share_grants ("ownerUserId","recipientUserId","targetFileId") WHERE "revokedAt" IS NULL' >/dev/null
  validator_sql -c 'ALTER TABLE private_share_grants ENABLE ROW LEVEL SECURITY' >/dev/null
  validator_refuses current "Private share grant catalog differs from trusted definition"
  validator_sql -c 'ALTER TABLE private_share_grants DISABLE ROW LEVEL SECURITY' >/dev/null
  validate_restored_database current
  validator_sql -c "UPDATE migrations SET name='InvalidGrantMigration' WHERE timestamp=1792834400000" >/dev/null
  validator_refuses current "Schema migration set differs from confirmed inventory"
  validator_sql -c "UPDATE migrations SET name='CreatePrivateShareGrants1792834400000' WHERE timestamp=1792834400000" >/dev/null
  validate_restored_database current

  # History is part of the exact current catalog. Reject extra columns,
  # missing constraints or altered migration identity before trusting a backup.
  validator_sql -c 'ALTER TABLE storage_history_samples ADD COLUMN unexpected integer' >/dev/null
  validator_refuses current "Storage history catalog differs from trusted definition"
  validator_sql -c 'ALTER TABLE storage_history_samples DROP COLUMN unexpected' >/dev/null
  validator_sql -c 'ALTER TABLE storage_history_samples DROP CONSTRAINT storage_history_samples_observed_seconds_check' >/dev/null
  validator_refuses current "Storage history catalog differs from trusted definition"
  validator_sql -c 'ALTER TABLE storage_history_samples ADD CONSTRAINT storage_history_samples_observed_seconds_check CHECK (observed_seconds BETWEEN 45 AND 75)' >/dev/null
  validate_restored_database current
  validator_sql -c "UPDATE migrations SET name='InvalidHistoryMigration' WHERE timestamp=1792834300000" >/dev/null
  validator_refuses current "Schema migration set differs from confirmed inventory"
  validator_sql -c "UPDATE migrations SET name='CreateStorageHistorySamples1792834300000' WHERE timestamp=1792834300000" >/dev/null
  validate_restored_database current
  validator_sql -c 'ALTER TABLE nfs_append_operations DISABLE TRIGGER hc_nfs_capture_identity' >/dev/null
  validator_refuses current "NFS capture catalog differs from confirmed schema"
  validator_sql -c 'ALTER TABLE nfs_append_operations ENABLE TRIGGER hc_nfs_capture_identity' >/dev/null
  validate_restored_database current
  # Validate the new schema, not just its migration names. The cloned replay
  # contains no cancellation requests; downgrades must not affect the live fixture.
  validator_sql -c 'ALTER TABLE ssd_finalization_operations DISABLE TRIGGER hc_ssd_owner_cancel_commit' >/dev/null
  validator_refuses current "HomeCloud 1.1.2 catalog differs from trusted definition"
  validator_sql -c 'ALTER TABLE ssd_finalization_operations ENABLE TRIGGER hc_ssd_owner_cancel_commit' >/dev/null
  validator_sql -c 'ALTER TABLE files RENAME COLUMN "trashGeneration" TO "unknownTrashGeneration"' >/dev/null
  validator_refuses current "HomeCloud 1.1.2 catalog differs from trusted definition"
  validator_sql -c 'ALTER TABLE files RENAME COLUMN "unknownTrashGeneration" TO "trashGeneration"' >/dev/null
  validate_restored_database current
  test "$VALIDATION_DB" = "$REPLAY_DB"
  for migration in EnableOwnerSsdCancellation1792834700000 AddTrashGeneration1792834600000; do
    docker run --rm --pull never --platform "$PLATFORM" --network "$NET" \
      --user 1001:1001 --entrypoint node \
      -e STORAGE_PATH=/storage -e DATABASE_URL="${DB_URL%/*}/$REPLAY_DB" \
      "$IMAGE" -e '
      const assert=require("node:assert/strict"); const {DataSource}=require("typeorm");
      const db=new DataSource(require("./dist/data-source.js").default.options);
      (async()=>{await db.initialize();try {
        const [row]=await db.query("SELECT name FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(row.name,process.argv[1]);
        await db.undoLastMigration({transaction:"all"});
      } finally {await db.destroy()}})().catch(e=>{console.error(e);process.exit(1)})' "$migration"
    validate_restored_database historical
    validator_refuses current "Migration compatibility failed: expected current 41-table schema"
  done
  test "$(validator_sql -c 'SELECT count(*) FROM migrations')" = 64
  echo "HOTFIX_SCHEMA_64_65_HISTORICAL_GATES_PASS"
  validator_sql -c "DROP TRIGGER hc_nfs_capture_identity ON nfs_append_operations; DROP FUNCTION public.hc_nfs_capture_identity(); ALTER TABLE nfs_append_operations DROP CONSTRAINT nfs_append_capture_shape, DROP COLUMN capture, DROP COLUMN protocol; DELETE FROM migrations WHERE timestamp=1792834500000 AND name='AddNfsResumableCapture1792834500000'" >/dev/null
  test "$(validator_sql -c 'SELECT count(*) FROM migrations')" = 63
  validate_restored_database historical
  validator_refuses current "Migration compatibility failed: expected current 41-table schema"
  validator_sql -c "DROP TABLE private_share_grants; DELETE FROM migrations WHERE timestamp=1792834400000 AND name='CreatePrivateShareGrants1792834400000'" >/dev/null
  test "$(validator_sql -c 'SELECT count(*) FROM migrations')" = 62
  validate_restored_database historical
  validator_refuses current "Migration compatibility failed: expected current 41-table schema"
  validator_sql -c "DROP TABLE storage_history_samples; DELETE FROM migrations WHERE timestamp=1792834300000 AND name='CreateStorageHistorySamples1792834300000'" >/dev/null
  test "$(validator_sql -c 'SELECT count(*) FROM migrations')" = 61
  validate_restored_database historical
  validator_refuses current "Migration compatibility failed: expected current 41-table schema"

  # A previous signed TEST backup had the exact preceding schema. It passes
  # historical preflight but must still migrate before current-schema use.
  validator_sql -c "DROP TABLE external_library_replacement_captures; DELETE FROM migrations WHERE timestamp=1792834200000 AND name='ExternalLibraryReplacementCapture1792834200000'" >/dev/null
  test "$(validator_sql -c 'SELECT count(*) FROM migrations')" = 60
  validate_restored_database historical
  validator_refuses current "Migration compatibility failed: expected current 41-table schema"
  validator_sql -c "ALTER TABLE external_libraries DROP CONSTRAINT external_libraries_management_pending_fk;
    DROP TABLE external_library_management_operations,external_library_management_refusals;
    ALTER TABLE external_libraries DROP COLUMN management_pending,DROP COLUMN management_enabled;
    ALTER TABLE external_library_acl DROP COLUMN manage_users;
    DELETE FROM migrations WHERE (timestamp=1792834000000 AND name='ExternalLibraryManagement1792834000000') OR (timestamp=1792834100000 AND name='ExternalLibraryReplacement1792834100000')" >/dev/null
  test "$(validator_sql -c 'SELECT count(*) FROM migrations')" = 58
  validate_restored_database historical
  validator_refuses current "Migration compatibility failed: expected current 41-table schema"
  validator_sql -c "ALTER TABLE external_libraries DROP COLUMN enabled;
    DELETE FROM migrations WHERE timestamp=1792833900000 AND name='ExternalLibraryEnabled1792833900000'" >/dev/null
  test "$(validator_sql -c 'SELECT count(*) FROM migrations')" = 57
  validate_restored_database historical
  validator_refuses current "Migration compatibility failed: expected current 41-table schema"
  echo "EXTERNAL_LIBRARY_ENABLED_HISTORICAL_57_ACCEPTED_CURRENT_REJECTED"
)

# Remove only the two cloned synthetic rows so the historical downgrade
# fixture can exercise its intentionally empty-grant migration guard.
validator_sql -c "DELETE FROM private_share_grants WHERE id IN ('11111111-2222-3333-4444-666666666661','11111111-2222-3333-4444-666666666662')" >/dev/null
test "$(validator_sql -c 'SELECT count(*) FROM private_share_grants')" = 0
echo "PASS: real pg_dump / psql replay preserves qualified schema"

echo "=== VALIDATOR CASE 4: WRONG MIGRATION IDENTITY ==="

validator_sql -c "
  UPDATE migrations
  SET name='InvalidCopyMigration'
  WHERE timestamp=1792831300000;
" >/dev/null

validator_refuses \
  current \
  "Schema migration set differs from confirmed inventory"

validator_sql -c "
  UPDATE migrations
  SET name='FileCopyAdmission1792831300000'
  WHERE timestamp=1792831300000;
" >/dev/null

echo "=== VALIDATOR CASE 5: REQUIRED JOURNAL COLUMN MISSING ==="

validator_sql -c '
  ALTER TABLE file_copy_operations
  DROP COLUMN "updatedAt";
' >/dev/null

validator_refuses \
  current \
  "Current schema copy journal columns are missing"

validator_sql -c '
  ALTER TABLE file_copy_operations
  ADD COLUMN "updatedAt" timestamptz NOT NULL DEFAULT now();
' >/dev/null

echo "=== VALIDATOR PREVIEW: MISSING IDENTITY COLUMN ==="

validator_sql -c '
  ALTER TABLE files RENAME COLUMN "contentSha256" TO "fixtureMissingContentSha256";
' >/dev/null

validator_refuses current \
  "Current schema preview identity columns are missing"

validator_sql -c '
  ALTER TABLE files RENAME COLUMN "fixtureMissingContentSha256" TO "contentSha256";
' >/dev/null

echo "=== VALIDATOR PREVIEW: DISABLED SECURITY TRIGGER ==="

validator_sql -c '
  ALTER TABLE files DISABLE TRIGGER preview_file_generation;
' >/dev/null

validator_refuses current \
  "Current schema preview catalog differs from trusted definition"

validator_sql -c '
  ALTER TABLE files ENABLE TRIGGER preview_file_generation;
' >/dev/null

validate_restored_database current

echo "=== PREVIEW SCHEMA SEMANTIC NEGATIVE CONTROLS ==="

test "$VALIDATION_DB" = hc_validator

PREVIEW_NEGATIVE_COUNT=0

preview_refuses_both() {
  test "$VALIDATION_DB" = hc_validator

  validator_refuses historical \
    "Current schema preview catalog differs from trusted definition"

  validator_refuses current \
    "Current schema preview catalog differs from trusted definition"

  PREVIEW_NEGATIVE_COUNT=$((PREVIEW_NEGATIVE_COUNT + 1))
}

mutate_preview_trigger() {
  local relation="$1"
  local trigger="$2"
  local replacement="$3"
  local original

  test "$VALIDATION_DB" = hc_validator

  original=$(validator_sql -c "
    SELECT pg_get_triggerdef(oid, false)
    FROM pg_catalog.pg_trigger
    WHERE tgrelid='public.$relation'::regclass
      AND tgname='$trigger';
  ")

  test -n "$original"

  validator_sql -c "
    DROP TRIGGER $trigger ON public.$relation;
    $replacement;
  " >/dev/null

  preview_refuses_both

  validator_sql -c "
    DROP TRIGGER $trigger ON public.$relation;
    $original;
  " >/dev/null

  validate_restored_database current
}

echo "=== NEGATIVE 1: FALSE WHEN ==="

mutate_preview_trigger files preview_files_visibility_update \
  'CREATE TRIGGER preview_files_visibility_update AFTER UPDATE
   ON public.files FOR EACH ROW WHEN (false)
   EXECUTE FUNCTION public.preview_object_visibility()'

echo "=== NEGATIVE 2: UPDATE OF ==="

mutate_preview_trigger files preview_file_generation \
  'CREATE TRIGGER preview_file_generation BEFORE UPDATE OF name
   ON public.files FOR EACH ROW
   EXECUTE FUNCTION public.preview_file_generation()'

echo "=== NEGATIVE 3: UNEXPECTED TRIGGER ARGUMENT ==="

mutate_preview_trigger files preview_file_generation \
  "CREATE TRIGGER preview_file_generation BEFORE UPDATE
   ON public.files FOR EACH ROW
   EXECUTE FUNCTION public.preview_file_generation('unexpected')"

echo "=== NEGATIVE 4: CONSTRAINT SEMANTICS ==="

mutate_preview_trigger files preview_files_visibility_delete \
  'CREATE CONSTRAINT TRIGGER preview_files_visibility_delete
   AFTER DELETE ON public.files
   DEFERRABLE INITIALLY DEFERRED
   FOR EACH ROW
   EXECUTE FUNCTION public.preview_object_visibility()'

echo "=== NEGATIVE 5: REPLACED FUNCTION BODY ==="

ORIGINAL_FUNCTION=$(validator_sql -c "
  SELECT pg_get_functiondef(
    'public.preview_user_visibility()'::regprocedure
  )
")

test -n "$ORIGINAL_FUNCTION"

validator_sql -c '
  CREATE OR REPLACE FUNCTION public.preview_user_visibility()
  RETURNS trigger LANGUAGE plpgsql
  AS $$ BEGIN RETURN NEW; END $$
' >/dev/null

preview_refuses_both

validator_sql -c "$ORIGINAL_FUNCTION" >/dev/null

validate_restored_database current

echo "=== NEGATIVE 6: SECURITY DEFINER ==="

validator_sql -c '
  ALTER FUNCTION public.preview_user_visibility() SECURITY DEFINER
' >/dev/null

preview_refuses_both

validator_sql -c '
  ALTER FUNCTION public.preview_user_visibility() SECURITY INVOKER
' >/dev/null

validate_restored_database current

echo "=== NEGATIVE 7: FUNCTION PROCONFIG ==="

validator_sql -c '
  ALTER FUNCTION public.preview_user_visibility()
  SET search_path TO public
' >/dev/null

preview_refuses_both

validator_sql -c '
  ALTER FUNCTION public.preview_user_visibility() RESET ALL
' >/dev/null

validate_restored_database current

echo "=== NEGATIVE 8: INVALID COLUMN TYPE ==="

validator_sql -c '
  ALTER TABLE public.files
  ALTER COLUMN "contentSha256" TYPE varchar(32)
' >/dev/null

preview_refuses_both

validator_sql -c '
  ALTER TABLE public.files
  ALTER COLUMN "contentSha256" TYPE varchar(64)
' >/dev/null

validate_restored_database current

echo "=== NEGATIVE 9: NULLABLE VISIBILITY VERSION ==="

validator_sql -c '
  ALTER TABLE public.users
  ALTER COLUMN "previewVisibilityVersion" DROP NOT NULL
' >/dev/null

preview_refuses_both

validator_sql -c '
  ALTER TABLE public.users
  ALTER COLUMN "previewVisibilityVersion" SET NOT NULL
' >/dev/null

validate_restored_database current

echo "=== NEGATIVE 10: MISSING DEFAULT ==="

validator_sql -c '
  ALTER TABLE public.users
  ALTER COLUMN "previewVisibilityVersion" DROP DEFAULT
' >/dev/null

preview_refuses_both

validator_sql -c '
  ALTER TABLE public.users
  ALTER COLUMN "previewVisibilityVersion" SET DEFAULT 0
' >/dev/null

validate_restored_database current

test "$PREVIEW_NEGATIVE_COUNT" = 10

echo "PREVIEW_SCHEMA_SEMANTIC_NEGATIVE_CONTROLS_PASS: 10/10"

echo "=== MIGRATION INVENTORY NEWLINE FORGERY ==="

MIGRATION_ROWS_BEFORE=$(validator_sql -c 'SELECT count(*) FROM public.migrations')
[[ "$MIGRATION_ROWS_BEFORE" =~ ^[1-9][0-9]*$ ]]

# Одна физическая запись не должна имитировать
# две строки прежнего текстового inventory.
PREVIEW_MIGRATION_ID=$(validator_sql -c 'SELECT id FROM public.migrations WHERE timestamp=1792831800000')
[[ "$PREVIEW_MIGRATION_ID" =~ ^[0-9]+$ ]]

validator_sql -c "
  BEGIN;
  UPDATE public.migrations
    SET name = name || chr(10) ||
      '1792831800000:PreviewContentIdentity1792831800000'
    WHERE timestamp=1792831700000;
  DELETE FROM public.migrations
    WHERE timestamp=1792831800000;
  COMMIT;
" >/dev/null

test "$(validator_sql -c \
  'SELECT count(*) FROM public.migrations')" = "$((MIGRATION_ROWS_BEFORE - 1))"

validator_refuses historical \
  "Schema migration set differs from confirmed inventory"

validator_refuses current \
  "Schema migration set differs from confirmed inventory"

validator_sql -c "
  BEGIN;
  UPDATE public.migrations
    SET name='UserDeletionCleanup1792831700000'
    WHERE timestamp=1792831700000;
  INSERT INTO public.migrations(id,timestamp,name)
    VALUES ($PREVIEW_MIGRATION_ID,1792831800000,'PreviewContentIdentity1792831800000');
  COMMIT;
" >/dev/null

test "$(validator_sql -c 'SELECT count(*) FROM public.migrations')" = "$MIGRATION_ROWS_BEFORE"
validate_restored_database current

echo "MIGRATION_INVENTORY_NEWLINE_FORGERY_REJECTED"

echo "=== VALIDATOR: HISTORICAL 1.0.0 WITH ORIGINAL UPLOAD GUARD ==="

# Reconstruct the old guard on the disposable validator copy before
# removing the viewer and preview columns for the older replay fixture.
test "$VALIDATION_DB" = hc_validator
docker run --rm --pull never --platform "$PLATFORM" --network "$NET" \
  --user 1001:1001 --entrypoint node \
  -e STORAGE_PATH=/storage -e DATABASE_URL="${DB_URL%/*}/hc_validator" \
  "$IMAGE" -e '
    const assert = require("node:assert/strict");
    const { DataSource } = require("typeorm");
    const db = new DataSource(require("./dist/data-source.js").default.options);
    async function prepareFixture() {
      await db.initialize();
      try {
        const [row] = await db.query("SELECT current_database() AS db, name FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(row.db, "hc_validator");
        assert.equal(row.name, "EnableOwnerSsdCancellation1792834700000");
        for (const migration of ["EnableOwnerSsdCancellation1792834700000", "AddTrashGeneration1792834600000", "AddNfsResumableCapture1792834500000", "CreatePrivateShareGrants1792834400000", "CreateStorageHistorySamples1792834300000", "ExternalLibraryReplacementCapture1792834200000", "ExternalLibraryReplacement1792834100000", "ExternalLibraryManagement1792834000000", "ExternalLibraryEnabled1792833900000", "StorageAnalyzerIndexes1792833800000", "EnableSsdVersionPublication1792833710000", "CreateFileVersions1792833700000", "CreateFileActivity1792833600000", "SearchMetadataIndexes1792833500000"]) {
          const [current] = await db.query("SELECT name FROM migrations ORDER BY id DESC LIMIT 1");
          assert.equal(current.name, migration);
          await db.undoLastMigration({ transaction: "all" });
        }
        const [nfs] = await db.query("SELECT name FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(nfs.name, "CreateNfsAppendOperations1792833400000");
        await db.undoLastMigration({ transaction: "all" });
        const [favorites] = await db.query("SELECT name FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(favorites.name, "CreateUserFavorites1792833300000");
        await db.undoLastMigration({ transaction: "all" });
        const [sessions] = await db.query("SELECT name, to_regclass($$user_favorites$$) AS favorites FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(sessions.name, "ActiveSessionManagement1792833200000");
        assert.equal(sessions.favorites, null);
        await db.undoLastMigration({ transaction: "all" });
        const [native] = await db.query("SELECT name FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(native.name, "NativeDownloadContinuation1792833100000");
        await db.undoLastMigration({ transaction: "all" });
        const [admission] = await db.query("SELECT name FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(admission.name, "UploadAdmissionSettings1792833000000");
        await db.undoLastMigration({ transaction: "all" });
        const [ownerReceipts] = await db.query("SELECT name, to_regclass($$upload_admission_settings$$) AS settings FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(ownerReceipts.name, "OwnerAdmissionReceipts1792832900000");
        assert.equal(ownerReceipts.settings, null);
        await db.undoLastMigration({ transaction: "all" });
        const [deliveries] = await db.query("SELECT name, to_regclass($$owner_admission_receipts$$) AS receipts FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(deliveries.name, "ExternalLibraryDeliveries1792832800000");
        assert.equal(deliveries.receipts, null);
        await db.undoLastMigration({ transaction: "all" });
        const [external] = await db.query("SELECT name FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(external.name, "CreateExternalLibraries1792832700000");
        await db.undoLastMigration({ transaction: "all" });
        const [showcase] = await db.query("SELECT name FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(showcase.name, "PublicFolderShowcase1792832600000");
        await db.undoLastMigration({ transaction: "all" });
        const [ssdFilename] = await db.query("SELECT name FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(ssdFilename.name, "FinalizeOwnerSsdFilename1792832500000");
        await db.undoLastMigration({ transaction: "all" });
        const [cover] = await db.query("SELECT name FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(cover.name, "PublicShareAppearance1792832400000");
        await db.undoLastMigration({ transaction: "all" });
        const [cancel] = await db.query("SELECT name, to_regclass($$public_share_appearance$$) AS cover FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(cancel.name, "CancelPublicSsdFinalization1792832300000");
        assert.equal(cancel.cover, null);
        await db.undoLastMigration({ transaction: "all" });
        const [publicSsd] = await db.query("SELECT name FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(publicSsd.name, "EnablePublicSsdUploadBinding1792832200000");
        await db.undoLastMigration({ transaction: "all" });
        const [owner] = await db.query("SELECT name FROM migrations ORDER BY id DESC LIMIT 1");
        assert.equal(owner.name, "EnableSsdUploadBinding1792832100000");
        await db.undoLastMigration({ transaction: "all" });
      } finally { await db.destroy(); }
    }
    prepareFixture().catch(error => { console.error(error.message); process.exitCode = 1; });
  '
test "$(validator_sql -c 'SELECT count(*) FROM public.migrations')" = 38
validate_restored_database historical
validator_refuses current "Schema migration set differs from confirmed inventory"

echo "=== VALIDATOR PREVIEW: HISTORICAL 35 MIGRATIONS ==="

# Только отдельная disposable VALIDATION_DB.
validator_sql -c '
  BEGIN;
  DROP TRIGGER preview_files_visibility_delete ON files;
  DROP TRIGGER preview_files_visibility_update ON files;
  DROP TRIGGER preview_folders_visibility_delete ON folders;
  DROP TRIGGER preview_folders_visibility_update ON folders;
  DROP TRIGGER preview_file_generation ON files;
  DROP TRIGGER preview_user_visibility ON users;
  DROP FUNCTION preview_file_generation(),
    preview_object_visibility(), preview_user_visibility();
  ALTER TABLE users DROP COLUMN "previewVisibilityVersion";
  ALTER TABLE files
    DROP COLUMN "contentGeneration",
    DROP COLUMN "contentSha256",
    DROP COLUMN "contentSize",
    DROP COLUMN "previewBinding";
  DROP TABLE viewer_capabilities;
  ALTER TABLE refresh_tokens DROP COLUMN "authFamilyId";
  DELETE FROM migrations WHERE timestamp IN (1792831800000, 1792831900000, 1792832000000);
  COMMIT;
' >/dev/null

test "$(validator_sql -c \
  "SELECT count(*) FROM migrations;")" = 35

validate_restored_database historical

validator_refuses current \
  "Schema migration set differs from confirmed inventory"

echo "PASS: historical preview migration boundary"

echo "=== REAL HISTORICAL PREVIEW DUMP REPLAY MIGRATION ==="

test "$VALIDATION_DB" = hc_validator

sql "CREATE DATABASE hc_preview_replay;"

docker exec "$DB_CID" \
  pg_dump \
  -U hc_fixture \
  -d hc_validator \
  --clean \
  --if-exists \
  | docker exec -i "$DB_CID" \
      psql -X \
      -v ON_ERROR_STOP=1 \
      -U hc_fixture \
      -d hc_preview_replay \
      >/dev/null

(
  VALIDATION_DB=hc_preview_replay

  test "$(validator_sql -c \
    'SELECT count(*) FROM public.migrations')" = 35

  validate_restored_database historical

  validator_refuses current \
    "Schema migration set differs from confirmed inventory"

  REPLAY_DB_URL="${DB_URL%/*}/hc_preview_replay"

  docker run --rm \
    --pull never \
    --platform "$PLATFORM" \
    --network "$NET" \
    --user 1001:1001 \
    --mount "$SM" \
    -e NODE_ENV=production \
    -e STORAGE_PATH=/storage \
    -e DATABASE_URL="$REPLAY_DB_URL" \
    -e UPLOAD_SSD_ENABLED=false \
    -e UPLOAD_SSD_RECOVERY_MODE=manual \
    "$IMAGE" \
    node ./node_modules/typeorm/cli.js \
      migration:run \
      -d dist/data-source.js \
      --transaction all

  test "$(validator_sql -c \
    'SELECT count(*) FROM public.migrations')" = 66

  test "$(validator_sql -c \
    "SELECT count(*) FROM public.migrations
     WHERE timestamp=1792831800000
       AND name='PreviewContentIdentity1792831800000'")" = 1

  validate_restored_database current

  test "$(validator_sql -c \
    'SELECT count(*) FROM public.users')" = 4

  test "$(validator_sql -c \
    "SELECT count(*) FROM public.file_copy_operations
     WHERE state='released'")" = 2
)

test "$(validator_sql -c \
  'SELECT count(*) FROM public.migrations')" = 35

validate_restored_database historical

echo "PREVIEW_HISTORICAL_35_TO_66_REPLAY_PASS"

echo "=== VALIDATOR CASE 6: HISTORICAL 15-TABLE SCHEMA ==="

validator_sql -c "
  DROP TABLE user_deletion_operations, file_copy_operations, file_copy_admission;
  DELETE FROM migrations WHERE timestamp IN (1792831300000, 1792831700000);
" >/dev/null

validate_restored_database historical

echo "PASS: original validator accepts historical schema"

echo "=== VALIDATOR CASE 7: HISTORICAL IS NOT CURRENT ==="

validator_refuses \
  current \
  "Migration compatibility failed: expected current 41-table schema"

echo "=== VERIFY ORIGINAL E2E DATABASE UNCHANGED ==="

test "$(sql \
  "SELECT count(*) FROM file_copy_operations WHERE state='released'")" = 2

test "$(sql \
  "SELECT count(*) FROM file_copy_operations WHERE state='reserved'")" = 2

test "$(sql \
  "SELECT count(*) FROM migrations")" = 66

echo "PASS: original E2E fixtures remain intact"
echo "=== PASS: 11/11 REAL RESTORE VALIDATOR SCENARIOS ==="




echo "=== PASS: 5/5 REAL COPY RECOVERY E2E SCENARIOS ==="
