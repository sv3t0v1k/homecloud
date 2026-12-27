#!/usr/bin/env python3
"""Restore qualified bind storage under an inherited Linux root fence.

The original storage root inode is never replaced.

Old bytes remain in .restore-swap until a separate, verified
restore completion. Errors preserve all recovery artifacts.
"""

import hashlib
import json
from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tarfile

import recovery_storage as storage


STAGE = ".restore-staging"
SWAP = ".restore-swap"
TEMP = ".tmp"
IDENTITY_MARKER = ".homecloud-storage-identity"
LEGACY_IDENTITY_BYTES = (
    b'{"version":1,"storageLocationId":"f2f5c4b0-8d57-4c49-9f8c-0d095b344601",'
    b'"machineKey":"legacy-storage","mountKey":"legacy-storage"}\n'
)

RESTORE_UID = 1001
RESTORE_GID = 65533


def require(ok, message):
    if not ok:
        raise storage.StorageError(message)


def identity(info):
    return (info.st_dev, info.st_ino)


def digest(stream):
    stream.seek(0)
    h = hashlib.sha256()

    for block in iter(
        lambda: stream.read(1024 * 1024), b""
    ):
        h.update(block)

    stream.seek(0)
    return h.hexdigest()


def mount_path(value):
    """Decode the kernel's mountinfo path escaping."""
    return re.sub(
        r"\\([0-7]{3})",
        lambda match: chr(int(match.group(1), 8)),
        value,
    )


def reject_nested_mounts(root, inventory=None):
    if inventory is None:
        inventory = Path(
            "/proc/self/mountinfo"
        ).read_text()

    for line in inventory.splitlines():
        fields = line.split(" ")

        require(
            len(fields) >= 10 and " - " in line,
            "Invalid host mount inventory",
        )

        mounted = Path(mount_path(fields[4]))

        require(
            root not in mounted.parents,
            "Nested host storage mount refused",
        )


def assert_root(snapshot, fd):
    # Actual kernel lock must already belong to this
    # inherited open-file description.
    storage.backup_fence(snapshot, fd, acquire=False)

    root = Path(snapshot["source"])
    opened = os.fstat(fd)
    visible = root.lstat()

    require(
        root.is_absolute()
        and root.resolve(strict=True) == root
        and stat.S_ISDIR(opened.st_mode)
        and stat.S_ISDIR(visible.st_mode)
        and identity(opened) == identity(visible)
        and opened.st_uid == RESTORE_UID
        and opened.st_gid == RESTORE_GID
        and stat.S_IMODE(opened.st_mode) == 0o700,
        "Invalid restore root identity or ownership",
    )

    reject_nested_mounts(root)

    temporary = root / TEMP
    info = temporary.lstat()

    require(
        stat.S_ISDIR(info.st_mode)
        and not stat.S_ISLNK(info.st_mode)
        and info.st_uid == RESTORE_UID
        and info.st_gid == RESTORE_GID
        and stat.S_IMODE(info.st_mode) == 0o700
        and info.st_dev == opened.st_dev,
        "Unsafe existing upload temporary directory",
    )

    return root


def archive_parts(member):
    name = member.name

    require(
        isinstance(name, str)
        and "\x00" not in name
        and "\\" not in name
        and not name.startswith("/"),
        "Unsafe archive member path",
    )

    if name == ".":
        require(
            member.isdir(),
            "Archive root must be a directory",
        )
        return ()

    if name.startswith("./"):
        name = name[2:]

    if member.isdir():
        name = name.rstrip("/")

    parts = name.split("/")

    require(
        all(part not in ("", ".", "..") for part in parts),
        "Archive traversal or ambiguous path refused",
    )

    first = parts[0]

    if parts == [IDENTITY_MARKER]:
        require(member.isfile(), "Historical identity must be a regular file")
        return tuple(parts)

    require(
        first not in (
            TEMP,
            IDENTITY_MARKER,
        )
        and not first.startswith(".restore-")
        and not first.startswith(".hc-probe-"),
        "Reserved storage path in archive",
    )

    return tuple(parts)


def checked_archive_members(archive):
    """One archive contract for preflight, migration metadata and staging."""
    seen = set()
    for member in archive:
        require(member.isfile() or member.isdir(), "Nonregular archive member refused")
        parts = archive_parts(member)
        require(parts not in seen, "Duplicate archive member refused")
        seen.add(parts)
        historical = parts == (IDENTITY_MARKER,)
        if historical:
            require(
                member.size == len(LEGACY_IDENTITY_BYTES)
                and getattr(member, "sparse", None) is None
                and not any(key.startswith("GNU.sparse") for key in member.pax_headers),
                "Invalid historical identity metadata",
            )
            source = archive.extractfile(member)
            require(source is not None, "Historical identity content unavailable")
            with source:
                require(source.read(1025) == LEGACY_IDENTITY_BYTES,
                        "Unrecognized historical storage identity")
        yield member, parts, historical


def target_identity(root_fd):
    """Historical metadata never enrolls or replaces the current target."""
    fd = os.open(IDENTITY_MARKER, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                 dir_fd=root_fd)
    try:
        before = os.fstat(fd)
        require(
            stat.S_ISREG(before.st_mode) and before.st_nlink == 1
            and before.st_dev == os.fstat(root_fd).st_dev
            and before.st_uid == os.fstat(root_fd).st_uid
            and not before.st_mode & 0o022
            and before.st_size == len(LEGACY_IDENTITY_BYTES),
            "Unsafe target storage identity",
        )
        require(os.read(fd, 1025) == LEGACY_IDENTITY_BYTES,
                "Unrecognized target storage identity")
        after = os.fstat(fd)
        def fingerprint(info):
            return [info.st_dev, info.st_ino, info.st_ctime_ns, info.st_mtime_ns,
                    info.st_size, info.st_mode, info.st_uid, info.st_gid, info.st_nlink]
        require(fingerprint(before) == fingerprint(after)
                and identity(os.stat(IDENTITY_MARKER, dir_fd=root_fd,
                                     follow_symlinks=False)) == identity(after),
                "Target storage identity changed")
        return fingerprint(after)
    finally:
        os.close(fd)


def extract_archive(stream, stage, expected_count):
    """Never call tar.extract or tar.extractall."""
    files = 0
    historical_count = 0

    with tarfile.open(
        fileobj=stream, mode="r:gz"
    ) as archive:

        for member, parts, historical in checked_archive_members(archive):

            if not parts:
                continue

            target = stage.joinpath(*parts)

            if member.isdir():
                target.mkdir(
                    mode=0o700,
                    parents=True,
                    exist_ok=True,
                )
                continue

            files += 1

            require(
                files <= expected_count,
                "Archive file count exceeds metadata",
            )

            if historical:
                historical_count += 1
                continue

            target.parent.mkdir(
                mode=0o700,
                parents=True,
                exist_ok=True,
            )

            source = archive.extractfile(member)

            require(
                source is not None,
                "Archive file content unavailable",
            )

            fd = os.open(
                target,
                os.O_WRONLY | os.O_CREAT
                | os.O_EXCL | os.O_NOFOLLOW,
                0o600,
            )

            with source, os.fdopen(fd, "wb") as output:
                shutil.copyfileobj(
                    source, output, 1024 * 1024
                )

                output.flush()

                require(
                    os.fstat(output.fileno()).st_size
                    == member.size,
                    "Restored file size mismatch",
                )

                os.fchown(
                    output.fileno(),
                    RESTORE_UID,
                    RESTORE_GID,
                )

                os.fchmod(output.fileno(), 0o600)
                os.fsync(output.fileno())

    require(
        files == expected_count,
        "Archive file count differs from metadata",
    )

    # Staging itself remains private/root-owned.
    # Its restored children receive backend ownership.
    for directory, _, _ in os.walk(
        stage, topdown=False, followlinks=False
    ):
        path = Path(directory)

        fd = os.open(
            path,
            os.O_RDONLY | os.O_DIRECTORY
            | os.O_NOFOLLOW | os.O_CLOEXEC,
        )

        try:
            if path != stage:
                os.fchown(
                    fd, RESTORE_UID, RESTORE_GID
                )
                os.fchmod(fd, 0o700)

            os.fsync(fd)
        finally:
            os.close(fd)

    return {"archive_file_count": files,
            "historical_identity_count": historical_count,
            "historical_identity_sha256": (
                hashlib.sha256(LEGACY_IDENTITY_BYTES).hexdigest()
                if historical_count else None
            )}


@contextmanager
def open_restore_archive_input(path, descriptor):
    """Use only the retained readonly ordinary archive, or the legacy path."""
    if descriptor is None:
        require(path is not None,"Missing restore archive input")
        path = Path(path)
        require(path.is_absolute(),"Restore archive path must be absolute")
        fd = os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC)
        with os.fdopen(fd,"rb") as source:
            yield source
        return

    require(path is None and type(descriptor) is int and descriptor > 2
            and fcntl.fcntl(descriptor,fcntl.F_GETFL)&os.O_ACCMODE == os.O_RDONLY,
            "Ordinary restore requires the exact retained read-only archive")
    info = os.fstat(descriptor)
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
            and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) in (0o400,0o600),
            "Unsafe ordinary storage archive descriptor")
    offset = os.lseek(descriptor,0,os.SEEK_CUR)
    try:
        with os.fdopen(os.dup(descriptor),"rb") as source:
            source.seek(0)
            yield source
    finally:
        os.lseek(descriptor,offset,os.SEEK_SET)


def stage_storage(
    snapshot, root_fd, archive_path,
    expected_sha, expected_count, *, archive_descriptor=None,
):
    require(
        snapshot.get("type") == "bind"
        and snapshot.get("target") == "/storage",
        "Restore requires qualified bind storage",
    )

    require(
        isinstance(expected_sha, str)
        and re.fullmatch(
            r"[0-9a-f]{64}", expected_sha
        ) is not None
        and type(expected_count) is int
        and expected_count >= 0,
        "Invalid restore archive metadata",
    )

    root = assert_root(snapshot, root_fd)

    # For ordinary native restore, all extraction starts below the
    # already-fenced directory descriptor, never a reselected visible root.
    stage = (Path("/proc/self/fd") / str(root_fd) if archive_descriptor is not None else root) / STAGE

    for name in (STAGE, SWAP):
        try:
            os.stat(
                name,
                dir_fd=root_fd,
                follow_symlinks=False,
            )
        except FileNotFoundError:
            pass
        else:
            raise storage.StorageError(
                "Retained restore artifacts require operator review"
            )

    with open_restore_archive_input(archive_path,archive_descriptor) as stream:
        original = os.fstat(stream.fileno())

        require(
            stat.S_ISREG(original.st_mode)
            and original.st_nlink == 1
            and not (original.st_mode & 0o022),
            "Unsafe restore archive identity",
        )

        require(
            digest(stream) == expected_sha,
            "Restore archive checksum mismatch",
        )

        # First storage mutation: only after the fence,
        # archive identity and checksum are verified.
        os.mkdir(STAGE, 0o700, dir_fd=root_fd)
        os.fsync(root_fd)

        inventory = extract_archive(
            stream, stage, expected_count
        )

        require(
            digest(stream) == expected_sha,
            "Restore archive changed during extraction",
        )

        observed = os.fstat(stream.fileno())

        require(
            identity(observed) == identity(original)
            and observed.st_size == original.st_size
            and observed.st_mtime_ns ==
                original.st_mtime_ns,
            "Restore archive identity changed",
        )

    assert_root(snapshot, root_fd)
    checkpoint = staged_inventory(snapshot, root_fd)
    checkpoint.update(inventory, archive_sha256=expected_sha)
    if inventory["historical_identity_count"]:
        checkpoint["target_identity"] = target_identity(root_fd)
    return checkpoint


def staged_inventory(snapshot, root_fd):
    """Pin the complete prepared tree, including bytes and inode identities."""
    assert_root(snapshot, root_fd)
    entries = []
    files = 0
    device = os.fstat(root_fd).st_dev

    def walk(parent_fd, name, parts):
        nonlocal files
        fd = os.open(
            name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
            dir_fd=parent_fd,
        )
        try:
            info = os.fstat(fd)
            directory = stat.S_ISDIR(info.st_mode)
            require(directory or stat.S_ISREG(info.st_mode), "Unsafe staged entry")
            require(info.st_dev == device, "Staged device changed")
            if parts:
                require(
                    info.st_uid == RESTORE_UID and info.st_gid == RESTORE_GID
                    and stat.S_IMODE(info.st_mode) == (0o700 if directory else 0o600),
                    "Unsafe staged ownership or mode",
                )
            else:
                require(
                    directory and info.st_uid == os.geteuid()
                    and stat.S_IMODE(info.st_mode) == 0o700,
                    "Unsafe staging root",
                )
            record = [list(parts), list(identity(info)), info.st_mode,
                      info.st_uid, info.st_gid]
            if directory:
                entries.append(record)
                for child in sorted(os.listdir(fd)):
                    walk(fd, child, (*parts, child))
            else:
                require(info.st_nlink == 1, "Staged hardlink refused")
                checksum = hashlib.sha256()
                while True:
                    block = os.read(fd, 1024 * 1024)
                    if not block:
                        break
                    checksum.update(block)
                observed = os.fstat(fd)
                require(
                    (observed.st_size, observed.st_mtime_ns, observed.st_ctime_ns)
                    == (info.st_size, info.st_mtime_ns, info.st_ctime_ns),
                    "Staged file changed during verification",
                )
                record.extend([info.st_size, checksum.hexdigest()])
                entries.append(record)
                files += 1
            require(
                identity(os.stat(name, dir_fd=parent_fd, follow_symlinks=False))
                == identity(info), "Staged entry replaced",
            )
        finally:
            os.close(fd)

    walk(root_fd, STAGE, ())
    return {
        "stage_identity": list(identity(os.stat(
            STAGE, dir_fd=root_fd, follow_symlinks=False))),
        "tree_sha256": hashlib.sha256(
            json.dumps(entries, sort_keys=True).encode("utf8")).hexdigest(),
        "file_count": files,
    }


def verify_staged_storage(snapshot, root_fd, checkpoint):
    require(isinstance(checkpoint, dict), "Missing staged storage checkpoint")
    actual = staged_inventory(snapshot, root_fd)
    historical_count = checkpoint.get("historical_identity_count")
    require(type(historical_count) is int and historical_count in (0, 1)
            and type(checkpoint.get("archive_file_count")) is int
            and checkpoint["archive_file_count"] == actual["file_count"] + historical_count,
            "Prepared archive count changed")
    if historical_count:
        require(checkpoint.get("historical_identity_sha256") ==
                hashlib.sha256(LEGACY_IDENTITY_BYTES).hexdigest()
                and checkpoint.get("target_identity") == target_identity(root_fd),
                "Prepared target identity changed")
    require(
        all(checkpoint.get(key) == value for key, value in actual.items()),
        "Prepared storage identity or content changed",
    )
    return actual


def switch_staged_storage(snapshot, root_fd, checkpoint):
    """Only switch the already validated tree; never extract after SQL restore."""
    verify_staged_storage(snapshot, root_fd, checkpoint)
    assert_root(snapshot, root_fd)
    try:
        os.stat(SWAP, dir_fd=root_fd, follow_symlinks=False)
    except FileNotFoundError:
        pass
    else:
        raise storage.StorageError("Retained restore swap requires operator review")

    os.mkdir(SWAP, 0o700, dir_fd=root_fd)
    os.fsync(root_fd)

    stage_fd = os.open(
        STAGE,
        os.O_RDONLY | os.O_DIRECTORY
        | os.O_NOFOLLOW | os.O_CLOEXEC,
        dir_fd=root_fd,
    )

    try:
        swap_fd = os.open(
            SWAP,
            os.O_RDONLY | os.O_DIRECTORY
            | os.O_NOFOLLOW | os.O_CLOEXEC,
            dir_fd=root_fd,
        )

        try:
            old_names = sorted(
                set(os.listdir(root_fd))
                - {STAGE, SWAP, TEMP, IDENTITY_MARKER}
            )

            new_names = sorted(os.listdir(stage_fd))

            # Regular files, directories and symlinks
            # are moved as entries, never followed.
            for name in old_names:
                os.rename(
                    name, name,
                    src_dir_fd=root_fd,
                    dst_dir_fd=swap_fd,
                )

                os.fsync(swap_fd)
                os.fsync(root_fd)

            for name in new_names:
                require(
                    name not in os.listdir(root_fd),
                    "Unexpected restore switch collision",
                )

                os.rename(
                    name, name,
                    src_dir_fd=stage_fd,
                    dst_dir_fd=root_fd,
                )

                os.fsync(stage_fd)
                os.fsync(root_fd)

            require(
                not os.listdir(stage_fd),
                "Restore staging not fully switched",
            )

            require(
                set(os.listdir(root_fd))
                - {STAGE, SWAP, TEMP, IDENTITY_MARKER}
                == set(new_names),
                "Restored root inventory mismatch",
            )

            os.rename(
                TEMP, TEMP,
                src_dir_fd=root_fd,
                dst_dir_fd=swap_fd,
            )

            os.fsync(swap_fd)
            os.fsync(root_fd)

            os.mkdir(TEMP, 0o700, dir_fd=root_fd)

            temporary_fd = os.open(
                TEMP,
                os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                dir_fd=root_fd,
            )

            try:
                os.fchown(
                    temporary_fd, RESTORE_UID, RESTORE_GID
                )
                os.fchmod(temporary_fd, 0o700)
                os.fsync(temporary_fd)
            finally:
                os.close(temporary_fd)

            os.fsync(root_fd)

            require(
                set(os.listdir(swap_fd)) == set(old_names) | {TEMP},
                "Retained original storage inventory mismatch",
            )

        finally:
            os.close(swap_fd)
    finally:
        os.close(stage_fd)

    os.rmdir(STAGE, dir_fd=root_fd)
    os.fsync(root_fd)

    assert_root(snapshot, root_fd)

    # Deliberately retain SWAP. Only whole-restore
    # completion can authorize removal of old data.
    if checkpoint["historical_identity_count"]:
        require(checkpoint["target_identity"] == target_identity(root_fd),
                "Target identity changed during switch")
    return checkpoint["file_count"]


def restore_storage(snapshot, root_fd, archive_path, expected_sha, expected_count):
    """Compatibility wrapper for isolated filesystem regression fixtures."""
    checkpoint = stage_storage(
        snapshot, root_fd, archive_path, expected_sha, expected_count
    )
    return switch_staged_storage(snapshot, root_fd, checkpoint)


# Separate external byte generations. The caller must qualify an offline or
# independently immutable source, an exclusive private stage, and (for replay)
# a separately approved, exclusively held empty replacement. These callbacks
# revalidate that authority; no manifest field is an authority for a host path.
EXTERNAL_BYTES_LIMITS = {"max_entries": 100000, "max_bytes": 16 * 1024**4}
_EXT_DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
_EXT_READ = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
_EXT_WRITE = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_NONBLOCK
_EXT_CHUNK = 1024 * 1024


def external_mount_id(fd):
    # st_dev alone misses bind mounts. Production requires Linux mount IDs.
    with open("/proc/self/fdinfo/" + str(fd), encoding="ascii") as info:
        matches = [line.split()[1] for line in info if line.startswith("mnt_id:")]
    require(len(matches) == 1 and matches[0].isdigit(), "External mount ID unavailable")
    return int(matches[0])


def _ext_limits(limits):
    require(type(limits) is dict and limits.keys() == EXTERNAL_BYTES_LIMITS.keys()
            and all(type(value) is int and 0 <= value <= EXTERNAL_BYTES_LIMITS[key]
                    for key, value in limits.items()), "Invalid external byte limits")
    return limits.copy()


def _ext_path(parts):
    require(type(parts) is list and 0 < len(parts) <= 32, "Invalid external path depth")
    total = 0
    for part in parts:
        require(type(part) is str and part not in ("", ".", "..", ".tmp")
                and not any(ch in part for ch in ("/", "\\", "\x00"))
                and not part.startswith((".homecloud-", ".restore-", ".hc-probe-")),
                "Unsafe or reserved external path")
        try:
            count = len(part.encode("utf-8", "strict"))
        except UnicodeError:
            raise storage.StorageError("External path is not representable in UTF-8")
        require(count <= 255, "External path component too long")
        total += count + 1
    require(total <= 4096, "External path too long")
    return tuple(parts)


def _ext_signature(info):
    return (identity(info), info.st_mode, info.st_uid, info.st_gid, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def _ext_root(fd, revalidate):
    require(callable(revalidate), "External authority callback required")
    revalidate(fd)
    info = os.fstat(fd)
    require(stat.S_ISDIR(info.st_mode), "External root is not a directory")
    return identity(info), external_mount_id(fd)


def _ext_guard(fd, expected, revalidate):
    require(_ext_root(fd, revalidate) == expected, "External root identity changed")


def _ext_child(fd, mount, directory=None):
    info = os.fstat(fd)
    require(info.st_dev == mount[0][0] and external_mount_id(fd) == mount[1],
            "External mount boundary refused")
    if directory is True:
        require(stat.S_ISDIR(info.st_mode), "External directory expected")
    elif directory is False:
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
                "External nonregular or hard-linked file refused")
    return info


def _ext_visible(parent, name, fd):
    visible = os.stat(name, dir_fd=parent, follow_symlinks=False)
    require(_ext_signature(visible) == _ext_signature(os.fstat(fd)),
            "External entry changed or was replaced")


def _ext_names(fd, limit):
    # os.listdir can allocate an unbounded directory in one call.
    names = []
    with os.scandir(fd) as entries:
        for entry in entries:
            require(len(names) < limit, "External entry count exceeded")
            names.append(entry.name)
    return sorted(names)


def _ext_empty(fd):
    with os.scandir(fd) as entries:
        require(next(entries, None) is None, "External stage or target not empty")


def _ext_copy(source, expected_size, output, mount, check):
    before = _ext_child(source, mount, False)
    require(before.st_size == expected_size, "External byte size mismatch")
    h = hashlib.sha256()
    left = expected_size
    while left:
        check()
        block = os.read(source, min(left, _EXT_CHUNK))
        require(bool(block), "External file truncated during read")
        h.update(block)
        left -= len(block)
        if output is not None:
            view = memoryview(block)
            while view:
                written = os.write(output, view)
                require(written > 0, "External write made no progress")
                view = view[written:]
    require(not os.read(source, 1), "External file grew during read")
    require(_ext_signature(before) == _ext_signature(os.fstat(source)),
            "External file changed during read")
    check()
    return h.hexdigest()


def _ext_walk(root_fd, mount, check, limits, visitor):
    """Bounded preorder walk, with no following of links or alternate mounts."""
    count = size = 0

    def walk(directory, parents):
        nonlocal count, size
        check()
        before = _ext_child(directory, mount, True)
        for name in _ext_names(directory, limits["max_entries"] - count):
            check()
            path = parents + [name]
            _ext_path(path)
            count += 1
            require(count <= limits["max_entries"], "External entry count exceeded")
            info = os.stat(name, dir_fd=directory, follow_symlinks=False)
            is_dir = stat.S_ISDIR(info.st_mode)
            require(is_dir or (stat.S_ISREG(info.st_mode) and info.st_nlink == 1),
                    "External nonregular or hard-linked file refused")
            fd = os.open(name, _EXT_DIRECTORY if is_dir else _EXT_READ, dir_fd=directory)
            try:
                opened = _ext_child(fd, mount, is_dir)
                require(_ext_signature(info) == _ext_signature(opened),
                        "External entry changed on open")
                if not is_dir:
                    size += opened.st_size
                    require(size <= limits["max_bytes"], "External byte limit exceeded")
                visitor(path, fd, is_dir, opened.st_size, count)
                if is_dir:
                    walk(fd, path)
                _ext_visible(directory, name, fd)
                require(_ext_signature(opened) == _ext_signature(os.fstat(fd)),
                        "External entry changed during traversal")
            finally:
                os.close(fd)
        require(_ext_signature(before) == _ext_signature(os.fstat(directory)),
                "External directory changed during traversal")
        check()

    walk(root_fd, [])


def validate_external_bytes_manifest(manifest, *, limits):
    """Pure closed manifest decoder; returns ordered (path tuple, entry dict) pairs."""
    limits = _ext_limits(limits)
    require(type(manifest) is dict and set(manifest) == {"version", "entries"}
            and type(manifest["version"]) is int and manifest["version"] == 1
            and type(manifest["entries"]) is list
            and len(manifest["entries"]) <= limits["max_entries"],
            "Invalid external manifest")
    entries, dirs, total, last = [], set(), 0, None
    for index, row in enumerate(manifest["entries"], 1):
        require(type(row) is dict and row.get("kind") in ("directory", "file"),
                "Invalid external manifest entry")
        path = _ext_path(row.get("path"))
        require((last is None or last < path) and (len(path) == 1 or path[:-1] in dirs),
                "External manifest path duplicate, out of order or lacks parent")
        last = path
        if row["kind"] == "directory":
            require(set(row) == {"path", "kind"}, "Unknown external directory metadata")
            dirs.add(path)
        else:
            require(set(row) == {"path", "kind", "size", "sha256", "blob"}
                    and type(row["size"]) is int and row["size"] >= 0
                    and type(row["sha256"]) is str
                    and re.fullmatch(r"[0-9a-f]{64}", row["sha256"])
                    and row["blob"] == "blob-" + format(index, "08d"),
                    "Invalid external file manifest metadata")
            total += row["size"]
            require(total <= limits["max_bytes"], "External byte limit exceeded")
        entries.append((path, dict(row, path=list(path))))
    return entries


def capture_external_bytes(source_fd, stage_fd, *, revalidate_source, revalidate_stage, limits):
    """Capture only approved stable source bytes into an exclusive private stage.

    The caller must encrypt the returned manifest and exact stage blobs, and
    independently verify offsite copies. Plaintext stage never grants access.
    """
    limits = _ext_limits(limits)
    source = _ext_root(source_fd, revalidate_source)
    stage = _ext_root(stage_fd, revalidate_stage)
    require(source[0] != stage[0], "External source/stage overlap")
    _ext_empty(stage_fd)
    entries, owned = [], {}

    def check():
        _ext_guard(source_fd, source, revalidate_source)
        _ext_guard(stage_fd, stage, revalidate_stage)

    def visit(path, fd, directory, size, index):
        if directory:
            entries.append({"path": path, "kind": "directory"})
            return
        name = "blob-" + format(index, "08d")
        check()
        output = os.open(name, _EXT_WRITE, 0o600, dir_fd=stage_fd)
        try:
            owned[name] = identity(_ext_child(output, stage, False))
            sha = _ext_copy(fd, size, output, source, check)
            os.fsync(output)
            _ext_visible(stage_fd, name, output)
        finally:
            os.close(output)
        entries.append({"path": path, "kind": "file", "size": size,
                        "sha256": sha, "blob": name})

    try:
        _ext_walk(source_fd, source, check, limits, visit)
        os.fsync(stage_fd)
        manifest = {"version": 1, "entries": entries}
        validate_external_bytes(stage_fd, manifest, revalidate_stage=revalidate_stage,
                                limits=limits)
        check()
        return manifest
    except BaseException:
        # Never delete a replacement or any unowned stage file. If authority
        # has changed, leave all remaining artifacts to the operator.
        _ext_guard(stage_fd, stage, revalidate_stage)
        for name, created in owned.items():
            _ext_guard(stage_fd, stage, revalidate_stage)
            info = os.stat(name, dir_fd=stage_fd, follow_symlinks=False)
            require(identity(info) == created and stat.S_ISREG(info.st_mode)
                    and info.st_nlink == 1, "External stage cleanup identity changed")
            os.unlink(name, dir_fd=stage_fd)
        os.fsync(stage_fd)
        raise


def _ext_blob(stage_fd, mount, row, check, output=None):
    fd = os.open(row["blob"], _EXT_READ, dir_fd=stage_fd)
    try:
        sha = _ext_copy(fd, row["size"], output, mount, check)
        require(sha == row["sha256"], "External byte digest mismatch")
        _ext_visible(stage_fd, row["blob"], fd)
    finally:
        os.close(fd)


def validate_external_bytes(stage_fd, manifest, *, revalidate_stage, limits):
    """Prevalidate every staged file and refuse extra files, dirs or aliases."""
    limits = _ext_limits(limits)
    entries = validate_external_bytes_manifest(manifest, limits=limits)
    stage = _ext_root(stage_fd, revalidate_stage)

    def check():
        _ext_guard(stage_fd, stage, revalidate_stage)

    before = os.fstat(stage_fd)
    expected = sorted(row["blob"] for _, row in entries if row["kind"] == "file")
    require(_ext_names(stage_fd, len(expected)) == expected, "External stage inventory mismatch")
    for _, row in entries:
        check()
        if row["kind"] == "file":
            _ext_blob(stage_fd, stage, row, check)
    require(_ext_signature(before) == _ext_signature(os.fstat(stage_fd)),
            "External stage changed during validation")
    check()


def _ext_verify_backend_access(fd, *, directory):
    info = os.fstat(fd)
    require((info.st_uid,info.st_gid,stat.S_IMODE(info.st_mode))
            == (RESTORE_UID,RESTORE_GID,0o700 if directory else 0o600)
            and not {"system.posix_acl_access","system.posix_acl_default"}.intersection(os.listxattr(fd)),
            "External replacement backend ownership or mode differs")


def verify_external_snapshot_bytes(source_fd, manifest, *, revalidate_source, limits, backend_access=False):
    """Match the exact path/type/size/bytes of a pinned source without writes.

    A cooperative writer fence must hold across the whole application cut;
    checking identity and individual files does not freeze unrelated writers.
    Never accept a cached index as evidence of actual file bytes.
    """
    limits = _ext_limits(limits)
    entries = validate_external_bytes_manifest(manifest, limits=limits)
    source = _ext_root(source_fd, revalidate_source)
    require(type(backend_access) is bool,"Invalid external replacement access choice")

    def check():
        _ext_guard(source_fd, source, revalidate_source)
        if backend_access:
            _ext_verify_backend_access(source_fd,directory=True)

    seen = 0

    def compare(path, fd, directory, size, index):
        nonlocal seen
        require(index <= len(entries), "External source has unexpected entries")
        expected_path, row = entries[index-1]
        require(tuple(path) == expected_path and directory == (row["kind"] == "directory"),
                "External source inventory differs")
        if backend_access:
            _ext_verify_backend_access(fd,directory=directory)
        if not directory:
            require(size == row["size"]
                    and _ext_copy(fd, size, None, source, check) == row["sha256"],
                    "External source bytes differ")
        seen = index

    _ext_walk(source_fd, source, check, limits, compare)
    require(seen == len(entries), "External source entries missing")
    check()


def restore_external_bytes(stage_fd, target_fd, manifest, *, revalidate_stage,
                           revalidate_target, limits, backend_access=False):
    """Append-only replay to an approved empty replacement; never unlink target.

    On failure after first write, retain partial files for explicit operator
    recovery. A retry is refused because the target is no longer empty.
    """
    limits = _ext_limits(limits)
    entries = validate_external_bytes_manifest(manifest, limits=limits)
    stage = _ext_root(stage_fd, revalidate_stage)
    target = _ext_root(target_fd, revalidate_target)
    require(stage[0] != target[0], "External stage/target overlap")
    require(type(backend_access) is bool,"Invalid external replacement access choice")

    def check():
        _ext_guard(stage_fd, stage, revalidate_stage)
        _ext_guard(target_fd, target, revalidate_target)

    def set_created_access(fd, *, directory):
        if backend_access:
            # The signed deployment fixes the backend identity. Archive names
            # and bytes cannot supply filesystem privileges or ACL entries.
            os.fchown(fd,RESTORE_UID,RESTORE_GID)
            os.fchmod(fd,0o700 if directory else 0o600)
            _ext_verify_backend_access(fd,directory=directory)

    if backend_access:
        # Prepare root ownership explicitly before authorizing a fresh disk.
        # This copier never chowns the mount root or any pre-existing entry.
        _ext_verify_backend_access(target_fd,directory=True)

    _ext_empty(target_fd)
    validate_external_bytes(stage_fd, manifest, revalidate_stage=revalidate_stage,
                            limits=limits)
    check()
    _ext_empty(target_fd)
    created_dirs = {(): target[0]}
    for path, row in entries:
        check()
        parent = os.dup(target_fd)
        try:
            for index, component in enumerate(path[:-1], 1):
                child = os.open(component, _EXT_DIRECTORY, dir_fd=parent)
                try:
                    require(identity(_ext_child(child, target, True)) == created_dirs[path[:index]],
                            "External created directory replaced")
                    _ext_visible(parent, component, child)
                except BaseException:
                    os.close(child)
                    raise
                os.close(parent)
                parent = child
            check()
            name = path[-1]
            if row["kind"] == "directory":
                os.mkdir(name, 0o700, dir_fd=parent)
                output = os.open(name, _EXT_DIRECTORY, dir_fd=parent)
                try:
                    created_dirs[path] = identity(_ext_child(output, target, True))
                    _ext_empty(output)
                    set_created_access(output,directory=True)
                    os.fsync(output)
                    _ext_visible(parent, name, output)
                finally:
                    os.close(output)
            else:
                output = os.open(name, _EXT_WRITE, 0o600, dir_fd=parent)
                try:
                    _ext_child(output, target, False)
                    _ext_blob(stage_fd, stage, row, check, output)
                    set_created_access(output,directory=False)
                    os.fsync(output)
                    _ext_visible(parent, name, output)
                finally:
                    os.close(output)
            os.fsync(parent)
        finally:
            os.close(parent)
    os.fsync(target_fd)
    verify_external_snapshot_bytes(target_fd,manifest,revalidate_source=lambda _fd:check(),
                                   limits=limits,backend_access=backend_access)
    check()


# Read only paths for retained version objects and the corresponding current
# generation. An ordinary archive can reconstruct only the bound managed root.
# Emit JSON lines (size as decimal text, not a floating-point JSON number).
VERSION_ARCHIVE_MANIFEST_SQL = r"""
SELECT set_config('homecloud.archive_root', :'archive_root', false) AS archive_root \gset
SELECT CASE WHEN to_regclass('public.file_versions') IS NULL THEN
  'SELECT NULL::text WHERE false'
ELSE $version_manifest$
  WITH retained AS (
    SELECT "storageLocationId", "relativeObjectKey", "storagePath", size,
      "contentGeneration", "contentSha256", "contentSize" FROM public.file_versions
    UNION ALL
    SELECT f."storageLocationId",f."relativeObjectKey",f."storagePath",f.size,
      f."contentGeneration",f."contentSha256",f."contentSize"
    FROM public.files f WHERE NOT f."isFolder" AND
      EXISTS (SELECT 1 FROM public.file_versions v WHERE v."fileId"=f.id)
  ) SELECT json_build_object(
    'path', CASE WHEN l.id='f2f5c4b0-8d57-4c49-9f8c-0d095b344601'::uuid
      AND l."machineKey"='legacy-storage' AND l."mountKey"='legacy-storage'
      AND r."storagePath"=rtrim(current_setting('homecloud.archive_root'),'/')||'/'||r."relativeObjectKey"
      THEN r."relativeObjectKey" ELSE NULL END,
    'size',r.size::text,
    'sha256',CASE WHEN r."contentGeneration" IS NOT NULL AND r."contentSize"=r.size
      THEN r."contentSha256" ELSE NULL END)
  FROM retained r LEFT JOIN public.storage_locations l ON l.id=r."storageLocationId"
$version_manifest$ END \gexec
"""


def retained_archive_manifest(lines):
    expected = {}
    for line in lines:
        row = json.loads(line)
        require(isinstance(row, dict) and set(row) == {'path', 'size', 'sha256'},
                "Invalid retained generation manifest")
        path, size, sha = row['path'], row['size'], row['sha256']
        require(isinstance(path, str) and isinstance(size, str) and re.fullmatch(r'0|[1-9][0-9]{0,15}', size) is not None
                and int(size) <= 9007199254740991 and isinstance(sha, str) and re.fullmatch(r'[0-9a-f]{64}', sha) is not None,
                "Unverified retained generation manifest")
        parts = archive_parts(tarfile.TarInfo(path))
        require(parts and '/'.join(parts) == path and parts != (IDENTITY_MARKER,) and parts not in expected,
                "Ambiguous retained generation placement")
        expected[parts] = (int(size), sha)
    return expected


def verify_retained_archive(archive_path, expected):
    # No extra archive pass for installations without retained file versions.
    if not expected:
        return 0
    remaining = set(expected)
    with tarfile.open(archive_path, 'r|gz') as archive:
        for member, parts, historical in checked_archive_members(archive):
            if parts not in expected:
                continue
            size, sha = expected[parts]
            require(member.isfile() and not historical and member.size == size,
                    "Retained generation size or type mismatch")
            stream = archive.extractfile(member)
            require(stream is not None, "Missing retained generation content")
            h = hashlib.sha256()
            count = 0
            with stream:
                for block in iter(lambda: stream.read(1024 * 1024), b''):
                    count += len(block)
                    h.update(block)
            require(count == size and h.hexdigest() == sha,
                    "Retained generation checksum mismatch")
            remaining.remove(parts)
    require(not remaining, "Retained generation missing from archive")
    return len(expected)


if __name__ == "__main__":
    if sys.argv[1:] == ["version-manifest-sql"]:
        print(VERSION_ARCHIVE_MANIFEST_SQL)
        raise SystemExit(0)
    if len(sys.argv) == 3 and sys.argv[1] == "verify-version-archive":
        try:
            count = verify_retained_archive(sys.argv[2], retained_archive_manifest(sys.stdin))
            print(f"  Retained generation archive verification: OK ({count} objects)")
        except (ValueError, OSError, tarfile.TarError):
            print("ERROR: retained generation archive validation failed", file=sys.stderr)
            raise SystemExit(1)
        raise SystemExit(0)
    if len(sys.argv) != 3 or sys.argv[1] not in ("scan-archive", "sparse-metadata"):
        raise SystemExit("Use the verified restore maintenance lifecycle")
    try:
        with tarfile.open(sys.argv[2], "r:gz") as archive:
            for member, parts, historical in checked_archive_members(archive):
                if sys.argv[1] == "sparse-metadata" and member.isfile() and not historical:
                    print(json.dumps({"name": member.name, "size": member.size}))
        if sys.argv[1] == "scan-archive":
            print("  storage archive security scan: OK")
    except (ValueError, OSError, tarfile.TarError) as error:
        print("ERROR: storage archive validation failed: " + str(error), file=sys.stderr)
        raise SystemExit(1)
