#!/usr/bin/env python3
"""Удаление ненужных Node.js-пакетов одноразового publisher runner."""

import hashlib
import json
import os
import platform
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path


def require(condition, message):
    if not condition:
        raise ValueError(message)


def guard():
    require(
        platform.system() == "Linux"
        and platform.machine() == "x86_64"
        and os.environ.get("GITHUB_ACTIONS") == "true"
        and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
        and os.environ.get("ImageOS") == "ubuntu24",
        "Disposable GitHub-hosted Ubuntu runner required",
    )


def ordinary_directory(path):
    for item in (path, *path.parents):
        info = item.lstat()

        require(
            stat.S_ISDIR(info.st_mode)
            and not item.is_symlink(),
            "Unexpected directory boundary: " + str(item),
        )


FORMAT = "homecloud-publication-minimization-v1"

IDENTITY = {
    "run_id": "GITHUB_RUN_ID",
    "run_attempt": "GITHUB_RUN_ATTEMPT",
    "sha": "GITHUB_SHA",
    "job": "GITHUB_JOB",
    "runner_environment": "RUNNER_ENVIRONMENT",
    "runner_os": "RUNNER_OS",
    "runner_arch": "RUNNER_ARCH",
    "image_os": "ImageOS",
    "image_version": "ImageVersion",
}


def allowed_root(path):
    return (
        path == "/usr/local/lib/node_modules"
        or re.fullmatch(
            r"/opt/hostedtoolcache/node/[0-9]+[.][0-9]+[.][0-9]+/x64/lib/node_modules",
            path,
        ) is not None
        or re.fullmatch(
            r"/usr/local/n/versions/node/[0-9]+[.][0-9]+[.][0-9]+/lib/node_modules",
            path,
        ) is not None
    )


def identity():
    result = {
        key: os.environ.get(value)
        for key, value in IDENTITY.items()
    }

    require(all(result.values()), "Missing runner identity")

    require(
        result["runner_environment"] == "github-hosted"
        and result["runner_os"] == "Linux"
        and result["runner_arch"] == "X64"
        and result["image_os"] == "ubuntu24",
        "Unexpected runner identity",
    )

    workspace = Path(os.environ["GITHUB_WORKSPACE"])
    temporary = Path(os.environ["RUNNER_TEMP"])

    for path in (workspace, temporary):
        require(
            str(path).startswith("/home/runner/work/")
            and path.resolve() == path
            and path.is_dir(),
            "Unexpected runner filesystem",
        )

    require(
        not Path("/.dockerenv").exists(),
        "Container execution is not permitted",
    )

    source = subprocess.check_output(
        [
            "/usr/bin/git",
            "-c", "safe.directory=" + str(workspace),
            "-C", str(workspace),
            "rev-parse", "HEAD",
        ],
        text=True,
    ).strip()

    require(
        re.fullmatch(r"[a-f0-9]{40}", source)
        and source == result["sha"],
        "Source identity mismatch",
    )

    return source, result


def require_unmanaged(path):
    result = subprocess.run(
        ["/usr/bin/dpkg-query", "-S", str(path)],
        text=True,
        capture_output=True,
        env={**os.environ, "LC_ALL": "C"},
    )

    require(
        result.returncode == 1
        and not result.stdout.strip()
        and "no path found matching pattern" in result.stderr,
        "Package ownership check refused: " + str(path),
    )


def validate_record(record, source, github):
    require(
        record.get("format") == FORMAT
        and record.get("source_commit") == source
        and record.get("github") == github
        and record.get("status") == "REMOVED_BEFORE_WORKLOAD"
        and record.get("absent_after") is True
        and record.get("rootfs_scope_changed") is False
        and record.get("provider_runtime_changed") is False,
        "Invalid minimization evidence",
    )

    roots = record.get("removed_roots")

    require(
        isinstance(roots, list)
        and bool(roots)
        and all(isinstance(p, str) and allowed_root(p) for p in roots)
        and len(roots) == len(set(roots)),
        "Invalid removed roots",
    )

    providers = record.get("provider_npm_manifests")

    require(
        isinstance(providers, dict)
        and bool(providers)
        and all(
            re.fullmatch(
                r"/opt/runner-cache/externals/node[0-9]+/lib/node_modules/npm/package.json",
                path,
            )
            and isinstance(digest, str)
            and re.fullmatch(r"[a-f0-9]{64}", digest)
            for path, digest in providers.items()
        ),
        "Invalid provider manifest evidence",
    )


def verify_record(record):
    guard()

    source, github = identity()
    validate_record(record, source, github)

    verify()

    require(
        provider_inventory() == record["provider_npm_manifests"],
        "Provider manifest inventory changed",
    )

    for path in record["removed_links"]:
        require(
            not os.path.lexists(path),
            "Removed link reappeared: " + path,
        )

    print("PUBLICATION_MINIMIZATION_EVIDENCE_PASS")


def verify_bound():
    expected_path = (
        str(Path(os.environ["RUNNER_TEMP"],
                 "homecloud-publication", "bin"))
        + ":/usr/bin:/bin"
    )

    require(
        os.environ.get("PATH") == expected_path,
        "Unexpected publication PATH",
    )

    for name in ("node", "npm", "npx", "corepack"):
        require(
            shutil.which(name) is None,
            "Unexpected publication command: " + name,
        )

    path = Path(
        os.environ["RUNNER_TEMP"],
        "sec04-minimization.json",
    )

    require(
        path.is_file() and not path.is_symlink(),
        "Missing minimization evidence",
    )

    record = json.loads(path.read_text())
    verify_record(record)
    return record


def package_roots():
    roots = set()

    system_root = Path("/usr/lib/node_modules")

    require(
        not os.path.lexists(system_root),
        "Unexpected system-managed Node packages",
    )

    local = Path("/usr/local/lib/node_modules")

    if os.path.lexists(local):
        roots.add(local)

    for prefix, pattern in (
        (
            Path("/opt/hostedtoolcache/node"),
            "*/x64/lib/node_modules",
        ),
        (
            Path("/usr/local/n/versions/node"),
            "*/lib/node_modules",
        ),
    ):
        if not os.path.lexists(prefix):
            continue

        ordinary_directory(prefix)

        for root in prefix.glob(pattern):
            version = root.relative_to(prefix).parts[0]

            require(
                re.fullmatch(r"\d+\.\d+\.\d+", version),
                "Unknown Node distribution: " + str(root),
            )

            roots.add(root)

    for root in roots:
        ordinary_directory(root)

    return sorted(roots)


def provider_inventory():
    result = {}

    for path in sorted(
        Path("/opt/runner-cache/externals").glob(
            "node*/lib/node_modules/npm/package.json"
        )
    ):
        result[str(path)] = hashlib.sha256(
            path.read_bytes()
        ).hexdigest()

    return result


def within(path, root):
    return path == root or root in path.parents


def plan():
    roots = package_roots()

    bins = {Path("/usr/local/bin")}

    for root in roots:
        bins.add(root.parent.parent / "bin")

    packages = []
    links = set()

    for root in roots:
        for path in sorted(root.glob("*/package.json")):
            item = json.loads(path.read_text())

            packages.append({
                "path": str(path),
                "name": item.get("name"),
                "version": item.get("version"),
            })

    for directory in sorted(bins):
        if not os.path.lexists(directory):
            continue

        ordinary_directory(directory)

        for entry in directory.iterdir():
            if entry.is_symlink():
                target = entry.resolve(strict=False)

                if any(within(target, root) for root in roots):
                    links.add(entry)

    return roots, sorted(links), packages


def verify():
    require(
        not package_roots(),
        "Standalone global Node packages remain",
    )

    for command in ("npm", "npx", "corepack"):
        require(
            shutil.which(command) is None,
            "Unexpected accessible command: " + command,
        )

    print("STANDALONE_GLOBAL_NODE_PACKAGES_ABSENT")


def remove():
    require(os.geteuid() == 0, "Root required")

    source, github = identity()
    roots, links, packages = plan()

    require(roots, "Expected runner package inventory missing")

    provider_before = provider_inventory()

    require(provider_before, "Provider inventory missing")

    # Complete ownership checks before the first deletion.
    for root in roots:
        require(allowed_root(str(root)), "Unexpected removal target")
        require_unmanaged(root)
        require_unmanaged(str(root) + "/*")

    for path in links:
        require_unmanaged(path)

    for path in links:
        path.unlink()

    for root in roots:
        shutil.rmtree(root)

    require(
        provider_inventory() == provider_before,
        "Provider runtime inventory changed",
    )

    require(
        not package_roots(),
        "Global package removal incomplete",
    )

    record = {
        "format": FORMAT,
        "source_commit": source,
        "github": github,
        "status": "REMOVED_BEFORE_WORKLOAD",
        "absent_after": True,
        "rootfs_scope_changed": False,
        "removed_roots": [str(p) for p in roots],
        "removed_links": [str(p) for p in links],
        "packages_before": packages,
        "provider_npm_manifests": provider_before,
        "provider_runtime_changed": False,
    }

    validate_record(record, source, github)

    print(json.dumps(record, indent=2))

    print("PUBLICATION_MINIMIZATION_PASS", file=sys.stderr)


def main():
    guard()

    require(
        len(sys.argv) == 2
        and sys.argv[1] in ("remove", "verify"),
        "Expected remove or verify",
    )

    if sys.argv[1] == "remove":
        remove()
    else:
        verify()


if __name__ == "__main__":
    main()
