#!/usr/bin/env python3
"""Read-only planner for a disposable TEST Compose override. Does not mount or write."""
import argparse
import datetime
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

KEY = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
UUID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
BASE = Path("/mnt/homecloud-external")
REGISTRY = Path("/mnt/homecloud-guest-registry")


def decode(value):
    return re.sub(r"\\(040|011|012|134)", lambda match: chr(int(match.group(1), 8)), value)


def approved_mount(path, mountinfo):
    items = []
    for line in mountinfo.splitlines():
        left, right = line.split(" - ", 1)
        fields, fs = left.split(), right.split()
        items.append((decode(fields[4]), decode(fields[3]), fs[0], decode(fs[1]), fields[5].split(","), fs[2].split(",")))
    point = str(path)
    matches = [item for item in items if item[0] == point]
    if len(matches) != 1 or any(item[0].startswith(point + "/") for item in items):
        raise ValueError("A single mount without child mounts is required")
    _, fsroot, kind, source, options, super_options = matches[0]
    if kind not in ("ext4", "xfs") or not source.startswith("/dev/"):
        raise ValueError("Only a local ext4 or XFS mount can be enrolled")
    return fsroot, source, kind, "ro" in options or "ro" in super_options


def birthday_ns(value):
    match = re.fullmatch(r"(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))? ([+-]\d{4})", value.strip())
    if not match:
        raise ValueError("The kernel did not provide a precise creation timestamp")
    base = datetime.datetime.strptime(match[1] + " " + match[3], "%Y-%m-%d %H:%M:%S %z")
    return int(base.timestamp()) * 1_000_000_000 + int((match[2] or "").ljust(9, "0"))


def cli_text(command):
    return subprocess.run(command, env={**os.environ, "LC_ALL": "C"}, check=True,
                          capture_output=True, text=True, timeout=8).stdout.strip()


def bind(source, target, read_only):
    return {"type": "bind", "source": str(source), "target": target,
            "read_only": read_only, "bind": {"create_host_path": False}}


def plan(sources, writers, mountinfo=None, registry_uuid=None):
    if not 1 <= len(sources) <= 16 or len(writers) != len(set(writers)):
        raise ValueError("Invalid source or writer count")
    entries, mounts, used = [], [], set()
    mountinfo = mountinfo if mountinfo is not None else Path("/proc/self/mountinfo").read_text()
    for spec in sources:
        key, mark, expected_uuid = spec.partition("=")
        if mark != "=" or not KEY.fullmatch(key) or not UUID.fullmatch(expected_uuid) or key in used:
            raise ValueError("Expected distinct key=filesystem-UUID entries")
        used.add(key)
        path = BASE / key
        metadata = path.lstat()
        if path.resolve(strict=True) != path or not stat.S_ISDIR(metadata.st_mode):
            raise ValueError("Expected a canonical operator mount directory")
        fsroot, source, kind, readonly = approved_mount(path, mountinfo)
        uuid = cli_text(["findmnt", "--noheadings", "--output", "UUID", "--mountpoint", str(path)])
        if uuid.casefold() != expected_uuid.casefold():
            raise ValueError("Mounted filesystem UUID differs from approval")
        if key in writers and readonly:
            raise ValueError("Requested writer is on a read-only mount")
        inode = metadata.st_ino if metadata.st_ino < 2**63 else metadata.st_ino - 2**64
        birth = birthday_ns(cli_text(["stat", "--format", "%w", "--", str(path)]))
        if (path.stat().st_dev, path.stat().st_ino) != (metadata.st_dev, metadata.st_ino):
            raise ValueError("Mount changed during enrollment")
        root = "/external-libraries/" + key
        entries.append(dict(key=key, root=root, source=source, filesystemRoot=fsroot,
                            filesystemType=kind, filesystemUuid=uuid.lower(), device=str(metadata.st_dev),
                            inode=str(inode), birthtimeNs=str(birth)))
        mounts.append(bind(path, root, True))
        if key in writers:
            mounts.append(bind(path, "/external-deposits/" + key, False))
    if not set(writers) <= used:
        raise ValueError("Writer key was not enrolled")
    environment = {
        "HOMECLOUD_EXTERNAL_LIBRARY_SOURCES": json.dumps(entries, separators=(",", ":"), ensure_ascii=True),
        "HOMECLOUD_EXTERNAL_LIBRARY_WRITERS": ",".join(sorted(writers)),
    }
    if registry_uuid is not None:
        if not UUID.fullmatch(registry_uuid):
            raise ValueError("An exact registry filesystem UUID is required")
        metadata = REGISTRY.lstat()
        if (REGISTRY.resolve(strict=True) != REGISTRY or not stat.S_ISDIR(metadata.st_mode)
                or stat.S_IMODE(metadata.st_mode) != 0o700 or metadata.st_uid != 1001):
            raise ValueError("Expected private registry filesystem owned by backend uid 1001")
        fsroot, _, _, readonly = approved_mount(REGISTRY, mountinfo)
        if readonly or fsroot != "/" or any(entry["device"] == str(metadata.st_dev) for entry in entries):
            raise ValueError("Guest registry needs its own writable local filesystem")
        actual = cli_text(["findmnt", "--noheadings", "--output", "UUID", "--mountpoint", str(REGISTRY)])
        if actual.casefold() != registry_uuid.casefold():
            raise ValueError("Guest registry filesystem UUID differs from approval")
        birth = birthday_ns(cli_text(["stat", "--format", "%w", "--", str(REGISTRY)]))
        current = REGISTRY.stat()
        if (current.st_dev, current.st_ino) != (metadata.st_dev, metadata.st_ino) or birth <= 0:
            raise ValueError("Guest registry changed during enrollment")
        environment["HOMECLOUD_EXTERNAL_LINK_REGISTRY"] = json.dumps({
            "device": str(metadata.st_dev), "inode": str(metadata.st_ino), "birthtimeNs": str(birth),
        }, separators=(",", ":"))
        mounts.append(bind(REGISTRY, "/external-link-registry", False))
    return {"services": {"backend": {"environment": environment, "volumes": mounts}}}



def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", action="append", required=True, metavar="KEY=UUID")
    parser.add_argument("--writer", action="append", default=[], metavar="KEY")
    parser.add_argument("--guest-registry", metavar="FILESYSTEM-UUID")
    args = parser.parse_args()
    try:
        print(json.dumps(plan(args.source, args.writer, registry_uuid=args.guest_registry), indent=2))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"External library plan rejected: {type(error).__name__}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
