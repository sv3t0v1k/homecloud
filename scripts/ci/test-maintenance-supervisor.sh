#!/usr/bin/env bash
set -euo pipefail

# Dedicated disposable volume. Never use Compose project storage.
IMAGE="${1:?Provide an already-built local backend builder image}"
PLATFORM="${2:-linux/arm64}"

VOL="hc-maintenance-supervisor-$$"
CREATED=0
CID=""
LEASE_CID=""

cleanup() {
  rc=$?
  trap - EXIT

  if [ -n "$CID" ]; then
    docker rm -f "$CID" >/dev/null 2>&1 || true
  fi

  if [ -n "$LEASE_CID" ]; then
    docker rm -f "$LEASE_CID" >/dev/null 2>&1 || true
  fi

  if [ "$CREATED" = 1 ]; then
    if ! docker volume rm "$VOL" >/dev/null 2>&1; then
      echo "WARNING: disposable test volume cleanup failed: $VOL" >&2
      rc=1
    fi
  fi

  exit "$rc"
}
trap cleanup EXIT

docker image inspect "$IMAGE" >/dev/null

if docker volume inspect "$VOL" >/dev/null 2>&1; then
  echo "STOP: test volume already exists"
  exit 1
fi

docker volume create "$VOL" >/dev/null
CREATED=1

MOUNT="type=volume,src=$VOL,dst=/run/homecloud/maintenance"

root_action() {
  docker run --rm \
    --pull never \
    --platform "$PLATFORM" \
    --network none \
    --user 0:0 \
    --mount "type=volume,src=$VOL,dst=/state" \
    --entrypoint sh "$IMAGE" -ec "$1"
}

root_action '
  chown 0:0 /state
  chmod 711 /state
  test "$(stat -c "%u:%g:%a" /state)" = "0:0:711"
'

ACTOR=$(cat <<'JS'
"use strict";

const fs = require("node:fs");
const {
  runWithRootFence,
} = require("/app/docker/copy-root-fence-supervisor.cjs");

const root = fs.mkdtempSync("/tmp/hc-maint-supervisor-");
const mode = process.argv[1];

const phaseOne = mode === "race"
  ? `
      const fs = require("node:fs");

      console.log("PHASE_ONE");

      const marker =
        "/run/homecloud/maintenance/maintenance.inhibit";

      const deadline = Date.now() + 15000;

      const timer = setInterval(() => {
        if (fs.existsSync(marker)) {
          clearInterval(timer);
          process.exit(0);
        }

        if (Date.now() > deadline) {
          clearInterval(timer);
          process.exit(91);
        }
      }, 50);
    `
  : 'console.log("PHASE_ONE")';

const phases = [
  [process.execPath, ["-e", phaseOne]],
  [process.execPath, ["-e", 'console.log("PHASE_TWO")']],
];

(async () => {
  try {
    const code = await runWithRootFence(root, phases);

    if (code !== 0) {
      throw new Error("Unexpected phase exit: " + code);
    }

    console.log("SUPERVISOR_OK");
  } catch (error) {
    console.error("DENIED:", error.message);
    process.exitCode = 1;
  } finally {
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  }
})();
JS
)

run_actor() {
  docker run --rm \
    --init \
    --pull never \
    --platform "$PLATFORM" \
    --network none \
    --user 1001:1001 \
    -e HOMECLOUD_MAINTENANCE_REQUIRED=1 \
    --mount "$MOUNT,readonly" \
    --entrypoint node \
    "$IMAGE" -e "$ACTOR" normal
}

echo "=== CASE 1: NO MARKER / BOTH PHASES ALLOWED ==="

OUT="$(run_actor 2>&1)"
printf '%s\n' "$OUT"

printf '%s\n' "$OUT" | grep -Fxq PHASE_ONE
printf '%s\n' "$OUT" | grep -Fxq PHASE_TWO
printf '%s\n' "$OUT" | grep -Fxq SUPERVISOR_OK

echo "PASS: uninhibited startup"

echo "=== CASE 2: MARKER EXISTS / NO PHASE ALLOWED ==="

root_action '
  umask 077
  : > /state/maintenance.inhibit
'

if OUT="$(run_actor 2>&1)"; then
  echo "BLOCKER: inhibited supervisor started"
  exit 1
fi

printf '%s\n' "$OUT"
printf '%s\n' "$OUT" | grep -Fq \
  "Maintenance startup is inhibited"

if printf '%s\n' "$OUT" | grep -Eq '^PHASE_(ONE|TWO)$'; then
  echo "BLOCKER: phase executed under maintenance"
  exit 1
fi

echo "PASS: post-lock admission refuses existing marker"

echo "=== CASE 3: MISSING REQUIRED MOUNT ==="

if OUT="$(
  docker run --rm \
    --pull never \
    --platform "$PLATFORM" \
    --network none \
    --user 1001:1001 \
    -e HOMECLOUD_MAINTENANCE_REQUIRED=1 \
    --entrypoint node \
    "$IMAGE" -e "$ACTOR" normal 2>&1
)"; then
  echo "BLOCKER: missing maintenance mount accepted"
  exit 1
fi

printf '%s\n' "$OUT"
printf '%s\n' "$OUT" | grep -Fq \
  "Required maintenance mount is missing"

if printf '%s\n' "$OUT" | grep -Eq '^PHASE_(ONE|TWO)$'; then
  echo "BLOCKER: phase executed without required mount"
  exit 1
fi

echo "PASS: missing mount fails closed"

echo "=== CASE 4: WRITABLE MOUNT REFUSED ==="

# Remove ONLY the marker in our disposable test volume.
root_action 'rm /state/maintenance.inhibit'

if OUT="$(
  docker run --rm \
    --pull never \
    --platform "$PLATFORM" \
    --network none \
    --user 1001:1001 \
    -e HOMECLOUD_MAINTENANCE_REQUIRED=1 \
    --mount "$MOUNT" \
    --entrypoint node \
    "$IMAGE" -e "$ACTOR" normal 2>&1
)"; then
  echo "BLOCKER: writable maintenance mount accepted"
  exit 1
fi

printf '%s\n' "$OUT"
printf '%s\n' "$OUT" | grep -Fq \
  "Maintenance mount must be readonly"

echo "PASS: writable mount fails closed"

echo "=== CASE 5: MARKER ARRIVES BETWEEN PHASES ==="

CID="$(
  docker run -d \
    --init \
    --pull never \
    --platform "$PLATFORM" \
    --network none \
    --user 1001:1001 \
    -e HOMECLOUD_MAINTENANCE_REQUIRED=1 \
    --mount "$MOUNT,readonly" \
    --entrypoint node \
    "$IMAGE" -e "$ACTOR" race
)"

READY=0
for i in $(seq 1 100); do
  if docker logs "$CID" 2>&1 | grep -Fxq PHASE_ONE; then
    READY=1
    break
  fi
  sleep 0.1
done

if [ "$READY" != 1 ]; then
  docker logs "$CID" || true
  echo "STOP: phase one did not start"
  exit 1
fi

# The first phase is running with the inherited root flock.
# Root requests maintenance before the next phase.
root_action '
  umask 077
  : > /state/maintenance.inhibit
'

EXIT_CODE="$(docker wait "$CID")"

OUT="$(docker logs "$CID" 2>&1)"
printf '%s\n' "$OUT"

test "$EXIT_CODE" = 1

printf '%s\n' "$OUT" | grep -Fxq PHASE_ONE
printf '%s\n' "$OUT" | grep -Fq \
  "Maintenance startup is inhibited"

if printf '%s\n' "$OUT" | grep -Fxq PHASE_TWO; then
  echo "BLOCKER: next phase ran after inhibit"
  exit 1
fi

if printf '%s\n' "$OUT" | grep -Fxq SUPERVISOR_OK; then
  echo "BLOCKER: inhibited supervisor reported success"
  exit 1
fi

echo "PASS: next phase denied after maintenance race"

docker rm "$CID" >/dev/null
CID=""

# No production directories, no production database, no deployment.
# Exercise the exact embedded host-gate admission and the real supervisor
# in the already built production image. Only the migration/API payloads
# are replaced by the test preload, which verifies the inherited flock.
GATE_JS="$(python3 -B - <<'PY_GATE'
from pathlib import Path
s = Path('deploy/linux/startup-gate.sh').read_text()
start = s.index('  # Distinguish ENOENT from EACCES')
part = s[start:]
a = part.index("  node -e '\n") + len("  node -e '\n")
b = part.index("\n  ' \"$maintenance/maintenance.inhibit\"", a)
print(part[a:b])
PY_GATE
)"

root_action '
  cat > /state/ssd-startup-test.cjs <<"JS"
const target = process.argv[1] || "";
const phase = target.endsWith("/node_modules/typeorm/cli.js") ? "MIGRATIONS" :
  target.endsWith("/dist/main.js") ? "API" : null;
if (phase) {
  const {assertInheritedRootFence} = require("/app/dist/uploads/inherited-root-fence.js");
  assertInheritedRootFence();
  if (phase === "MIGRATIONS" && process.env.HC_TEST_WAIT === "1") {
    const fs = require("node:fs");
    const os = require("node:os");
    const marker = fs.lstatSync("/run/homecloud/maintenance/maintenance.inhibit", {bigint: true});
    const permit = "/run/homecloud/maintenance/ssd-update-start." +
      os.hostname() + "." + marker.dev + "." + marker.ino;
    // NODE_OPTIONS preload must not return to the real TypeORM CLI.
    // Wait for either explicit removal or abrupt lease-owner loss.
    const native = require("/app/native/secure-fs.node");
    const leaseLive = () => {
      let fd;
      try {
        fd = fs.openSync(permit, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        return native.ssdStartupLease(fd, false) === true;
      } catch (error) {
        if (error.code === "ENOENT") return false;
        throw error;
      } finally { if (fd !== undefined) fs.closeSync(fd); }
    };
    if (!leaseLive()) process.exit(93);
    fs.writeSync(1, "SSD_MIGRATIONS_FENCED\n");
    const deadline = Date.now() + 30000;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    while (leaseLive()) {
      if (Date.now() >= deadline) process.exit(92);
      Atomics.wait(sleeper, 0, 0, 50);
    }
    fs.writeSync(1, "SSD_GRANT_REVOKED\n");
    process.exit(0);
  } else {
    require("node:fs").writeSync(1, "SSD_" + phase + "_FENCED\n");
    process.exit(0);
  }
}
JS
  chmod 644 /state/ssd-startup-test.cjs
'

create_ssd_actor() {
  local mode="$1" wait="$2"
  shift 2
  CID="$(docker create --init --pull never --platform "$PLATFORM" \
    --network none --user 1001:65533 \
    --mount "$MOUNT,readonly" \
    --tmpfs /storage:rw,nosuid,nodev,mode=700,uid=1001,gid=65533 \
    -e HOMECLOUD_MAINTENANCE_REQUIRED=1 -e UPLOAD_SSD_ENABLED=true \
    -e STORAGE_PATH=/storage -e "HC_TEST_WAIT=$wait" \
    -e NODE_OPTIONS=--require=/run/homecloud/maintenance/ssd-startup-test.cjs \
    -e "HC_GATE_JS=$GATE_JS" -e "HC_GATE_MODE=$mode" \
    --entrypoint sh "$IMAGE" -ec '
      if [ "$HC_GATE_MODE" != supervisor-only ]; then
        node -e "$HC_GATE_JS" /run/homecloud/maintenance/maintenance.inhibit "$HC_GATE_MODE" "" || { echo SSD_GATE_REFUSED >&2; exit 1; }
      fi
      exec sh docker/entrypoint.sh "$@"
    ' sh "$@")"
  test "${#CID}" = 64
  HOSTNAME_ID="$(docker inspect --format '{{.Config.Hostname}}' "$CID")"
  [[ "$CID" =~ ^[a-f0-9]{64}$ ]]
  test "$HOSTNAME_ID" = "${CID:0:12}"
}

stop_fixture_holder() {
  test -n "$LEASE_CID"
  docker rm -f "$LEASE_CID" >/dev/null
  LEASE_CID=""
}

issue_fixture_grant() {
  # Only this disposable volume, actor and root fixture may participate.
  test -z "$LEASE_CID"
  GRANT="$(root_action "set -eu; umask 077;
    name=ssd-update-start.$HOSTNAME_ID.\$(stat -c '%d.%i' /state/maintenance.inhibit);
    (set -C; : > /state/\"\$name\"); chmod 644 /state/\"\$name\";
    printf '%s\\n' \"\$name\"")"
  [[ "$GRANT" =~ ^ssd-update-start\.[a-f0-9]{12}\.[0-9]+\.[0-9]+$ ]]
  LEASE_CID="$(docker run -d --init --pull never --platform "$PLATFORM" \
    --network none --user 0:0 --mount "type=volume,src=$VOL,dst=/state" \
    --entrypoint node "$IMAGE" -e '
      const fs = require("node:fs");
      const native = require("/app/native/secure-fs.node");
      const fd = fs.openSync(process.argv[1], fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
      native.ssdStartupLease(fd, true);
      console.log("SSD_LEASE_HELD");
      setInterval(() => {}, 1000);
    ' "/state/$GRANT")"
  local i
  for i in $(seq 1 100); do
    if docker logs "$LEASE_CID" 2>&1 | grep -Fxq SSD_LEASE_HELD; then
      return 0
    fi
    sleep 0.1
  done
  return 1
}

run_ssd_actor() {
  docker start "$CID" >/dev/null
  local running=1
  for i in $(seq 1 300); do
    running="$(docker inspect --format '{{.State.Running}}' "$CID")"
    [ "$running" = false ] && break
    sleep 0.1
  done
  test "$running" = false
  OUT="$(docker logs "$CID" 2>&1)"
  printf '%s\n' "$OUT"
  EXIT_CODE="$(docker inspect --format '{{.State.ExitCode}}' "$CID")"
}

refused_ssd_actor() {
  test "$EXIT_CODE" = 1
  printf '%s\n' "$OUT" | grep -Fq "$1"
  if printf '%s\n' "$OUT" | grep -Eq '^SSD_(MIGRATIONS|API)_FENCED$'; then
    echo "BLOCKER: unauthorized phase executed" >&2
    exit 1
  fi
}

echo "=== CASE 6: SSD API / NORMAL START WITHOUT INHIBITOR ==="
root_action 'rm -- /state/maintenance.inhibit'
create_ssd_actor ssd-update-startup 0 node dist/main.js
run_ssd_actor
test "$EXIT_CODE" = 0
printf '%s\n' "$OUT" | grep -Fxq SSD_MIGRATIONS_FENCED
printf '%s\n' "$OUT" | grep -Fxq SSD_API_FENCED
docker rm "$CID" >/dev/null
CID=""
root_action 'umask 077; printf "homecloud-maintenance-v1\n" > /state/maintenance.inhibit'

echo "=== CASE 7: SSD API / MATCHING GRANT / REAL INHERITED FLOCK ==="
create_ssd_actor ssd-update-startup 0 node dist/main.js
issue_fixture_grant
FIRST_GRANT="$GRANT"
run_ssd_actor
test "$EXIT_CODE" = 0
printf '%s\n' "$OUT" | grep -Fxq SSD_MIGRATIONS_FENCED
printf '%s\n' "$OUT" | grep -Fxq SSD_API_FENCED
# Keep the old inode to prove it cannot authorize a different container.
stop_fixture_holder
docker rm "$CID" >/dev/null
CID=""

echo "=== CASE 8: SSD API / FOREIGN CONTAINER GRANT REFUSED BY GATE ==="
create_ssd_actor ssd-update-startup 0 node dist/main.js
run_ssd_actor
refused_ssd_actor SSD_GATE_REFUSED
docker rm "$CID" >/dev/null
CID=""

echo "=== CASE 9: SSD API / FOREIGN GRANT REFUSED BY SUPERVISOR ==="
create_ssd_actor supervisor-only 0 node dist/main.js
run_ssd_actor
refused_ssd_actor "Maintenance startup is inhibited"
docker rm "$CID" >/dev/null
CID=""
root_action "rm -- /state/$FIRST_GRANT"

echo "=== CASE 10: OPERATOR CLI / MATCHING GRANT DOES NOT AUTHORIZE ==="
create_ssd_actor supervisor-only 0 node ./node_modules/typeorm/cli.js migration:run -d dist/data-source.js --transaction all
issue_fixture_grant
run_ssd_actor
refused_ssd_actor "Maintenance startup is inhibited"
docker rm "$CID" >/dev/null
CID=""
stop_fixture_holder
root_action "rm -- /state/$GRANT"

echo "=== CASE 11: GRANT FOR REPLACED INHIBITOR REFUSED ==="
create_ssd_actor ssd-update-startup 0 node dist/main.js
issue_fixture_grant
root_action 'umask 077; printf "homecloud-maintenance-v1\n" > /state/maintenance.next; mv /state/maintenance.next /state/maintenance.inhibit'
run_ssd_actor
refused_ssd_actor SSD_GATE_REFUSED
docker rm "$CID" >/dev/null
CID=""
stop_fixture_holder
root_action "rm -- /state/$GRANT"

verify_refusal_after_first_phase() {
  local way="$1" ready=0 i
  create_ssd_actor ssd-update-startup 1 node dist/main.js
  issue_fixture_grant
  docker start "$CID" >/dev/null
  for i in $(seq 1 100); do
    if docker logs "$CID" 2>&1 | grep -Fxq SSD_MIGRATIONS_FENCED; then
      ready=1
      break
    fi
    sleep 0.1
  done
  test "$ready" = 1
  if [ "$way" = unlink ]; then
    root_action "rm -- /state/$GRANT"
  else
    # The same container sees exactly the same inode, but no host holder.
    stop_fixture_holder
    root_action "test -f /state/$GRANT"
  fi
  EXIT_CODE="$(docker wait "$CID")"
  OUT="$(docker logs "$CID" 2>&1)"
  printf '%s\n' "$OUT"
  test "$EXIT_CODE" = 1
  printf '%s\n' "$OUT" | grep -Fq "Maintenance startup is inhibited"
  printf '%s\n' "$OUT" | grep -Fxq SSD_MIGRATIONS_FENCED
  printf '%s\n' "$OUT" | grep -Fxq SSD_GRANT_REVOKED
  if printf '%s\n' "$OUT" | grep -Fxq SSD_API_FENCED; then
    echo "BLOCKER: API started after revocation" >&2
    exit 1
  fi
  docker rm "$CID" >/dev/null
  CID=""
  if [ "$way" = unlink ]; then
    stop_fixture_holder
  else
    root_action "rm -- /state/$GRANT"
  fi
}

echo "=== CASE 12: GRANT REVOKED BETWEEN MIGRATIONS AND API ==="
verify_refusal_after_first_phase unlink

echo "=== CASE 13: HOST DIED WITHOUT REMOVING GRANT BETWEEN MIGRATIONS AND API ==="
verify_refusal_after_first_phase crash

echo "=== PASS: 13/13 MAINTENANCE SUPERVISOR SCENARIOS ==="
