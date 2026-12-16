#!/usr/bin/env bash
# Same minimization, build, and qualification in RELEASE and tagless preflight.
set -euo pipefail
test "$#" = 1
test "${GITHUB_ACTIONS:-}" = true
test "${RUNNER_ENVIRONMENT:-}" = github-hosted
test "${RUNNER_OS:-}/${RUNNER_ARCH:-}" = Linux/X64
cd "${GITHUB_WORKSPACE:?}"
test "$(git rev-parse HEAD)" = "${GITHUB_SHA:?}"

minimize() {
python3 scripts/ci/minimize-runner.py
set -euo pipefail

sudo --preserve-env=GITHUB_ACTIONS,RUNNER_ENVIRONMENT,ImageOS,ImageVersion,RUNNER_OS,RUNNER_ARCH,GITHUB_RUN_ID,GITHUB_RUN_ATTEMPT,GITHUB_JOB,GITHUB_SHA,GITHUB_WORKSPACE,RUNNER_TEMP \
  /usr/bin/python3 -I -S \
  scripts/ci/minimize-publication.py remove \
  > "$RUNNER_TEMP/sec04-minimization.json"

/usr/bin/python3 -I -S \
  scripts/ci/minimize-publication.py verify

cat "$RUNNER_TEMP/sec04-minimization.json"

}

install() {
set -euo pipefail

test "$RUNNER_ENVIRONMENT" = github-hosted
test "$RUNNER_OS/$RUNNER_ARCH" = Linux/X64
test "$(git rev-parse HEAD)" = "$GITHUB_SHA"

export PATH=/usr/bin:/bin

work="$RUNNER_TEMP/homecloud-publication"
mkdir -p "$work/bin" release-environment

curl --fail --silent --show-error --location \
  --proto '=https' --proto-redir '=https' \
  https://download.docker.com/linux/static/stable/x86_64/docker-29.10.2.tgz \
  -o "$work/docker.tgz"

echo "6813af07af22b513006ef8c5a06ce9de8e19342274fdd300999ebd11ef5501d9  $work/docker.tgz" \
  | sha256sum --check

tar -xOf "$work/docker.tgz" docker/docker > "$work/bin/docker"
chmod 755 "$work/bin/docker"

curl --fail --silent --show-error --location \
  --proto '=https' --proto-redir '=https' \
  https://go.dev/dl/go1.27.5.linux-amd64.tar.gz \
  -o "$work/go.tgz"

echo "174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91  $work/go.tgz" \
  | sha256sum --check

tar -xzf "$work/go.tgz" -C "$work"

export PATH="$work/go/bin:$work/bin:$PATH"
export GOTOOLCHAIN=local GOENV=off GOWORK=off
export GOOS=linux GOARCH=amd64 GOAMD64=v1 CGO_ENABLED=0
export GOPATH="$work/gopath"
export GOBIN="$work/bin"
export GOMODCACHE="$work/modcache"
export GOCACHE="$work/buildcache"
export GOPROXY=https://proxy.golang.org
export GOSUMDB=sum.golang.org
export GOPRIVATE='' GONOSUMDB='' GONOPROXY=''
export GOINSECURE='' GOFLAGS=''
export GOVCS='*:off'

test "$(go env GOVERSION)" = go1.27.5

(
  cd "$work"
  go mod download -json go.podman.io/skopeo@v1.25.1 \
    > "$GITHUB_WORKSPACE/release-environment/skopeo-module.json"

  source=$(python3 -c 'import json,sys; m=json.load(open(sys.argv[1])); assert m["Sum"]=="h1:nBWldHLD/l3CDIDeNb1g65Da52I4YmyUFTbMHBmdJmQ="; assert m["GoModSum"]=="h1:XW7/MBxUWyG3TjQwl7y1dohh5HxOkkC4BaFxQYhCcWs="; print(m["Dir"])' "$GITHUB_WORKSPACE/release-environment/skopeo-module.json")

  cp -R "$source" "$work/skopeo-src"
  cd "$work/skopeo-src"
  chmod u+w . go.mod go.sum

  evidence="$GITHUB_WORKSPACE/release-environment"

  go list -mod=mod -m all > "$evidence/skopeo-modules-before.txt"

  go get github.com/go-jose/go-jose/v4@v4.1.6 golang.org/x/net@v0.64.0

  go build -mod=readonly -trimpath -buildvcs=false \
    -tags 'exclude_graphdriver_btrfs containers_image_openpgp' \
    -o "$work/bin/skopeo" ./cmd/skopeo

  go mod verify
  go list -mod=readonly -m all > "$evidence/skopeo-modules-after.txt"

  cp go.mod "$evidence/skopeo-patched.go.mod"
  cp go.sum "$evidence/skopeo-patched.go.sum"

)

go version -m "$work/bin/skopeo" \
  > release-environment/skopeo-build-info.txt

python3 - <<'PY'
import json
from pathlib import Path

module = json.loads(
    Path("release-environment/skopeo-module.json").read_text()
)
info = Path(
    "release-environment/skopeo-build-info.txt"
).read_text()

assert module["Path"] == "go.podman.io/skopeo"
assert module["Version"] == "v1.25.1"
assert module["Sum"].startswith("h1:")
assert module["GoModSum"].startswith("h1:")
assert not module.get("Error")

assert "go1.27.5" in info
assert "\tmod\tgo.podman.io/skopeo\t" in info
assert "\tdep\tgithub.com/go-jose/go-jose/v4\tv4.1.6\t" in info
assert "\tdep\tgolang.org/x/net\tv0.64.0\t" in info

def graph(name):
    lines = Path("release-environment", name).read_text().splitlines()
    return dict(line.split(maxsplit=1) for line in lines[1:])

before = graph("skopeo-modules-before.txt")
after = graph("skopeo-modules-after.txt")

expected_changes = {
    "github.com/go-jose/go-jose/v4": ("v4.1.5", "v4.1.6"),
    "golang.org/x/crypto": ("v0.58.0", "v0.60.0"),
    "golang.org/x/mod": ("v0.41.0", "v0.42.0"),
    "golang.org/x/net": ("v0.60.0", "v0.64.0"),
    "golang.org/x/sync": ("v0.24.0", "v0.25.0"),
    "golang.org/x/sys": ("v0.49.0", "v0.50.0"),
    "golang.org/x/term": ("v0.47.0", "v0.48.0"),
    "golang.org/x/text": ("v0.43.0", "v0.44.0"),
    "golang.org/x/tools": ("v0.51.0", "v0.52.0"),
}
for module_name, (previous, next_version) in expected_changes.items():
    assert before[module_name] == previous
    before[module_name] = next_version

assert before == after, "Unexpected dependency graph changes"
assert "CGO_ENABLED=0" in info
PY

bash scripts/ci/build-publication-go-tools.sh \
  "$work" "$GITHUB_WORKSPACE/release-environment"
echo "$work/bin" >> "$GITHUB_PATH"

}

qualify() {
set -euo pipefail
export PATH="$RUNNER_TEMP/homecloud-publication/bin:/usr/bin:/bin"
mkdir -p release-environment

for tool in docker gh skopeo trivy; do
  binary="$(command -v "$tool")"

  test "$binary" = \
    "$RUNNER_TEMP/homecloud-publication/bin/$tool"

  LC_ALL=C readelf -lW "$binary" \
    > "release-environment/$tool-elf-program.txt"

  LC_ALL=C readelf -dW "$binary" \
    > "release-environment/$tool-elf-dynamic.txt"

  if grep -Eq '^[[:space:]]*INTERP[[:space:]]' \
    "release-environment/$tool-elf-program.txt"; then
    echo "Dynamic interpreter is not permitted"
    exit 1
  fi

  if grep -Fq '(NEEDED)' \
    "release-environment/$tool-elf-dynamic.txt"; then
    echo "Unexpected dynamic dependency"
    exit 1
  fi
done

python3 -c 'import json,shutil,sys; names=("docker","gh","skopeo"); tools=[dict(id=name,path=shutil.which(name)) for name in names]; assert all(tool["path"] for tool in tools); json.dump(tools,open(sys.argv[1],"w"))' \
  "$RUNNER_TEMP/release-tools.json"

sh scripts/ci/scan-environment.sh \
  "$RUNNER_TEMP/homecloud-publication/bin/trivy" \
  release-images-static none release-environment \
  "$RUNNER_TEMP/release-tools.json"

python3 - <<'PY'
import hashlib
import json
import os
import shutil
from pathlib import Path

evidence = json.loads(
    Path("release-environment/environment.json").read_text()
)

assert evidence["evidence_status"] == "PASS"
assert evidence["environment_id"] == "release-images-static"
assert evidence["source_commit"] == os.environ["GITHUB_SHA"]
assert evidence["github"]["run_id"] == os.environ["GITHUB_RUN_ID"]
assert evidence["github"]["run_attempt"] == os.environ["GITHUB_RUN_ATTEMPT"]

tools = evidence["executed_tools"]
assert len(tools) == 4
assert {tool["id"] for tool in tools} == {
    "docker", "skopeo", "gh", "trivy"
}

for tool in tools:
    actual = Path(tool["real_path"])
    digest = hashlib.sha256(actual.read_bytes()).hexdigest()

    assert digest == tool["sha256"]
    assert digest == tool["postscan_real_sha256"]
    assert digest == tool["postscan_staged_sha256"]

    assert Path(shutil.which(tool["id"])).resolve() == actual

    if tool["id"] == "gh":
        with Path(os.environ["GITHUB_OUTPUT"]).open("a") as out:
            print(f"gh_sha256={digest}", file=out)

print("PUBLICATION_TOOLS_STATIC_PASS")
PY
}

case "$1" in
    minimize) minimize ;;
    install) install ;;
    qualify) qualify ;;
    *) echo 'Unknown publication environment phase' >&2; exit 2 ;;
esac
