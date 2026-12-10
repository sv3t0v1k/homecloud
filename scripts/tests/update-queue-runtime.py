#!/usr/bin/env python3
"""Native update queue qualification on dedicated HomeCloud TEST VM100.

No synthetic installation requests, source modifications,
systemd overrides, forced unlocks or signature bypasses.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import base64
import re
import stat
import subprocess
import sys
import time


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


ROOT = Path("/var/lib/homecloud-update")

TRUSTED_TEST_KEY = (
    "MCowBQYDK2VwAyEAWrkXKck4NTu5K6+M5ugH+UMlNvFFq3qNWJmo874d5mU="
)

TRUSTED_RELEASE_KEY = (
    "MCowBQYDK2VwAyEA0ILGVqfbCeMUPX2Nj5cfOCRJNrVyhoNm33YUrAiqR2U="
)


def require_no_acl(fd):
    require(
        hasattr(os, "listxattr"),
        "Linux ACL inspection required"
    )

    attributes = os.listxattr(fd)

    require(
        not any(
            item in (
                "system.posix_acl_access",
                "system.posix_acl_default"
            )
            for item in attributes
        ),
        "Unexpected POSIX ACL"
    )


def file_stamp(info):
    return (
        info.st_dev,
        info.st_ino,
        info.st_uid,
        info.st_gid,
        info.st_mode,
        info.st_nlink,
        info.st_size,
        info.st_mtime_ns,
        info.st_ctime_ns
    )


def open_trusted_directory(path, *, inbox=False):
    """Walk every directory using no-follow directory descriptors."""

    path = Path(path)

    require(
        path.is_absolute()
        and ".." not in path.parts,
        "Invalid trusted directory"
    )

    flags = (
        os.O_RDONLY
        | os.O_DIRECTORY
        | os.O_NOFOLLOW
        | os.O_CLOEXEC
    )

    fd = os.open("/", flags)

    try:
        def verify(current, final=False):
            info = os.fstat(current)

            require(
                stat.S_ISDIR(info.st_mode)
                and info.st_uid == 0,
                "Untrusted directory owner or type"
            )

            mode = stat.S_IMODE(info.st_mode)

            if inbox and final:
                require(
                    path == ROOT / "inbox"
                    and info.st_gid == 65533
                    and mode == 0o770,
                    "Unexpected inbox directory"
                )
            else:
                require(
                    not mode & 0o7022
                    and mode & 0o700 == 0o700,
                    "Writable or unsafe trusted directory"
                )

            require_no_acl(current)

        verify(fd)

        parts = path.parts[1:]

        for index, name in enumerate(parts):
            next_fd = os.open(
                name,
                flags,
                dir_fd=fd
            )

            try:
                verify(
                    next_fd,
                    final=index == len(parts) - 1
                )
            except BaseException:
                os.close(next_fd)
                raise

            os.close(fd)
            fd = next_fd

        return fd

    except BaseException:
        os.close(fd)
        raise


def read_regular_at(
    directory_fd,
    name,
    *,
    uid,
    gid,
    mode,
    links=(1,),
    limit=2097152
):
    """Read, validate and fingerprint a single opened file."""

    require(
        isinstance(name, str)
        and name not in ("", ".", "..")
        and "/" not in name,
        "Invalid file component"
    )

    fd = os.open(
        name,
        os.O_RDONLY
        | os.O_NOFOLLOW
        | os.O_NONBLOCK
        | os.O_CLOEXEC,
        dir_fd=directory_fd
    )

    try:
        before = os.fstat(fd)

        require(
            stat.S_ISREG(before.st_mode)
            and before.st_uid == uid
            and before.st_gid == gid
            and stat.S_IMODE(before.st_mode) == mode
            and before.st_nlink in links
            and 0 < before.st_size <= limit,
            "Unsafe file metadata"
        )

        require_no_acl(fd)

        chunks = []
        size = 0

        while size <= limit:
            chunk = os.read(
                fd,
                min(65536, limit + 1 - size)
            )

            if not chunk:
                break

            chunks.append(chunk)
            size += len(chunk)

        raw = b"".join(chunks)

        after = os.fstat(fd)

        visible = os.stat(
            name,
            dir_fd=directory_fd,
            follow_symlinks=False
        )

        require(
            len(raw) == before.st_size
            and len(raw) <= limit
            and file_stamp(before) == file_stamp(after)
            and file_stamp(after) == file_stamp(visible),
            "File changed during trusted read"
        )

        require_no_acl(fd)

        return raw, file_stamp(after)

    finally:
        os.close(fd)


def trusted_read(
    path,
    *,
    mode,
    uid=0,
    gid=0,
    links=(1,),
    limit=2097152,
    inbox=False
):
    path = Path(path)

    directory_fd = open_trusted_directory(
        path.parent,
        inbox=inbox
    )

    try:
        return read_regular_at(
            directory_fd,
            path.name,
            uid=uid,
            gid=gid,
            mode=mode,
            links=links,
            limit=limit
        )
    finally:
        os.close(directory_fd)


def unique_json(raw):
    def pairs(items):
        result = {}

        for key, value in items:
            require(
                key not in result,
                "Duplicate JSON key"
            )
            result[key] = value

        return result

    return json.loads(
        raw,
        object_pairs_hook=pairs
    )


def validate_request(raw, target):
    value = unique_json(raw)

    require(
        type(value) is dict
        and set(value) == {
            "format", "channel", "manifestSha256"
        }
        and value["format"] == "homecloud-update-request-v1"
        and value["channel"] == "test"
        and value["manifestSha256"] == target
        and re.fullmatch(r"[a-f0-9]{64}", target),
        "Unexpected installation request"
    )

    return hashlib.sha256(raw).hexdigest()


def read_pending_request(path, target):
    raw, stamp = trusted_read(
        path,
        uid=1001,
        gid=65533,
        mode=0o600,
        links=(1, 2),
        limit=512,
        inbox=True
    )

    identity = validate_request(raw, target)

    # The backend may remove its temporary hardlink after
    # publishing request.json. Do not treat that legitimate
    # nlink/ctime transition as request replacement.
    #
    # Device, inode, size, mtime and payload hash must remain
    # identical across observations.
    return (
        stamp[0],
        stamp[1],
        stamp[6],
        stamp[7],
        identity
    )


def load_trusted_launcher(launcher, worker, expected_sha):
    """Use the independently pinned launcher as the bootstrap anchor.

    Never execute worker code by reopening a previously hashed path.
    """

    require(
        re.fullmatch(r"[a-f0-9]{64}", expected_sha),
        "Invalid independently qualified worker SHA256"
    )

    launcher_bytes, _ = trusted_read(
        launcher,
        mode=0o700
    )

    worker_bytes, _ = trusted_read(
        worker,
        mode=0o644
    )

    require(
        hashlib.sha256(launcher_bytes).hexdigest()
            == expected_sha
        and hashlib.sha256(worker_bytes).hexdigest()
            == expected_sha
        and launcher_bytes == worker_bytes,
        "Launcher or worker identity mismatch"
    )

    config_bytes, _ = trusted_read(
        Path("/etc/homecloud/update-worker.json"),
        mode=0o600,
        limit=65536
    )

    config = unique_json(config_bytes)

    require(
        config["channel"] == "test"
        and config["compose_project_dir"] == "/opt/homecloud/repo"
        and config["runtime_env"] == "/etc/homecloud/runtime.env",
        "Unexpected trusted host configuration"
    )

    for filename, expected in (
        ("test-public.b64", TRUSTED_TEST_KEY),
        ("release-public.b64", TRUSTED_RELEASE_KEY)
    ):
        raw, _ = trusted_read(
            Path("/etc/homecloud") / filename,
            mode=0o644,
            limit=256
        )

        require(
            raw.strip().decode("ascii") == expected,
            "Unexpected trusted public key"
        )

    namespace = {
        "__file__": str(launcher),
        "__name__": "homecloud_qualified_launcher"
    }

    exec(
        compile(
            launcher_bytes,
            str(launcher),
            "exec"
        ),
        namespace
    )

    return namespace




from contextlib import contextmanager
import errno
import signal


SERVICE = "homecloud-user-update.service"
WATCHER = "homecloud-user-update.path"
TIMER = "homecloud-user-update-archive.timer"
ARCHIVER = "homecloud-user-update-archive.service"

WORKER = Path("/opt/homecloud/repo/deploy/user/update-worker.py")
LAUNCHER = Path("/usr/local/sbin/homecloud-user-update")

REQUEST = ROOT / "inbox/request.json"
CURRENT = ROOT / "status/current.json"
MARKER = ROOT / "status/archiving.json"
TRANSACTION = ROOT / "status/transaction.json"
INTENT = ROOT / "status/checkpoint-intent.json"
INSTALLED = ROOT / "status/installed-lock.json"
ARCHIVE = ROOT / "status/archive"

ROLES = ("db", "backend", "frontend", "preview-worker", "ingress")

BUSY = "UPDATE_LOCK_BUSY_WAIT"
EXPIRED = "UPDATE_LOCK_WAIT_EXPIRED"

_deadline = None


class BudgetExpired(RuntimeError):
    pass


def emit(message):
    print(message, flush=True)


def remaining(limit=None):
    if _deadline is None:
        raise RuntimeError("Missing monotonic stage deadline")

    value = _deadline - time.monotonic()

    if value <= 0:
        raise BudgetExpired("Monotonic stage budget exhausted")

    return value if limit is None else min(limit, value)


@contextmanager
def budget(seconds):
    global _deadline

    previous = _deadline
    proposed = time.monotonic() + seconds

    _deadline = (
        proposed if previous is None
        else min(previous, proposed)
    )

    try:
        remaining()
        yield
        remaining()
    finally:
        _deadline = previous


def bounded_sleep(seconds):
    time.sleep(remaining(seconds))
    remaining()


def command(*args, timeout=120):
    result = subprocess.check_output(
        list(args),
        text=True,
        stderr=subprocess.PIPE,
        timeout=remaining(timeout),
    )

    remaining()
    return result.strip()


def wait_until(predicate, seconds, description):
    try:
        with budget(seconds):
            while True:
                result = predicate()
                remaining()

                if result:
                    return result

                bounded_sleep(1)

    except BudgetExpired as error:
        raise BudgetExpired(
            "Timeout: " + description
        ) from error


def bounded_deps(base):

    class QualificationDeps(base):

        def run(self, args, **kwargs):
            kwargs["timeout"] = remaining(
                kwargs.get("timeout", 600)
            )

            result = super().run(args, **kwargs)
            remaining()
            return result

        def http_get(self, *args, **kwargs):
            raise RuntimeError(
                "Unexpected HTTP path in qualification verifier"
            )

        def smoke_get(self, *args, **kwargs):
            raise RuntimeError(
                "Unexpected smoke HTTP path in qualification verifier"
            )

    return QualificationDeps()


def absent(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return True

    return False


def is_contention(error):
    return error.errno in (
        errno.EAGAIN,
        errno.EWOULDBLOCK,
    )


def property_of(unit, field):
    return command(
        "systemctl", "show", unit,
        "-p", field, "--value",
    )


def boot_identity():
    value = Path(
        "/proc/sys/kernel/random/boot_id"
    ).read_text().strip().replace("-", "")

    require(
        re.fullmatch(r"[a-f0-9]{32}", value),
        "Invalid boot identity",
    )

    return value


def parse_wait_cycles(events, boot, start, expirations):
    """Validate a strict chronological prefix of wait invocations."""

    require(
        expirations in (0, 3),
        "Invalid expiration policy",
    )

    selected = []

    for event in events:
        message = event.get("MESSAGE")

        if message not in (BUSY, EXPIRED):
            continue

        if (
            event.get("_BOOT_ID") != boot
            or event.get("_SYSTEMD_UNIT") != SERVICE
        ):
            continue

        raw = event.get("__MONOTONIC_TIMESTAMP")

        require(
            type(raw) is str
            and re.fullmatch(r"[0-9]+", raw),
            "Malformed journal monotonic timestamp",
        )

        timestamp = int(raw)

        if timestamp < start:
            continue

        invocation = event.get("_SYSTEMD_INVOCATION_ID")

        require(
            type(invocation) is str
            and re.fullmatch(r"[a-f0-9]{32}", invocation)
            and invocation != "0" * 32,
            "Missing exact systemd invocation identity",
        )

        selected.append(
            (timestamp, message, invocation)
        )

    selected.sort(key=lambda item: item[0])

    cycles = []
    seen = set()
    previous = None

    for timestamp, message, invocation in selected:
        require(
            previous is None or timestamp > previous,
            "Duplicate or ambiguous journal chronology",
        )
        previous = timestamp

        if message == BUSY:
            require(
                invocation not in seen,
                "Repeated BUSY_WAIT invocation",
            )

            require(
                not cycles or cycles[-1][2] is not None,
                "Overlapping wait invocations",
            )

            require(
                len(cycles) < expirations + 1,
                "Unexpected additional wait invocation",
            )

            seen.add(invocation)
            cycles.append([invocation, timestamp, None])

        else:
            require(
                cycles
                and cycles[-1][0] == invocation
                and cycles[-1][2] is None,
                "EXPIRED without matching active BUSY_WAIT",
            )

            require(
                len(cycles) <= expirations,
                "Unexpected wait expiration",
            )

            elapsed = (
                timestamp - cycles[-1][1]
            ) / 1_000_000

            # The worker budget is 65 seconds. Journal timestamps
            # follow the actual log emission, not deadline creation.
            # A bounded tolerance is deliberately fail-closed.
            require(
                64 <= elapsed <= 75,
                "Wait duration outside qualification envelope",
            )

            cycles[-1][2] = timestamp

    return cycles


def cycles_ready(cycles, expirations):
    return (
        len(cycles) == expirations + 1
        and all(
            item[2] is not None
            for item in cycles[:-1]
        )
        and cycles[-1][2] is None
    )


def compare_baselines(before, after):
    require(
        before.keys() == after.keys(),
        "Baseline contract changed",
    )

    for key in before:
        require(
            before[key] == after[key],
            "Idle baseline changed: " + key,
        )


def container_observation(role):
    name = "homecloud-user-" + role + "-1"

    fields = command(
        "docker", "inspect",
        "--format",
        "{{.Id}}|{{.Image}}|{{.State.StartedAt}}|"
        "{{.State.Status}}|{{.State.Health.Status}}|"
        "{{.State.Health.FailingStreak}}",
        name,
    ).split("|")

    require(
        len(fields) == 6
        and re.fullmatch(r"[a-f0-9]{64}", fields[0])
        and re.fullmatch(r"sha256:[a-f0-9]{64}", fields[1]),
        "Unexpected container observation",
    )

    return {
        "id": fields[0],
        "image": fields[1],
        "startedAt": fields[2],
        "status": fields[3],
        "health": fields[4],
        "failingStreak": fields[5],
    }


def safe_json_file(path, *, mode, gid, limit, links=(1,),
                   inbox=False, uid=0):
    raw, stamp = trusted_read(
        path,
        mode=mode,
        uid=uid,
        gid=gid,
        links=links,
        limit=limit,
        inbox=inbox,
    )

    value = unique_json(raw)

    require(
        type(value) is dict,
        "Expected durable JSON object",
    )

    return value, hashlib.sha256(raw).hexdigest(), stamp


def receipt_read(path):
    value, _, _ = safe_json_file(
        path,
        mode=0o640,
        gid=65533,
        limit=4096,
        links=(1, 2),
    )

    require(
        value.get("format") == "homecloud-update-status-v1"
        and type(value.get("manifestSha256")) is str
        and re.fullmatch(
            r"[a-f0-9]{64}",
            value["manifestSha256"],
        )
        and type(value.get("updatedAt")) is str
        and len(value["updatedAt"]) <= 64,
        "Invalid receipt identity",
    )

    return value


def archived_paths(target):
    require(
        type(target) is str
        and re.fullmatch(r"[a-f0-9]{64}", target),
        "Invalid archive target",
    )

    try:
        fd = open_trusted_directory(ARCHIVE)
    except FileNotFoundError:
        return []

    try:
        names = os.listdir(fd)

        return sorted(
            ARCHIVE / name
            for name in names
            if re.fullmatch(
                target + r"-[a-f0-9]{16}\.json",
                name,
            )
        )
    finally:
        os.close(fd)


def observe_file(path, **kwargs):
    """Read-only observation; never expose arbitrary JSON values."""

    try:
        value, digest, stamp = safe_json_file(
            path, **kwargs
        )
    except FileNotFoundError:
        return {"state": "ABSENT_OR_MOVED"}
    except Exception as error:
        return {
            "state": "UNVERIFIED",
            "errorType": type(error).__name__,
        }

    result = {
        "state": "OBSERVED",
        "sha256": digest,
        "device": stamp[0],
        "inode": stamp[1],
        "size": stamp[6],
    }

    for key in (
        "manifestSha256", "manifest_sha256",
        "candidate", "previous",
    ):
        item = value.get(key)

        if (
            type(item) is str
            and re.fullmatch(r"[a-f0-9]{64}", item)
        ):
            result[key] = item

    commit = value.get("commit")

    if (
        type(commit) is str
        and re.fullmatch(r"[a-f0-9]{40}", commit)
    ):
        result["commit"] = commit

    for key in ("status", "phase", "reasonCode", "step"):
        item = value.get(key)

        if (
            type(item) is str
            and re.fullmatch(r"[A-Z0-9_]{1,64}", item)
        ):
            result[key] = item

    return result


def reconciliation(target=None):
    """Observational snapshot, not an atomic recovery decision."""

    emit("HOMECLOUD_QUEUE_RECONCILIATION_BEGIN")

    items = {
        "request": (
            REQUEST,
            dict(
                mode=0o600, uid=1001, gid=65533,
                limit=512, links=(1, 2), inbox=True,
            ),
        ),
        "current": (
            CURRENT,
            dict(
                mode=0o640, gid=65533,
                limit=4096, links=(1, 2),
            ),
        ),
        "transaction": (
            TRANSACTION,
            dict(mode=0o600, gid=0, limit=16777216),
        ),
        "checkpointIntent": (
            INTENT,
            dict(mode=0o600, gid=0, limit=4096),
        ),
        "archiving": (
            MARKER,
            dict(mode=0o640, gid=65533, limit=4096),
        ),
        "installed": (
            INSTALLED,
            dict(mode=0o640, gid=65533, limit=16777216),
        ),
    }

    result = {
        "atomic": False,
        "files": {},
        "systemd": {},
        "containers": {},
        "archive": {},
    }

    with budget(120):
        for name, (path, options) in items.items():
            result["files"][name] = observe_file(
                path, **options
            )

        if target:
            try:
                paths = archived_paths(target)

                result["archive"] = {
                    path.name: observe_file(
                        path,
                        mode=0o640,
                        gid=65533,
                        limit=4096,
                        links=(1, 2),
                    )
                    for path in paths
                }
            except Exception as error:
                result["archive"] = {
                    "errorType": type(error).__name__,
                }
        else:
            result["archive"] = {
                "state": "NO_TARGET_SELECTED",
            }

        for unit in (SERVICE, WATCHER, TIMER, ARCHIVER):
            try:
                result["systemd"][unit] = {
                    field: property_of(unit, field)
                    for field in (
                        "ActiveState",
                        "SubState",
                        "Result",
                    )
                }
            except Exception as error:
                result["systemd"][unit] = {
                    "errorType": type(error).__name__,
                }

        for role in ROLES:
            try:
                result["containers"][role] = (
                    container_observation(role)
                )
            except Exception as error:
                result["containers"][role] = {
                    "errorType": type(error).__name__,
                }

    emit(json.dumps(result, sort_keys=True))
    emit("HOMECLOUD_QUEUE_RECONCILIATION_OBSERVATION_ONLY")

    return result


class Qualification:

    def __init__(self, args):
        self.args = args
        self.m = None
        self.deps = None
        self.boot = None
        self.start_mono = None

    def prepare(self):
        with budget(60):
            self.m = load_trusted_launcher(
                LAUNCHER,
                WORKER,
                self.args.worker_sha,
            )

            self.deps = bounded_deps(
                self.m["Deps"]
            )

            require(
                self.m["INSTALL_LOCK_WAIT_SECONDS"] == 65
                and self.m["INSTALL_LOCK_RETRY_SECONDS"] == 2,
                "Unexpected worker lock budget",
            )

            self.boot = boot_identity()

            self.systemd_ready()

    def watcher_ready(self):
        require(
            property_of(WATCHER, "ActiveState") == "active"
            and property_of(WATCHER, "Result") == "success"
            and property_of(WATCHER, "UnitFileState") == "enabled",
            "Path unit is not ready",
        )

        require(
            property_of(TIMER, "ActiveState") == "active"
            and property_of(TIMER, "UnitFileState") == "enabled",
            "Archive timer is not ready",
        )

    def systemd_ready(self):
        require(
            property_of(SERVICE, "ActiveState") == "inactive"
            and property_of(SERVICE, "Result") == "success",
            "Install service not successfully idle",
        )

        require(
            property_of(SERVICE, "StartLimitIntervalUSec")
                == "1min"
            and property_of(SERVICE, "StartLimitBurst") == "3"
            and property_of(SERVICE, "TimeoutStartUSec")
                == "infinity"
            and not property_of(SERVICE, "DropInPaths")
            and not property_of(WATCHER, "DropInPaths"),
            "Unexpected effective systemd policy",
        )

        self.watcher_ready()

    def idle(self):
        for path in (
            REQUEST, CURRENT, MARKER,
            TRANSACTION, INTENT,
        ):
            require(
                absent(path),
                "Pending state: " + path.name,
            )

    @contextmanager
    def locked(self):
        owned = []

        def acquire():
            try:
                pair = self.m[
                    "acquire_operation_locks"
                ]()
            except BlockingIOError as error:
                if not is_contention(error):
                    raise
                return False

            # Record ownership before the deadline is checked.
            owned.extend(pair)

            require(
                len(owned) == 2
                and owned[0] != owned[1],
                "Unexpected operation lock descriptors",
            )

            return True

        try:
            wait_until(
                acquire, 60,
                "operation lock admission",
            )

            yield owned

        finally:
            first_error = None

            while owned:
                fd = owned.pop()

                try:
                    os.close(fd)
                except OSError as error:
                    if first_error is None:
                        first_error = error

            if first_error is not None:
                raise first_error

    def retain_test_lock(self, owned):
        require(
            len(owned) == 2,
            "Both operation locks required",
        )

        # Descriptor order is global, local.
        released = owned.pop(
            1 if self.args.lock == "global" else 0
        )

        os.close(released)

    def trusted_identity(self):
        result = {}

        for path, mode in (
            (WORKER, 0o644),
            (LAUNCHER, 0o700),
        ):
            raw, stamp = trusted_read(
                path, mode=mode,
            )

            digest = hashlib.sha256(raw).hexdigest()

            require(
                digest == self.args.worker_sha,
                "Worker or launcher generation changed",
            )

            result[path.name] = (digest, stamp)

        for filename, expected in (
            ("test-public.b64", TRUSTED_TEST_KEY),
            ("release-public.b64", TRUSTED_RELEASE_KEY),
        ):
            raw, _ = trusted_read(
                Path("/etc/homecloud") / filename,
                mode=0o644,
                limit=256,
            )

            require(
                raw.strip().decode("ascii") == expected,
                "Trust anchor changed",
            )

        config_raw, _ = trusted_read(
            Path("/etc/homecloud/update-worker.json"),
            mode=0o600,
            limit=65536,
        )

        return result, config_raw

    def healthy(self):
        result = {}

        for role in ROLES:
            item = container_observation(role)

            require(
                item["status"] == "running"
                and item["health"] == "healthy"
                and item["failingStreak"] == "0",
                "Unhealthy runtime container: " + role,
            )

            result[role] = item

        require(
            len({
                item["id"]
                for item in result.values()
            }) == len(ROLES),
            "Duplicate container identity",
        )

        return result

    def migrations(self, config, deployment, installed):
        compatibility = self.m["load_signed_module"](
            config,
            deployment,
            "update-compatibility.py",
        )

        query = (
            'psql -X -v ON_ERROR_STOP=1 -At '
            '-U "$POSTGRES_USER" -d "$POSTGRES_DB" '
            '-c \'SELECT "timestamp", name '
            'FROM public.migrations ORDER BY id\''
        )

        output = self.m["check_output"](
            config,
            self.deps,
            self.m["compose_command"](
                config, "exec", "-T",
                "db", "sh", "-ec", query,
            ),
        )

        history = [
            line.split("|")
            for line in output.splitlines()
        ]

        compatibility["check_applied_migrations"](
            installed, history,
        )

        remaining()

        return history

    def checkpoint(self, config, key, manifest, runtime_hash):
        registry = self.m[
            "read_retention_registry"
        ]()

        failed = self.m[
            "read_failed_retention"
        ]()

        require(
            failed["pending"] is None
            and not failed["obsolete"],
            "Unfinished failed-retention operation",
        )

        if registry is None:
            return registry, failed, None

        require(
            not registry["obsolete"],
            "Unfinished rollback-retention cleanup",
        )

        entry = registry["current"]

        require(
            entry["candidate"] == manifest,
            "Protected checkpoint differs from installed manifest",
        )

        verified = self.m["verify_rollback_kit"](
            config,
            self.deps,
            key,
            entry,
            verify_bytes=True,
        )

        remaining()

        require(
            verified == entry,
            "Protected checkpoint differs from registry",
        )

        roots = self.m["retention_roots"](
            config, manifest,
        )

        proof, digest, _ = safe_json_file(
            roots["checkpoint"] / "verified-rollback.json",
            mode=0o600,
            gid=0,
            limit=4096,
        )

        require(
            proof.get("candidate_runtime_sha256")
                == runtime_hash,
            "Protected checkpoint runtime binding mismatch",
        )

        return registry, failed, digest

    def baseline(self, commit, manifest):
        """Must be called while both operation locks are owned."""

        self.idle()
        self.systemd_ready()

        self.m["assert_no_foreign_operation"]()

        identities, config_raw = self.trusted_identity()

        config = self.m["load_config"]()

        require(
            config == unique_json(config_raw)
            and self.m["active_channel"](config) == "test",
            "Trusted configuration differs from active TEST",
        )

        installed, payload = self.m[
            "read_installed_lock"
        ]()

        require(
            installed["commit"] == commit
            and installed["manifest_sha256"] == manifest,
            "Unexpected installed identity",
        )

        key = self.m["load_public_key"]()

        require(
            key == base64.b64decode(
                TRUSTED_TEST_KEY,
                validate=True,
            ),
            "Unexpected active TEST trust anchor",
        )

        deployment, signed = self.m[
            "verify_local_deployment"
        ](
            config, self.deps, key,
        )

        require(
            payload == signed,
            "Installed and signed payloads differ",
        )

        require(
            deployment["source_files"][
                "deploy/user/update-worker.py"
            ] == self.args.worker_sha,
            "Signed worker identity mismatch",
        )

        project, runtime_hash = self.m[
            "verify_recovery_runtime"
        ](
            config,
            key,
            signed_updates=True,
        )

        require(
            project == "homecloud-user",
            "Unexpected runtime project",
        )

        self.m["verify_recovery_services"](
            config,
            self.deps,
            installed,
            project,
        )

        history = self.migrations(
            config, deployment, installed,
        )

        registry, failed, proof = self.checkpoint(
            config,
            key,
            manifest,
            runtime_hash,
        )

        containers = self.healthy()

        require(
            self.trusted_identity()
                == (identities, config_raw),
            "Trusted host identity changed during baseline",
        )

        require(
            self.m["read_installed_lock"]()
                == (installed, payload),
            "Installed payload changed during baseline",
        )

        self.idle()
        self.systemd_ready()

        remaining()

        return {
            "commit": commit,
            "manifest": manifest,
            "installedPayload": hashlib.sha256(
                payload
            ).hexdigest(),
            "signedPayload": hashlib.sha256(
                signed
            ).hexdigest(),
            "configuration": hashlib.sha256(
                config_raw
            ).hexdigest(),
            "workerAndLauncher": identities,
            "runtime": runtime_hash,
            "migrationHistory": history,
            "retentionRegistry": registry,
            "failedRetentionRegistry": failed,
            "checkpointProof": proof,
            "containers": containers,
        }

    def admit(self):
        args = self.args

        with budget(1200):
            before = self.baseline(
                args.installed, args.manifest,
            )

            if args.mode == "ui":
                candidate, _, _ = safe_json_file(
                    ROOT / "status/release-candidate.json",
                    mode=0o640,
                    gid=65533,
                    limit=4096,
                )

                require(
                    candidate["status"] == "available"
                    and candidate["channel"] == "test"
                    and candidate[
                        "installedManifestSha256"
                    ] == args.manifest
                    and candidate["available"][
                        "manifestSha256"
                    ] == args.target
                    and candidate["available"][
                        "gitSha"
                    ] == args.target_commit
                    and candidate["available"][
                        "version"
                    ] == "test-" + args.target_commit
                    and candidate["expiresAt"] > time.time() + 90,
                    "Fresh exact signed candidate required",
                )

                require(
                    not archived_paths(args.target),
                    "Historical target receipts require reconciliation",
                )

            self.idle()
            self.systemd_ready()

            return before

    def journal_events(self):
        require(
            boot_identity() == self.boot,
            "Host boot changed during scenario",
        )

        raw = command(
            "journalctl",
            "--boot=" + self.boot,
            "--unit=" + SERVICE,
            "--output=json",
            "--output-fields=MESSAGE,_BOOT_ID,"
            "_SYSTEMD_UNIT,_SYSTEMD_INVOCATION_ID,"
            "__MONOTONIC_TIMESTAMP",
            "--no-pager",
            "--quiet",
            timeout=30,
        )

        require(
            len(raw) <= 8388608,
            "Journal observation too large",
        )

        events = []

        for line in raw.splitlines():
            item = unique_json(line)

            require(
                type(item) is dict,
                "Invalid journal event",
            )

            events.append(item)

        return events

    def cycles(self):
        return parse_wait_cycles(
            self.journal_events(),
            self.boot,
            self.start_mono,
            self.args.expirations,
        )

    def pending_identity(self):
        return read_pending_request(
            REQUEST, self.args.target,
        )

    def unchanged_pending(self, original):
        require(
            self.pending_identity() == original,
            "Pending installation request changed",
        )

        for path in (
            CURRENT, MARKER, TRANSACTION, INTENT,
        ):
            require(
                absent(path),
                "Premature transaction mutation: " + path.name,
            )

    def shared_available(self):
        try:
            fd = self.m[
                "acquire_release_operation_lock"
            ]()
        except BlockingIOError as error:
            if not is_contention(error):
                raise
            return False

        os.close(fd)
        return True

    def require_active_wait(self, cycles):
        require(
            cycles_ready(
                cycles, self.args.expirations,
            ),
            "Required invocation chronology incomplete",
        )

        require(
            property_of(SERVICE, "InvocationID")
                == cycles[-1][0]
            and property_of(SERVICE, "ActiveState")
                in ("activating", "active"),
            "Observed final invocation is not active",
        )

    def contend(self):
        args = self.args

        with budget(360):
            self.idle()
            self.systemd_ready()

            self.start_mono = (
                time.monotonic_ns() // 1000
            )

            original = None

            if args.mode == "idle":
                command(
                    "systemctl", "start",
                    "--no-block", SERVICE,
                )

            else:
                emit(
                    "Submit the exact update using HomeCloud Web UI."
                )
                emit(
                    "Submit once; do not start systemd manually."
                )

                wait_until(
                    lambda: not absent(REQUEST),
                    60,
                    "real UI installation request",
                )

                original = self.pending_identity()

            wait_until(
                self.cycles,
                30,
                "actual launcher wait",
            )

            self.watcher_ready()

            if args.lock == "local":
                wait_until(
                    self.shared_available,
                    15,
                    "global lock availability",
                )

                emit("EVIDENCE: global lock obtainable")

            if args.expirations:

                def complete_cycles():
                    self.watcher_ready()
                    self.unchanged_pending(original)

                    cycles = self.cycles()

                    if cycles_ready(
                        cycles, args.expirations,
                    ):
                        return cycles

                    return None

                wait_until(
                    complete_cycles,
                    270,
                    "three expirations and fourth invocation",
                )

            else:
                bounded_sleep(8)

            cycles = self.cycles()

            self.require_active_wait(cycles)
            self.watcher_ready()

            if args.mode == "idle":
                self.idle()
            else:
                self.unchanged_pending(original)

            # Re-observe the complete chronology immediately
            # before returning to the lock-release boundary.
            final_cycles = self.cycles()

            require(
                final_cycles == cycles,
                "Wait chronology changed before release",
            )

            self.require_active_wait(final_cycles)

            if args.mode == "ui":
                self.unchanged_pending(original)
            else:
                self.idle()

            remaining()

            emit(
                "EVIDENCE: "
                + json.dumps(
                    {
                        "boot": self.boot,
                        "startMonotonic": self.start_mono,
                        "cycles": final_cycles,
                    },
                    sort_keys=True,
                )
            )

    def finish_idle(self, before):
        wait_until(
            lambda: property_of(
                SERVICE, "ActiveState"
            ) == "inactive",
            90,
            "idle service completion",
        )

        with self.locked():
            with budget(1200):
                after = self.baseline(
                    self.args.installed,
                    self.args.manifest,
                )

                compare_baselines(before, after)

                require(
                    cycles_ready(self.cycles(), 0),
                    "Unexpected terminal idle chronology",
                )

    def completed_receipt(self):
        args = self.args

        paths = []

        if not absent(CURRENT):
            paths.append(CURRENT)

        paths.extend(
            archived_paths(args.target)
        )

        complete = []

        for path in paths:
            try:
                value = receipt_read(path)
            except FileNotFoundError:
                continue

            require(
                value["manifestSha256"] == args.target,
                "Unexpected installation receipt",
            )

            require(
                value.get("status")
                not in ("STOP", "MANUAL_RECOVERY_REQUIRED"),
                "Installation requires reconciliation",
            )

            if (
                value.get("status") == "INSTALLED"
                and value.get("phase") == "COMPLETE"
            ):
                complete.append(value)

        if complete:
            require(
                all(
                    value == complete[0]
                    for value in complete
                ),
                "Conflicting terminal receipts",
            )

            return complete[0]

        return None

    def finish_ui(self, before):
        args = self.args

        receipt = wait_until(
            self.completed_receipt,
            1800,
            "automatic installation",
        )

        wait_until(
            lambda: property_of(
                SERVICE, "ActiveState"
            ) == "inactive",
            120,
            "install service completion",
        )

        archive_name = self.m[
            "receipt_archive_name"
        ](receipt)

        require(
            re.fullmatch(
                args.target + r"-[a-f0-9]{16}\.json",
                archive_name,
            ),
            "Invalid exact archive identity",
        )

        archived = ARCHIVE / archive_name

        wait_until(
            lambda: (
                not absent(archived)
                and absent(CURRENT)
                and absent(REQUEST)
                and absent(MARKER)
                and absent(TRANSACTION)
                and absent(INTENT)
            ),
            600,
            "automatic receipt archival",
        )

        with self.locked():
            with budget(1200):
                after = self.baseline(
                    args.target_commit,
                    args.target,
                )

                require(
                    archived_paths(args.target)
                        == [archived],
                    "Unexpected archived receipt inventory",
                )

                require(
                    receipt_read(archived) == receipt,
                    "Archived receipt differs from terminal receipt",
                )

                registry = after["retentionRegistry"]

                require(
                    registry is not None,
                    "Rollback registry missing",
                )

                entry = registry["current"]

                require(
                    entry["candidate"] == args.target
                    and entry["previous"] == args.manifest,
                    "Checkpoint transition identity mismatch",
                )

                # The TEST candidate must retain the exact
                # independently pinned corrected worker.
                for path, identity in (
                    after["workerAndLauncher"].items()
                ):
                    require(
                        identity[0] == args.worker_sha,
                        "Corrected worker identity changed",
                    )

                require(
                    after["migrationHistory"]
                        == before["migrationHistory"],
                    "Migration history changed in queue qualification",
                )

                emit(
                    "EVIDENCE: backup ID "
                    + entry["backup_id"]
                )

                emit(
                    "EVIDENCE: exact archived receipt "
                    + archive_name
                )

    def final_guard(self):
        with budget(60):
            self.idle()
            self.systemd_ready()

            require(
                boot_identity() == self.boot,
                "Boot identity changed",
            )


def qualify(runtime):
    args = runtime.args

    runtime.prepare()

    with runtime.locked() as owned:
        before = runtime.admit()

        runtime.retain_test_lock(owned)
        runtime.contend()

    # No scenario PASS is emitted while a test lock is owned.
    emit("EVIDENCE: own contention lock released")

    if args.mode == "idle":
        runtime.finish_idle(before)

        marker = (
            "HOMECLOUD_QUEUE_NATIVE_IDLE_"
            + args.lock.upper()
            + "_PASS"
        )

    else:
        runtime.finish_ui(before)

        marker = (
            "HOMECLOUD_QUEUE_NATIVE_UI_"
            + args.lock.upper()
            + "_EXPIRATIONS_"
            + str(args.expirations)
            + "_PASS"
        )

    runtime.final_guard()

    emit(marker)


def report_failure(error):
    last = error.__traceback__

    while last is not None and last.tb_next is not None:
        last = last.tb_next

    result = {
        "errorType": type(error).__name__,
    }

    if last is not None:
        result["function"] = (
            last.tb_frame.f_code.co_name
        )
        result["line"] = last.tb_lineno

        if (
            last.tb_frame.f_code is require.__code__
            or isinstance(error, BudgetExpired)
        ):
            result["reason"] = str(error)

    emit(json.dumps(result, sort_keys=True))


def run_scenario(runtime):
    try:
        qualify(runtime)
        return 0

    except BaseException as error:
        emit(
            "HOMECLOUD_QUEUE_NATIVE_SCENARIO_INCOMPLETE"
        )

        report_failure(error)

        emit(
            "RECONCILIATION_REQUIRED: "
            "an accepted request may continue automatically"
        )

        emit(
            "Do not repeat POST, remove requests, "
            "stop foreign operations or roll back automatically."
        )

        try:
            reconciliation(runtime.args.target)
        except BaseException as reconciliation_error:
            emit("RECONCILIATION_OBSERVATION_INCOMPLETE")
            report_failure(reconciliation_error)

        return 1


def interrupted(signum, frame):
    raise InterruptedError(
        "Qualification interrupted by signal "
        + str(signum)
    )


def main(argv=None):
    parser = argparse.ArgumentParser(
        description=__doc__,
    )

    parser.add_argument(
        "--mode",
        choices=("idle", "ui", "reconcile"),
        required=True,
    )

    parser.add_argument(
        "--lock",
        choices=("global", "local"),
    )

    parser.add_argument("--installed")
    parser.add_argument("--manifest")
    parser.add_argument("--worker-sha")
    parser.add_argument("--target")
    parser.add_argument("--target-commit")

    parser.add_argument(
        "--expirations",
        type=int,
        choices=(0, 3),
        default=0,
    )

    args = parser.parse_args(argv)

    require(
        os.geteuid() == 0
        and sys.platform == "linux",
        "Root Linux host required",
    )

    require(
        sys.flags.isolated
        and sys.flags.no_site
        and sys.flags.dont_write_bytecode,
        "Run with /usr/bin/python3 -I -S -B",
    )

    os.environ["PATH"] = (
        "/usr/sbin:/usr/bin:/sbin:/bin"
    )

    os.environ["HOMECLOUD_OPENSSL"] = (
        "/usr/bin/openssl"
    )

    with budget(30):
        require(
            command("hostname", "-s")
                == "homecloud-test",
            "Dedicated TEST host required",
        )

    if args.target is not None:
        require(
            re.fullmatch(
                r"[a-f0-9]{64}", args.target,
            ),
            "Invalid target identity",
        )

    if args.mode == "reconcile":
        require(
            not args.lock
            and not args.expirations
            and not args.installed
            and not args.manifest
            and not args.worker_sha
            and not args.target_commit,
            "Reconciliation must be observation only",
        )

        reconciliation(args.target)
        return 0

    require(
        args.lock is not None
        and args.installed
        and re.fullmatch(r"[a-f0-9]{40}", args.installed)
        and args.manifest
        and re.fullmatch(r"[a-f0-9]{64}", args.manifest)
        and args.worker_sha
        and re.fullmatch(r"[a-f0-9]{64}", args.worker_sha),
        "Exact qualification identities required",
    )

    if args.mode == "idle":
        require(
            not args.target
            and not args.target_commit
            and args.expirations == 0,
            "Idle mode cannot install updates",
        )

    else:
        require(
            args.target
            and args.target != args.manifest
            and args.target_commit
            and re.fullmatch(
                r"[a-f0-9]{40}", args.target_commit,
            )
            and args.target_commit != args.installed,
            "Different signed candidate required",
        )

    for signum in (
        signal.SIGTERM,
        signal.SIGHUP,
        signal.SIGINT,
    ):
        signal.signal(signum, interrupted)

    return run_scenario(
        Qualification(args)
    )


if __name__ == "__main__":
    sys.exit(main())
