#!/bin/sh
# На отдельном native Linux amd64 host. Только новые ephemeral QA ресурсы.
# Никаких checkout, установок, смонтированных production данных или Docker socket внутри.
set -eu
PHASE=${4:-all}
case "$PHASE" in all|application) ;; *) echo 'Unknown QA phase' >&2; exit 1 ;; esac
[ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ]
RUNTIME=$(docker image inspect --format '{{.Id}}' "${1:?runtime image}")
BUILDER=$(docker image inspect --format '{{.Id}}' "${2:?builder image}")
POSTGRES=$(docker image inspect --format '{{.Id}}' "${3:?postgres image}")
for artifact in "$RUNTIME" "$BUILDER" "$POSTGRES"; do
  [ "$(docker image inspect --format '{{.Architecture}}' "$artifact")" = amd64 ]
done
TAG=hc-preview-qa-$(openssl rand -hex 5)
NET=$TAG-net
DB=$TAG-db
WORKER=$TAG-worker
BACKEND=$TAG-api
VOLUME=$TAG-ipc
PASSWORD=$(openssl rand -hex 24)
cleanup() {
  docker rm -f -v "$BACKEND" "$WORKER" "$DB" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
printf 'native-host=%s runtime=%s builder=%s postgres=%s\n' "$(uname -srm)" "$RUNTIME" "$BUILDER" "$POSTGRES"
# ОС/sandbox и реальный worker отдельно от его API-клиента.
if [ "$PHASE" = all ]; then
# Только этот disposable QA-controller имеет root для компиляции probe и смены UID.
# Настоящий worker ниже всегда UID1001/cap_drop ALL, без root или probe executable.
docker run --rm --platform linux/amd64 --network none --security-opt no-new-privileges:true \
  --cpus 1 --memory 256m --pids-limit 32 -e HC_PREVIEW_HELPER_QA_CONTAINER=1 \
  --entrypoint node "$BUILDER" /app/test/preview-decoder-native.cjs
for suite in preview-sandbox.cjs preview-dimensions.cjs isolated-preview-runtime.cjs; do
  docker run --rm --platform linux/amd64 --network none --read-only --user 1001:65533 \
    --cap-drop ALL --security-opt no-new-privileges:true --cpus 1 --memory 256m --memory-swap 256m --pids-limit 32 \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,size=33554432,mode=1777 \
    --tmpfs /run/homecloud-preview:rw,noexec,nosuid,nodev,size=1048576,uid=1001,gid=65533,mode=0700 \
    --entrypoint node "$BUILDER" "/app/test/$suite"
done

# Native storage authority, bounded I/O and worker lifecycle.
docker run --rm --platform linux/amd64 --network none --read-only --user 1001:65533 \
  --cap-drop ALL --security-opt no-new-privileges:true \
  --cpus 2 --memory 768m --pids-limit 128 \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=67108864,mode=1777 \
  --tmpfs /storage:rw,noexec,nosuid,nodev,size=67108864,uid=1001,gid=65533,mode=0700 \
  --entrypoint node "$BUILDER" \
  --test --test-timeout=20000 /app/test/preview-io-native.cjs
fi
docker network create --internal "$NET" >/dev/null
docker volume create "$VOLUME" >/dev/null
docker run -d --name "$DB" --network "$NET" --network-alias previewdb --cpus 1 --memory 512m \
  --security-opt no-new-privileges:true --tmpfs /var/lib/postgresql/data:rw,size=400m \
  -e POSTGRES_DB=preview_specs -e POSTGRES_USER=postgres -e "POSTGRES_PASSWORD=$PASSWORD" "$POSTGRES" >/dev/null
attempt=0
until docker exec "$DB" pg_isready -U postgres -d preview_specs >/dev/null 2>&1; do
  attempt=$((attempt+1)); [ "$attempt" -lt 60 ]; sleep 1
done
# Неподписанный локальный QA image применяется только здесь, не к установленному TEST.
docker run -d --name "$WORKER" --network none --read-only --user 1001:65533 \
  --cap-drop ALL --security-opt no-new-privileges:true --cpus 1 --memory 256m --memory-swap 256m --pids-limit 32 \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=33554432,mode=700,uid=1001,gid=65533 \
  --mount "type=volume,source=$VOLUME,target=/run/homecloud-preview" \
  --entrypoint node "$RUNTIME" dist/previews/isolated-preview/worker.js >/dev/null
attempt=0
until docker exec "$WORKER" node -e "if(!require('fs').statSync('/run/homecloud-preview/worker.sock').isSocket())process.exit(1)" >/dev/null 2>&1; do
  attempt=$((attempt+1)); [ "$attempt" -lt 30 ] || { docker logs "$WORKER"; exit 1; }; sleep 1
done
docker inspect "$WORKER" --format 'sandbox: user={{.Config.User}} network={{.HostConfig.NetworkMode}} rootfsRO={{.HostConfig.ReadonlyRootfs}} caps={{json .HostConfig.CapDrop}} security={{json .HostConfig.SecurityOpt}} cpu={{.HostConfig.NanoCpus}} memory={{.HostConfig.Memory}} swap={{.HostConfig.MemorySwap}} pids={{.HostConfig.PidsLimit}}'
docker run --rm --name "$BACKEND" --network "$NET" --user 1001:65533 \
  --cpus 1 --memory 768m --security-opt no-new-privileges:true \
  --tmpfs /storage:rw,noexec,nosuid,nodev,size=134217728,uid=1001,gid=65533,mode=0700 \
  --mount "type=volume,source=$VOLUME,target=/run/homecloud-preview,readonly" \
  -e "HOMECLOUD_TEST_DATABASE_URL=postgres://postgres:$PASSWORD@previewdb:5432/preview_specs" \
  --entrypoint node "$BUILDER" /app/test/preview-api-native.cjs
# Итоговая backend-регрессия на той же native архитектуре и точном dependency lock.
docker exec "$DB" createdb -U postgres full_specs
docker run --rm --name "$BACKEND" --network "$NET" --user 1001:65533 \
  --cpus 2 --memory 2304m --security-opt no-new-privileges:true \
  --tmpfs /storage:rw,noexec,nosuid,nodev,size=134217728,uid=1001,gid=65533,mode=0700 \
  -e "HOMECLOUD_TEST_DATABASE_URL=postgres://postgres:$PASSWORD@previewdb:5432/full_specs" \
  --entrypoint npm "$BUILDER" test -- --runInBand
