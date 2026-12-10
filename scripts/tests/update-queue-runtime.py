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
import runpy
import re
import stat
import subprocess
import sys
import time


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def command(*args):
    return subprocess.check_output(
        list(args), text=True, timeout=120
    ).strip()


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def emit(message):
    print(message, flush=True)


def wait_until(predicate, seconds, description):
    deadline = time.monotonic() + seconds

    while time.monotonic() < deadline:
        value = predicate()

        if value:
            return value

        time.sleep(1)

    raise RuntimeError("Timeout: " + description)


parser = argparse.ArgumentParser(description=__doc__)

parser.add_argument("--mode", choices=("idle", "ui"), required=True)
parser.add_argument("--lock", choices=("global", "local"), required=True)
parser.add_argument("--installed", required=True)
parser.add_argument("--manifest", required=True)
parser.add_argument("--worker-sha", required=True)
parser.add_argument("--target")
parser.add_argument("--target-commit")
parser.add_argument("--expirations", type=int, choices=(0, 3), default=0)

args = parser.parse_args()

require(
    os.geteuid() == 0 and sys.platform == "linux",
    "Root Linux host required"
)

require(
    command("hostname", "-s") == "homecloud-test",
    "Dedicated TEST host required"
)

if args.mode == "idle":
    require(
        not args.target and not args.target_commit,
        "Idle mode cannot install updates"
    )
    require(args.expirations == 0, "Invalid idle expiration policy")
else:
    require(
        args.target
        and re.fullmatch(r"[a-f0-9]{64}", args.target)
        and args.target != args.manifest
        and args.target_commit
        and re.fullmatch(r"[a-f0-9]{40}", args.target_commit)
        and args.target_commit != args.installed,
        "A different signed candidate is required"
    )

root = Path("/var/lib/homecloud-update")

worker = Path(
    "/opt/homecloud/repo/deploy/user/update-worker.py"
)

launcher = Path(
    "/usr/local/sbin/homecloud-user-update"
)

service = "homecloud-user-update.service"
watcher = "homecloud-user-update.path"
timer = "homecloud-user-update-archive.timer"

request = root / "inbox/request.json"
current = root / "status/current.json"
marker = root / "status/archiving.json"

for path in (worker, launcher):
    require(digest(path) == args.worker_sha, "Worker identity mismatch")

info = launcher.lstat()

require(
    stat.S_ISREG(info.st_mode)
    and info.st_uid == info.st_gid == 0
    and stat.S_IMODE(info.st_mode) == 0o700
    and info.st_nlink == 1,
    "Unsafe launcher"
)

m = runpy.run_path(str(worker))
deps = m["Deps"]()


def property_of(unit, field):
    return command(
        "systemctl", "show", unit,
        "-p", field, "--value"
    )


def absent(path):
    try:
        path.lstat()
    except FileNotFoundError:
        return True

    return False


def idle():
    for path in (
        request, current, marker,
        m["journal_path"](),
        m["checkpoint_intent"]()
    ):
        require(absent(path), "Pending state: " + str(path))


def healthy():
    result = {}

    for role in (
        "db", "backend", "frontend",
        "preview-worker", "ingress"
    ):
        name = f"homecloud-user-{role}-1"

        info = json.loads(
            command("docker", "inspect", name)
        )[0]

        state = info["State"]

        require(
            state["Running"]
            and state["Health"]["Status"] == "healthy"
            and state["Health"]["FailingStreak"] == 0,
            "Unhealthy container: " + name
        )

        result[role] = (
            info["Id"], info["Image"], state["StartedAt"]
        )

    return result


def acquire_both():
    try:
        return m["acquire_operation_locks"]()
    except BlockingIOError:
        return None


def assert_watcher():
    require(
        property_of(watcher, "ActiveState") == "active",
        "Path unit is not active"
    )

    require(
        property_of(watcher, "Result") == "success",
        "Path unit failure"
    )


def journal_events():
    raw = command(
        "journalctl", "-b", "-u", service,
        "--since", "@" + str(start_wall),
        "-o", "json", "--no-pager"
    )

    result = []

    for line in raw.splitlines():
        try:
            event = json.loads(line)

            timestamp = int(
                event.get("__MONOTONIC_TIMESTAMP", "0")
            )
        except (ValueError, TypeError):
            continue

        if timestamp >= start_mono:
            result.append(event)

    return result


def messages(name):
    return [
        item for item in journal_events()
        if item.get("MESSAGE") == name
    ]


def pending_identity():
    require(
        m["read_request"]("test") == args.target,
        "Unexpected installation request"
    )

    return digest(request)


require(
    property_of(service, "ActiveState") == "inactive",
    "Install service must be idle"
)

require(
    property_of(service, "StartLimitIntervalUSec") == "1min"
    and property_of(service, "StartLimitBurst") == "3"
    and property_of(service, "TimeoutStartUSec") == "infinity"
    and not property_of(service, "DropInPaths")
    and not property_of(watcher, "DropInPaths"),
    "Unexpected effective systemd policy"
)

require(
    property_of(timer, "ActiveState") == "active",
    "Archive timer must remain enabled during qualification"
)

assert_watcher()

held = None

descriptors = wait_until(
    acquire_both, 60, "operation lock admission"
)

try:
    idle()
    m["assert_no_foreign_operation"]()

    config = m["load_config"]()

    require(
        m["active_channel"](config) == "test",
        "TEST channel required"
    )

    installed, payload = m["read_installed_lock"]()

    require(
        installed["commit"] == args.installed
        and installed["manifest_sha256"] == args.manifest,
        "Unexpected installed identity"
    )

    key = m["load_public_key"]()

    deployment, signed = m["verify_local_deployment"](
        config, deps, key
    )

    require(payload == signed, "Signed deployment mismatch")

    project, runtime_hash = m["verify_recovery_runtime"](
        config, key, signed_updates=True
    )

    m["verify_recovery_services"](
        config, deps, installed, project
    )

    before = healthy()

    if args.mode == "ui":
        candidate = m["read_json_root"](
            root / "status/release-candidate.json",
            0o640, m["GID"], 4096
        )

        require(
            candidate["status"] == "available"
            and candidate["channel"] == "test"
            and candidate["installedManifestSha256"]
                == args.manifest
            and candidate["available"]["manifestSha256"]
                == args.target
            and candidate["available"]["gitSha"]
                == args.target_commit
            and candidate["available"]["version"]
                == "test-" + args.target_commit
            and candidate["expiresAt"] > time.time() + 90,
            "Fresh exact signed candidate required"
        )

    if args.mode == "ui":
        require(
            not list(
                (root / "status/archive").glob(
                    args.target + "-*.json"
                )
            ),
            "Historical target receipts require reconciliation"
        )

    shared, local = descriptors

    if args.lock == "global":
        held = shared
        os.close(local)
    else:
        held = local
        os.close(shared)

except BaseException:
    m["release_operation_locks"](descriptors)
    raise

start_wall = int(time.time()) - 1
start_mono = time.monotonic_ns() // 1000

try:
    emit("Installed identity and runtime: PASS")
    emit("Held operation lock: " + args.lock)

    if args.mode == "idle":
        command(
            "systemctl", "start",
            "--no-block", service
        )
    else:
        emit("Submit the exact update using HomeCloud Web UI.")
        emit("Do not start the install service manually.")

        wait_until(
            request.exists, 60, "real UI installation request"
        )

        original_request = pending_identity()

    wait_until(
        lambda: messages("UPDATE_LOCK_BUSY_WAIT"),
        30,
        "launcher waiting for operation lock"
    )

    emit("Actual systemd launcher waiting: PASS")

    assert_watcher()

    if args.lock == "local":
        def shared_available():
            try:
                fd = m["acquire_release_operation_lock"]()
            except BlockingIOError:
                return False

            os.close(fd)
            return True

        wait_until(
            shared_available, 15,
            "global lock released during local contention"
        )

        emit("Global lock available during local wait: PASS")

    if args.expirations:
        deadline = time.monotonic() + 270
        previous_count = 0

        while time.monotonic() < deadline:
            assert_watcher()

            require(
                pending_identity() == original_request,
                "Request changed while waiting"
            )

            for path in (
                current, marker,
                m["journal_path"](),
                m["checkpoint_intent"]()
            ):
                require(
                    absent(path),
                    "Premature transaction mutation: " + str(path)
                )

            expired = messages("UPDATE_LOCK_WAIT_EXPIRED")

            count = len(expired)

            if count > previous_count:
                emit("Completed lock wait cycles: " + str(count))
                previous_count = count

            if count >= args.expirations:
                invocations = {
                    event.get("_SYSTEMD_INVOCATION_ID")
                    for event in expired
                }

                invocations.discard(None)

                require(
                    len(invocations) >= args.expirations,
                    "Independent systemd invocations not proven"
                )

                waiting = messages("UPDATE_LOCK_BUSY_WAIT")

                for event in expired:
                    invocation = event.get("_SYSTEMD_INVOCATION_ID")

                    starts = [
                        item for item in waiting
                        if item.get("_SYSTEMD_INVOCATION_ID")
                            == invocation
                    ]

                    require(starts, "Wait start event missing")

                    elapsed = (
                        int(event["__MONOTONIC_TIMESTAMP"])
                        - int(starts[0]["__MONOTONIC_TIMESTAMP"])
                    ) / 1000000

                    require(
                        elapsed >= 64,
                        "Lock wait expired prematurely"
                    )

                    emit(
                        "Wait cycle duration: "
                        + str(round(elapsed, 2)) + " seconds"
                    )

                break

            time.sleep(1)
        else:
            raise RuntimeError("Required expiration cycles not observed")

        wait_until(
            lambda: any(
                event.get("_SYSTEMD_INVOCATION_ID")
                    not in invocations
                and event.get("_SYSTEMD_INVOCATION_ID")
                for event in messages("UPDATE_LOCK_BUSY_WAIT")
            ),
            30,
            "automatic systemd invocation after expiration"
        )

        emit("Automatic systemd retry after expiration: PASS")

        emit("Pending request preserved across expirations: PASS")

    else:
        time.sleep(8)

        require(
            not messages("UPDATE_LOCK_WAIT_EXPIRED"),
            "Unexpected wait expiration"
        )

    if args.mode == "idle":
        idle()
    else:
        require(
            pending_identity() == original_request,
            "Pending request identity changed"
        )

        require(
            absent(current)
            and absent(m["journal_path"]())
            and absent(m["checkpoint_intent"]()),
            "Transaction started before lock release"
        )

    assert_watcher()

finally:
    if held is not None:
        os.close(held)

    emit("Test lock released")

if args.mode == "idle":
    wait_until(
        lambda: property_of(service, "ActiveState") == "inactive",
        90, "idle service completion"
    )

    require(
        property_of(service, "Result") == "success",
        "Idle install service failed"
    )

    idle()

    require(
        healthy() == before,
        "Idle contention changed runtime containers"
    )

    final, final_payload = m["read_installed_lock"]()

    require(final_payload == payload, "Installed identity changed")

    emit("No transaction or deployment mutation: PASS")
    emit("HOMECLOUD_QUEUE_NATIVE_IDLE_PASS")

else:
    emit("Awaiting automatic installation; no manual activation")

    def completed():
        paths = []

        if current.exists():
            paths.append(current)

        paths.extend(
            (root / "status/archive").glob(
                args.target + "-*.json"
            )
        )

        for path in paths:
            try:
                value = json.loads(path.read_text())
            except FileNotFoundError:
                continue

            require(
                value["manifestSha256"] == args.target,
                "Unexpected installation receipt"
            )

            if value["status"] in (
                "STOP", "MANUAL_RECOVERY_REQUIRED"
            ):
                raise RuntimeError(
                    "Installation failed: "
                    + json.dumps(value)
                )

            if (
                value["status"] == "INSTALLED"
                and value["phase"] == "COMPLETE"
            ):
                return value

        return None

    receipt = wait_until(
        completed, 1800, "automatic installation"
    )

    emit(json.dumps(receipt, sort_keys=True))

    wait_until(
        lambda: property_of(service, "ActiveState") == "inactive",
        120, "install service completion"
    )

    require(
        property_of(service, "Result") == "success",
        "Install service did not complete successfully"
    )

    final, _ = m["read_installed_lock"]()

    require(
        final["manifest_sha256"] == args.target
        and final["commit"] == args.target_commit,
        "Installed candidate mismatch"
    )

    healthy()

    archived = (
        root / "status/archive"
        / m["receipt_archive_name"](receipt)
    )

    wait_until(
        lambda: (
            archived.exists()
            and absent(current)
            and absent(request)
            and absent(marker)
        ),
        600, "automatic receipt archival"
    )

    descriptors = wait_until(
        acquire_both, 60, "post-update qualification locks"
    )

    try:
        idle()
        m["assert_no_foreign_operation"]()

        archived_receipt = m["read_json_root"](
            archived, 0o640, m["GID"], 4096
        )

        require(
            archived_receipt == receipt,
            "Archived receipt differs from terminal receipt"
        )

        final_config = m["load_config"]()

        final, final_payload = m["read_installed_lock"]()

        require(
            final["manifest_sha256"] == args.target
            and final["commit"] == args.target_commit,
            "Final installed identity changed"
        )

        final_key = m["load_public_key"]()

        final_deployment, final_signed = m["verify_local_deployment"](
            final_config, deps, final_key
        )

        require(
            final_payload == final_signed,
            "Final signed deployment mismatch"
        )

        require(
            digest(worker) == args.worker_sha
            and digest(launcher) == args.worker_sha
            and final_deployment["source_files"][
                "deploy/user/update-worker.py"
            ] == args.worker_sha,
            "Qualification requires unchanged corrected worker"
        )

        final_project, final_runtime_hash = m["verify_recovery_runtime"](
            final_config, final_key, signed_updates=True
        )

        m["verify_recovery_services"](
            final_config, deps, final, final_project
        )

        compatibility = m["load_signed_module"](
            final_config, final_deployment,
            "update-compatibility.py"
        )

        m["check_applied_history"](
            final_config, deps, compatibility, final
        )

        registry = m["read_retention_registry"]()

        require(registry is not None, "Rollback registry missing")

        entry = registry["current"]

        require(
            entry["candidate"] == args.target
            and entry["previous"] == args.manifest,
            "Rollback checkpoint identity mismatch"
        )

        require(
            m["verify_rollback_kit"](
                final_config, deps, final_key, entry,
                verify_bytes=True
            ) == entry,
            "Rollback checkpoint differs from registry"
        )

        roots = m["retention_roots"](
            final_config, args.target
        )

        proof = m["read_json_root"](
            roots["checkpoint"] / "verified-rollback.json",
            0o600, m["ROOT_GID"], 4096
        )

        require(
            proof["candidate_runtime_sha256"]
                == final_runtime_hash,
            "Checkpoint runtime binding mismatch"
        )

        healthy()

        emit("Final signed deployment: PASS")
        emit("Migration history: PASS")
        emit("Checkpoint byte integrity: PASS")
        emit("Checkpoint runtime binding: PASS")
        emit("Backup ID: " + entry["backup_id"])
        emit("Exact archived terminal receipt: PASS")

    finally:
        m["release_operation_locks"](descriptors)

    emit("HOMECLOUD_QUEUE_NATIVE_UI_INSTALL_PASS")
    emit("HOMECLOUD_QUEUE_NATIVE_UI_ARCHIVAL_PASS")

assert_watcher()

require(
    property_of(timer, "ActiveState") == "active",
    "Archive timer not active"
)

emit("Path and archive timer active: PASS")
emit("HOMECLOUD_QUEUE_NATIVE_QUALIFICATION_PASS")
