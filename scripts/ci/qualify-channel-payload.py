#!/usr/bin/env python3
"""Compare already signed TEST/RELEASE runtime payloads, without deploying.

This tool only reads immutable registry metadata. It is not an update receipt,
a publishing command, a channel switch or a substitute for UI acceptance.
"""

import argparse
import copy
import json
from pathlib import Path
import runpy
import sys

import provenance
import release


BOOTSTRAP = runpy.run_path(str(release.ROOT / "deploy/user/bootstrap.py"))
REPO = BOOTSTRAP["REPOSITORY"]
HOST_PATHS = set(BOOTSTRAP["USER_DEPLOYMENT_PATHS"] + BOOTSTRAP["UPGRADE_PATHS"])
MIGRATIONS = "backend/src/migrations/"
DISTRIBUTION_LABELS = {
    "org.opencontainers.image.version": "tag",
    "org.opencontainers.image.revision": "commit",
    "io.homecloud.pair": "commit",
}
MANIFEST_TYPES = {
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
}
INDEX_TYPES = {
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def read_bounded(path, limit):
    with path.open("rb") as stream:
        raw = stream.read(limit + 1)
    require(0 < len(raw) <= limit, "Invalid evidence file size: " + path.name)
    return raw


def verified_locks(args):
    bounds = BOOTSTRAP["MAX_LOCK_BYTES"]
    test, _ = BOOTSTRAP["verify_test_lock"](
        read_bounded(args.test_lock, bounds), read_bounded(args.test_signature, 4096),
        BOOTSTRAP["trusted_test_public_key"](), "test-" + args.test_commit,
    )
    released, _ = BOOTSTRAP["verify_release_lock"](
        read_bounded(args.release_lock, bounds), read_bounded(args.release_signature, 4096),
        args.release_tag,
    )
    release.shape(released)
    require(
        release.SHA.fullmatch(args.test_commit) and release.SHA.fullmatch(args.release_commit)
        and test["commit"] == args.test_commit and released["commit"] == args.release_commit,
        "Expected TEST/RELEASE source revisions do not match signed manifests",
    )
    return test, released


def host_differences(test, released):
    test_files, release_files = test["source_files"], released["source_files"]
    differences = [
        path for path in sorted(HOST_PATHS)
        if path not in test_files or path not in release_files
        or test_files[path] != release_files[path]
    ]

    test_migrations = {path: h for path, h in test_files.items() if path.startswith(MIGRATIONS)}
    release_migrations = {path: h for path, h in release_files.items() if path.startswith(MIGRATIONS)}
    if not test_migrations or test_migrations != release_migrations:
        differences.append("migration source files")
    if not test["schema_migrations"] or test["schema_migrations"] != released["schema_migrations"]:
        differences.append("migration order")
    return differences


def image_payload(registry, lock, role, bound, platform_digest):
    """Check platform and config from the *image index* named by the signed lock."""
    entry = lock["images"][role]
    require(entry["repository"] == "ghcr.io/" + REPO + "/" + role,
            role + ": unexpected image repository")
    require(bound["platform_digest"] == platform_digest, role + ": platform evidence mismatch")

    store = registry(REPO + "/" + role)
    index = store.index(entry["digest"])
    require(index["schemaVersion"] == 2 and index["mediaType"] in INDEX_TYPES,
            role + ": expected OCI image index")
    descriptors = [
        item for item in index["manifests"]
        if item.get("platform", {}).get("os") == "linux"
        and item.get("platform", {}).get("architecture") == "amd64"
    ]
    require(len(descriptors) == 1 and descriptors[0]["digest"] == platform_digest,
            role + ": image index does not bind exactly one qualified platform")
    manifest = store.get(descriptors[0], manifest=True)
    require(manifest["schemaVersion"] == 2 and manifest["mediaType"] in MANIFEST_TYPES,
            role + ": expected OCI platform manifest")
    require(manifest["config"]["digest"] == bound["config_digest"],
            role + ": image configuration differs from signed config digest")

    config = copy.deepcopy(store.get(manifest["config"]))
    require(config.get("os") == "linux" and config.get("architecture") == "amd64",
            role + ": platform config does not match linux/amd64")
    rootfs = config["rootfs"]
    layers = rootfs["diff_ids"]
    require(rootfs["type"] == "layers" and type(layers) is list and bool(layers)
            and all(type(value) is str and provenance.DIGEST.fullmatch(value) for value in layers)
            and len(layers) == len(manifest["layers"]),
            role + ": invalid rootfs layer contract")
    labels = config["config"]["Labels"]
    require(type(labels) is dict and labels.get("io.homecloud.role") == role
            and labels.get("org.opencontainers.image.source") == "https://github.com/" + REPO,
            role + ": repository or role label mismatch")
    # Distribution metadata is allowed to differ only after binding it to each
    # channel's signed identity. Preserve every other config field and label.
    for label, key in DISTRIBUTION_LABELS.items():
        require(labels.get(label) == lock[key], role + ": image label mismatch: " + label)
        del labels[label]
    config.pop("created", None)
    config.pop("history", None)
    return config, manifest["layers"]


def compare_payload(test, released, *, registry=provenance.Registry):
    """Compare two signature/shape-verified locks, not raw user-supplied manifests."""
    require(test["repository"] == released["repository"] == REPO,
            "Unexpected TEST/RELEASE repository")
    require(BOOTSTRAP["deployment_paths"](test) == BOOTSTRAP["deployment_paths"](released),
            "Different installed deployment file inventories")
    differences = host_differences(test, released)

    test_runtime = test["runtime"]
    release_runtime = released["production_qualification"]["runtime"]
    for role in ("postgres", "ingress"):
        for field in ("platform_digest", "config_digest"):
            if test_runtime[role][field] != release_runtime[role][field]:
                differences.append(role + " " + field)

    require(not differences, "Different signed deployment contract: " + ", ".join(differences))

    for role in ("backend", "frontend"):
        test_config, test_layers = image_payload(
            registry, test, role, test_runtime[role], test["images"][role]["platform_digest"],
        )
        release_config, release_layers = image_payload(
            registry, released, role, release_runtime[role],
            released["images"][role]["provenance_verification"]["platform_digest"],
        )
        require(test_layers == release_layers and test_config["rootfs"] == release_config["rootfs"],
                role + ": filesystem layers differ")
        require(test_config == release_config, role + ": runtime configuration differs")

    return {
        "scope": "SIGNED_RUNTIME_PAYLOAD_ONLY",
        "installation_evidence": "NOT_RUN",
        "test_commit": test["commit"],
        "test_manifest_sha256": test["manifest_sha256"],
        "release_commit": released["commit"],
        "release_manifest_sha256": released["manifest_sha256"],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("test-lock", "test-signature", "release-lock", "release-signature"):
        parser.add_argument("--" + name, required=True, type=Path)
    for name in ("test-commit", "release-commit", "release-tag"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    try:
        test, released = verified_locks(args)
        result = compare_payload(test, released)
    except (ValueError, KeyError, TypeError, OSError, BOOTSTRAP["Failure"]) as error:
        print("CHANNEL PAYLOAD NOT QUALIFIED: " + str(error), file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
