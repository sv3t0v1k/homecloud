#!/usr/bin/env python3
"""Удаление ненужных Node.js-пакетов одноразового publisher runner."""

import hashlib
import json
import os
import platform
import re
import shutil
import stat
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

    roots, links, packages = plan()

    require(roots, "Expected runner package inventory missing")

    provider_before = provider_inventory()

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

    print(json.dumps({
        "removed_roots": [str(p) for p in roots],
        "removed_links": [str(p) for p in links],
        "packages_before": packages,
        "provider_npm_manifests": provider_before,
        "provider_runtime_changed": False,
    }, indent=2))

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
