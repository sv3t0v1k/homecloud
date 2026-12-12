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
    image='ghcr.io/sv3t0v1k/homecloud-sec02c-gitleaks@sha256:4df3e9ef3c7763fef9c656be10e6135220db04a803bddfc7d0a3200f228a1539'
    binary='/usr/bin/gitleaks'
    expected_sha256='b37d4b1499ebfa3281183e357c21dd8e1f678d9760ff1508a6cab9e1585668ea'
    ;;
  compose)
    image='ghcr.io/sv3t0v1k/homecloud-sec02c-compose@sha256:dc201a5cbe73e689576e0051b8790a7f66edc3a83860a01a2fb9f53cc4e1c474'
    binary='/docker-compose'
    expected_sha256='a9e710eba0ded73a609b47c9c9383711686778acf8aed71407850c14a627287d'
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
