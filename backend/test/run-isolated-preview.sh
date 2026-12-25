#!/bin/sh
# Локальная квалификация, не публикация и не установка TEST/RELEASE.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
: "${PREVIEW_TEST_IMAGE:?Укажите существующий backend-образ с FFmpeg для локальной квалификации}"
IMAGE_ID=$(docker image inspect --format '{{.Id}}' "$PREVIEW_TEST_IMAGE")
ARCH=$(docker image inspect --format '{{.Architecture}}' "$IMAGE_ID")
case "$IMAGE_ID" in sha256:????????????????????????????????????????????????????????????????) ;; *) exit 1 ;; esac
case "$ARCH" in amd64|arm64) ;; *) exit 1 ;; esac
cd "$ROOT/backend"
npm run build
cd "$ROOT"
# Монтируются только собранный модуль и тесты; секреты, repo и storage не передаются.
run() {
  docker run --rm --platform "linux/$ARCH" --network none --read-only \
    --user 1001:65533 --cap-drop ALL --security-opt no-new-privileges:true \
    --cpus 1 --memory 256m --memory-swap 256m --pids-limit 32 \
    --tmpfs /tmp:rw,noexec,nosuid,nodev,size=33554432,mode=1777 \
    --tmpfs /run/homecloud-preview:rw,noexec,nosuid,nodev,size=1048576,uid=1001,gid=65533,mode=0700 \
    --mount "type=bind,src=$ROOT/backend/dist/previews/isolated-preview,dst=/app/dist/previews/isolated-preview,readonly" \
    --mount "type=bind,src=$ROOT/backend/test/$1,dst=/app/test/$1,readonly" \
    --entrypoint node "$IMAGE_ID" "/app/test/$1"
}
run preview-sandbox.cjs
run preview-dimensions.cjs
run isolated-preview-runtime.cjs
# Office uses the same restricted worker and pinned test-only fixture mount.
docker run --rm --platform "linux/$ARCH" --network none --read-only \
  --user 1001:65533 --cap-drop ALL --security-opt no-new-privileges:true \
  --cpus 1 --memory 256m --memory-swap 256m --pids-limit 32 \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=33554432,mode=1777 \
  --tmpfs /run/homecloud-preview:rw,noexec,nosuid,nodev,size=1048576,uid=1001,gid=65533,mode=0700 \
  --mount "type=bind,src=$ROOT/backend/dist/previews/isolated-preview,dst=/app/dist/previews/isolated-preview,readonly" \
  --mount "type=bind,src=$ROOT/backend/test/office-runtime.cjs,dst=/app/test/office-runtime.cjs,readonly" \
  --mount "type=bind,src=$ROOT/backend/test/fixtures/office,dst=/app/test/fixtures/office,readonly" \
  --entrypoint node "$IMAGE_ID" /app/test/office-runtime.cjs --standalone
