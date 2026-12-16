#!/bin/sh
set -eu

[ "$#" -eq 2 ] || exit 2
tool=$1
target=$2

case "$tool" in
  trivy)
    image='ghcr.io/aquasecurity/trivy@sha256:2549d88efbca87517ad102cbd43e741624b5ecd04cb86fa17798774f5a80844c'
    binary='/usr/local/bin/trivy'
    expected_sha256='ced1c210b96d6c27142c6d08b2abcd5a818cc3248c9d98deb23e8f93ed39ac37'
    ;;
  gitleaks)
    image='ghcr.io/sv3t0v1k/homecloud-sec02c-gitleaks@sha256:b8f7326f64e0438659ef686ec8d051b2dd5a9a66b89a547bb2b186df90ce2369'
    binary='/usr/bin/gitleaks'
    expected_sha256='08d065b993c8eac08a88c9ab7eaf6589a2b4f0e9e8e34b25998271776c2e2909'
    ;;
  compose)
    image='ghcr.io/sv3t0v1k/homecloud-sec02c-compose@sha256:2da63357be43841221447784d4d12387cca54ee6d5f7f613ef1f36c05a5dbaaf'
    binary='/docker-compose'
    expected_sha256='723f62efe9dfb25a6833a3ec11ebb559caf666d05d901d86cb7e3c0c074895c0'
    ;;
  *)
    echo 'Unsupported scanner' >&2
    exit 2
    ;;
esac

[ -n "$target" ] && [ ! -e "$target" ] && [ ! -L "$target" ]
mkdir -p "$(dirname "$target")"

case "$tool" in
  gitleaks|compose)
    python3 -B "$(dirname "$0")/sec03-provenance.py" --role "$tool" --reference "$image"
    ;;
esac

# Docker validates immutable manifest and layer digests.
docker pull --platform linux/amd64 "$image"
test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" = linux/amd64

container=''
cleanup() {
  if [ -n "$container" ]; then
    docker rm -f "$container" >/dev/null 2>&1 || :
  fi
}
trap cleanup 0
trap 'exit 1' 1 2 3 15

# Never run the scanner image with access to repository, credentials or socket.
container=$(docker create --platform linux/amd64 --entrypoint /bin/true "$image")
[ -n "$container" ]
docker cp "$container:$binary" "$target"
test -f "$target" && test ! -L "$target" && test -x "$target"

# Проверяем квалифицированный бинарник до его исполнения.
if [ -n "$expected_sha256" ]; then
  python3 - "$target" "$expected_sha256" <<'PYHASH'
import hashlib
import sys

digest = hashlib.sha256()
with open(sys.argv[1], "rb") as stream:
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(chunk)

if digest.hexdigest() != sys.argv[2]:
    raise SystemExit("OCI tool binary SHA256 mismatch")
PYHASH
fi

# Reject an unexpected version before executing any security scan.
case "$tool" in
  trivy)
    version=$("$target" --version)
    test "$version" = 'Version: 0.77.0'
    ;;
  gitleaks)
    version=$("$target" version)
    case "$version" in
      8.30.1|v8.30.1) ;;
      *) echo 'Unexpected Gitleaks version' >&2; exit 1 ;;
    esac
    ;;
  compose)
    version=$("$target" version --short)
    test "$version" = '5.8.1'
    ;;
esac

echo "PASS: verified $tool OCI scanner"
