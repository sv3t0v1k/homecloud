#!/usr/bin/env python3
"""Durable restore admission. Never automatically resume writers."""

from contextlib import contextmanager
from contextvars import ContextVar
import fcntl
import gzip
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import stat
import sys
import subprocess
import tempfile

import recovery_storage as storage
import restore_storage as restore

ROOT = Path(__file__).resolve().parent.parent
TEST_ROOT = Path("/home/hs/homecloud-test")
RELEASE_ROOT = Path("/opt/homecloud")

RECEIPT = "restore.pending.json"
FORMAT = "homecloud-restore-transaction-v1"
_ORDINARY_RESTORE_SCOPE = ContextVar("homecloud_ordinary_restore_scope",default=None)


def require(ok, message):
    if not ok:
        raise storage.StorageError(message)


def identity(info):
    return [info.st_dev, info.st_ino]


def missing(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return True
    return False


def valid_token(token):
    return isinstance(token, str) and bool(
        re.fullmatch(r"[a-f0-9]{32}", token)
    )


def runtime(snapshot):
    storage.backup_local_daemon()

    require(
        snapshot.get("type") == "bind"
        and snapshot.get("target") == "/storage",
        "Restore requires qualified bind storage",
    )

    if storage.test_channel(snapshot.get("project")):
        require(ROOT == TEST_ROOT, "Wrong TEST checkout")

        state = ROOT / ".runtime/maintenance"
        channel = ROOT / ".runtime/test-channel"

        storage.qualified_state_path(channel)

        info = channel.lstat()

        require(
            stat.S_ISDIR(info.st_mode)
            and info.st_uid == 0
            and stat.S_IMODE(info.st_mode) == 0o700,
            "Unsafe TEST channel directory",
        )

        lock = channel / "install.lock"

    else:
        require(
            ROOT == (
                storage.verified_user_recovery_root()
                or RELEASE_ROOT
            ),
            "Wrong RELEASE checkout",
        )

        state = storage.RELEASE_MAINTENANCE_ROOT
        lock = state / storage.RELEASE_OPERATION_LOCK

    storage.qualified_state_path(ROOT)
    storage.qualified_state_path(state)

    info = state.lstat()

    require(
        stat.S_ISDIR(info.st_mode)
        and info.st_uid == storage.BACKUP_STATE_UID
        and info.st_gid == storage.BACKUP_STATE_GID
        and stat.S_IMODE(info.st_mode) == 0o711,
        "Unsafe restore maintenance directory",
    )

    return state, lock


def inspect_lock(lock, fd):
    opened = os.fstat(fd)
    visible = lock.lstat()

    require(
        stat.S_ISREG(opened.st_mode)
        and stat.S_ISREG(visible.st_mode)
        and opened.st_uid == storage.BACKUP_STATE_UID
        and opened.st_nlink == 1
        and stat.S_IMODE(opened.st_mode) == 0o600
        and identity(opened) == identity(visible),
        "Unsafe restore operation lock",
    )


def prepare_lock(lock):
    if storage.verified_user_recovery_root() is not None:
        shared, _ = storage.verify_user_recovery_locks(os.environ)
        require(
            lock == storage.RELEASE_MAINTENANCE_ROOT
                / storage.RELEASE_OPERATION_LOCK,
            "Invalid inherited restore lock path",
        )
        storage.verify_inherited_operation_lock(lock, shared)
        return

    fd = os.open(
        lock,
        os.O_CREAT | os.O_RDWR
        | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
        0o600,
    )

    try:
        inspect_lock(lock, fd)
    finally:
        os.close(fd)


def hold_operation(lock, fd, acquire=False):
    if storage.verified_user_recovery_root() is not None:
        storage.verify_user_recovery_locks(os.environ)
        require(
            lock == storage.RELEASE_MAINTENANCE_ROOT
                / storage.RELEASE_OPERATION_LOCK,
            "Invalid inherited restore operation",
        )
        storage.verify_inherited_operation_lock(lock, fd)
        return

    inspect_lock(lock, fd)

    if not acquire:
        contender = os.open(
            lock,
            os.O_RDONLY | os.O_NOFOLLOW
            | os.O_NONBLOCK | os.O_CLOEXEC,
        )

        try:
            inspect_lock(lock, contender)

            try:
                fcntl.flock(
                    contender,
                    fcntl.LOCK_EX | fcntl.LOCK_NB,
                )
            except BlockingIOError:
                pass
            else:
                raise storage.StorageError(
                    "Restore operation lock is not held"
                )
        finally:
            os.close(contender)

    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    inspect_lock(lock, fd)


def marker_identity(state):
    info = (state / storage.MAINTENANCE_MARKER).lstat()

    require(
        stat.S_ISREG(info.st_mode)
        and info.st_uid == storage.BACKUP_STATE_UID
        and info.st_gid == storage.BACKUP_STATE_GID
        and info.st_nlink == 1
        and stat.S_IMODE(info.st_mode) == 0o600,
        "Unsafe restore maintenance marker",
    )

    return identity(info)


def create_inhibit(state):
    path = ROOT / "deploy/linux/maintenance-inhibit.py"

    storage.qualified_state_path(path.parent)

    info = path.lstat()

    require(
        stat.S_ISREG(info.st_mode)
        and info.st_uid == 0
        and not (info.st_mode & 0o022)
        and path.resolve(strict=True) == path,
        "Untrusted maintenance helper",
    )

    spec = importlib.util.spec_from_file_location(
        "restore_inhibitor", path
    )

    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    module.create_inhibit(str(state))


def sync_directory(path):
    fd = os.open(
        path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    )
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


@contextmanager
def ordinary_restore_authority(environment, approved, *, generation, archive_sha256):
    """Bind the host's journal to an ordinary, selected and signed restore.

    This scope does not create maintenance state or admit destructive work.
    It cannot be used as an environment-based legacy/checkpoint fallback.
    """
    from recovery_config import checked_ordinary_command_scope,load_ordinary_ssd_recovery_config

    require(_ORDINARY_RESTORE_SCOPE.get() is None and type(approved) is dict
            and type(generation) is str and bool(re.fullmatch(r"hc_[0-9]{8}T[0-9]{6}Z_[a-f0-9]{16}",generation))
            and type(archive_sha256) is str and bool(re.fullmatch(r"[a-f0-9]{64}",archive_sha256)),
            "Invalid ordinary restore scope")
    verified = load_ordinary_ssd_recovery_config(environment,action="restore",generation=generation)
    require(verified == approved,"Ordinary restore authority differs")
    checked = checked_ordinary_command_scope()
    intent = verified["intent"]
    require(checked is not None and checked == tuple(verified["compose_argv"])
            and (intent["action"],intent["generation"]) == ("restore",generation),
            "Ordinary restore command/selection scope differs")
    inherited = storage.verify_user_recovery_locks(environment)
    require(len(inherited) == 2 and inherited[0] != inherited[1],"Missing both ordinary restore locks")
    record = {
        "format":"homecloud-ordinary-restore-binding-v1","channel":intent["channel"],
        "project":intent["project"],"generation":generation,"archive_sha256":archive_sha256,
        "manifest_sha256":intent["manifest_sha256"],"runtime_sha256":intent["runtime_sha256"],
        "policy_sha256":verified["policy_sha256"],"external":intent["external"],
    }
    # Snapshot all attempt authority; callbacks never receive a mutable copy.
    binding = json.dumps(record,sort_keys=True,separators=(",",":"))
    signed = json.dumps(intent,sort_keys=True,separators=(",",":"))
    scope = (dict(environment),inherited,checked,signed,binding,generation)
    token = _ORDINARY_RESTORE_SCOPE.set(scope)
    try:
        yield checked_ordinary_restore_binding()
    finally:
        _ORDINARY_RESTORE_SCOPE.reset(token)


def checked_ordinary_restore_binding():
    scope = _ORDINARY_RESTORE_SCOPE.get()
    if scope is None:
        return None
    from recovery_config import checked_ordinary_command_scope,read_manual_ssd_recovery_intent

    environment,locks,argv,signed,binding,generation = scope
    require(checked_ordinary_command_scope() == argv
            and storage.verify_user_recovery_locks(environment) == locks
            and read_manual_ssd_recovery_intent(environment,action="restore",generation=generation)
                == json.loads(signed),
            "Ordinary restore scope changed")
    return json.loads(binding)


def require_restore_receipt_scope(receipt):
    binding = checked_ordinary_restore_binding()
    require(type(receipt) is dict and ((binding is None and "ordinary" not in receipt)
            or (binding is not None and receipt.get("ordinary") == binding)),
            "Restore journal belongs to a different authority")


def write_receipt(state, receipt, first=False):
    require_restore_receipt_scope(receipt)
    path = state / RECEIPT

    if first:
        fd = os.open(
            path,
            os.O_WRONLY | os.O_CREAT
            | os.O_EXCL | os.O_NOFOLLOW,
            0o600,
        )
        temporary = None
    else:
        fd, temporary = tempfile.mkstemp(
            prefix=".restore-checkpoint-", dir=state
        )

    try:
        with os.fdopen(fd, "w") as stream:
            os.fchmod(stream.fileno(), 0o600)
            json.dump(receipt, stream, sort_keys=True)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())

        if temporary is not None:
            os.replace(temporary, path)

        sync_directory(state)

    finally:
        if temporary is not None:
            try:
                os.unlink(temporary)
            except FileNotFoundError:
                pass


def read_receipt(state, snapshot, token, allow_ready=False):
    require(valid_token(token), "Invalid restore token")

    path = state / RECEIPT

    fd = os.open(
        path,
        os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
    )

    with os.fdopen(fd, "r") as stream:
        info = os.fstat(stream.fileno())

        require(
            stat.S_ISREG(info.st_mode)
            and info.st_uid == storage.BACKUP_STATE_UID
            and info.st_nlink == 1
            and stat.S_IMODE(info.st_mode) == 0o600
            and 0 < info.st_size <= 1024 * 1024,
            "Unsafe restore checkpoint",
        )

        receipt = json.load(stream)

    require_restore_receipt_scope(receipt)
    marker_ok = (
        allow_ready
        and receipt.get("phase") == "READY"
        and missing(state / storage.MAINTENANCE_MARKER)
    )

    if not marker_ok:
        marker_ok = (
            receipt.get("marker_identity") == marker_identity(state)
        )

    require(
        receipt.get("format") == FORMAT
        and receipt.get("token") == token
        and receipt.get("snapshot") == snapshot
        and marker_ok,
        "Restore checkpoint identity mismatch",
    )

    return receipt


def validate_backend(snapshot, state):
    # Only the checked process-local ordinary restore may use the SSD ON
    # profile. A legacy caller cannot select it by supplying an environment.
    ordinary = checked_ordinary_restore_binding()
    if ordinary is not None:
        require(snapshot.get("project") == ordinary["project"]
                and not storage.test_channel(snapshot.get("project")),
                "Ordinary restore backend scope differs")
    storage.checked_storage(snapshot)

    backend = storage.only(
        storage.query([
            *storage.docker_command(), "inspect", snapshot["container_id"],
        ], True),
        "restore backend",
    )

    require(
        backend.get("Id") == snapshot["container_id"]
        and backend.get("Image") == snapshot["image_id"],
        "Restore backend identity mismatch",
    )

    config = backend.get("Config", {})

    require(
        config.get("Entrypoint") == [
            "sh", "/run/homecloud/startup-gate.sh", "backend",
        ]
        and config.get("User") == "1001:65533",
        "Backend lacks qualified restore admission",
    )

    expected = {
        "/run/homecloud/maintenance": str(state),
        "/run/homecloud/startup-gate.sh":
            str(ROOT / "deploy/linux/startup-gate.sh"),
    }

    for target, source in expected.items():
        mount = storage.only(
            [
                item for item in backend.get("Mounts", [])
                if item.get("Destination") == target
            ],
            "restore gate mount",
        )

        require(
            mount.get("Type") == "bind"
            and mount.get("Source") == source
            and mount.get("RW") is False,
            "Unqualified restore gate mount",
        )

    env = config.get("Env", [])

    for key, value in (
        ("UPLOAD_SSD_ENABLED", "true" if ordinary is not None else "false"),
        ("UPLOAD_SSD_RECOVERY_MODE", "manual"),
    ):
        require(
            [
                item for item in env
                if item.startswith(key + "=")
            ] == [key + "=" + value],
            "SSD restore configuration is unsupported",
        )

    return backend


def begin(snapshot, state, lock, operation_fd, token, *, drain_handoff=None):
    require(valid_token(token), "Invalid restore token")
    ordinary = checked_ordinary_restore_binding()
    require((ordinary is None and drain_handoff is None)
            or (ordinary is not None and callable(drain_handoff)
                and snapshot.get("project") == ordinary["project"]
                and not storage.test_channel(snapshot.get("project"))),
            "Ordinary restore requires its own signed writer drain")

    hold_operation(lock, operation_fd, acquire=True)

    if storage.test_channel(snapshot["project"]):
        require(
            missing(lock.parent / "pending.json"),
            "Pending TEST installation prevents restore",
        )
    else:
        storage.assert_no_release_foreign_transaction()

    require(
        missing(state / RECEIPT)
        and missing(state / storage.MAINTENANCE_MARKER)
        and missing(state / "site-edge.pending.json")
        and not list(state.glob("restore-migration.*")),
        "Existing maintenance requires operator review",
    )

    backend = validate_backend(snapshot, state)
    services = {
        name: {"Id": item["Id"], "Image": item["Image"]}
        for name, item in storage.release_service_inventory(
            snapshot, require_ready=False
        ).items()
    }

    root = Path(snapshot["source"])
    info = root.lstat()

    require(
        root.resolve(strict=True) == root
        and stat.S_ISDIR(info.st_mode)
        and info.st_uid == restore.RESTORE_UID
        and info.st_gid == restore.RESTORE_GID
        and stat.S_IMODE(info.st_mode) == 0o700
        and identity(info) == snapshot["bind_identity"],
        "Unqualified restore storage root",
    )

    restore.reject_nested_mounts(root)

    require(
        missing(root / restore.STAGE)
        and missing(root / restore.SWAP),
        "Retained storage artifacts require operator review",
    )

    if ordinary is not None:
        drain_handoff("before-intent")
        storage.assert_no_release_foreign_transaction()
        require(missing(state / RECEIPT) and missing(state / storage.MAINTENANCE_MARKER)
                and not list(state.glob("restore-migration.*")),
                "Ordinary restore maintenance ownership changed")
    create_inhibit(state)

    receipt = {
        "format": FORMAT,
        "token": token,
        "phase": "INHIBITED",
        "snapshot": snapshot,
        "marker_identity": marker_identity(state),
        "services": services,
    }

    if ordinary is not None:
        receipt["ordinary"] = ordinary
    write_receipt(state, receipt, first=True)

    storage.verify_backup_inhibitor(snapshot, backend, expected_identity=receipt["marker_identity"])
    if ordinary is not None:
        drain_handoff("before-stop")
    storage.release_compose(
        "stop", "--timeout", "60","ingress","frontend","backend",
        *(["preview-worker"] if ordinary is not None and snapshot.get("preview_worker") else []),
    )

    storage.checked_storage(snapshot)
    storage.verify_backup_writers(snapshot)

    receipt["phase"] = "WRITERS_STOPPED"
    write_receipt(state, receipt)

    return receipt


def acquire_root(
    snapshot, state, lock, operation_fd, root_fd, token
):
    hold_operation(lock, operation_fd)

    receipt = read_receipt(state, snapshot, token)

    require(
        receipt["phase"] == "WRITERS_STOPPED",
        "Restore writer shutdown is not confirmed",
    )

    storage.backup_fence(snapshot, root_fd, acquire=True)
    restore.assert_root(snapshot, root_fd)

    receipt["phase"] = "ROOT_FENCED"
    write_receipt(state, receipt)

    return receipt


def verify_ordinary_restore_inhibition(snapshot,state,lock,operation_fd,token,approved):
    """Own only the restore's stopped writers; never accept a backup checkpoint."""
    binding = checked_ordinary_restore_binding()
    require(binding is not None and binding["project"] == snapshot.get("project")
            and binding["policy_sha256"] == approved.get("policy_sha256")
            and binding["generation"] == approved["intent"].get("generation"),
            "Missing exact ordinary restore inhibition scope")
    hold_operation(lock,operation_fd)
    receipt = read_receipt(state,snapshot,token)
    require(receipt["phase"] in ("ROOT_FENCED","STORAGE_STAGED","DB_IN_FLIGHT","DB_RESTORED",
                                 "STORAGE_SWITCHED","SCHEMA_VERIFIED","RECONCILED")
            and not list(state.glob("restore-migration.*")),
            "Ordinary restore not in an owned stopped-writers phase")
    storage.checked_storage(snapshot)
    services = storage.release_service_inventory(snapshot,require_ready=False)
    require(storage.release_service_identities(services)
            == storage.release_service_identities(receipt["services"]),
            "Ordinary restore service inventory changed")
    plan = approved["plan"]
    upload = Path(storage.clean_path(plan["upload_mount"])) / "homecloud-upload"
    external = tuple(Path(storage.clean_path(path)) for path in plan["manual_external_paths"])
    backend = storage.verify_backup_writers(snapshot,upload_root=upload,external_roots=external,
                                            **storage.ordinary_reference_writer_scope(plan))
    storage.verify_backup_inhibitor(snapshot,backend,expected_identity=receipt["marker_identity"])
    require(read_receipt(state,snapshot,token) == receipt,
            "Ordinary restore receipt changed during inhibition proof")
    return receipt


def check_root(snapshot, state, lock, operation_fd, root_fd, token):
    """Recheck this restore transaction before staging or SQL mutation.

    Backup capture deliberately refuses restore receipts. Restore admission
    instead binds both inherited fences to its own receipt/token/inhibitor.
    """
    hold_operation(lock, operation_fd)
    receipt = read_receipt(state, snapshot, token)
    require(receipt["phase"] == "ROOT_FENCED", "Unexpected restore root check phase")
    require(not list(state.glob("restore-migration.*")), "Unexpected restore migration permit")
    services = storage.release_service_inventory(snapshot, require_ready=False)
    require(
        storage.release_service_identities(services)
        == storage.release_service_identities(receipt["services"]),
        "Restore service identity changed before mutation",
    )
    restore.assert_root(snapshot, root_fd)
    backend = storage.verify_backup_writers(snapshot)
    storage.verify_backup_inhibitor(
        snapshot, backend, expected_identity=receipt["marker_identity"]
    )
    # Re-read the durable identity after the filesystem/Docker rechecks.
    require(read_receipt(state, snapshot, token) == receipt, "Restore checkpoint changed during root check")



def migration_permit(state, token):
    require(valid_token(token), "Invalid restore token")
    device, inode = marker_identity(state)
    return state / ("restore-migration.%s.%s.%s" % (token, device, inode))


def migration_container_name(token):
    require(valid_token(token), "Invalid restore token")
    return "homecloud-restore-migration-" + token


def assert_no_migration_container(token):
    for selector in (
        "label=homecloud.restore.migration=" + token,
        "name=^/" + migration_container_name(token) + "$",
    ):
        require(
            not storage.query([
                *storage.docker_command(), "ps", "-a", "-q",
                "--no-trunc", "--filter", selector,
            ]),
            "Restore migration container remains present",
        )


def mark_storage_switched(
    snapshot, state, lock, operation_fd, root_fd, token
):
    hold_operation(lock, operation_fd)

    receipt = read_receipt(state, snapshot, token)

    require(
        receipt["phase"] == "DB_RESTORED",
        "Unexpected storage switch phase",
    )

    root = restore.assert_root(snapshot, root_fd)
    # Use the pinned root, not any caller-supplied path.
    root = Path(snapshot["source"])

    require(
        missing(root / restore.STAGE),
        "Restore staging remains present",
    )

    swap = (root / restore.SWAP).lstat()

    require(
        stat.S_ISDIR(swap.st_mode)
        and swap.st_uid == storage.BACKUP_STATE_UID
        and stat.S_IMODE(swap.st_mode) == 0o700,
        "Missing or unsafe retained original storage",
    )

    receipt["swap_identity"] = identity(swap)
    receipt["phase"] = "STORAGE_SWITCHED"

    write_receipt(state, receipt)
    return receipt


def assert_retained_swap(snapshot, receipt):
    root = Path(snapshot["source"])

    require(
        missing(root / restore.STAGE),
        "Restore staging remains present",
    )

    swap = (root / restore.SWAP).lstat()

    require(
        stat.S_ISDIR(swap.st_mode)
        and swap.st_uid == storage.BACKUP_STATE_UID
        and stat.S_IMODE(swap.st_mode) == 0o700
        and identity(swap) == receipt.get("swap_identity"),
        "Retained original storage identity changed",
    )


def open_root_fenced(snapshot):
    fd = os.open(
        snapshot["source"],
        os.O_RDONLY | os.O_DIRECTORY
        | os.O_NOFOLLOW | os.O_CLOEXEC,
    )

    try:
        storage.backup_fence(snapshot, fd, acquire=True)
        restore.assert_root(snapshot, fd)
        return fd
    except BaseException:
        os.close(fd)
        raise


def create_migration_permit(state, token):
    permit = migration_permit(state, token)

    fd = os.open(
        permit,
        os.O_WRONLY | os.O_CREAT
        | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
        0o600,
    )

    try:
        info = os.fstat(fd)

        require(
            stat.S_ISREG(info.st_mode)
            and info.st_uid == storage.BACKUP_STATE_UID
            and info.st_gid == storage.BACKUP_STATE_GID
            and info.st_nlink == 1
            and stat.S_IMODE(info.st_mode) == 0o600,
            "Unsafe migration permit identity",
        )

        os.write(fd, b"homecloud-restore-migration-v1\n")
        os.fsync(fd)

        require(
            identity(permit.lstat()) == identity(info),
            "Migration permit identity changed",
        )

        sync_directory(state)
        return identity(info)

    finally:
        os.close(fd)


def revoke_migration_permit(state, token, expected):
    permit = migration_permit(state, token)
    info = permit.lstat()

    require(
        stat.S_ISREG(info.st_mode)
        and info.st_uid == storage.BACKUP_STATE_UID
        and info.st_gid == storage.BACKUP_STATE_GID
        and info.st_nlink == 1
        and stat.S_IMODE(info.st_mode) == 0o600
        and identity(info) == expected,
        "Migration permit identity changed",
    )

    permit.unlink()
    sync_directory(state)


def run_migration(snapshot, state, lock, operation_fd, token):
    """The host releases root flock only for the fenced migration."""
    hold_operation(lock, operation_fd)

    receipt = read_receipt(state, snapshot, token)

    require(
        receipt["phase"] == "STORAGE_SWITCHED",
        "Storage switch checkpoint required",
    )

    assert_no_migration_container(token)

    # Refuse if the caller still holds an independent root lock.
    fd = open_root_fenced(snapshot)

    try:
        assert_retained_swap(snapshot, receipt)

        require(
            not list(state.glob("restore-migration.*")),
            "Existing migration authorization requires review",
        )

        receipt["permit_identity"] = create_migration_permit(
            state, token
        )

        receipt["phase"] = "MIGRATION_RUNNING"
        write_receipt(state, receipt)

    finally:
        os.close(fd)

    # The dedicated Node supervisor acquires the same inode flock.
    # A durable inhibitor and receipt survive a host-side crash.
    storage.release_compose(
        "run", "--rm", "--no-deps", "--pull", "never",
        "--name", migration_container_name(token),
        "--label", "homecloud.restore.migration=" + token,
        "-T", "backend",
        "node", "docker/copy-root-fence-supervisor.cjs",
        "--restore-migration", token,
    )

    # Success requires the migration container to be gone.
    assert_no_migration_container(token)

    fd = open_root_fenced(snapshot)

    try:
        receipt = read_receipt(state, snapshot, token)

        require(
            receipt["phase"] == "MIGRATION_RUNNING",
            "Unexpected migration checkpoint",
        )

        assert_retained_swap(snapshot, receipt)
        assert_no_migration_container(token)

        revoke_migration_permit(
            state, token, receipt["permit_identity"]
        )

        receipt["phase"] = "MIGRATED"
        write_receipt(state, receipt)

    finally:
        os.close(fd)

    return receipt


def acquire_after_migration(
    snapshot, state, lock, operation_fd, root_fd, token
):
    hold_operation(lock, operation_fd)

    receipt = read_receipt(state, snapshot, token)

    require(
        receipt["phase"] == "MIGRATED"
        and not list(state.glob("restore-migration.*")),
        "Migration completion not confirmed",
    )

    assert_no_migration_container(token)

    storage.backup_fence(snapshot, root_fd, acquire=True)
    restore.assert_root(snapshot, root_fd)

    assert_retained_swap(snapshot, receipt)
    assert_no_migration_container(token)

    receipt["phase"] = "POST_MIGRATION_FENCED"
    write_receipt(state, receipt)

    return receipt



def stream_ordinary_replay_transaction(dump_fd, target, *, expected_sha256,
                                       expected_size, max_sql_bytes, verify_dump,
                                       pulse, confirm_commit):
    """Send only a previously authenticated pg_dump in a commit-gated transaction.

    The caller must own DB_IN_FLIGHT with the exact stopped writers and must
    disconnect the psql stdin on failure. Never accept arbitrary SQL from an
    untrusted archive. An uncertain reply after COMMIT remains DB_IN_FLIGHT.
    """
    require(type(expected_sha256) is str and bool(re.fullmatch(r"[a-f0-9]{64}",expected_sha256))
            and type(expected_size) is int and expected_size > 0
            and type(max_sql_bytes) is int and 0 < max_sql_bytes <= 32*1024**4
            and all(callable(func) for func in (verify_dump,pulse,confirm_commit)),
            "Invalid ordinary replay stream authority")
    opened = os.fstat(dump_fd)

    def signature(info):
        return (info.st_dev,info.st_ino,info.st_mode,info.st_uid,info.st_gid,info.st_nlink,
                info.st_size,info.st_mtime_ns,info.st_ctime_ns)

    require(stat.S_ISREG(opened.st_mode) and opened.st_uid == os.geteuid()
            and opened.st_nlink == 1 and opened.st_size == expected_size
            and stat.S_IMODE(opened.st_mode) in (0o400,0o600),"Unsafe ordinary replay dump")
    original = signature(opened)

    def check():
        pulse()
        verify_dump(dump_fd)
        require(signature(os.fstat(dump_fd)) == original,"Ordinary replay dump changed")

    def send(data):
        pending = memoryview(data)
        while pending:
            count = target.write(pending)
            require(type(count) is int and 0 < count <= len(pending),"Ordinary database pipe write failed")
            pending = pending[count:]

    digest = hashlib.sha256()
    compressed = 0

    class Input:
        def read(self, size):
            nonlocal compressed
            require(type(size) is int and size >= 0,"Invalid ordinary replay compression read")
            check()
            chunk = os.read(dump_fd,min(size,1024*1024))
            compressed += len(chunk)
            require(compressed <= expected_size,"Ordinary replay dump grew")
            digest.update(chunk)
            return chunk

    offset = os.lseek(dump_fd,0,os.SEEK_CUR)
    try:
        check()
        os.lseek(dump_fd,0,os.SEEK_SET)
        send(b"BEGIN;\nDROP SCHEMA public CASCADE;\nCREATE SCHEMA public;\n")
        total = 0
        with gzip.GzipFile(filename="",fileobj=Input(),mode="rb") as decoded:
            while chunk := decoded.read(1024*1024):
                total += len(chunk)
                require(total <= max_sql_bytes,"Ordinary decoded SQL exceeds its bound")
                check()
                send(chunk)
        require(total > 0 and compressed == expected_size and digest.hexdigest() == expected_sha256,
                "Ordinary database replay did not consume the exact authenticated dump")
        check()
        confirm_commit()
        check()
        send(b"\nCOMMIT;\n")
        target.flush()
    finally:
        os.lseek(dump_fd,offset,os.SEEK_SET)


def database_replay_checkpoint(snapshot, state, lock, operation_fd, root_fd, token, *, phase):
    """Match the exact owned storage, service identities and inhibitor."""
    hold_operation(lock, operation_fd)
    receipt = read_receipt(state, snapshot, token)
    require(receipt["phase"] == phase, "Unexpected database restore phase")
    require(not list(state.glob("restore-migration.*")), "Unexpected restore migration permit")
    storage.backup_fence(snapshot, root_fd, acquire=False)
    restore.assert_root(snapshot, root_fd)
    restore.verify_staged_storage(snapshot, root_fd, receipt.get("staged_storage"))
    services = storage.release_service_inventory(snapshot, require_ready=False)
    require(
        storage.release_service_identities(services)
        == storage.release_service_identities(receipt["services"]),
        "Restore service identity changed at database replay boundary",
    )
    backend = storage.verify_backup_writers(snapshot)
    storage.verify_backup_inhibitor(snapshot, backend, expected_identity=receipt["marker_identity"])
    require(read_receipt(state, snapshot, token) == receipt,
            "Restore checkpoint changed at database replay boundary")
    return receipt


def ordinary_restore_window_args(window):
    return tuple(window[name] for name in ("snapshot","state","lock","operation_fd","root_fd","token"))


def replay_ordinary_restore_database(window,metadata,dump_fd,*,verify_dump,verify_current_database,
                                     max_sql_bytes):
    """Replace only the durable receipt's exact signed PostgreSQL service."""
    require(checked_ordinary_restore_binding() is not None and callable(verify_current_database),
            "Ordinary database replay requires the active native restore")
    args = ordinary_restore_window_args(window)
    confirm,pulse = window["confirm"],window["pulse"]
    before = confirm()
    require(before["phase"] == "STORAGE_STAGED","Ordinary database replay has no verified staged storage")
    verify_dump(dump_fd)
    cid = before["services"]["db"]["Id"]
    require(type(cid) is str and bool(re.fullmatch(r"[a-f0-9]{64}",cid)),
            "Ordinary restore database container identity missing")
    mark_database_replay_started(*args)

    def commit_guard():
        current = confirm()
        require(current["phase"] == "DB_IN_FLIGHT" and current["services"]["db"]["Id"] == cid,
                "Ordinary PostgreSQL replay authority changed before commit")

    commit_guard()
    process = subprocess.Popen(
        [*storage.docker_command(),"exec","-i",cid,"psql","-X","-v","ON_ERROR_STOP=1",
         "-w","-q","-U","homecloud","-d","homecloud","-f","-"],
        stdin=subprocess.PIPE,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,bufsize=0,
    )
    try:
        stream_ordinary_replay_transaction(
            dump_fd,process.stdin,expected_sha256=metadata["db_dump_sha256"],
            expected_size=metadata["db_dump_size"],max_sql_bytes=max_sql_bytes,
            verify_dump=verify_dump,pulse=pulse,confirm_commit=commit_guard,
        )
        process.stdin.close()
        require(process.wait(timeout=1800) == 0,"Ordinary PostgreSQL commit not acknowledged")
    finally:
        try:
            if process.stdin is not None:
                process.stdin.close()
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=30)
    commit_guard()
    verify_current_database(cid)
    commit_guard()
    mark_database_restored(*args)


def mark_database_replay_started(snapshot, state, lock, operation_fd, root_fd, token):
    """Persist uncertainty before submitting destructive SQL; never retry it."""
    receipt = database_replay_checkpoint(
        snapshot,state,lock,operation_fd,root_fd,token,phase="STORAGE_STAGED",
    )
    receipt["phase"] = "DB_IN_FLIGHT"
    write_receipt(state,receipt)
    require(read_receipt(state,snapshot,token) == receipt,"Database replay admission receipt changed")


def mark_database_restored(
    snapshot, state, lock, operation_fd, root_fd, token
):
    receipt = database_replay_checkpoint(
        snapshot,state,lock,operation_fd,root_fd,token,phase="DB_IN_FLIGHT",
    )
    receipt["phase"] = "DB_RESTORED"
    write_receipt(state, receipt)


def stage_storage(
    snapshot, state, lock, operation_fd, root_fd,
    token, archive, checksum, count, *, archive_descriptor=None,
):
    hold_operation(lock, operation_fd)
    receipt = read_receipt(state, snapshot, token)
    require(receipt["phase"] == "ROOT_FENCED", "Unexpected staging phase")
    ordinary = checked_ordinary_restore_binding()
    require((ordinary is None and archive_descriptor is None)
            or (ordinary is not None and archive is None and type(archive_descriptor) is int),
            "Restore archive authority differs from its operation")
    receipt["staged_storage"] = restore.stage_storage(
        snapshot, root_fd, archive, checksum, count, archive_descriptor=archive_descriptor,
    )
    receipt["phase"] = "STORAGE_STAGED"
    write_receipt(state, receipt)
    return receipt


def verify_staged(snapshot, state, lock, operation_fd, root_fd, token):
    hold_operation(lock, operation_fd)
    receipt = read_receipt(state, snapshot, token)
    require(receipt["phase"] == "STORAGE_STAGED", "Storage staging is not confirmed")
    restore.verify_staged_storage(snapshot, root_fd, receipt.get("staged_storage"))


def switch_storage(
    snapshot, state, lock, operation_fd, root_fd,
    token, archive, checksum, count,
):
    hold_operation(lock, operation_fd)

    receipt = read_receipt(state, snapshot, token)

    require(
        receipt["phase"] == "DB_RESTORED",
        "Database restore checkpoint required",
    )

    prepared = receipt.get("staged_storage", {})
    require(
        prepared.get("archive_sha256") == checksum
        and prepared.get("archive_file_count") == count,
        "Prepared archive metadata changed",
    )
    restore.switch_staged_storage(snapshot, root_fd, prepared)

    return mark_storage_switched(
        snapshot, state, lock,
        operation_fd, root_fd, token,
    )


def verify_pending():
    with (ROOT / "scripts/recovery-pending.sql").open("rb") as sql:
        result = subprocess.run(
            [
                *storage.compose_command(),
                "exec", "-T", "db", "psql",
                "-X", "-v", "ON_ERROR_STOP=1",
                "-U", os.environ["DB_USER"],
                "-d", os.environ["DB_NAME"],
            ],
            stdin=sql,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=120,
        )

    require(
        result.returncode == 0,
        "Pending recovery state prevents restore completion",
    )


def run_reconciliation(snapshot):
    require(
        os.environ.get("SKIP_RECONCILE") != "1",
        "Restore reconciliation cannot be skipped",
    )

    environment = {
        **os.environ,
        "RECOVERY_STORAGE_SNAPSHOT": json.dumps(snapshot),
    }

    result = subprocess.run(
        [
            sys.executable, "-B",
            str(ROOT / "scripts/reconcile.py"),
            "--db-user", os.environ["DB_USER"],
            "--db-name", os.environ["DB_NAME"],
            "--backend-image", snapshot["image_id"],
        ],
        env=environment,
        pass_fds=(
            storage.verify_user_recovery_locks(os.environ)
            if storage.verified_user_recovery_root() is not None
            else ()
        ),
        timeout=1800,
    )

    require(
        result.returncode == 0,
        "Restore reconciliation failed",
    )



def remove_tree_at(parent_fd, name, expected):
    """Descriptor-relative cleanup compatible with Python 3.9+."""
    visible = os.stat(
        name, dir_fd=parent_fd, follow_symlinks=False
    )

    require(
        stat.S_ISDIR(visible.st_mode)
        and identity(visible) == expected,
        "Cleanup directory identity changed",
    )

    fd = os.open(
        name,
        os.O_RDONLY | os.O_DIRECTORY
        | os.O_NOFOLLOW | os.O_CLOEXEC,
        dir_fd=parent_fd,
    )

    try:
        opened = os.fstat(fd)

        require(
            identity(opened) == expected
            and opened.st_dev == os.fstat(parent_fd).st_dev,
            "Cleanup directory identity or device changed",
        )

        for entry in os.listdir(fd):
            info = os.stat(
                entry, dir_fd=fd, follow_symlinks=False
            )

            if stat.S_ISDIR(info.st_mode):
                remove_tree_at(fd, entry, identity(info))
            elif (
                stat.S_ISREG(info.st_mode)
                or stat.S_ISLNK(info.st_mode)
            ):
                # Remove the entry itself, never its symlink target.
                os.unlink(entry, dir_fd=fd)
            else:
                raise storage.StorageError(
                    "Unexpected special file in retained storage"
                )

        os.fsync(fd)

        require(
            identity(os.stat(
                name,
                dir_fd=parent_fd,
                follow_symlinks=False,
            )) == expected,
            "Cleanup directory replaced",
        )

        os.rmdir(name, dir_fd=parent_fd)
        os.fsync(parent_fd)

    finally:
        os.close(fd)


def complete_restore(
    snapshot, state, lock, operation_fd, root_fd, token
):
    hold_operation(lock, operation_fd)

    receipt = read_receipt(state, snapshot, token)

    require(
        receipt["phase"] == "POST_MIGRATION_FENCED"
        and not list(state.glob("restore-migration.*")),
        "Restore migration completion not confirmed",
    )

    root = restore.assert_root(snapshot, root_fd)

    assert_no_migration_container(token)
    assert_retained_swap(snapshot, receipt)

    verify_pending()
    run_reconciliation(snapshot)
    storage.verify_backup_completion_data(snapshot, allow_retained_swap=True)

    # No deletion until all data checks have passed.
    root = restore.assert_root(snapshot, root_fd)

    assert_no_migration_container(token)
    assert_retained_swap(snapshot, receipt)
    backend = storage.verify_backup_writers(snapshot)
    storage.verify_backup_inhibitor(
        snapshot, backend, expected_identity=receipt["marker_identity"]
    )

    receipt["phase"] = "RECONCILED"
    write_receipt(state, receipt)

    # Remove only the verified swap through pinned descriptors.
    remove_tree_at(
        root_fd, restore.SWAP, receipt["swap_identity"]
    )

    require(
        missing(root / restore.SWAP)
        and missing(root / restore.STAGE),
        "Restore artifacts remain after cleanup",
    )

    restore.assert_root(snapshot, root_fd)

    assert_no_migration_container(token)

    backend = storage.verify_backup_writers(snapshot)

    # Durable verified checkpoint before releasing startup admission.
    receipt["phase"] = "READY"
    write_receipt(state, receipt)

    storage.verify_backup_inhibitor(
        snapshot, backend,
        expected_identity=receipt["marker_identity"],
        clear=True,
    )


def restart_restored_services(snapshot, state, lock, operation_fd, token):
    hold_operation(lock, operation_fd)
    receipt = read_receipt(state, snapshot, token, allow_ready=True)
    require(
        receipt["phase"] == "READY"
        and missing(state / storage.MAINTENANCE_MARKER),
        "Restore restart has no verified completion checkpoint",
    )
    storage.restart_existing_services(snapshot, receipt["services"])


def acknowledge_restart(
    snapshot, state, lock, operation_fd, token
):
    hold_operation(lock, operation_fd)

    receipt = read_receipt(
        state, snapshot, token, allow_ready=True
    )

    require(
        receipt["phase"] == "READY"
        and missing(state / storage.MAINTENANCE_MARKER)
        and not list(state.glob("restore-migration.*")),
        "Restore restart has no verified completion checkpoint",
    )

    storage.checked_storage(snapshot)
    services = storage.release_service_inventory(snapshot)
    require(
        storage.release_service_identities(services)
        == storage.release_service_identities(receipt["services"]),
        "Restore containers changed before acknowledgement",
    )

    assert_no_migration_container(token)

    (state / RECEIPT).unlink()
    sync_directory(state)


def finish_ordinary_restore_data(window,approved,*,verify_current_database):
    """Quarantine restored access and reconcile only the actual new app data."""
    import reconcile as reconciliation

    snapshot,state,lock,operation_fd,root_fd,token = ordinary_restore_window_args(window)
    confirm = window["confirm"]
    binding = checked_ordinary_restore_binding()
    receipt = confirm()
    require(binding is not None and receipt["phase"] == "STORAGE_SWITCHED",
            "Ordinary restore storage must be switched before reconciliation")
    require(callable(verify_current_database),"Missing signed current database proof")
    cid = receipt["services"]["db"]["Id"]
    assert_retained_swap(snapshot,receipt)
    verify_current_database(cid)
    reconciliation.quarantine_ordinary_restore(
        snapshot,approved=approved,ordinary_restore_binding=binding,
        verify_inhibition=confirm,db_container=cid,
    )
    receipt = confirm()
    require(receipt["phase"] == "STORAGE_SWITCHED","Ordinary restore receipt drift before schema proof")
    receipt["phase"] = "SCHEMA_VERIFIED"
    write_receipt(state,receipt)

    reconciliation.reconcile_ordinary_restore(
        snapshot,approved=approved,ordinary_restore_binding=binding,
        verify_inhibition=confirm,db_container=cid,
    )
    storage.verify_backup_completion_data(snapshot,allow_retained_swap=True)
    root = restore.assert_root(snapshot,root_fd)
    complete = confirm()
    require(complete["phase"] == "SCHEMA_VERIFIED","Ordinary restore receipt drift after reconciliation")
    assert_retained_swap(snapshot,complete)
    complete["phase"] = "RECONCILED"
    write_receipt(state,complete)
    remove_tree_at(root_fd,restore.SWAP,complete["swap_identity"])
    require(missing(root / restore.SWAP) and missing(root / restore.STAGE),
            "Ordinary restore retained artifact cleanup incomplete")
    restore.assert_root(snapshot,root_fd)
    confirm()


def finish_ordinary_restore_activation(snapshot,state,lock,operation_fd,token,approved,*,confirm_archive,before_restart=None):
    """Restart only the original signed service set after durable reconciliation."""
    confirm_archive()
    receipt = verify_ordinary_restore_inhibition(snapshot,state,lock,operation_fd,token,approved)
    root = Path(snapshot["source"])
    require(receipt["phase"] == "RECONCILED"
            and missing(root / restore.STAGE) and missing(root / restore.SWAP),
            "Ordinary restore reconciliation is not complete")
    plan = approved["plan"]
    backend = storage.verify_backup_writers(
        snapshot,upload_root=Path(storage.clean_path(plan["upload_mount"]))/"homecloud-upload",
        external_roots=tuple(Path(storage.clean_path(path)) for path in plan["manual_external_paths"]),
        **storage.ordinary_reference_writer_scope(plan),
    )
    if before_restart is not None:
        require(callable(before_restart),"Invalid NFS append restart handoff")
        before_restart()
    receipt["phase"] = "READY"
    write_receipt(state,receipt)
    try:
        storage.verify_backup_inhibitor(snapshot,backend,expected_identity=receipt["marker_identity"],clear=True)
        restart_restored_services(snapshot,state,lock,operation_fd,token)
        acknowledge_restart(snapshot,state,lock,operation_fd,token)
    except BaseException:
        try:
            retain_after_failure(snapshot,state,lock,operation_fd,token)
        finally:
            # Even a partial restart must not leave application writers on.
            storage.release_compose("stop","--timeout","60","ingress","frontend","backend",
                *(["preview-worker"] if snapshot.get("preview_worker") else []))
        raise


@contextmanager
def ordinary_restore_writer_window(environment,approved,*,generation,archive_sha256,
                                   drain_handoff,confirm_archive):
    """Own signed restore admission and both storage fences, not a backup lock.

    The caller must positively reconcile the data and access state under
    this scope. Returning from a partial operation never enables writers.
    """
    from recovery_config import ordinary_recovery_commands,verify_ordinary_append_retired
    from restore_storage import external_mount_id

    require(callable(drain_handoff) and callable(confirm_archive),"Ordinary restore admission incomplete")
    confirm_archive()
    append='nfs_append_sources' in approved.get('plan',{}).get('manual_nfs_reference',{})
    with ordinary_recovery_commands(environment,approved,action="restore",generation=generation):
        with ordinary_restore_authority(environment,approved,generation=generation,archive_sha256=archive_sha256):
            storage.backup_local_daemon()
            snapshot = storage.resolve_storage()
            require((snapshot["source"],snapshot["type"],snapshot["target"],snapshot["project"]) == (
                approved["configuration"]["HDD_STORAGE_DIR"],"bind","/storage",approved["intent"]["project"]),
                "Ordinary restore storage differs from signed deployment")
            state,lock = runtime(snapshot)
            operation_fd,_installer_fd = storage.verify_user_recovery_locks(environment)
            hold_operation(lock,operation_fd)
            token = secrets.token_hex(16)

            def signed_drain(phase):
                confirm_archive()
                drain_handoff(phase)

            begin(snapshot,state,lock,operation_fd,token,drain_handoff=signed_drain)
            root = Path(snapshot["source"])
            root_fd = os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
            try:
                acquire_root(snapshot,state,lock,operation_fd,root_fd,token)
                storage.check_ordinary_backup_pending(snapshot,approved,environment)

                def inhibited():
                    if append:verify_ordinary_append_retired(environment,approved)
                    return verify_ordinary_restore_inhibition(snapshot,state,lock,operation_fd,token,approved)

                marker = state / storage.MAINTENANCE_MARKER
                permanent_mount = external_mount_id(root_fd)

                def marker_signature():
                    info = marker.lstat()
                    return (info.st_dev,info.st_ino,info.st_mode,info.st_uid,info.st_gid,info.st_nlink,
                            info.st_size,info.st_mtime_ns,info.st_ctime_ns)

                initial_marker = marker_signature()
                with storage.ordinary_ssd_writer_fence(
                    environment,approved,operation_fd,action="restore",generation=generation,
                    verify_writer_inhibition=inhibited,
                ) as verify_ssd:
                    def check_pins():
                        require(marker_signature() == initial_marker,"Ordinary restore writer marker changed")
                        storage.verify_upload_workspace_flock(root_fd,root,mount_id=permanent_mount)
                        verify_ssd(full=False)

                    def confirm():
                        check_pins()
                        confirm_archive()
                        storage.backup_fence(snapshot,root_fd,acquire=False)
                        verify_ssd()
                        return inhibited()

                    confirm()
                    signed_drain("writers-fenced")
                    yield {"snapshot":snapshot,"state":state,"lock":lock,"operation_fd":operation_fd,
                           "root_fd":root_fd,"token":token,"confirm":confirm,
                           "pulse":storage.ordinary_backup_stream_proof(confirm,check_pins)}
                    require(confirm()["phase"] == "RECONCILED","Ordinary restore incomplete; writers remain inhibited")
            finally:
                os.close(root_fd)
            # Startup acquires storage/SSD locks independently. Release the
            # old writer locks only after RECONCILED; the durable inhibit and
            # BOTH inherited operation locks still protect the transition.
            def restart_append():
                storage.check_ordinary_backup_pending(snapshot,approved,environment)
                signed_drain('before-restart')
            finish_ordinary_restore_activation(
                snapshot,state,lock,operation_fd,token,approved,confirm_archive=confirm_archive,
                **({'before_restart':restart_append} if append else {}),
            )


def retain_after_failure(
    snapshot, state, lock, operation_fd, token
):
    hold_operation(lock, operation_fd)

    receipt = read_receipt(
        state, snapshot, token, allow_ready=True
    )

    marker = state / storage.MAINTENANCE_MARKER

    if missing(marker):
        require(
            receipt["phase"] == "READY",
            "Unexpected missing maintenance inhibitor",
        )

        create_inhibit(state)

        receipt["marker_identity"] = marker_identity(state)
        receipt["phase"] = "RESTART_FAILED"
        write_receipt(state, receipt)


def main():
    try:
        action = sys.argv[1]
        storage.backup_local_daemon()
        snapshot = storage.resolve_storage()
        state, lock = runtime(snapshot)

        if action == "prepare" and len(sys.argv) == 2:
            prepare_lock(lock)
            print(lock)

        elif action == "lock" and len(sys.argv) == 2:
            hold_operation(lock, 8, acquire=True)

        elif action == "begin" and len(sys.argv) == 3:
            begin(snapshot, state, lock, 8, sys.argv[2])
            print("RESTORE_WRITERS_STOPPED")

        elif action == "acquire-root" and len(sys.argv) == 3:
            acquire_root(
                snapshot, state, lock, 8, 9, sys.argv[2]
            )
            print("RESTORE_ROOT_FENCED")

        elif action == "check-root" and len(sys.argv) == 3:
            check_root(snapshot, state, lock, 8, 9, sys.argv[2])
            print("RESTORE_ROOT_VERIFIED")

        elif action == "db-apply-begin" and len(sys.argv) == 3:
            mark_database_replay_started(snapshot, state, lock, 8, 9, sys.argv[2])
            print("RESTORE_DATABASE_IN_FLIGHT")

        elif action == "db-restored" and len(sys.argv) == 3:
            mark_database_restored(
                snapshot, state, lock, 8, 9, sys.argv[2]
            )

        elif action == "stage" and len(sys.argv) == 6:
            stage_storage(
                snapshot, state, lock, 8, 9,
                sys.argv[2], sys.argv[3], sys.argv[4], int(sys.argv[5]),
            )
            print("RESTORE_STORAGE_STAGED")

        elif action == "verify-staged" and len(sys.argv) == 3:
            verify_staged(snapshot, state, lock, 8, 9, sys.argv[2])

        elif action == "switch" and len(sys.argv) == 6:
            switch_storage(
                snapshot, state, lock, 8, 9,
                sys.argv[2], sys.argv[3],
                sys.argv[4], int(sys.argv[5]),
            )
            print("RESTORE_STORAGE_CHECKPOINTED")

        elif action == "migrate" and len(sys.argv) == 3:
            run_migration(
                snapshot, state, lock, 8, sys.argv[2]
            )
            print("RESTORE_MIGRATION_COMPLETE")

        elif action == "acquire-after-migration" and len(sys.argv) == 3:
            acquire_after_migration(
                snapshot, state, lock, 8, 9, sys.argv[2]
            )
            print("RESTORE_POST_MIGRATION_FENCED")

        elif action == "complete" and len(sys.argv) == 3:
            complete_restore(
                snapshot, state, lock, 8, 9, sys.argv[2]
            )
            print("RESTORE_DATA_VERIFIED")

        elif action == "ack" and len(sys.argv) == 3:
            acknowledge_restart(
                snapshot, state, lock, 8, sys.argv[2]
            )
            print("RESTORE_COMPLETE")

        elif action == "restart" and len(sys.argv) == 3:
            restart_restored_services(snapshot, state, lock, 8, sys.argv[2])

        elif action == "retain" and len(sys.argv) == 3:
            retain_after_failure(
                snapshot, state, lock, 8, sys.argv[2]
            )

        else:
            raise storage.StorageError("Invalid restore admission action")

        return 0

    except (
        storage.StorageError, OSError,
        ValueError, KeyError, IndexError,
    ):
        print(
            "STOP: restore admission refused; "
            "existing maintenance state retained",
            file=sys.stderr,
        )
        return 1


if __name__ == "__main__":
    sys.exit(main())
