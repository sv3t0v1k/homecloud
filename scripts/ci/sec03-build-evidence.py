#!/usr/bin/env python3
"""Bind the controlled SEC-03 build to exact recipes and OCI archive bytes."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tarfile


ROLES = frozenset(("postgres", "ingress", "buildkit", "gitleaks", "compose"))
ROOT = Path(__file__).resolve().parents[2]

RECIPE_PATHS = frozenset((
    'ops/postgres/sec02/Dockerfile',
    'ops/postgres/sec02/build-gosu.sh',
    'ops/postgres/sec02/prepare-context.sh',
    'scripts/ci/buildkit/Dockerfile',
    'scripts/ci/buildkit/build-runc.sh',
    'scripts/ci/buildkit/build.sh',
    'scripts/ci/buildkit/buildkit/go.mod',
    'scripts/ci/buildkit/buildkit/go.sum',
    'scripts/ci/buildkit/cni/go.mod',
    'scripts/ci/buildkit/cni/go.sum',
    'scripts/ci/buildkit/runc/Dockerfile',
    'scripts/ci/buildkit/runc/builder-packages.txt',
    'scripts/ci/buildkit/runc/go.mod',
    'scripts/ci/buildkit/runc/go.sum',
    'scripts/ci/buildkit/runc/source.lock.json',
    'scripts/ci/buildkit/source.lock.json',
    'scripts/ci/compose/Dockerfile',
    'scripts/ci/compose/build.sh',
    'scripts/ci/compose/go.mod',
    'scripts/ci/compose/go.sum',
    'scripts/ci/compose/source.lock.json',
    'scripts/ci/gitleaks/Dockerfile',
    'scripts/ci/gitleaks/build.sh',
    'scripts/ci/gitleaks/go.mod',
    'scripts/ci/gitleaks/go.sum',
    'scripts/ci/gitleaks/source.lock.json',
    'scripts/ci/ingress/Dockerfile',
))


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def verify_recipes(root, expected):
    if set(expected) != RECIPE_PATHS:
        raise ValueError("recipe count mismatch")
    for name, sha in expected.items():
        path = root / name
        if (not re.fullmatch(r"[0-9a-f]{64}", sha) or path.is_symlink()
                or not path.is_file() or sha256_file(path) != sha):
            raise ValueError("recipe mismatch: " + name)


def inspect_archive(path):
    with tarfile.open(path, "r") as archive:
        names = archive.getnames()
        if len(names) != len(set(names)) or any(name.startswith("/") or ".." in Path(name).parts for name in names):
            raise ValueError("unsafe or duplicate archive member")

        def blob(name, expected=None):
            member = archive.getmember(name)
            if not member.isfile():
                raise ValueError("not a regular blob")
            with archive.extractfile(member) as stream:
                data = stream.read()
            if expected is not None and hashlib.sha256(data).hexdigest() != expected:
                raise ValueError("OCI blob digest mismatch: " + name)
            return data

        index = json.loads(blob("index.json"))
        manifests = index.get("manifests")
        if not isinstance(manifests, list) or len(manifests) != 1:
            raise ValueError("one OCI image manifest required")
        descriptor = manifests[0]
        platform = descriptor.get("platform", {})
        if platform.get("os") != "linux" or platform.get("architecture") != "amd64":
            raise ValueError("OCI platform mismatch")
        def read_digest(value):
            if not isinstance(value, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", value):
                raise ValueError("invalid OCI digest")
            return blob("blobs/sha256/" + value[7:], value[7:])
        manifest = json.loads(read_digest(descriptor.get("digest")))
        config = json.loads(read_digest(manifest["config"]["digest"]))
        if config.get("os") != "linux" or config.get("architecture") != "amd64":
            raise ValueError("OCI config platform mismatch")
        if not manifest.get("layers"):
            raise ValueError("empty OCI layers")
        for layer in manifest["layers"]:
            read_digest(layer["digest"])
    return {"manifest_digest": descriptor["digest"],
            "archive_sha256": sha256_file(path), "platform": "linux/amd64"}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--role", choices=sorted(ROLES), required=True)
    parser.add_argument("--source", required=True)
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--expected", type=Path)
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9a-f]{40}", args.source):
        raise ValueError("invalid source commit")
    if subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip() != args.source:
        raise ValueError("checkout/source mismatch")
    lock = json.loads((ROOT / "scripts/ci/sec03-recipes.lock.json").read_text())
    if (lock.get("schema") != 1
            or lock.get("platform") != "linux/amd64"
            or lock.get("status") != "RECIPES_PREPARED"
            or lock.get("active_production_lock") is not False
            or lock.get("release_authorized") is not False):
        raise ValueError("invalid SEC-03 recipe lock")
    recipes = lock["recipe_sha256"]
    verify_recipes(ROOT, recipes)
    result = {"schema": 1, "role": args.role, "source_commit": args.source,
              "recipe_sha256": recipes}
    if args.archive:
        result.update(inspect_archive(args.archive))
    if args.expected and result != json.loads(args.expected.read_text()):
        raise ValueError("build evidence mismatch")
    if args.output:
        args.output.write_text(json.dumps(result, sort_keys=True, indent=2) + "\n")
    print("SEC03_BUILD_EVIDENCE_PASS", args.role, result.get("manifest_digest", "recipes"))


if __name__ == "__main__":
    main()
