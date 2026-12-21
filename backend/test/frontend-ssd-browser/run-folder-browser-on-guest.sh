#!/usr/bin/env bash
# Run only INSIDE a disposable, provisioned Linux guest. Never mount host disks here.
set -euo pipefail
umask 077
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.."
REPO=$(pwd -P)
: "${HOMECLOUD_FOLDER_TEST_SHA:?Pass the exact authorized fixture source SHA}"
: "${HOMECLOUD_BROWSER_WORKDIR:?Pass a new temporary directory outside source}"
: "${HOMECLOUD_PLAYWRIGHT_DIR:?Pass a pinned local Playwright module}"
: "${HOMECLOUD_FOLDER_GUEST_MARK:?Pass the fixture mount ownership nonce}"
[[ $(uname -s) = Linux && $EUID -ne 0 ]]
[[ "$HOMECLOUD_FOLDER_TEST_SHA" =~ ^[0-9a-f]{40}$ ]]
[[ $(git rev-parse HEAD) = "$HOMECLOUD_FOLDER_TEST_SHA" ]]
git diff --exit-code HEAD >/dev/null
test -z "$(git status --porcelain --untracked-files=normal)"
[[ "$HOMECLOUD_FOLDER_GUEST_MARK" =~ ^[0-9a-f]{32}$ ]]
[[ "$HOMECLOUD_BROWSER_WORKDIR" = /* && ! -e "$HOMECLOUD_BROWSER_WORKDIR" ]]
WORK_PARENT=$(realpath -e "$(dirname -- "$HOMECLOUD_BROWSER_WORKDIR")")
[[ "$WORK_PARENT" != "$REPO" && "$WORK_PARENT/" != "$REPO/"* ]]
[[ ! -v DOCKER_HOST && ! -v DOCKER_CONTEXT ]]
DOCKER_BIN=$(type -P docker)
[[ "$DOCKER_BIN" = /* && -S /var/run/docker.sock ]]
docker() { "$DOCKER_BIN" --host unix:///var/run/docker.sock "$@"; }
docker info --format '{{json .SecurityOptions}}' | grep -v '"name=rootless"' >/dev/null

# Three roots prepared and labelled by the guest provisioner, not user-supplied arbitrary mounts.
MOUNTS="/mnt/hc-folder-qa-$HOMECLOUD_FOLDER_GUEST_MARK"
[[ $(realpath -e "$MOUNTS") = "$MOUNTS" ]]
DEVICE_LIST=()
for role in hdd ssd postgres; do
  mount="$MOUNTS/$role"
  [[ $(realpath -e "$mount") = "$mount" ]]
  [[ -f "$mount/hc-fixture-owned" && ! -L "$mount/hc-fixture-owned" ]]
  [[ $(cat "$mount/hc-fixture-owned") = "homecloud-folder-qa:$HOMECLOUD_FOLDER_GUEST_MARK:$role" ]]
  read -r type device < <(findmnt -rn -M "$mount" -o FSTYPE,MAJ:MIN)
  [[ "$type" = ext4 || "$type" = xfs ]]
  [[ "$device" =~ ^[0-9]+:[0-9]+$ ]]
  DEVICE_LIST+=("$device")
  [[ ! -e "$mount/data" && ! -L "$mount/data" ]]
done
test "$(printf '%s\n' "${DEVICE_LIST[@]}" | sort -u | wc -l)" -eq 3
mkdir -m 700 -- "$HOMECLOUD_BROWSER_WORKDIR"
WORK=$(realpath -e "$HOMECLOUD_BROWSER_WORKDIR")
[[ "$WORK/" != "$REPO/"* ]]
export HOMECLOUD_BROWSER_WORKDIR="$WORK"
for role in hdd ssd postgres; do mkdir -m 700 -- "$MOUNTS/$role/data"; done

PG_IMAGE=$(awk '$1 == "image:" && $2 ~ /^ghcr.io\/sv3t0v1k\/homecloud-sec02c-postgres@sha256:/ {print $2; exit}' docker-compose.production.yml)
[[ "$PG_IMAGE" =~ ^ghcr[.]io/sv3t0v1k/homecloud-sec02c-postgres@sha256:[0-9a-f]{64}$ ]]
# Builds use the committed native Dockerfile pins and package lockfiles, never signed publishing.
ID="hc-folder-ssd-$(openssl rand -hex 5)"
BASE_IMG="$ID-backend:local"
WEB_IMG="$ID-frontend:local"
NET="$ID-net"
DB="$ID-db"
API="$ID-api"
EXTRACT="$ID-extract"
RELAY_PID=""
CLEAN_NET=0; CLEAN_DB=0; CLEAN_API=0; CLEAN_EXTRACT=0; CLEAN_BACKEND=0; CLEAN_FRONTEND=0
cleanup() {
  set +e
  if [[ -n "$RELAY_PID" ]]; then kill "$RELAY_PID" >/dev/null 2>&1; wait "$RELAY_PID" >/dev/null 2>&1; fi
  [[ "$CLEAN_API" = 0 ]] || docker rm -f "$API" >/dev/null 2>&1
  [[ "$CLEAN_DB" = 0 ]] || docker rm -f "$DB" >/dev/null 2>&1
  [[ "$CLEAN_EXTRACT" = 0 ]] || docker rm -f "$EXTRACT" >/dev/null 2>&1
  [[ "$CLEAN_NET" = 0 ]] || docker network rm "$NET" >/dev/null 2>&1
  [[ "$CLEAN_FRONTEND" = 0 ]] || docker image rm "$WEB_IMG" >/dev/null 2>&1
  [[ "$CLEAN_BACKEND" = 0 ]] || docker image rm "$BASE_IMG" >/dev/null 2>&1
  rm -f -- "$WORK/folder-fixture-private.json"
  # Mounted data belong to the VM provisioner and survive for inspection
  # until that owned VM is destroyed. Never rm -rf a mount.
}
trap cleanup EXIT
node --test backend/test/frontend-ssd-browser/{folder-hdd-proof,folder-private-relay,folder-api-bootstrap}.test.cjs
docker build --target builder --label "io.homecloud.folder-qa.source=$HOMECLOUD_FOLDER_TEST_SHA" -t "$BASE_IMG" backend
CLEAN_BACKEND=1
# Exact runtime image, cwd and UID; no mounts, network, DB or credentials.
docker run --rm --network none --read-only --user 1001:1001 \
  --cap-drop ALL --security-opt no-new-privileges --entrypoint node "$BASE_IMG" -e '
    const assert=require("node:assert/strict"), fs=require("node:fs");
    assert.equal(process.cwd(),"/app"); assert.equal(process.getuid(),1001);
    for(const dir of ["/app","/app/test","/app/test/frontend-ssd-browser","/app/dist"]) {
      const mode=fs.lstatSync(dir);
      assert.ok(mode.isDirectory()&&(mode.mode&0o022)===0);
      fs.accessSync(dir,fs.constants.X_OK);
    }
    for(const file of ["test/frontend-ssd-browser/server.cjs","test/frontend-ssd-browser/folder-api-bootstrap.cjs",
      "test/frontend-ssd-browser/folder-hdd-proof.cjs","dist/data-source.js","native/secure-fs.node"]) {
      const mode=fs.lstatSync(file);
      assert.ok(mode.isFile()&&(mode.mode&0o022)===0);
      fs.accessSync(file,fs.constants.R_OK);
    }
    for(const pkg of ["reflect-metadata","express","typeorm","@nestjs/core"]) require.resolve(pkg);
    console.log("FIXTURE_IMAGE_UID1001_PREFLIGHT_PASS");
  '
docker build --target builder --label "io.homecloud.folder-qa.source=$HOMECLOUD_FOLDER_TEST_SHA" -t "$WEB_IMG" frontend
CLEAN_FRONTEND=1
[[ $(docker image inspect -f '{{index .Config.Labels "io.homecloud.folder-qa.source"}}' "$BASE_IMG") = "$HOMECLOUD_FOLDER_TEST_SHA" ]]
[[ $(docker image inspect -f '{{index .Config.Labels "io.homecloud.folder-qa.source"}}' "$WEB_IMG") = "$HOMECLOUD_FOLDER_TEST_SHA" ]]
docker create --name "$EXTRACT" "$WEB_IMG" sh -c 'exit 0' >/dev/null
CLEAN_EXTRACT=1
mkdir "$WORK/candidate-dist"
docker cp "$EXTRACT:/app/dist/." "$WORK/candidate-dist/"
test -f "$WORK/candidate-dist/index.html"
chmod -R a+rX -- "$WORK/candidate-dist"
docker pull "$PG_IMAGE"
docker network create --internal "$NET" >/dev/null
CLEAN_NET=1
# No privileged workload. Only temporary, marker-owned HDD and SSD roots
# receive one chown inside a throwaway setup container.
docker run --rm --network none \
  --mount "type=bind,source=$MOUNTS/hdd/data,target=/storage" \
  --mount "type=bind,source=$MOUNTS/ssd/data,target=/ssd" \
  --entrypoint sh "$BASE_IMG" -c 'chmod 700 /storage /ssd && chown 1001:1001 /storage /ssd'
# The pinned entrypoint chowns PGDATA, not its bind-mounted parent.
# Give only the image's postgres account traversal on the fresh 0700 parent.
[[ -d "$MOUNTS/postgres/data" && ! -L "$MOUNTS/postgres/data" ]]
docker run --rm --network none --read-only --user 0:0 --cap-drop ALL \
  --cap-add CHOWN --cap-add DAC_OVERRIDE --security-opt no-new-privileges \
  --mount "type=bind,source=$MOUNTS/postgres/data,target=/fixture-pg-parent" \
  --entrypoint sh "$PG_IMAGE" -eu -c '
    uid=$(id -u postgres); gid=$(id -g postgres)
    case "$uid" in ""|0|*[!0-9]*) exit 1;; esac
    case "$gid" in ""|0|*[!0-9]*) exit 1;; esac
    p=/fixture-pg-parent
    test "$(stat -c %a "$p")" = 700
    test -z "$(ls -A "$p")"
    chown -- "$uid:$gid" "$p"
    test "$(stat -c %a:%u:%g "$p")" = "700:$uid:$gid"
  '
PASSWORD=$(openssl rand -hex 24)
CONTROL=$(openssl rand -hex 24)
docker run -d --name "$DB" --network "$NET" --network-alias fixture-db \
  --mount "type=bind,source=$MOUNTS/postgres/data,target=/var/lib/postgresql/data" \
  -e PGDATA=/var/lib/postgresql/data/pgdata -e POSTGRES_DB=frontend_ssd_fixture \
  -e POSTGRES_USER=fixture -e POSTGRES_PASSWORD="$PASSWORD" "$PG_IMAGE" >/dev/null
CLEAN_DB=1
postgres_state() {
  local state
  state=$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$DB")
  [[ "$state" == "running 0 false" ]] || { echo "Fixture PostgreSQL exited before readiness" >&2; return 1; }
}
for attempt in {1..120}; do
  postgres_state
  if docker exec "$DB" pg_isready -h 127.0.0.1 -U fixture -d frontend_ssd_fixture >/dev/null 2>&1; then break; fi
  sleep 1
done
postgres_state
docker exec "$DB" pg_isready -h 127.0.0.1 -U fixture -d frontend_ssd_fixture >/dev/null
mapfile -t PG_MOUNTS < <(docker exec "$DB" awk '$5=="/var/lib/postgresql/data" {for(i=6;i<NF;i++) if($i=="-" && ($(i+1)=="ext4" || $(i+1)=="xfs")) print $3}' /proc/self/mountinfo)
[[ "${#PG_MOUNTS[@]}" = 1 && "${PG_MOUNTS[0]}" = "${DEVICE_LIST[2]}" ]]
docker run -d --name "$API" --network "$NET" --user 1001:1001 \
  --mount "type=bind,source=$MOUNTS/hdd/data,target=/storage" \
  --mount "type=bind,source=$MOUNTS/ssd/data,target=/ssd" \
  --mount "type=bind,source=$WORK/candidate-dist,target=/candidate-dist,readonly" \
  --mount "type=bind,source=$WORK/candidate-dist,target=/baseline-dist,readonly" \
  -e HOMECLOUD_BROWSER_FIXTURE=1 -e HOMECLOUD_FOLDER_DUAL_DISK_FIXTURE=1 \
  -e FIXTURE_SSD=true -e FIXTURE_CONTROL_KEY="$CONTROL" -e FIXTURE_PG_DEVICE="${PG_MOUNTS[0]}" \
  -e DATABASE_URL="postgresql://fixture:$PASSWORD@fixture-db:5432/frontend_ssd_fixture" \
  -e STORAGE_PATH=/storage -e UPLOAD_SSD_PATH=/ssd -e UPLOAD_SSD_RECOVERY_MODE=manual \
  -e FRONTEND_URL=http://localhost --entrypoint node "$BASE_IMG" test/frontend-ssd-browser/server.cjs >/dev/null
CLEAN_API=1
unset PASSWORD
# Internal Docker bridges need no published ports. Use the exact private API endpoint.
API_ID=$(docker inspect -f '{{.Id}}' "$API")
# Record only bounded health status; never inspect container environment or logs.
api_bootstrap_verdict() {
  # Docker cp addresses only this owned container and one fixed marker.
  # It also works after the process has exited. No docker logs are exported.
  docker cp "$API:/tmp/folder-api-bootstrap-verdict" "$WORK/api-bootstrap-verdict" >/dev/null 2>&1 || :
}
api_state() {
  local state exit_value
  state=$(docker inspect -f '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}' "$API")
  case "$state" in
    "running 0 false") return 0 ;;
    "exited "*" true"|"dead "*" true") printf '%s\n' oom > "$WORK/api-verdict" ;;
    "exited "*" false"|"dead "*" false") printf '%s\n' exited > "$WORK/api-verdict" ;;
    *) printf '%s\n' unavailable > "$WORK/api-verdict" ;;
  esac
  if [[ "$state" =~ ^(exited|dead)\ ([0-9]{1,3})\ (true|false)$ ]]; then
    exit_value=${BASH_REMATCH[2]}
    printf '%s\n' "$exit_value" > "$WORK/api-exit"
  fi
  api_bootstrap_verdict
  return 1
}
api_state
docker network inspect -f '{"Name":{{json .Name}},"Id":{{json .Id}},"Driver":{{json .Driver}},"Internal":{{json .Internal}},"IPAM":{{json .IPAM}},"Containers":{{json .Containers}}}' "$NET" > "$WORK/relay-network.json"
docker inspect -f '{"Id":{{json .Id}},"Ports":{{json .HostConfig.PortBindings}},"Networks":{{json .NetworkSettings.Networks}}}' "$API" > "$WORK/relay-container.json"
node backend/test/frontend-ssd-browser/folder-private-relay.cjs "$WORK/relay-network.json" "$WORK/relay-container.json" "$API_ID" "$NET" "$WORK/relay-port" "$WORK/relay-verdict" &
RELAY_PID=$!
for attempt in {1..30}; do
  [[ ! -s "$WORK/relay-port" ]] || break
  api_state
  kill -0 "$RELAY_PID"
  sleep 0.1
done
PORT_LINE=$(cat "$WORK/relay-port")
[[ "$PORT_LINE" =~ ^127[.]0[.]0[.]1:[0-9]+$ ]]
URL="http://$PORT_LINE"
for attempt in {1..120}; do
  api_state
  if curl --noproxy '*' --proto '=http' -fsS --max-time 2 "$URL/login" >/dev/null 2>&1; then break; fi
  sleep 1
done
if ! curl --noproxy '*' --proto '=http' -fsS --max-time 2 "$URL/login" >/dev/null; then
  api_state
  api_bootstrap_verdict
  exit 1
fi
TEST_ID="$ID" TEST_URL="$URL" TEST_CONTROL="$CONTROL" node -e '
  const fs=require("node:fs"),path=require("node:path"),e=process.env;
  fs.writeFileSync(path.join(e.HOMECLOUD_BROWSER_WORKDIR,"folder-fixture-private.json"),JSON.stringify({
    id:e.TEST_ID,url:e.TEST_URL,mode:"disposable-dual-filesystem",controlKey:e.TEST_CONTROL,
  }),{mode:0o600,flag:"wx"});
'
unset CONTROL
node backend/test/frontend-ssd-browser/folder-browser.cjs
grep -F '"ok": true' "$WORK/folder-browser-result.json"
