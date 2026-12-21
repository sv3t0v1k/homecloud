#!/usr/bin/env bash
# Build exactly the same published-source Go tools that the release scan will run.
set -euo pipefail

work=$(realpath "${1:?Specify the existing publication work directory}")
evidence=$(realpath "${2:?Specify the existing publication evidence directory}")
test "$(go env GOVERSION)" = go1.27.5
test "$(go env GOOS)/$(go env GOARCH)/$(go env GOAMD64)/$(go env CGO_ENABLED)" = linux/amd64/v1/0
mkdir -p "$work/bin"

build_tool() (
    local name=$1 module=$2 version=$3 source_sum=$4 module_sum=$5
    local go_mod_sha=$6 go_sum_sha=$7 ldflags=$8 source
    cd "$work"
    go mod download -json "$module@$version" > "$evidence/$name-module.json"
    source=$(python3 - "$evidence/$name-module.json" "$module" "$version" "$source_sum" "$module_sum" <<'PY'
import json
from pathlib import Path
import sys
metadata, name, version, checksum, mod_checksum = sys.argv[1:]
m = json.loads(Path(metadata).read_bytes())
if (m.get('Path'), m.get('Version'), m.get('Sum'), m.get('GoModSum')) != (
        name, version, checksum, mod_checksum) or m.get('Error'):
    raise ValueError('Publication Go source checksum mismatch')
print(m['Dir'])
PY
    )
    cp -R "$source" "$work/$name-src"
    cd "$work/$name-src"
    chmod u+w . go.mod go.sum
    go list -mod=mod -m all > "$evidence/$name-modules-before.txt"
    go get golang.org/x/net@v0.64.0
    go list -mod=readonly -m all > "$evidence/$name-modules-after.txt"
    printf '%s  go.mod\n%s  go.sum\n' "$go_mod_sha" "$go_sum_sha" | sha256sum -c -
    cp go.mod "$evidence/$name-patched.go.mod"
    cp go.sum "$evidence/$name-patched.go.sum"
    go build -mod=readonly -trimpath -buildvcs=false -ldflags "$ldflags" \
      -o "$work/bin/$name" "./cmd/$name"
    go mod verify
    go version -m "$work/bin/$name" > "$evidence/$name-build-info.txt"
    python3 - "$evidence/$name-build-info.txt" "$module" <<'PY'
from pathlib import Path
import sys
lines = Path(sys.argv[1]).read_text().splitlines()
if (not lines[0].endswith(': go1.27.5')
        or f'\tmod\t{sys.argv[2]}\t(devel)\t' not in lines
        or not any(line.startswith('\tdep\tgolang.org/x/net\tv0.64.0\t') for line in lines)
        or '\tbuild\tCGO_ENABLED=0' not in lines
        or '\tbuild\tGOOS=linux' not in lines
        or '\tbuild\tGOARCH=amd64' not in lines):
    raise ValueError('Publication Go build information mismatch')
PY
    sha256sum "$work/bin/$name" > "$evidence/$name-executable.sha256"
)

# The gh binary asset still contains x/net 0.63.0; the Trivy asset still
# contains both Go 1.27.4 and x/net 0.62.0. No scanner exclusions are used.
build_tool gh github.com/cli/cli/v2 v2.107.0 \
  'h1:TnphfnQBL1ioCqLxLkAgtAqnJdBZFLe8qpNU4zEATSA=' \
  'h1:BQ+45j+leBHHb3Ng25WNNXEar6RK7GvNfSK++LlDDNs=' \
  1fbab92b037ead8aaacc5c6adce236e886354a19ed4c6c01e88547058cb6f495 \
  8d8f091aa72f6aa74082e890a526782570958308be96d467e0f08248b2502e61 \
  '-s -w -X github.com/cli/cli/v2/internal/build.Version=2.107.0 -X github.com/cli/cli/v2/internal/build.Date=2026-12-10'

build_tool trivy github.com/aquasecurity/trivy v0.77.0 \
  'h1:B3EW+sy125g++U1Qp6L4WUd1Yw4JKMM1KI7hQxH+oIA=' \
  'h1:5WMgMqgGT+eOqlX8euvJPYlBSaQFIHw+6FxlSlLfJV4=' \
  eb64e6ab3b4502b19f3b976c79e217446f1be4a3ab56793d29795fedea7b557a \
  af7e925c381531f2892162d108224cd151ca788ca54fe57e5b1970fad81ca4d2 \
  '-s -w -X github.com/aquasecurity/trivy/pkg/version/app.ver=0.77.0'
