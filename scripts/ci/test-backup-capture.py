#!/usr/bin/env python3
"""Capture admission: real operation OFDs/markers; Docker inventory is mocked."""
import fcntl
import hashlib
import ast
import importlib.util
import json
import io
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch
from contextlib import redirect_stderr

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import recovery_storage as storage

spec = importlib.util.spec_from_file_location("capture_storage_fixture", Path(__file__).with_name("test-backup-fence.py"))
fixture_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture_module)


class CaptureTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixture_module.BackupFenceTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.channel = self.fixture.parent / "test-channel"
        self.channel.mkdir(mode=0o700)
        self.lock = self.channel / "install.lock"
        self.fd = os.open(self.lock, os.O_CREAT | os.O_RDWR, 0o600)
        self.addCleanup(os.close, self.fd)
        fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        info = self.fixture.marker.stat()
        self.marker = [info.st_dev, info.st_ino]
        self.transaction = {"format": "homecloud-test-transaction-v1", "phase": "BACKUP",
                            "backup_maintenance": self.marker}
        self.write_checkpoint()

    def write_checkpoint(self):
        path = self.channel / "pending.json"
        path.write_text(json.dumps(self.transaction))
        path.chmod(0o600)

    def capture(self, fd=None, marker=None):
        storage.verify_backup_capture(self.fixture.snapshot,
                                      self.fd if fd is None else fd,
                                      self.marker if marker is None else marker)

    def test_owned_test_capture_does_not_require_future_backup_id(self):
        self.assertNotIn("backup_id", self.transaction)
        self.capture()
        self.assertTrue(self.fixture.marker.exists())

    def test_completion_cannot_use_capture_without_backup_id(self):
        with self.assertRaisesRegex(storage.StorageError, "backup identity"):
            storage.read_test_backup_checkpoint(None)

    def test_cli_refuses_bad_operation_before_storage_lock(self):
        environment = {"RECOVERY_STORAGE_SNAPSHOT": json.dumps(self.fixture.snapshot),
                       "HOMECLOUD_BACKUP_MARKER_IDENTITY": json.dumps(self.marker)}
        for action in ("backup-fence-acquire", "backup-fence-check"):
            with self.subTest(action=action), patch.object(sys, "argv", ["recovery", action]):
                with patch.dict(os.environ, environment):
                    with patch.object(storage, "verify_inherited_operation_lock", side_effect=OSError("bad FD8")):
                        with patch.object(storage, "backup_fence") as fence, redirect_stderr(io.StringIO()):
                            self.assertEqual(storage.main(), 1)
                        fence.assert_not_called()

    def test_cli_rechecks_owner_after_storage_fence(self):
        environment = {"RECOVERY_STORAGE_SNAPSHOT": json.dumps(self.fixture.snapshot),
                       "HOMECLOUD_BACKUP_MARKER_IDENTITY": json.dumps(self.marker)}
        for action in ("backup-fence-acquire", "backup-fence-check"):
            with self.subTest(action=action), patch.object(sys, "argv", ["recovery", action]):
                with patch.dict(os.environ, environment):
                    with patch.object(storage, "verify_backup_capture", side_effect=[None, storage.StorageError("changed owner")]) as gate:
                        with patch.object(storage, "backup_fence") as fence, redirect_stderr(io.StringIO()):
                            self.assertEqual(storage.main(), 1)
                        self.assertEqual(gate.call_count, 2)
                        gate.assert_called_with(self.fixture.snapshot, 8, self.marker)
                        fence.assert_called_once_with(self.fixture.snapshot, 9, acquire=action.endswith("acquire"))

    def test_missing_unlocked_and_wrong_descriptor_refused(self):
        with self.assertRaises((OSError, ValueError)):
            self.capture(fd=-1)
        with self.assertRaises(storage.StorageError):
            self.capture(fd=self.fixture.fd)
        fcntl.flock(self.fd, fcntl.LOCK_UN)
        with self.assertRaisesRegex(storage.StorageError, "not held"):
            self.capture()

    def test_independent_ofd_cannot_borrow_another_owners_lock(self):
        other = os.open(self.lock, os.O_RDWR)
        try:
            with self.assertRaises(BlockingIOError):
                self.capture(fd=other)
        finally:
            os.close(other)

    def test_wrong_marker_or_unrelated_test_phase_refused(self):
        with self.assertRaises(storage.StorageError):
            self.capture(marker=[self.marker[0], self.marker[1] + 1])
        self.transaction["phase"] = "STOP_SERVICES"
        self.write_checkpoint()
        with self.assertRaisesRegex(storage.StorageError, "checkpoint"):
            self.capture()

    def test_restore_receipt_and_stale_permit_refuse_capture(self):
        for name in ("restore.pending.json", "restore-migration." + "a" * 32):
            with self.subTest(name=name):
                path = self.fixture.marker_root / name
                path.symlink_to("missing")
                try:
                    with self.assertRaisesRegex(storage.StorageError, "restore"):
                        self.capture()
                finally:
                    path.unlink()

    def test_release_capture_uses_the_release_operation_lock(self):
        snapshot = {**self.fixture.snapshot, "project": "release"}
        lock = self.fixture.marker_root / storage.RELEASE_OPERATION_LOCK
        fd = os.open(lock, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with patch.object(storage, "RELEASE_MAINTENANCE_ROOT", self.fixture.marker_root):
                storage.verify_backup_capture(snapshot, fd, self.marker)
                with self.assertRaises(storage.StorageError):
                    storage.verify_backup_capture(snapshot, self.fd, self.marker)
        finally:
            os.close(fd)

    def test_subprocess_inherits_actual_lock_and_shell_preserves_fd9_collision(self):
        # Only host ancestry/UID is substituted for this portable test.
        # The actual shared OFD, flock contention and inode checks execute.
        probe = '''import os,sys
sys.path.insert(0,sys.argv[1])
import recovery_storage as s
s.qualified_state_path=lambda _:None
s.BACKUP_STATE_UID=os.geteuid()
from pathlib import Path
s.verify_inherited_operation_lock(Path(sys.argv[2]),int(sys.argv[3]))
'''
        result = subprocess.run([sys.executable, "-B", "-c", probe,
                                 str(ROOT / "scripts"), str(self.lock), str(self.fd)],
                                pass_fds=(self.fd,), capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

        source = (ROOT / "scripts/backup.sh").read_text()
        start = source.index("# Inherit the caller")
        end = source.index('python3 "$SCRIPT_DIR/recovery_storage.py" backup-fence-acquire', start)
        script = ('set -eu\nerr() { echo "$*" >&2; }\nexec 9<&"$ORIGINAL_FD"\n'
                  'HOMECLOUD_BACKUP_OPERATION_FD=9\n' + source[start:end] +
                  '\n"$PYTHON" -B -c "$PROBE" "$SCRIPTS" "$LOCK" 8\n')
        result = subprocess.run(["bash", "-c", script], pass_fds=(self.fd,),
                                env={**os.environ, "ORIGINAL_FD": str(self.fd),
                                     "RECOVERY_STORAGE_SOURCE": str(self.fixture.root),
                                     "PYTHON": sys.executable, "PROBE": probe,
                                     "SCRIPTS": str(ROOT / "scripts"), "LOCK": str(self.lock)},
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_encrypted_coordinator_child_preserves_real_lock_descriptor(self):
        spec = importlib.util.spec_from_file_location("cipher_capture_child", ROOT / "scripts/backup-production.py")
        coordinator = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(coordinator)
        probe = '''import fcntl,os,sys
fd=int(sys.argv[1])
assert os.fstat(fd).st_ino==os.stat(sys.argv[2]).st_ino
fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
contender=os.open(sys.argv[2],os.O_RDWR)
try:
    try: fcntl.flock(contender,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError: pass
    else: raise SystemExit(22)
finally:os.close(contender)
'''
        coordinator.child([sys.executable, "-B", "-c", probe, str(self.fd), str(self.lock)],
                          pass_fds=(self.fd,))




class UserRecoveryLockTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixture_module.BackupFenceTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)

        self.parent = self.fixture.parent
        self.state = self.fixture.marker_root

        self.updater = self.parent / "updater"
        self.status = self.updater / "status"
        self.status.mkdir(parents=True)

        patches = (
            ("RELEASE_MAINTENANCE_ROOT", self.state),
            ("RELEASE_UPDATER_ROOT", self.updater),
        )

        for name, value in patches:
            context = patch.object(storage, name, value)
            context.start()
            self.addCleanup(context.stop)

        self.paths = (
            self.state / storage.RELEASE_OPERATION_LOCK,
            self.status / "install.lock",
        )

        self.descriptors = []

        for path in self.paths:
            fd = os.open(
                path, os.O_CREAT | os.O_RDWR, 0o600
            )

            self.addCleanup(os.close, fd)

            fcntl.flock(
                fd, fcntl.LOCK_EX | fcntl.LOCK_NB
            )

            self.descriptors.append(fd)

        self.env = {
            "HOMECLOUD_CONFIG_MODE":
                "user-recovery-v1",
            "HOMECLOUD_RECOVERY_OPERATION_FD":
                str(self.descriptors[0]),
            "HOMECLOUD_RECOVERY_INSTALL_FD":
                str(self.descriptors[1]),
        }

    def verify(self, **updates):
        environment = dict(self.env, **updates)
        return storage.verify_user_recovery_locks(environment)

    def assert_both_held(self):
        for path in self.paths:
            fd = os.open(path, os.O_RDWR)

            try:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(
                        fd, fcntl.LOCK_EX | fcntl.LOCK_NB
                    )
            finally:
                os.close(fd)

    def test_both_inherited_locks_accepted(self):
        self.assertEqual(
            self.verify(), tuple(self.descriptors)
        )
        self.assert_both_held()

    def test_invalid_mode_refused(self):
        with self.assertRaisesRegex(
            storage.StorageError,
            "Invalid user recovery mode",
        ):
            self.verify(
                HOMECLOUD_CONFIG_MODE="environment"
            )

        self.assert_both_held()

    def test_missing_and_invalid_descriptors_refused(self):
        for key in (
            "HOMECLOUD_RECOVERY_OPERATION_FD",
            "HOMECLOUD_RECOVERY_INSTALL_FD",
        ):
            for value in (
                "", "-1", "0", "2", "+3", "03", "3.0",
                "99999999999999999",
            ):
                with self.subTest(key=key, value=value):
                    with self.assertRaisesRegex(
                        storage.StorageError,
                        "Invalid user recovery descriptor",
                    ):
                        self.verify(**{key: value})

            environment = dict(self.env)
            del environment[key]

            with self.assertRaisesRegex(
                storage.StorageError,
                "Invalid user recovery descriptor",
            ):
                storage.verify_user_recovery_locks(
                    environment
                )

        self.assert_both_held()

    def test_duplicate_and_swapped_descriptors_refused(self):
        first, second = self.descriptors

        with self.assertRaisesRegex(
            storage.StorageError,
            "Duplicate user recovery descriptors",
        ):
            self.verify(
                HOMECLOUD_RECOVERY_INSTALL_FD=str(first)
            )

        with self.assertRaisesRegex(
            storage.StorageError,
            "Unsafe user recovery lock identity",
        ):
            self.verify(
                HOMECLOUD_RECOVERY_OPERATION_FD=str(second),
                HOMECLOUD_RECOVERY_INSTALL_FD=str(first),
            )

        self.assert_both_held()

    def test_independent_ofd_cannot_borrow_lock(self):
        keys = (
            "HOMECLOUD_RECOVERY_OPERATION_FD",
            "HOMECLOUD_RECOVERY_INSTALL_FD",
        )

        for key, path in zip(keys, self.paths):
            with self.subTest(key=key):
                foreign = os.open(path, os.O_RDWR)

                try:
                    with self.assertRaises(BlockingIOError):
                        self.verify(**{key: str(foreign)})
                finally:
                    os.close(foreign)

        self.assert_both_held()

    def test_unlocked_descriptor_is_not_reacquired(self):
        for fd, path in zip(self.descriptors, self.paths):
            with self.subTest(path=path):
                fcntl.flock(fd, fcntl.LOCK_UN)

                try:
                    with self.assertRaisesRegex(
                        storage.StorageError,
                        "Operation lock is not held",
                    ):
                        self.verify()

                    contender = os.open(path, os.O_RDWR)

                    try:
                        fcntl.flock(
                            contender,
                            fcntl.LOCK_EX | fcntl.LOCK_NB,
                        )
                    finally:
                        os.close(contender)
                finally:
                    fcntl.flock(
                        fd, fcntl.LOCK_EX | fcntl.LOCK_NB
                    )

        self.assert_both_held()

    def test_changed_lock_inode_refused(self):
        for path in self.paths:
            with self.subTest(path=path):
                original = path.with_suffix(".original")
                path.rename(original)
                path.touch(mode=0o600)

                try:
                    with self.assertRaisesRegex(
                        storage.StorageError,
                        "Unsafe user recovery lock identity",
                    ):
                        self.verify()
                finally:
                    path.unlink()
                    original.rename(path)

        self.assert_both_held()

    def test_unsafe_lock_metadata_refused(self):
        for path in self.paths:
            with self.subTest(path=path):
                path.chmod(0o644)

                try:
                    with self.assertRaisesRegex(
                        storage.StorageError,
                        "Unsafe user recovery lock identity",
                    ):
                        self.verify()
                finally:
                    path.chmod(0o600)

                alias = path.with_suffix(".alias")
                os.link(path, alias)

                try:
                    with self.assertRaisesRegex(
                        storage.StorageError,
                        "Unsafe user recovery lock identity",
                    ):
                        self.verify()
                finally:
                    alias.unlink()

        self.assert_both_held()

    def test_wrong_lock_owner_and_group_refused(self):
        for field in (
            "BACKUP_STATE_UID",
            "BACKUP_STATE_GID",
        ):
            with self.subTest(field=field):
                original = getattr(storage, field)

                with patch.object(
                    storage, field, original + 1
                ):
                    with self.assertRaisesRegex(
                        storage.StorageError,
                        "Unsafe user recovery lock identity",
                    ):
                        self.verify()

        self.assert_both_held()

    def test_real_child_verifies_both_inherited_locks(self):
        probe = """
import os
import sys
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import recovery_storage as storage

# Portable qualification: substitute only host metadata.
storage.sys.platform = "linux"
storage.BACKUP_STATE_UID = os.getuid()
storage.BACKUP_STATE_GID = os.getgid()
storage.os.geteuid = lambda: 0
storage.qualified_state_path = lambda path: None

storage.RELEASE_MAINTENANCE_ROOT = Path(sys.argv[2])
storage.RELEASE_UPDATER_ROOT = Path(sys.argv[3])

result = storage.verify_user_recovery_locks(os.environ)

assert len(result) == 2
assert result[0] != result[1]

print("RECOVERY_RECEIVER_OFD_PASS")
"""

        result = subprocess.run(
            [
                sys.executable, "-I", "-B", "-S", "-c",
                probe,
                str(ROOT / "scripts"),
                str(self.state),
                str(self.updater),
            ],
            env=dict(self.env),
            pass_fds=tuple(self.descriptors),
            capture_output=True,
            text=True,
            timeout=10,
        )

        self.assertEqual(
            result.returncode, 0, result.stderr
        )

        self.assertEqual(
            result.stdout.strip(),
            "RECOVERY_RECEIVER_OFD_PASS",
        )

        self.assert_both_held()



class UserRecoveryIdentityTests(unittest.TestCase):
    def setUp(self):
        fixture = UserRecoveryLockTests()
        fixture.setUp()

        self.addCleanup(fixture.doCleanups)

        self.fixture = fixture
        self.env = dict(fixture.env)

        self.root = fixture.parent / "deployment"
        self.root.mkdir()

        self.runtime = (
            fixture.state.parent / "runtime.env"
        )

        self.installed = (
            fixture.status / "installed-lock.json"
        )

        self.env.update({
            "HOMECLOUD_RECOVERY_ROOT": str(self.root),
            "HOMECLOUD_RECOVERY_RUNTIME_ENV":
                str(self.runtime),
            "HOMECLOUD_RECOVERY_PROJECT":
                "homecloud-user",
        })

        for name, value in (
            ("USER_RECOVERY_ROOT", self.root),
            ("USER_RECOVERY_STATUS_GID",
             fixture.state.stat().st_gid),
        ):
            context = patch.object(storage, name, value)
            context.start()
            self.addCleanup(context.stop)

        self.values = {
            key: "fixture"
            for key in storage.USER_RECOVERY_RUNTIME_KEYS
        }

        self.values.update({
            "UPDATE_CHANNEL": "release",
            "COMPOSE_PROJECT_NAME": "homecloud-user",
            "DB_PASSWORD": "synthetic-db-secret",
            "JWT_SECRET": "synthetic-jwt-secret",
        })

        self.lock = {
            "format": "homecloud-ci-candidate-v1",
            "images": {},
        }

        for role, digit in (
            ("backend", "a"), ("frontend", "b")
        ):
            image = {
                "repository": "ghcr.io/acme/homecloud/" + role,
                "digest": "sha256:" + digit * 64,
                "platform": "linux/amd64",
            }

            self.lock["images"][role] = image

            self.values[
                "RELEASE_" + role.upper() + "_IMAGE"
            ] = image["repository"] + "@" + image["digest"]

        self.write_runtime()
        self.write_manifest()

    def write_runtime(self, update_hash=True):
        raw = "".join(
            key + "=" + value + chr(10)
            for key, value in self.values.items()
        ).encode()

        self.runtime.write_bytes(raw)
        self.runtime.chmod(0o600)

        if update_hash:
            self.env[
                "HOMECLOUD_RECOVERY_RUNTIME_SHA256"
            ] = hashlib.sha256(raw).hexdigest()

    def write_manifest(self, update_hash=True):
        body = dict(self.lock)
        body.pop("manifest_sha256", None)

        digest = hashlib.sha256(
            json.dumps(
                body, sort_keys=True,
                separators=(",", ":"),
                ensure_ascii=True,
            ).encode()
        ).hexdigest()

        self.lock["manifest_sha256"] = digest

        self.installed.write_text(json.dumps(self.lock))
        self.installed.chmod(0o640)

        if update_hash:
            self.env[
                "HOMECLOUD_RECOVERY_MANIFEST_SHA256"
            ] = digest

    def verify(self, **updates):
        return storage.verify_user_recovery_identity(
            dict(self.env, **updates)
        )

    def refuse(self, reason, **updates):
        with self.assertRaisesRegex(
            storage.StorageError, reason
        ) as caught:
            self.verify(**updates)

        self.assertNotIn(
            "synthetic-db-secret", str(caught.exception)
        )
        self.assertNotIn(
            "synthetic-jwt-secret", str(caught.exception)
        )

        self.fixture.assert_both_held()

    def test_verified_manifest_available_only_on_explicit_internal_request(self):
        values, manifest = storage.verify_user_recovery_identity(
            self.env, include_manifest=True,
        )
        self.assertEqual(values, self.values)
        self.assertEqual(manifest, self.lock)
        self.assertEqual(self.verify(), self.values)
        self.fixture.assert_both_held()

    def test_valid_receiver_identity(self):
        self.assertEqual(self.verify(), self.values)
        self.fixture.assert_both_held()

    def test_runtime_contract_matches_worker(self):
        tree = ast.parse(
            (ROOT / "deploy/user/update-worker.py").read_text()
        )

        assignment = next(
            node for node in tree.body
            if isinstance(node, ast.Assign)
            and any(
                isinstance(target, ast.Name)
                and target.id == "RECOVERY_RUNTIME_KEYS"
                for target in node.targets
            )
        )

        keys = ast.literal_eval(
            assignment.value.args[0]
        )

        self.assertEqual(
            storage.USER_RECOVERY_RUNTIME_KEYS,
            frozenset(keys),
        )

    def test_foreign_paths_refused(self):
        self.refuse(
            "deployment root mismatch",
            HOMECLOUD_RECOVERY_ROOT="/foreign",
        )

        self.refuse(
            "runtime path mismatch",
            HOMECLOUD_RECOVERY_RUNTIME_ENV="/foreign.env",
        )

    def test_changed_runtime_refused(self):
        self.values["JWT_SECRET"] = "changed"
        self.write_runtime(update_hash=False)

        self.refuse("runtime fingerprint mismatch")

    def test_test_channel_refused(self):
        self.values["UPDATE_CHANNEL"] = "test"
        self.write_runtime()

        self.refuse("requires RELEASE channel")

    def test_foreign_project_refused(self):
        self.refuse(
            "Compose project mismatch",
            HOMECLOUD_RECOVERY_PROJECT="foreign",
        )

    def test_duplicate_runtime_key_refused(self):
        raw = (
            self.runtime.read_bytes()
            + b"UPDATE_CHANNEL=release"
            + bytes((10,))
        )

        self.runtime.write_bytes(raw)

        self.env[
            "HOMECLOUD_RECOVERY_RUNTIME_SHA256"
        ] = hashlib.sha256(raw).hexdigest()

        self.refuse("Invalid user recovery runtime entry")

    def test_missing_runtime_key_refused(self):
        del self.values["JWT_SECRET"]
        self.write_runtime()

        self.refuse("Incomplete user recovery runtime")

    def test_changed_manifest_refused(self):
        self.lock["commit"] = "a" * 40
        self.write_manifest(update_hash=False)

        self.refuse("manifest fingerprint mismatch")

    def test_forged_manifest_hash_refused(self):
        self.lock["commit"] = "a" * 40

        # Preserve the old embedded digest.
        self.installed.write_text(json.dumps(self.lock))

        self.refuse("manifest fingerprint mismatch")

    def test_runtime_image_mismatch_refused(self):
        self.values["RELEASE_BACKEND_IMAGE"] = (
            "ghcr.io/acme/homecloud/backend@sha256:"
            + "f" * 64
        )

        self.write_runtime()

        self.refuse("installed image mismatch")

    def test_unsafe_file_modes_and_links_refused(self):
        for path, original_mode in (
            (self.runtime, 0o600),
            (self.installed, 0o640),
        ):
            with self.subTest(path=path):
                path.chmod(0o666)

                try:
                    self.refuse("Unsafe user recovery identity file")
                finally:
                    path.chmod(original_mode)

                alias = path.with_suffix(".alias")
                os.link(path, alias)

                try:
                    self.refuse("Unsafe user recovery identity file")
                finally:
                    alias.unlink()

    def test_fifo_and_symlink_refused(self):
        for path in (self.runtime, self.installed):
            original = path.with_suffix(".original")
            path.rename(original)

            try:
                os.mkfifo(path, 0o600)

                try:
                    self.refuse(
                        "Unsafe user recovery identity file"
                    )
                finally:
                    path.unlink()

                path.symlink_to(original)

                try:
                    with self.assertRaises(OSError):
                        self.verify()
                finally:
                    path.unlink()
            finally:
                original.rename(path)

        self.fixture.assert_both_held()

    def test_invalid_lock_refused_before_reading_secrets(self):
        with patch.object(
            storage, "read_user_recovery_file"
        ) as reader:
            self.refuse(
                "Invalid user recovery descriptor",
                HOMECLOUD_RECOVERY_OPERATION_FD="0",
            )

            reader.assert_not_called()



    def test_backup_borrows_verified_operation_lock(self):
        with patch.object(
            storage, "acquire_release_operation_lock"
        ) as acquire:
            with storage.release_backup_operation_lock(
                self.env
            ) as fd:
                self.assertEqual(
                    fd, self.fixture.descriptors[0]
                )

                self.fixture.assert_both_held()

            acquire.assert_not_called()

        self.fixture.assert_both_held()

        for fd in self.fixture.descriptors:
            os.fstat(fd)

    def test_backup_borrowed_lock_survives_body_failure(self):
        with self.assertRaisesRegex(
            RuntimeError, "synthetic backup failure"
        ):
            with storage.release_backup_operation_lock(
                self.env
            ):
                raise RuntimeError(
                    "synthetic backup failure"
                )

        self.fixture.assert_both_held()

        for fd in self.fixture.descriptors:
            os.fstat(fd)

    def test_backup_refuses_unqualified_handoff(self):
        environment = dict(self.env)

        environment["HOMECLOUD_RECOVERY_RUNTIME_SHA256"] = (
            "0" * 64
        )

        with patch.object(
            storage, "acquire_release_operation_lock"
        ) as acquire:
            with self.assertRaisesRegex(
                storage.StorageError,
                "runtime fingerprint mismatch",
            ):
                with storage.release_backup_operation_lock(
                    environment
                ):
                    self.fail("Unqualified backup entered")

            acquire.assert_not_called()

        self.fixture.assert_both_held()



    def prepare_backup_policy(self):
        from recovery_config import USER_COMPOSE_FILES

        for name in USER_COMPOSE_FILES:
            (self.root / name).write_text('services: {}')

        parent = self.fixture.parent

        # The receiver fixture parent represents /etc/homecloud.
        # Backup destinations must be outside that protected tree.
        import tempfile

        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)

        backup_root = Path(scratch.name).resolve()

        self.assertNotEqual(backup_root, parent)
        self.assertFalse(backup_root.is_relative_to(parent))
        self.assertFalse(parent.is_relative_to(backup_root))

        self.values['SSD_DB_DIR'] = str(
            parent / 'postgres-data'
        )

        self.values['HDD_STORAGE_DIR'] = str(
            parent / 'application-storage'
        )

        self.write_runtime()

        self.policy_path = (
            self.fixture.state.parent
            / 'recovery-policy.env'
        )

        self.policy = {
            'BACKUP_PRODUCTION_DIR':
                str(backup_root / 'local-backup'),
            'BACKUP_OFFSITE_DIR':
                str(backup_root / 'remote-backup'),
            'BACKUP_OFFSITE_CONFIRMED': '1',
            'BACKUP_WRITE_BARRIER_CONFIRMED': '1',
            'BACKUP_AGE_RECIPIENTS_FILE':
                str(backup_root / 'keys' / 'recipients'),
        }

        self.write_backup_policy()

    def write_backup_policy(self):
        self.policy_path.write_text(
            ''.join(
                key + '=' + value + chr(10)
                for key, value in self.policy.items()
            )
        )

        self.policy_path.chmod(0o600)

    def backup_config(self, **updates):
        from recovery_config import load_user_backup_config

        return load_user_backup_config(
            dict(self.env, **updates)
        )

    def refuse_backup_config(self, reason, **updates):
        from recovery_config import ConfigError

        with self.assertRaisesRegex(
            ConfigError, reason
        ) as caught:
            self.backup_config(**updates)

        self.assertNotIn(
            'synthetic-db-secret',
            str(caught.exception),
        )

        self.fixture.assert_both_held()

    def test_backup_policy_valid_configuration(self):
        self.prepare_backup_policy()

        config = self.backup_config()

        self.assertEqual(config['DB_NAME'], 'homecloud')
        self.assertEqual(config['DB_USER'], 'homecloud')

        self.assertEqual(
            config['DB_PASSWORD'],
            self.values['DB_PASSWORD'],
        )

        self.assertEqual(
            config['BACKEND_IMAGE'],
            self.values['RELEASE_BACKEND_IMAGE'],
        )

        self.assertEqual(
            config['COMPOSE_PROJECT_NAME'],
            self.values['COMPOSE_PROJECT_NAME'],
        )

        self.assertEqual(
            config['BACKUP_RETAIN_COUNT'], '7'
        )

        self.assertEqual(
            config['BACKUP_RETENTION_DAYS'], '30'
        )

        for key in (
            'JWT_SECRET',
            'JWT_REFRESH_SECRET',
            'UPDATE_RELEASE_PUBLIC_KEY',
            'REDIS_PASSWORD',
        ):
            self.assertNotIn(key, config)

        self.fixture.assert_both_held()

    def test_backup_policy_ignores_ambient_overrides(self):
        self.prepare_backup_policy()

        pollution = {
            'DB_USER': 'foreign',
            'DB_PASSWORD': 'foreign-secret',
            'BACKEND_IMAGE': 'foreign:latest',
            'COMPOSE_PROJECT_NAME': 'foreign',
            'COMPOSE_FILE': '/foreign.yml',
            'DOCKER_HOST': 'ssh://foreign',
            'DOCKER_CONFIG': '/foreign',
            'BACKUP_PRODUCTION_DIR': '/foreign',
            'PYTHONPATH': '/foreign',
        }

        with patch.dict(os.environ, pollution):
            baseline = self.backup_config()
            actual = self.backup_config(**pollution)

        self.assertEqual(actual, baseline)

        self.assertNotIn(
            'foreign-secret', repr(actual)
        )

        self.assertNotIn('DOCKER_HOST', actual)
        self.assertNotIn('DOCKER_CONFIG', actual)

    def test_backup_policy_cannot_override_runtime(self):
        self.prepare_backup_policy()

        for key in (
            'DB_NAME',
            'DB_USER',
            'DB_PASSWORD',
            'COMPOSE_FILE',
            'COMPOSE_PROJECT_NAME',
            'DOCKER_HOST',
            'RELEASE_BACKEND_IMAGE',
            'BACKUP_DIR',
            'HOMECLOUD_CONFIG_MODE',
        ):
            with self.subTest(key=key):
                self.policy[key] = 'foreign'
                self.write_backup_policy()

                self.refuse_backup_config(
                    'invalid or duplicate backup policy key'
                )

                del self.policy[key]

    def test_backup_policy_requires_confirmations(self):
        self.prepare_backup_policy()

        for key in (
            'BACKUP_OFFSITE_CONFIRMED',
            'BACKUP_WRITE_BARRIER_CONFIRMED',
        ):
            with self.subTest(key=key):
                self.policy[key] = '0'
                self.write_backup_policy()

                self.refuse_backup_config(
                    'backup policy confirmation required'
                )

                self.policy[key] = '1'

    def test_backup_policy_duplicate_and_missing_keys(self):
        self.prepare_backup_policy()

        with self.policy_path.open('a') as stream:
            stream.write('BACKUP_OFFSITE_CONFIRMED=1\n')

        self.refuse_backup_config(
            'invalid or duplicate backup policy key'
        )

        del self.policy['BACKUP_OFFSITE_CONFIRMED']

        self.write_backup_policy()

        self.refuse_backup_config(
            'incomplete backup policy'
        )

    def test_backup_policy_invalid_retention_refused(self):
        self.prepare_backup_policy()

        for value in ('1', '-1', 'bad', '0'):
            with self.subTest(value=value):
                self.policy['BACKUP_RETAIN_COUNT'] = value
                self.write_backup_policy()

                self.refuse_backup_config(
                    'invalid backup retention'
                )

    def test_backup_policy_overlapping_destinations(self):
        self.prepare_backup_policy()

        self.policy['BACKUP_OFFSITE_DIR'] = (
            self.policy['BACKUP_PRODUCTION_DIR'] + '/nested'
        )

        self.write_backup_policy()

        self.refuse_backup_config(
            'overlapping backup roots'
        )

    def test_backup_policy_protected_roots_refused(self):
        self.prepare_backup_policy()

        for path in (
            str(self.root),
            self.values['SSD_DB_DIR'],
            self.values['HDD_STORAGE_DIR'],
            str(self.fixture.state.parent),
            str(self.fixture.updater),
        ):
            with self.subTest(path=path):
                self.policy['BACKUP_PRODUCTION_DIR'] = path

                self.write_backup_policy()

                self.refuse_backup_config(
                    'backup root overlaps protected deployment data'
                )

    def test_backup_policy_key_in_backup_root_refused(self):
        self.prepare_backup_policy()

        self.policy['BACKUP_AGE_RECIPIENTS_FILE'] = (
            self.policy['BACKUP_PRODUCTION_DIR']
            + '/recipients'
        )

        self.write_backup_policy()

        self.refuse_backup_config(
            'backup key overlaps protected data'
        )

    def test_backup_policy_shell_expressions_refused(self):
        self.prepare_backup_policy()

        for value in (
            '/tmp/$(touch-injected)',
            '/tmp/../foreign',
            'relative/path',
            '/tmp//foreign',
        ):
            with self.subTest(value=value):
                self.policy['BACKUP_OFFSITE_DIR'] = value

                self.write_backup_policy()

                self.refuse_backup_config(
                    'invalid backup policy path'
                )

    def test_backup_policy_unsafe_file_refused(self):
        self.prepare_backup_policy()

        self.policy_path.chmod(0o644)

        self.refuse_backup_config(
            'unsafe or unavailable backup policy'
        )

        self.policy_path.chmod(0o600)

        alias = self.policy_path.with_suffix('.alias')

        os.link(self.policy_path, alias)

        try:
            self.refuse_backup_config(
                'unsafe or unavailable backup policy'
            )
        finally:
            alias.unlink()

    def test_backup_policy_invalid_handoff_refused_first(self):
        self.prepare_backup_policy()

        with patch.object(
            storage, 'read_user_recovery_file'
        ) as reader:
            with self.assertRaisesRegex(
                storage.StorageError,
                'Invalid user recovery descriptor',
            ):
                self.backup_config(
                    HOMECLOUD_RECOVERY_OPERATION_FD='0'
                )

            reader.assert_not_called()

        self.fixture.assert_both_held()



    def load_backup_coordinator(self):
        spec = importlib.util.spec_from_file_location(
            "user_backup_probe_fixture",
            ROOT / "scripts/backup-production.py",
        )

        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_coordinator_probe_validates_real_handoff(self):
        self.prepare_backup_policy()
        coordinator = self.load_backup_coordinator()

        with patch.object(
            coordinator, "operation"
        ) as operation:
            with patch.object(
                coordinator, "child"
            ) as child:
                response = coordinator.probe_user_backup(
                    self.env
                )

                operation.assert_not_called()
                child.assert_not_called()

        self.assertEqual(response, {
            "format": "homecloud-user-backup-probe-v1",
            "manifest_sha256":
                self.env[
                    "HOMECLOUD_RECOVERY_MANIFEST_SHA256"
                ],
        })

        self.assertNotIn(
            "synthetic-db-secret", repr(response)
        )

        self.assertFalse(
            Path(
                self.policy["BACKUP_PRODUCTION_DIR"]
            ).exists()
        )

        self.fixture.assert_both_held()

    def test_coordinator_probe_refuses_invalid_policy(self):
        from recovery_config import ConfigError

        self.prepare_backup_policy()
        coordinator = self.load_backup_coordinator()

        self.policy["DB_PASSWORD"] = "foreign-secret"
        self.write_backup_policy()

        with patch.object(
            coordinator, "operation"
        ) as operation:
            with self.assertRaisesRegex(
                ConfigError,
                "invalid or duplicate backup policy key",
            ):
                coordinator.probe_user_backup(self.env)

            operation.assert_not_called()

        self.fixture.assert_both_held()

    def test_coordinator_probe_refuses_missing_lock(self):
        self.prepare_backup_policy()
        coordinator = self.load_backup_coordinator()

        environment = dict(self.env)
        del environment["HOMECLOUD_RECOVERY_INSTALL_FD"]

        with patch.object(
            coordinator, "operation"
        ) as operation:
            with self.assertRaisesRegex(
                storage.StorageError,
                "Invalid user recovery descriptor",
            ):
                coordinator.probe_user_backup(environment)

            operation.assert_not_called()

        self.fixture.assert_both_held()



    def test_user_docker_authority_ignores_ambient_context(self):
        import recovery_config as config

        self.prepare_backup_policy()

        pollution = {
            "DOCKER_HOST": "ssh://foreign",
            "DOCKER_CONTEXT": "foreign",
            "DOCKER_CONFIG": "/foreign",
            "DOCKER_TLS_VERIFY": "1",
            "DOCKER_CERT_PATH": "/foreign",
            "HOME": "/foreign",
            "PATH": "/foreign",
        }

        with patch.dict(
            os.environ,
            {**self.env, **pollution},
            clear=True,
        ):
            expected = [
                "/usr/bin/env", "-i",
                "HOME=/root",
                "PATH=/usr/sbin:/usr/bin:/sbin:/bin",
                "docker",
                "--config", "/etc/homecloud/docker",
                "--host", "unix:///var/run/docker.sock",
            ]

            self.assertEqual(
                config.docker_command(),
                expected,
            )

            self.assertEqual(
                config.docker_command("inspect", "container"),
                expected + ["inspect", "container"],
            )

        self.fixture.assert_both_held()

    def test_user_compose_and_shell_share_authority(self):
        import recovery_config as config

        self.prepare_backup_policy()

        expected = [
            "/usr/bin/env", "-i",
            "HOME=/root",
            "PATH=/usr/sbin:/usr/bin:/sbin:/bin",
            "docker",
            "--config", "/etc/homecloud/docker",
            "--host", "unix:///var/run/docker.sock",
            "compose",
            "--project-directory", str(self.root),
            "--env-file", "/etc/homecloud/runtime.env",
        ]

        for name in config.USER_COMPOSE_FILES:
            expected.extend(("-f", str(self.root / name)))

        with patch.dict(
            os.environ,
            {
                **self.env,
                "COMPOSE_FILE": "/foreign.yml",
                "COMPOSE_PROJECT_NAME": "foreign",
                "COMPOSE_ENV_FILES": "/foreign.env",
                "DB_PASSWORD": "foreign-secret",
            },
            clear=True,
        ):
            self.assertEqual(
                config.compose_command(),
                expected,
            )

            self.assertEqual(
                config.shell_docker_command(
                    ["compose", "exec", "-T", "db", "psql"]
                ),
                expected + [
                    "exec", "-T", "db", "psql"
                ],
            )

            self.assertEqual(
                config.shell_docker_command(
                    ["inspect", "container"]
                ),
                config.docker_command(
                    "inspect", "container"
                ),
            )

        self.fixture.assert_both_held()

    def test_user_docker_refuses_invalid_identity(self):
        import recovery_config as config

        self.prepare_backup_policy()

        environment = dict(self.env)
        environment[
            "HOMECLOUD_RECOVERY_RUNTIME_SHA256"
        ] = "0" * 64

        with patch.dict(
            os.environ, environment, clear=True
        ):
            with patch.object(
                config, "user_docker_command"
            ) as command:
                with self.assertRaisesRegex(
                    config.ConfigError,
                    "user recovery Docker authority refused",
                ):
                    config.docker_command("inspect", "db")

                command.assert_not_called()

            with self.assertRaisesRegex(
                config.ConfigError,
                "user recovery Docker authority refused",
            ):
                config.compose_command()

        self.fixture.assert_both_held()

    def test_incomplete_handoff_never_falls_back_to_legacy(self):
        import recovery_config as config

        self.prepare_backup_policy()

        for mode in ("file", "environment", ""):
            with self.subTest(mode=mode):
                environment = dict(self.env)
                environment["HOMECLOUD_CONFIG_MODE"] = mode

                with patch.dict(
                    os.environ, environment, clear=True
                ):
                    with self.assertRaisesRegex(
                        config.ConfigError,
                        "inconsistent user recovery handoff",
                    ):
                        config.docker_command("inspect", "db")

                    with self.assertRaisesRegex(
                        config.ConfigError,
                        "inconsistent user recovery handoff",
                    ):
                        config.compose_command()

        self.fixture.assert_both_held()

    def test_user_shell_refuses_global_option_prefix(self):
        import recovery_config as config

        self.prepare_backup_policy()

        cases = (
            [],
            ["--host", "ssh://foreign", "ps"],
            ["--config", "/foreign", "ps"],
            ["compose"],
            ["compose", "-f", "/foreign.yml", "ps"],
            ["compose", "--env-file", "/foreign", "ps"],
        )

        with patch.dict(
            os.environ, self.env, clear=True
        ):
            for args in cases:
                with self.subTest(args=args):
                    with self.assertRaisesRegex(
                        config.ConfigError,
                        "unsupported user recovery Docker invocation",
                    ):
                        config.shell_docker_command(args)

        self.fixture.assert_both_held()

    def test_user_local_daemon_does_not_use_default_context(self):
        self.prepare_backup_policy()

        with patch.dict(
            os.environ,
            {
                **self.env,
                "DOCKER_HOST": "ssh://foreign",
                "DOCKER_CONTEXT": "foreign",
            },
            clear=True,
        ):
            with patch.object(storage, "query") as query:
                storage.backup_local_daemon()

                query.assert_not_called()

        self.fixture.assert_both_held()

    def test_user_operation_loader_requires_verified_identity(self):
        import recovery_config as config

        self.prepare_backup_policy()

        with patch.dict(os.environ, self.env, clear=True):
            self.assertEqual(
                config.load_config(),
                config.load_user_backup_config(self.env),
            )

        environment = dict(self.env)
        environment["HOMECLOUD_RECOVERY_RUNTIME_SHA256"] = "0" * 64

        with patch.dict(os.environ, environment, clear=True):
            with self.assertRaisesRegex(
                config.ConfigError,
                "user recovery configuration refused",
            ):
                config.load_config()

        self.fixture.assert_both_held()


if __name__ == "__main__":
    unittest.main()
