#!/usr/bin/env python3
"""Backup fence tests; real descriptors/flock, mocked Docker inspection."""

import copy
import fcntl
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from contextlib import ExitStack
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]

sys.path.insert(0, str(ROOT / "scripts"))
import recovery_storage as storage


class BackupFenceTests(unittest.TestCase):

    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)

        parent = self.stack.enter_context(
            tempfile.TemporaryDirectory()
        )
        self.parent = Path(parent).resolve()

        self.root = self.parent / "storage"
        self.root.mkdir(mode=0o700)

        self.marker_root = self.parent / "maintenance"
        self.marker_root.mkdir(mode=0o711)
        self.marker_root.chmod(0o711)

        self.marker = (
            self.marker_root / storage.MAINTENANCE_MARKER
        )
        self.marker.write_bytes(storage.MAINTENANCE_PAYLOAD)
        self.marker.chmod(0o600)

        self.fd = os.open(
            self.root, os.O_RDONLY | os.O_DIRECTORY
        )
        self.addCleanup(os.close, self.fd)

        info = self.root.stat()

        self.cid = "a" * 64
        self.other = "b" * 64

        self.snapshot = {
            "container_id": self.cid,
            "image_id": "sha256:" + "c" * 64,
            "project": "homecloud-test",
            "target": "/storage",
            "type": "bind",
            "source": str(self.root),
            "bind_identity": [info.st_dev, info.st_ino],
        }

        self.backend = {
            "Id": self.cid,
            "Image": self.snapshot["image_id"],
            "State": {
                "Running": False,
                "Restarting": False,
                "Paused": False,
                "Status": "exited",
            },
            "Mounts": [{
                "Type": "bind",
                "Source": str(self.marker_root),
                "Destination": "/run/homecloud/maintenance",
                "RW": False,
            }],
        }

        self.running = []

        self.containers = {
            self.cid: self.backend,
            self.other: {
                "Id": self.other,
                "Config": {"Labels": {}},
                "Mounts": [],
            },
        }

        self.stack.enter_context(
            patch.object(storage.sys, "platform", "linux")
        )
        self.stack.enter_context(
            patch.object(storage.os, "geteuid", return_value=0)
        )
        self.stack.enter_context(
            patch.object(
                storage, "BACKUP_STORAGE_UID", info.st_uid
            )
        )
        self.stack.enter_context(
            patch.object(
                storage, "BACKUP_STATE_UID",
                self.marker_root.stat().st_uid,
            )
        )
        self.stack.enter_context(
            patch.object(
                storage, "BACKUP_STATE_GID",
                self.marker_root.stat().st_gid,
            )
        )
        self.stack.enter_context(
            patch.object(
                storage, "TEST_MAINTENANCE_ROOT",
                self.marker_root,
            )
        )
        self.stack.enter_context(
            patch.object(storage, "qualified_state_path")
        )
        self.stack.enter_context(
            patch.object(
                storage, "checked_storage",
                side_effect=lambda snapshot: snapshot,
            )
        )
        self.stack.enter_context(
            patch.object(
                storage, "query", side_effect=self.query
            )
        )
        self.stack.enter_context(
            patch.dict(os.environ, {
                "DOCKER_HOST": "unix:///var/run/docker.sock",
                "DOCKER_CONTEXT": "",
            })
        )

    def query(self, args, json_result=False):
        if args == ["docker", "ps", "-q", "--no-trunc"]:
            return "\n".join(self.running)

        if args[:2] == ["docker", "inspect"]:
            return [copy.deepcopy(self.containers[args[2]])]

        self.fail("Unexpected Docker query: " + repr(args))

    def acquire(self):
        storage.backup_fence(
            self.snapshot, self.fd, acquire=True
        )

    def recheck(self):
        storage.backup_fence(
            self.snapshot, self.fd, acquire=False
        )

    def test_acquire_and_verify_kernel_lock(self):
        self.acquire()
        self.recheck()

        independent = os.open(
            self.root, os.O_RDONLY | os.O_DIRECTORY
        )

        try:
            with self.assertRaises(BlockingIOError):
                fcntl.flock(
                    independent,
                    fcntl.LOCK_EX | fcntl.LOCK_NB,
                )
        finally:
            os.close(independent)

    def test_competing_writer_lock_refused(self):
        independent = os.open(
            self.root, os.O_RDONLY | os.O_DIRECTORY
        )

        try:
            fcntl.flock(
                independent,
                fcntl.LOCK_EX | fcntl.LOCK_NB,
            )

            with self.assertRaises(BlockingIOError):
                self.acquire()
        finally:
            os.close(independent)

    def test_missing_lock_not_reacquired_at_publication(self):
        with self.assertRaisesRegex(
            storage.StorageError,
            "not held continuously",
        ):
            self.recheck()

    def test_lost_lock_refuses_publication(self):
        self.acquire()
        fcntl.flock(self.fd, fcntl.LOCK_UN)

        with self.assertRaisesRegex(
            storage.StorageError,
            "not held continuously",
        ):
            self.recheck()

    def test_wrong_descriptor_refused(self):
        other = self.parent / "other-root"
        other.mkdir(mode=0o700)

        fd = os.open(
            other, os.O_RDONLY | os.O_DIRECTORY
        )
        try:
            with self.assertRaisesRegex(
                storage.StorageError,
                "descriptor does not match",
            ):
                storage.backup_fence(
                    self.snapshot, fd, acquire=True
                )
        finally:
            os.close(fd)

    def test_running_backend_refused(self):
        self.backend["State"]["Running"] = True

        with self.assertRaisesRegex(
            storage.StorageError, "fully stopped"
        ):
            self.acquire()

    def test_missing_inhibitor_refused(self):
        self.marker.unlink()

        with self.assertRaises(FileNotFoundError):
            self.acquire()

    def test_damaged_inhibitor_refused(self):
        self.marker.write_bytes(b"invalid")

        with self.assertRaisesRegex(
            storage.StorageError, "Invalid maintenance",
        ):
            self.acquire()

    def test_writable_maintenance_mount_refused(self):
        self.backend["Mounts"][0]["RW"] = True

        with self.assertRaisesRegex(
            storage.StorageError,
            "maintenance mount is not qualified",
        ):
            self.acquire()

    def test_other_writable_storage_container_refused(self):
        self.running = [self.other]

        self.containers[self.other]["Mounts"] = [{
            "Type": "bind",
            "Source": str(self.root),
            "Destination": "/other-storage",
            "RW": True,
        }]

        with self.assertRaisesRegex(
            storage.StorageError, "Writable container"
        ):
            self.acquire()

    def test_readonly_storage_container_allowed(self):
        self.running = [self.other]

        self.containers[self.other]["Mounts"] = [{
            "Type": "bind",
            "Source": str(self.root),
            "Destination": "/read-only",
            "RW": False,
        }]

        self.acquire()
        self.recheck()

    def test_parent_mount_refused(self):
        self.running = [self.other]

        self.containers[self.other]["Mounts"] = [{
            "Type": "bind",
            "Source": str(self.parent),
            "Destination": "/parent",
            "RW": True,
        }]

        with self.assertRaisesRegex(
            storage.StorageError, "Writable container"
        ):
            self.acquire()

    def test_remote_docker_refused(self):
        with patch.dict(os.environ, {
            "DOCKER_HOST": "tcp://remote.invalid:2375",
        }):
            with self.assertRaisesRegex(
                storage.StorageError, "local Docker socket"
            ):
                self.acquire()

    def test_named_volume_without_qualification_refused(self):
        self.snapshot["type"] = "volume"

        with self.assertRaisesRegex(
            storage.StorageError, "legacy bind storage"
        ):
            self.acquire()

    def test_writer_appearing_before_publication_refused(self):
        self.acquire()

        self.backend["State"]["Running"] = True

        with self.assertRaisesRegex(
            storage.StorageError, "fully stopped"
        ):
            self.recheck()



    def marker_identity(self):
        info = self.marker.stat()
        return [info.st_dev, info.st_ino]

    def test_verified_completion_removes_only_owned_marker(self):
        expected = self.marker_identity()

        def verify_under_lock(snapshot):
            contender = os.open(
                self.root, os.O_RDONLY | os.O_DIRECTORY
            )
            try:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(
                        contender,
                        fcntl.LOCK_EX | fcntl.LOCK_NB,
                    )
            finally:
                os.close(contender)

            self.assertTrue(self.marker.exists())

        with patch.object(
            storage,
            "verify_backup_completion_data",
            side_effect=verify_under_lock,
        ):
            storage.finish_test_backup(
                self.snapshot, expected
            )

        self.assertFalse(self.marker.exists())

        # The completion operation released its root lock.
        fcntl.flock(
            self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB
        )

    def test_completion_refuses_other_marker_identity(self):
        identity = self.marker_identity()
        identity[1] += 1

        with patch.object(
            storage, "verify_backup_completion_data"
        ):
            with self.assertRaisesRegex(
                storage.StorageError,
                "belongs to another operation",
            ):
                storage.finish_test_backup(
                    self.snapshot, identity
                )

        self.assertTrue(self.marker.exists())

    def test_readonly_marker_recheck_enforces_expected_identity(self):
        identity = self.marker_identity()
        identity[1] += 1
        with self.assertRaisesRegex(storage.StorageError, "belongs to another operation"):
            storage.verify_backup_inhibitor(
                self.snapshot, self.backend, expected_identity=identity,
            )
        self.assertTrue(self.marker.exists())

    def test_completion_failure_retains_marker(self):
        with patch.object(
            storage,
            "verify_backup_completion_data",
            side_effect=storage.StorageError(
                "pending copy reservation"
            ),
        ):
            with self.assertRaisesRegex(
                storage.StorageError,
                "pending copy reservation",
            ):
                storage.finish_test_backup(
                    self.snapshot,
                    self.marker_identity(),
                )

        self.assertTrue(self.marker.exists())

    def test_completion_requires_exclusive_root_lock(self):
        self.acquire()

        with patch.object(
            storage, "verify_backup_completion_data"
        ) as verify:
            with self.assertRaises(BlockingIOError):
                storage.finish_test_backup(
                    self.snapshot,
                    self.marker_identity(),
                )

            verify.assert_not_called()

        self.assertTrue(self.marker.exists())

    def test_completion_requires_owned_install_lock(self):
        channel = self.parent / "test-channel"
        channel.mkdir(mode=0o700)

        path = channel / "install.lock"

        fd = os.open(
            path, os.O_CREAT | os.O_RDWR, 0o600
        )

        try:
            with self.assertRaisesRegex(
                storage.StorageError, "lock is not held"
            ):
                storage.verify_test_install_lock(fd)

            fcntl.flock(
                fd, fcntl.LOCK_EX | fcntl.LOCK_NB
            )

            storage.verify_test_install_lock(fd)

            other = os.open(path, os.O_RDWR)
            try:
                with self.assertRaises(BlockingIOError):
                    storage.verify_test_install_lock(other)
            finally:
                os.close(other)
        finally:
            os.close(fd)

    def test_completion_requires_durable_backup_checkpoint(self):
        import json

        channel = self.parent / "test-channel"
        channel.mkdir(mode=0o700)

        path = channel / "pending.json"
        backup_id = "20261112_080000_1234abcd"

        transaction = {
            "format": "homecloud-test-transaction-v1",
            "phase": "BACKUP",
            "backup_id": backup_id,
            "backup_maintenance": self.marker_identity(),
        }

        path.write_text(json.dumps(transaction))
        path.chmod(0o600)

        self.assertEqual(
            storage.read_test_backup_checkpoint(backup_id),
            self.marker_identity(),
        )

        for phase, observed_id in (
            ("STOP_SERVICES", backup_id),
            ("BACKUP", "20261112_080000_ffffffff"),
        ):
            with self.subTest(phase=phase, backup=observed_id):
                transaction["phase"] = phase
                path.write_text(json.dumps(transaction))

                with self.assertRaises(storage.StorageError):
                    storage.read_test_backup_checkpoint(
                        observed_id
                    )


class DescriptorLifetimeTests(unittest.TestCase):

    def test_bash_parent_retains_child_acquired_flock(self):
        with tempfile.TemporaryDirectory() as parent:
            path = str(Path(parent).resolve())

            # The first Python child acquires a lock on the
            # Bash parent's descriptor. It then exits.
            #
            # A second Python process must still see the lock.
            script = r"""
set -euo pipefail
exec 9<"$1"
"$2" -c 'import fcntl; fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)'
"$2" -c '
import fcntl, os, sys
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY)
try:
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("PASS: Bash parent still owns the kernel fence")
    else:
        sys.exit("STOP: lock disappeared with acquiring child")
finally:
    os.close(fd)
' "$1"
"""
            result = subprocess.run(
                ["bash", "-c", script,
                 "backup-fence-fixture", path, sys.executable],
                capture_output=True,
                text=True,
                timeout=15,
            )

            self.assertEqual(
                result.returncode, 0,
                result.stdout + result.stderr,
            )

            self.assertIn(
                "Bash parent still owns the kernel fence",
                result.stdout,
            )

            # After the Bash process exits, the lock is free.
            fd = os.open(
                path, os.O_RDONLY | os.O_DIRECTORY
            )
            try:
                fcntl.flock(
                    fd, fcntl.LOCK_EX | fcntl.LOCK_NB
                )
            finally:
                os.close(fd)

    def test_actual_backup_uses_fence_before_staging(self):
        source = (ROOT / "scripts/backup.sh").read_text()

        acquire = source.index("backup-fence-acquire")
        staging = source.index('mkdir -p "$SESSION_DIR"')
        recheck = source.index("backup-fence-check")

        self.assertLess(acquire, staging)
        self.assertLess(staging, recheck)
        self.assertIn(
            'exec 9<"$RECOVERY_STORAGE_SOURCE"',
            source,
        )




class ReleaseBackupLifecycleTests(unittest.TestCase):

    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)

        tmp = self.stack.enter_context(
            tempfile.TemporaryDirectory()
        )

        self.parent = Path(tmp).resolve()
        self.root = self.parent / "storage"
        self.root.mkdir(mode=0o700)

        self.state = self.parent / "maintenance"
        self.state.mkdir(mode=0o711)
        self.state.chmod(0o711)

        self.marker = (
            self.state / storage.MAINTENANCE_MARKER
        )

        info = self.root.stat()

        self.snapshot = {
            "project": "homecloud-release",
            "type": "bind",
            "target": "/storage",
            "source": str(self.root),
            "bind_identity": [
                info.st_dev, info.st_ino
            ],
            "container_id": "a" * 64,
            "image_id": "sha256:" + "b" * 64,
        }

        self.services = {
            name: {
                "Id": str(index) * 64,
                "Image": "sha256:" + str(index) * 64,
            }
            for index, name in enumerate(
                ("db", "backend", "frontend", "ingress"),
                start=1,
            )
        }

        self.events = []

        for name, value in (
            ("RELEASE_PROJECT_ROOT", ROOT),
            ("RELEASE_MAINTENANCE_ROOT", self.state),
            ("RELEASE_UPDATER_ROOT", self.state.parent / "updater"),
            ("BACKUP_STORAGE_UID", info.st_uid),
            ("BACKUP_STATE_UID", self.state.stat().st_uid),
            ("BACKUP_STATE_GID", self.state.stat().st_gid),
        ):
            self.stack.enter_context(
                patch.object(storage, name, value)
            )

        for name in (
            "backup_local_daemon",
            "qualified_state_path",
            "release_backend_admission",
            "verify_backup_inhibitor",
            "checked_storage",
            "verify_backup_writers",
        ):
            self.stack.enter_context(
                patch.object(storage, name)
            )

        self.stack.enter_context(
            patch.object(
                storage, "resolve_storage",
                return_value=self.snapshot,
            )
        )

        self.stack.enter_context(
            patch.object(
                storage, "release_service_inventory",
                return_value=self.services,
            )
        )

        self.stack.enter_context(
            patch.object(
                storage, "create_release_inhibit",
                side_effect=self.create_inhibit,
            )
        )

        self.stack.enter_context(
            patch.object(
                storage, "release_compose",
                side_effect=self.compose,
            )
        )

        self.stack.enter_context(
            patch.object(
                storage, "finish_backup_maintenance",
                side_effect=self.finish,
            )
        )

    def create_inhibit(self):
        fd = os.open(
            self.marker,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL,
            0o600,
        )
        try:
            os.write(fd, storage.MAINTENANCE_PAYLOAD)
            os.fsync(fd)
        finally:
            os.close(fd)

        self.events.append("inhibit")

    def compose(self, action, *args):
        if action == "stop":
            self.assertTrue(self.marker.exists())
            self.assertEqual(
                args,
                (
                    "--timeout", "60",
                    "ingress", "frontend", "backend",
                ),
            )
        elif action == "start":
            self.assertFalse(self.marker.exists())
            self.assertEqual(
                args,
                (
                    "backend",
                    "frontend", "ingress",
                ),
            )
        else:
            self.fail("Unexpected Compose action")

        self.events.append(action)

    def finish(self, snapshot, identity):
        self.assertEqual(snapshot, self.snapshot)
        info = self.marker.stat()

        self.assertEqual(
            identity, [info.st_dev, info.st_ino]
        )

        self.marker.unlink()
        self.events.append("finish")

    def run_ssd_drain_handoff(self, reject=None):
        from contextlib import nullcontext
        import recovery_config

        plan = {"upload_mount": str(self.parent),
                "upload_contract": {"mode": "on"}}
        marker_id = [1, 2]

        def record(marker, snapshot, services):
            self.events.append("record-prepared" if marker else "record-intent")

        def prepare(_operation, callback):
            callback(marker_id)
            self.create_inhibit()
            return marker_id

        def drain(phase):
            self.events.append(phase)
            if phase == reject:
                raise storage.StorageError("drain refused")

        with patch.dict(os.environ, {"HOMECLOUD_RECOVERY_UPLOAD_CONTRACT": "on",
                                    "HOMECLOUD_UPDATE_CHECKPOINT_DIR": str(self.parent)}), \
                patch.object(storage, "verified_user_recovery_root", return_value=ROOT), \
                patch.object(storage, "release_backup_operation_lock", return_value=nullcontext(10)), \
                patch.object(recovery_config, "qualify_user_upload_recovery_config", return_value=plan), \
                patch.object(storage, "prepare_checkpoint_marker", side_effect=prepare), \
                patch.object(storage, "reconcile_checkpoint_marker", return_value=True), \
                patch.object(storage, "verify_backup_capture",
                             side_effect=lambda *a, **k: self.events.append("writer-fence")):
            with storage.release_backup_window(
                    restart=False, before_stop=record, checkpoint_operation="a" * 64,
                    upload_plan=plan, drain_handoff=drain):
                self.events.append("backup")

    def test_drain_handoff_refusal_does_not_create_intent_or_stop(self):
        with self.assertRaisesRegex(storage.StorageError, "drain refused"):
            self.run_ssd_drain_handoff(reject="before-intent")
        self.assertEqual(self.events, ["before-intent"])
        self.assertFalse(self.marker.exists())

    def test_drain_handoff_loss_after_intent_does_not_stop(self):
        with self.assertRaisesRegex(storage.StorageError, "drain refused"):
            self.run_ssd_drain_handoff(reject="before-stop")
        self.assertEqual(self.events,
                         ["before-intent", "record-intent", "record-prepared", "inhibit", "before-stop"])
        self.assertTrue(self.marker.exists())

    def test_drain_handoff_acknowledges_only_after_verified_writer_fence(self):
        self.run_ssd_drain_handoff()
        self.assertEqual(self.events, ["before-intent", "record-intent", "record-prepared",
                                       "inhibit", "before-stop", "stop", "writer-fence",
                                       "writers-fenced", "backup", "writer-fence"])

    def test_drain_handoff_is_not_valid_for_standalone_backup(self):
        with self.assertRaisesRegex(storage.StorageError, "SSD drain handoff"):
            with storage.release_backup_window(drain_handoff=lambda _phase: None):
                self.fail("standalone backup must not use update admission")
        self.assertEqual(self.events, [])
        self.assertFalse(self.marker.exists())

    def test_release_success_and_real_operation_lock(self):
        with storage.release_backup_window():
            self.assertTrue(self.marker.exists())

            lock = (
                self.state / storage.RELEASE_OPERATION_LOCK
            )

            fd = os.open(lock, os.O_RDWR)

            try:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(
                        fd,
                        fcntl.LOCK_EX | fcntl.LOCK_NB,
                    )
            finally:
                os.close(fd)

            self.events.append("backup")

        self.assertEqual(
            self.events,
            [
                "inhibit", "stop", "backup",
                "finish", "start",
            ],
        )

        self.assertFalse(self.marker.exists())

        fd = storage.acquire_release_operation_lock()
        os.close(fd)

    def test_backup_failure_retains_marker(self):
        with self.assertRaisesRegex(
            RuntimeError, "backup failed"
        ):
            with storage.release_backup_window():
                raise RuntimeError("backup failed")

        self.assertTrue(self.marker.exists())

        self.assertEqual(
            self.events, ["inhibit", "stop"]
        )

    def test_existing_marker_refuses_without_stop(self):
        self.create_inhibit()

        with self.assertRaises(FileExistsError):
            with storage.release_backup_window():
                self.fail("Backup was admitted")

        self.assertEqual(self.events, ["inhibit"])

    def test_completion_failure_never_restarts(self):
        with patch.object(
            storage, "finish_backup_maintenance",
            side_effect=storage.StorageError(
                "unresolved journal"
            ),
        ):
            with self.assertRaises(storage.StorageError):
                with storage.release_backup_window():
                    self.events.append("backup")

        self.assertTrue(self.marker.exists())

        self.assertEqual(
            self.events,
            ["inhibit", "stop", "backup"],
        )

    def test_concurrent_release_operation_refused(self):
        fd = storage.acquire_release_operation_lock()

        try:
            with self.assertRaises(BlockingIOError):
                with storage.release_backup_window():
                    self.fail("Concurrent backup admitted")
        finally:
            os.close(fd)

        self.assertFalse(self.marker.exists())
        self.assertEqual(self.events, [])

    def test_release_backup_refuses_foreign_site_edge_intent_before_writer_stop(self):
        pending = self.state / "site-edge.pending.json"
        pending.symlink_to(self.state / "missing")
        with self.assertRaisesRegex(storage.StorageError, "Unfinished site edge enrollment"):
            with storage.release_backup_window():
                self.fail("Backup was admitted")
        self.assertTrue(pending.is_symlink())
        self.assertFalse(self.marker.exists())
        self.assertEqual(self.events, [])

    def test_release_backup_refuses_updater_journal(self):
        root = storage.RELEASE_UPDATER_ROOT
        status = root / "status"

        status.mkdir(parents=True)

        journal = status / "transaction.json"

        for kind in ("regular", "symlink", "directory", "fifo"):
            with self.subTest(kind=kind):
                if kind == "regular":
                    journal.write_bytes(b"preserve")
                elif kind == "symlink":
                    journal.symlink_to(status / "missing")
                elif kind == "directory":
                    journal.mkdir()
                else:
                    os.mkfifo(journal, 0o600)

                try:
                    with self.assertRaisesRegex(
                        storage.StorageError,
                        "Unfinished RELEASE updater transaction",
                    ):
                        with storage.release_backup_window():
                            self.fail("Backup was admitted")

                    self.assertFalse(self.marker.exists())
                    self.assertEqual(self.events, [])

                    if kind == "regular":
                        self.assertEqual(
                            journal.read_bytes(), b"preserve"
                        )

                    # The shared operation lock must be released
                    # after rejection, with no writer shutdown.
                    fd = storage.acquire_release_operation_lock()
                    os.close(fd)
                finally:
                    if kind == "directory":
                        journal.rmdir()
                    else:
                        journal.unlink()

    def test_release_backup_refuses_transition_receipt(self):
        receipt = (
            self.state / storage.POSTGRES_TRANSITION_RECEIPT
        )

        receipt.symlink_to(self.state / "missing")

        with self.assertRaisesRegex(
            storage.StorageError,
            "Unfinished PostgreSQL transition",
        ):
            with storage.release_backup_window():
                self.fail("Backup was admitted")

        self.assertTrue(receipt.is_symlink())
        self.assertFalse(self.marker.exists())
        self.assertEqual(self.events, [])

    def test_release_backup_allows_idle_updater(self):
        status = storage.RELEASE_UPDATER_ROOT / "status"
        status.mkdir(parents=True)

        with storage.release_backup_window():
            self.events.append("backup")

        self.assertFalse(self.marker.exists())
        self.assertIn("backup", self.events)

    def test_test_project_refused_by_release_lifecycle(self):
        self.snapshot["project"] = "homecloud-test"

        with self.assertRaises(storage.StorageError):
            with storage.release_backup_window():
                self.fail("TEST runtime admitted as RELEASE")

        self.assertFalse(self.marker.exists())
        self.assertEqual(self.events, [])

    def test_restart_failure_is_not_reported_as_success(self):
        def fail_start(action, *args):
            if action == "start":
                raise storage.StorageError(
                    "restart failed"
                )
            self.compose(action, *args)

        with patch.object(
            storage, "release_compose",
            side_effect=fail_start,
        ):
            with self.assertRaisesRegex(
                storage.StorageError, "restart failed"
            ):
                with storage.release_backup_window():
                    self.events.append("backup")

        # Data capture and completion succeeded. Startup
        # failed afterwards, so maintenance was already
        # cleared. Do not misreport this as a failed capture.
        self.assertFalse(self.marker.exists())

        self.assertEqual(
            self.events,
            ["inhibit", "stop", "backup", "finish"],
        )


class TestChannelIdentityTests(unittest.TestCase):

    def test_legacy_project_name_selects_test_channel(self):
        self.assertTrue(
            storage.test_channel("homecloud-test", checkout="/tmp/anywhere")
        )

    def test_qualified_checkout_selects_test_channel_for_host_project_name(self):
        self.assertTrue(
            storage.test_channel(
                "homecloud-e2e-120",
                checkout=str(storage.TEST_PROJECT_ROOT),
            )
        )

    def test_release_checkout_and_project_stay_release(self):
        self.assertFalse(
            storage.test_channel(
                "homecloud",
                checkout=str(storage.RELEASE_PROJECT_ROOT),
            )
        )

    def test_other_checkout_with_host_project_name_stays_release(self):
        self.assertFalse(
            storage.test_channel("homecloud-e2e-120", checkout="/opt/other")
        )

    def test_missing_project_name_does_not_select_test_channel(self):
        self.assertFalse(
            storage.test_channel(None, checkout=str(storage.RELEASE_PROJECT_ROOT))
        )


class UploadWriterFenceTests(unittest.TestCase):
    def setUp(self):
        import recovery_config as config
        self.config = config
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.parent = Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.root = self.parent / 'homecloud-upload'
        self.root.mkdir(mode=0o700)
        self.marker = self.root / '.homecloud-storage-identity'
        self.marker.write_bytes(b'fixture')
        self.hdd = self.parent / 'hdd'
        self.hdd.mkdir()
        self.identity = lambda p: list(storage.inode_identity(p.stat()))
        self.physical = {'workspace_identity': self.identity(self.root),
                         'marker_identity': self.identity(self.marker)}
        self.plan = {'manifest_sha256': 'a'*64, 'runtime_sha256': 'b'*64,
                     'upload_contract': {'mode': 'on'}, 'upload_physical': self.physical,
                     'upload_mount': str(self.parent), 'compose_argv': ['fixture-compose']}
        self.snapshot = {'project': 'homecloud-user', 'source': str(self.hdd),
                         'type': 'bind', 'target': '/storage',
                         'bind_identity': self.identity(self.hdd), 'container_id': 'c'*64}
        self.runtime = {'COMPOSE_PROJECT_NAME': self.snapshot['project'],
                        'HDD_STORAGE_DIR': str(self.hdd)}
        self.marker_id = [1, 2]
        self.guard = b'DO $fixture$ BEGIN NULL; END $fixture$;\n'
        self.stack.enter_context(patch.dict(os.environ, {'HOMECLOUD_RECOVERY_RUNTIME_SHA256': 'b'*64}))
        self.planner = self.stack.enter_context(patch.object(config, 'qualify_user_upload_recovery_config', return_value=self.plan))
        self.stack.enter_context(patch.object(storage, 'verify_user_recovery_identity', return_value=(self.runtime, {'manifest_sha256': 'a'*64})))
        self.stack.enter_context(patch.object(storage, 'verify_user_recovery_locks', return_value=(8, 9)))
        self.stack.enter_context(patch.object(storage, 'user_recovery_runtime_root', return_value=self.parent))
        self.source = self.stack.enter_context(patch.object(config, 'signed_recovery_source', return_value=self.guard))
        self.capture = self.stack.enter_context(patch.object(storage, 'verify_backup_capture'))
        self.sql = self.stack.enter_context(patch.object(storage.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0)))

    def qualify(self):
        return storage.qualify_upload_backup_quiescence(self.snapshot, 8, self.marker_id)

    def empty_dir(self):
        child = self.root / '12345678-1234-1234-1234-123456789abc'
        child.mkdir(mode=0o700)
        return child

    def test_quiescent_preserves_empty_directory_and_uses_readonly_sql_under_lock(self):
        child = self.empty_dir()
        def run(*args, **kwargs):
            with ExitStack() as stack:
                fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
                stack.callback(os.close, fd)
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(args[0], ['fixture-compose', '--project-name', 'homecloud-user', 'exec', '-T', 'db', 'psql', '-X', '-v', 'ON_ERROR_STOP=1', '-U', 'homecloud', '-d', 'homecloud'])
            self.assertTrue(kwargs['input'].startswith(b'BEGIN READ ONLY;\n'))
            self.assertIn(self.guard, kwargs['input'])
            self.assertIn(b'public.ssd_finalization_operations', kwargs['input'])
            return subprocess.CompletedProcess(args, 0)
        self.sql.side_effect = run
        result = self.qualify()
        self.assertEqual(result['upload_physical'], self.physical)
        self.assertEqual(result['storage_identity'], self.snapshot['bind_identity'])
        self.assertEqual(self.capture.call_count, 2)
        self.assertTrue(child.is_dir())
        self.assertTrue(self.marker.is_file())
        fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            os.close(fd)

    def test_unknown_entries_payload_and_links_refused_without_sql(self):
        child = self.empty_dir()
        payload = child / '0'
        payload.write_bytes(b'user bytes')
        with self.assertRaisesRegex(storage.StorageError, 'nonempty'):
            self.qualify()
        self.assertEqual(payload.read_bytes(), b'user bytes')
        payload.unlink()
        child.rmdir()
        child.symlink_to(self.hdd)
        with self.assertRaises(storage.StorageError): self.qualify()
        child.unlink()
        (self.root / 'unknown').mkdir()
        with self.assertRaisesRegex(storage.StorageError, 'Unknown SSD'): self.qualify()
        self.sql.assert_not_called()

    def test_live_workspace_lock_refused_without_sql(self):
        fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(storage.StorageError): self.qualify()
            self.sql.assert_not_called()
            self.capture.assert_not_called()
        finally:
            os.close(fd)

    def test_pending_database_or_schema_refused(self):
        self.sql.return_value = subprocess.CompletedProcess([], 1)
        with self.assertRaisesRegex(storage.StorageError, 'Pending SSD'): self.qualify()
        self.assertEqual(self.capture.call_count, 1)

    def test_writer_or_marker_refused_before_sql(self):
        self.capture.side_effect = storage.StorageError('writer still active')
        with self.assertRaisesRegex(storage.StorageError, 'writer still active'): self.qualify()
        self.sql.assert_not_called()

    def test_changed_authority_or_new_directory_refused_after_sql(self):
        self.planner.side_effect = [self.plan, {**self.plan, 'runtime_sha256': 'f'*64}]
        with self.assertRaisesRegex(storage.StorageError, 'authority changed'): self.qualify()
        self.planner.side_effect = None
        def run(*args, **kwargs):
            self.empty_dir()
            return subprocess.CompletedProcess(args, 0)
        self.sql.side_effect = run
        with self.assertRaisesRegex(storage.StorageError, 'inventory changed'): self.qualify()

    def test_wrong_handoff_or_off_refused_before_lock_and_sql(self):
        self.snapshot['project'] = 'foreign'
        with self.assertRaisesRegex(storage.StorageError, 'handoff'): self.qualify()
        self.snapshot['project'] = self.runtime['COMPOSE_PROJECT_NAME']
        self.plan['upload_contract'] = {'mode': 'off'}
        with self.assertRaisesRegex(storage.StorageError, 'SSD ON'): self.qualify()
        self.capture.assert_not_called()
        self.sql.assert_not_called()

    def assert_workspace_locked(self):
        fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            with self.assertRaises(BlockingIOError):
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            os.close(fd)

    def assert_workspace_unlocked(self):
        fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            os.close(fd)

    def checkpoint_fence(self):
        return storage.upload_checkpoint_fence(self.snapshot, 8, self.marker_id)

    def test_checkpoint_retains_lock_through_capture_and_publication(self):
        with self.checkpoint_fence() as (evidence, confirm):
            self.assert_workspace_locked()
            self.assertEqual(confirm(), evidence)
            self.assert_workspace_locked()
            self.assertEqual(self.sql.call_count, 2)
        self.assertEqual(self.sql.call_count, 3)
        self.assert_workspace_unlocked()
        with self.assertRaisesRegex(storage.StorageError, 'no longer active'):
            confirm()

    def test_checkpoint_final_publisher_runs_under_owned_lock(self):
        calls = []
        def publish(evidence):
            self.assert_workspace_locked()
            self.assertEqual(evidence['upload_physical'], self.physical)
            self.assertEqual(self.sql.call_count, 2)
            calls.append('published')
        with storage.upload_checkpoint_fence(self.snapshot, 8, self.marker_id, publish=publish):
            self.assertEqual(calls, [])
        self.assertEqual(calls, ['published'])
        self.assert_workspace_unlocked()

    def test_checkpoint_final_publisher_never_runs_on_failed_exit(self):
        publish = unittest.mock.Mock()
        with self.assertRaises(storage.StorageError):
            with storage.upload_checkpoint_fence(self.snapshot, 8, self.marker_id, publish=publish):
                (self.root / 'unknown').write_bytes(b'payload')
        publish.assert_not_called()
        self.assert_workspace_unlocked()

    def test_checkpoint_publisher_failure_releases_lock_without_success(self):
        def publish(evidence):
            self.assert_workspace_locked()
            raise RuntimeError('durable publication failed')
        with self.assertRaisesRegex(RuntimeError, 'durable publication failed'):
            with storage.upload_checkpoint_fence(self.snapshot, 8, self.marker_id, publish=publish):
                pass
        self.assert_workspace_unlocked()

    def test_checkpoint_rechecks_sql_before_publication(self):
        with self.assertRaisesRegex(storage.StorageError, 'Pending SSD'):
            with self.checkpoint_fence() as (_, confirm):
                self.sql.return_value = subprocess.CompletedProcess([], 1)
                confirm()
                self.fail('publication after failed SQL')
        self.assert_workspace_unlocked()

    def test_checkpoint_refuses_payload_appearing_during_capture(self):
        with self.assertRaisesRegex(storage.StorageError, 'nonempty'):
            with self.checkpoint_fence():
                payload = self.empty_dir() / '0'
                payload.write_bytes(b'preserve me')
        self.assertEqual(payload.read_bytes(), b'preserve me')
        self.assert_workspace_unlocked()

    def test_checkpoint_refuses_authority_change_after_publication(self):
        with self.assertRaisesRegex(storage.StorageError, 'authority changed'):
            with self.checkpoint_fence() as (_, confirm):
                confirm()
                self.plan['runtime_sha256'] = 'f' * 64
        self.assert_workspace_unlocked()

    def test_checkpoint_evidence_cannot_be_modified_by_caller(self):
        with self.checkpoint_fence() as (evidence, confirm):
            evidence['upload_physical']['workspace_identity'][0] = -1
            self.assertEqual(confirm()['upload_physical'], self.physical)
            self.assertNotEqual(confirm(), evidence)
        self.assert_workspace_unlocked()

    def test_checkpoint_body_failure_releases_only_owned_lock(self):
        with self.assertRaisesRegex(RuntimeError, 'capture failed'):
            with self.checkpoint_fence():
                self.assert_workspace_locked()
                raise RuntimeError('capture failed')
        self.assertEqual(self.sql.call_count, 1)
        self.assert_workspace_unlocked()

    def test_checkpoint_lost_workspace_lock_is_not_reacquired(self):
        owned = []
        actual = fcntl.flock
        def observe(fd, operation):
            if not owned:
                owned.append(fd)
            return actual(fd, operation)
        with patch.object(storage.fcntl, 'flock', side_effect=observe):
            with self.assertRaisesRegex(storage.StorageError, 'lock lost'):
                with self.checkpoint_fence() as (_, confirm):
                    actual(owned[0], fcntl.LOCK_UN)
                    confirm()
        self.assert_workspace_unlocked()

    def test_checkpoint_foreign_workspace_lock_does_not_authorize_publication(self):
        owned = []
        actual = fcntl.flock
        def observe(fd, operation):
            if not owned:
                owned.append(fd)
            return actual(fd, operation)
        other = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            with patch.object(storage.fcntl, 'flock', side_effect=observe):
                with self.assertRaises(storage.StorageError):
                    with self.checkpoint_fence() as (_, confirm):
                        actual(owned[0], fcntl.LOCK_UN)
                        actual(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        confirm()
            self.assert_workspace_locked()
        finally:
            os.close(other)
        self.assert_workspace_unlocked()

    def test_checkpoint_lost_operation_lock_refuses_publication(self):
        with self.assertRaisesRegex(storage.StorageError, 'operation lock changed'):
            with self.checkpoint_fence() as (_, confirm):
                with patch.object(storage, 'verify_user_recovery_locks', return_value=(7, 9)):
                    confirm()
        self.assert_workspace_unlocked()

    def test_actual_docker_mount_fence_checks_ssd_and_aliases(self):
        cid = self.snapshot['container_id']
        other = 'd'*64
        self.snapshot['image_id'] = 'sha256:' + 'e'*64
        backend = {'Id': cid, 'Image': self.snapshot['image_id'],
                   'State': {'Running': False, 'Restarting': False, 'Paused': False, 'Status': 'exited'},
                   'Config': {'Labels': {'com.docker.compose.project': self.snapshot['project'],
                                         'com.docker.compose.service': 'backend', 'com.docker.compose.oneoff': 'False'}},
                   'Mounts': [{'Type': 'bind', 'RW': True, 'Destination': '/storage', 'Source': str(self.hdd)},
                              {'Type': 'bind', 'RW': True, 'Destination': '/ssd', 'Source': str(self.root)}]}
        item = {'Id': other, 'Config': {'Labels': {}}, 'Mounts': []}
        def query(args, json_result=False):
            if args[1] == 'ps': return other
            return [backend if args[-1] == cid else item]
        with patch.object(storage, 'docker_command', return_value=['docker']), \
                patch.object(storage, 'query', side_effect=query), \
                patch.object(storage, 'verify_backup_inhibitor'):
            # Docker authority in this fixture is just the prefix.
            storage.docker_command.side_effect = lambda *args: ['docker', *args]
            self.assertEqual(storage.verify_backup_writers(self.snapshot, upload_root=self.root), backend)
            for path in (self.root, self.parent, self.empty_dir()):
                item['Mounts'] = [{'Type': 'bind', 'RW': True, 'Source': str(path)}]
                with self.assertRaisesRegex(storage.StorageError, 'Writable container'):
                    storage.verify_backup_writers(self.snapshot, upload_root=self.root)
            item['Mounts'][0]['RW'] = False
            storage.verify_backup_writers(self.snapshot, upload_root=self.root)
            backend['Mounts'][1]['RW'] = False
            with self.assertRaisesRegex(storage.StorageError, 'mount mismatch'):
                storage.verify_backup_writers(self.snapshot, upload_root=self.root)


class SiteEdgeWriterBarrierTests(unittest.TestCase):
    def test_signed_recovery_stop_closes_before_any_compose_mutation(self):
        import recovery_config as config
        events=[]
        with patch.object(storage,'compose_command',side_effect=lambda:['docker','compose']), \
                patch.object(config,'close_signed_active_site_edge_for_recovery',side_effect=lambda *_:events.append('close')), \
                patch.object(storage.subprocess,'run',side_effect=lambda *a,**kw:(events.append('stop') or subprocess.CompletedProcess(a,0))):
            storage.release_compose('stop','--timeout','60','ingress','backend')
            self.assertEqual(events,['close','stop'])
        with patch.object(storage,'compose_command',return_value=['docker','compose']), \
                patch.object(config,'close_signed_active_site_edge_for_recovery',side_effect=config.ConfigError('gate unavailable')), \
                patch.object(storage.subprocess,'run') as command:
            with self.assertRaises(config.ConfigError):storage.release_compose('stop','ingress')
            command.assert_not_called()

    def test_exact_signed_recovery_edge_bridge_refuses_missing_locks_or_capability(self):
        import recovery_config as config
        env={'fixture':'environment'};events=[]
        with patch.object(config,'qualified_recovery_site_edge',return_value=None):
            self.assertFalse(config.close_signed_active_site_edge_for_recovery(env))
        worker={'close_active_site_edge':lambda *args,**kw:events.append((args,kw)) or True,
                'Deps':lambda:'deps','Refusal':ValueError}
        with patch.object(config,'qualified_recovery_site_edge',return_value=(worker,{'config':1},(3,4),{'path':'/edge'})):
            self.assertTrue(config.close_signed_active_site_edge_for_recovery(env))
        self.assertEqual(events,[(({'config':1},'deps'),{'lock_fds':(3,4)})])



if __name__ == "__main__":
    unittest.main()
