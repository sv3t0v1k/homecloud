#!/usr/bin/env python3
"""Persistent local profile for the native update queue observer."""

import contextlib
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

path = Path(__file__).with_name(
    "update-queue-runtime.py"
)

spec = importlib.util.spec_from_file_location(
    "update_queue_runtime", path
)

q = importlib.util.module_from_spec(spec)
spec.loader.exec_module(q)


class SecurityTests(unittest.TestCase):

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(
            dir=os.environ["HOMECLOUD_PROFILE_FIXTURES"]
        )

        self.addCleanup(self.temp.cleanup)

        self.root = Path(self.temp.name)

        self.fd = os.open(
            self.root, os.O_RDONLY | os.O_DIRECTORY
        )

        self.addCleanup(os.close, self.fd)

        patch = mock.patch.object(
            q, "require_no_acl"
        )

        patch.start()
        self.addCleanup(patch.stop)

        self.target = "a" * 64

    def create(self, data=b"verified", mode=0o600):
        path = self.root / "file"
        path.write_bytes(data)
        path.chmod(mode)
        return path

    def read(self, **kwargs):
        options = {
            "uid": os.getuid(),
            "gid": os.getgid(),
            "mode": 0o600,
            "limit": 512,
        }

        options.update(kwargs)

        return q.read_regular_at(
            self.fd, "file", **options
        )

    def request(self, **kwargs):
        value = {
            "format": "homecloud-update-request-v1",
            "channel": "test",
            "manifestSha256": self.target,
        }

        value.update(kwargs)

        return json.dumps(value).encode()

    def anchor_reader(self, launcher, worker):
        config = {
            "channel": "test",
            "compose_project_dir": "/opt/homecloud/repo",
            "runtime_env": "/etc/homecloud/runtime.env",
        }

        files = {
            "launcher": launcher,
            "worker": worker,
            "update-worker.json": json.dumps(
                config
            ).encode(),
            "test-public.b64": (
                q.TRUSTED_TEST_KEY.encode()
            ),
            "release-public.b64": (
                q.TRUSTED_RELEASE_KEY.encode()
            ),
        }

        def read(path, **kwargs):
            return files[Path(path).name], ()

        return read

    def test_01_regular_read(self):
        self.create()
        raw, stamp = self.read()

        self.assertEqual(raw, b"verified")
        self.assertEqual(stamp[6], 8)

    def test_02_symlink_rejected(self):
        target = self.root / "target"
        target.write_bytes(b"target")

        (self.root / "file").symlink_to(target)

        with self.assertRaises(OSError):
            self.read()

    def test_03_fifo_rejected(self):
        os.mkfifo(self.root / "file", 0o600)

        with self.assertRaises(RuntimeError):
            self.read()

    def test_04_wrong_mode(self):
        self.create(mode=0o644)

        with self.assertRaises(RuntimeError):
            self.read()

    def test_05_wrong_owner(self):
        self.create()

        with self.assertRaises(RuntimeError):
            self.read(uid=os.getuid() + 1)

    def test_06_oversized(self):
        self.create(b"a" * 513)

        with self.assertRaises(RuntimeError):
            self.read()

    def test_07_unexpected_hardlink(self):
        path = self.create()

        os.link(path, self.root / "second")

        with self.assertRaises(RuntimeError):
            self.read()

    def test_08_directory_escape(self):
        with self.assertRaises(RuntimeError):
            q.open_trusted_directory(
                Path("/trusted/../outside")
            )

    def test_09_path_replacement(self):
        path = self.create()

        replacement = self.root / "replacement"
        replacement.write_bytes(b"replaced")
        replacement.chmod(0o600)

        original_stat = os.stat

        def changed(name, *args, **kwargs):
            if name == "file":
                os.replace(replacement, path)

            return original_stat(
                name, *args, **kwargs
            )

        with mock.patch.object(
            q.os, "stat", side_effect=changed
        ):
            with self.assertRaises(RuntimeError):
                self.read()

    def test_10_exact_request(self):
        raw = self.request()

        self.assertEqual(
            q.validate_request(raw, self.target),
            hashlib.sha256(raw).hexdigest(),
        )

    def test_11_foreign_request(self):
        with self.assertRaises(RuntimeError):
            q.validate_request(
                self.request(),
                "b" * 64,
            )

    def test_12_duplicate_json_keys(self):
        raw = self.request().replace(
            b'"channel": "test"',
            b'"channel": "test", "channel": "test"',
        )

        with self.assertRaises(RuntimeError):
            q.validate_request(raw, self.target)

    def test_13_wrong_channel(self):
        with self.assertRaises(RuntimeError):
            q.validate_request(
                self.request(channel="release"),
                self.target,
            )

    def test_14_extra_request_fields(self):
        with self.assertRaises(RuntimeError):
            q.validate_request(
                self.request(extra=True),
                self.target,
            )

    def test_15_verified_anchor_bytes(self):
        raw = b"VERIFIED_MARKER = 123\n"

        with mock.patch.object(
            q,
            "trusted_read",
            side_effect=self.anchor_reader(raw, raw),
        ):
            result = q.load_trusted_launcher(
                Path("/launcher"),
                Path("/worker"),
                hashlib.sha256(raw).hexdigest(),
            )

        self.assertEqual(
            result["VERIFIED_MARKER"], 123
        )

    def test_16_changed_worker_refused(self):
        raw = b"VERIFIED_MARKER = 123\n"
        changed = b"raise AssertionError('executed')\n"

        with mock.patch.object(
            q,
            "trusted_read",
            side_effect=self.anchor_reader(
                raw, changed,
            ),
        ):
            with self.assertRaises(RuntimeError):
                q.load_trusted_launcher(
                    Path("/launcher"),
                    Path("/worker"),
                    hashlib.sha256(raw).hexdigest(),
                )


class JournalTests(unittest.TestCase):

    boot = "a" * 32
    start = 1_000_000

    def event(self, invocation, timestamp, message):
        return {
            "_BOOT_ID": self.boot,
            "_SYSTEMD_UNIT": q.SERVICE,
            "_SYSTEMD_INVOCATION_ID": (
                format(invocation, "032x")
            ),
            "__MONOTONIC_TIMESTAMP": str(timestamp),
            "MESSAGE": message,
        }

    def valid(self):
        events = []

        for number in range(1, 4):
            start = (
                self.start
                + (number - 1) * 66_000_000
            )

            events.extend([
                self.event(number, start, q.BUSY),
                self.event(
                    number,
                    start + 65_000_000,
                    q.EXPIRED,
                ),
            ])

        events.append(
            self.event(
                4,
                self.start + 198_000_000,
                q.BUSY,
            )
        )

        return events

    def parse(self, events, expirations=3):
        return q.parse_wait_cycles(
            events,
            self.boot,
            self.start,
            expirations,
        )

    def test_three_expirations_fourth_invocation(self):
        result = self.parse(self.valid())

        self.assertTrue(
            q.cycles_ready(result, 3)
        )

    def test_incomplete_prefix_not_ready(self):
        result = self.parse(self.valid()[:-1])

        self.assertFalse(
            q.cycles_ready(result, 3)
        )

    def test_input_order_normalized(self):
        self.assertTrue(
            q.cycles_ready(
                self.parse(
                    list(reversed(self.valid()))
                ),
                3,
            )
        )

    def test_old_boot_and_old_events_ignored(self):
        old = self.event(
            9, self.start - 1, q.BUSY
        )

        foreign = self.event(
            8, self.start + 2, q.EXPIRED
        )

        foreign["_BOOT_ID"] = "b" * 32

        self.assertTrue(
            q.cycles_ready(
                self.parse(
                    [old, foreign] + self.valid()
                ),
                3,
            )
        )

    def test_foreign_unit_ignored(self):
        foreign = self.event(
            9, self.start + 2, q.EXPIRED
        )

        foreign["_SYSTEMD_UNIT"] = q.ARCHIVER

        self.assertTrue(
            q.cycles_ready(
                self.parse(
                    self.valid() + [foreign]
                ),
                3,
            )
        )

    def test_missing_invocation_refused(self):
        events = self.valid()
        del events[0]["_SYSTEMD_INVOCATION_ID"]

        with self.assertRaises(RuntimeError):
            self.parse(events)

    def test_duplicate_busy_refused(self):
        events = self.valid()

        events.append(
            self.event(
                1, self.start + 1, q.BUSY
            )
        )

        with self.assertRaises(RuntimeError):
            self.parse(events)

    def test_duplicate_expired_refused(self):
        events = self.valid()

        events.append(
            self.event(
                1,
                self.start + 65_000_001,
                q.EXPIRED,
            )
        )

        with self.assertRaises(RuntimeError):
            self.parse(events)

    def test_early_expiration_refused(self):
        events = self.valid()

        events[1]["__MONOTONIC_TIMESTAMP"] = str(
            self.start + 50_000_000
        )

        with self.assertRaises(RuntimeError):
            self.parse(events)

    def test_overlapping_invocations_refused(self):
        events = self.valid()

        events[2]["__MONOTONIC_TIMESTAMP"] = str(
            self.start + 60_000_000
        )

        with self.assertRaises(RuntimeError):
            self.parse(events)

    def test_fourth_before_third_expiration_refused(self):
        events = self.valid()

        events[-1]["__MONOTONIC_TIMESTAMP"] = str(
            int(
                events[-2]["__MONOTONIC_TIMESTAMP"]
            ) - 1
        )

        with self.assertRaises(RuntimeError):
            self.parse(events)

    def test_expired_without_busy_refused(self):
        with self.assertRaises(RuntimeError):
            self.parse(self.valid()[1:])

    def test_idle_wait(self):
        events = self.valid()[:1]

        self.assertTrue(
            q.cycles_ready(
                self.parse(events, 0), 0
            )
        )

    def test_idle_expiration_refused(self):
        with self.assertRaises(RuntimeError):
            self.parse(self.valid()[:2], 0)


class BaselineTests(unittest.TestCase):

    def test_equal_baseline(self):
        q.compare_baselines(
            {"runtime": "a", "containers": {}},
            {"runtime": "a", "containers": {}},
        )

    def test_each_stable_invariant_compared(self):
        keys = (
            "commit",
            "manifest",
            "installedPayload",
            "signedPayload",
            "configuration",
            "workerAndLauncher",
            "runtime",
            "migrationHistory",
            "retentionRegistry",
            "failedRetentionRegistry",
            "checkpointProof",
            "containers",
        )

        before = dict.fromkeys(keys, "original")

        for key in keys:
            with self.subTest(key=key):
                after = dict(before)
                after[key] = "changed"

                with self.assertRaises(RuntimeError):
                    q.compare_baselines(
                        before, after
                    )

    def test_missing_baseline_field_refused(self):
        with self.assertRaises(RuntimeError):
            q.compare_baselines(
                {"runtime": "a", "registry": None},
                {"runtime": "a"},
            )

    def test_baseline_requires_signed_payload(self):
        args = SimpleNamespace(
            worker_sha="c" * 64,
        )

        runtime = q.Qualification(args)

        runtime.idle = mock.Mock()
        runtime.systemd_ready = mock.Mock()

        config = {"channel": "test"}

        runtime.trusted_identity = mock.Mock(
            return_value=(
                {},
                json.dumps(config).encode(),
            )
        )

        runtime.m = {
            "assert_no_foreign_operation": mock.Mock(),
            "load_config": mock.Mock(
                return_value=config
            ),
            "active_channel": mock.Mock(
                return_value="test"
            ),
            "read_installed_lock": mock.Mock(
                return_value=(
                    {
                        "commit": "a" * 40,
                        "manifest_sha256": "b" * 64,
                    },
                    b"installed",
                )
            ),
            "load_public_key": mock.Mock(
                return_value=q.base64.b64decode(
                    q.TRUSTED_TEST_KEY
                )
            ),
            "verify_local_deployment": mock.Mock(
                return_value=({}, b"different")
            ),
        }

        with q.budget(10):
            with self.assertRaises(RuntimeError):
                runtime.baseline(
                    "a" * 40, "b" * 64,
                )

        runtime.m[
            "verify_local_deployment"
        ].assert_called_once()


class LifecycleTests(unittest.TestCase):

    def runtime(self, mode="idle"):
        args = SimpleNamespace(
            mode=mode,
            lock="global",
            expirations=0,
            target="b" * 64 if mode == "ui" else None,
        )

        return q.Qualification(args)

    def test_final_guard_precedes_pass(self):
        runtime = mock.Mock()

        runtime.args = SimpleNamespace(
            mode="idle", lock="global",
        )

        runtime.locked.return_value = (
            contextlib.nullcontext([10, 11])
        )

        runtime.final_guard.side_effect = (
            RuntimeError("final guard failed")
        )

        with mock.patch.object(q, "emit") as output:
            with self.assertRaises(RuntimeError):
                q.qualify(runtime)

        self.assertFalse(
            any(
                "_PASS" in call.args[0]
                for call in output.call_args_list
            )
        )

    def test_scenario_specific_pass(self):
        runtime = mock.Mock()

        runtime.args = SimpleNamespace(
            mode="idle", lock="local",
        )

        runtime.locked.return_value = (
            contextlib.nullcontext([10, 11])
        )

        with mock.patch.object(q, "emit") as output:
            q.qualify(runtime)

        output.assert_called_with(
            "HOMECLOUD_QUEUE_NATIVE_IDLE_LOCAL_PASS"
        )

    def test_release_both_on_exception(self):
        runtime = self.runtime()

        runtime.m = {
            "acquire_operation_locks":
                mock.Mock(return_value=(10, 11)),
        }

        with mock.patch.object(q.os, "close") as close:
            with self.assertRaises(ValueError):
                with runtime.locked():
                    raise ValueError("injected")

        self.assertEqual(
            close.call_args_list,
            [mock.call(11), mock.call(10)],
        )

    def test_partial_release_not_repeated(self):
        runtime = self.runtime()

        runtime.m = {
            "acquire_operation_locks":
                mock.Mock(return_value=(10, 11)),
        }

        with mock.patch.object(q.os, "close") as close:
            with self.assertRaises(ValueError):
                with runtime.locked() as owned:
                    runtime.retain_test_lock(owned)
                    raise ValueError("injected")

        self.assertEqual(
            close.call_args_list,
            [mock.call(11), mock.call(10)],
        )

    def test_other_lock_error_not_retried(self):
        runtime = self.runtime()

        acquire = mock.Mock(
            side_effect=BlockingIOError(
                errno.EINTR, "unexpected"
            )
        )

        runtime.m = {
            "acquire_operation_locks": acquire,
        }

        with self.assertRaises(BlockingIOError):
            with runtime.locked():
                self.fail("unexpected admission")

        acquire.assert_called_once()

    def test_failure_requires_reconciliation_no_retry(self):
        runtime = self.runtime("ui")

        with mock.patch.object(
            q, "qualify",
            side_effect=RuntimeError("injected"),
        ) as qualify, mock.patch.object(
            q, "reconciliation",
        ) as reconcile, mock.patch.object(
            q, "emit",
        ) as output:

            self.assertEqual(
                q.run_scenario(runtime), 1
            )

        qualify.assert_called_once_with(runtime)

        reconcile.assert_called_once_with(
            runtime.args.target
        )

        self.assertTrue(
            any(
                "RECONCILIATION_REQUIRED" in call.args[0]
                for call in output.call_args_list
            )
        )

    def test_reconciliation_failure_remains_failure(self):
        runtime = self.runtime("ui")

        with mock.patch.object(
            q, "qualify", side_effect=ValueError,
        ), mock.patch.object(
            q, "reconciliation", side_effect=OSError,
        ), mock.patch.object(q, "emit"):

            self.assertEqual(
                q.run_scenario(runtime), 1
            )

    def test_reconciliation_redacts_unknown_fields(self):
        secret = "PRIVATE-SECRET-NOT-FOR-OUTPUT"

        with mock.patch.object(
            q,
            "safe_json_file",
            return_value=(
                {
                    "status": "RUNNING",
                    "manifestSha256": "a" * 64,
                    "password": secret,
                    "unknown": secret,
                },
                "b" * 64,
                (1, 2, 0, 0, 0, 1, 200, 0, 0),
            ),
        ):
            result = q.observe_file(
                Path("/unused")
            )

        self.assertNotIn(
            secret, json.dumps(result)
        )

        self.assertEqual(
            result["status"], "RUNNING"
        )


class DeadlineTests(unittest.TestCase):

    def test_nested_budget_cannot_extend_parent(self):
        with mock.patch.object(
            q.time, "monotonic",
            return_value=100,
        ):
            with q.budget(5):
                with q.budget(50):
                    self.assertEqual(
                        q.remaining(120), 5
                    )

    def test_command_timeout_uses_remaining_budget(self):
        with mock.patch.object(
            q.time, "monotonic",
            return_value=100,
        ), mock.patch.object(
            q.subprocess,
            "check_output",
            return_value="ok",
        ) as execute:
            with q.budget(3):
                self.assertEqual(
                    q.command("example"), "ok"
                )

        self.assertEqual(
            execute.call_args.kwargs["timeout"], 3
        )

    def test_worker_deps_uses_remaining_budget(self):
        class Base:
            def run(self, args, **kwargs):
                return kwargs["timeout"]

        deps = q.bounded_deps(Base)

        with mock.patch.object(
            q.time, "monotonic",
            return_value=100,
        ):
            with q.budget(4):
                self.assertEqual(
                    deps.run(["example"], timeout=90),
                    4,
                )

    def test_predicate_success_after_deadline_refused(self):
        with mock.patch.object(
            q.time, "monotonic",
            return_value=100,
        ) as clock:

            def late():
                clock.return_value = 110
                return True

            with self.assertRaises(q.BudgetExpired):
                q.wait_until(
                    late, 5, "late success",
                )

    def test_sleep_bounded(self):
        with mock.patch.object(
            q.time, "monotonic",
            return_value=100,
        ), mock.patch.object(
            q.time, "sleep",
        ) as sleep:
            with q.budget(2):
                q.bounded_sleep(10)

        sleep.assert_called_once_with(2)

    def test_no_subprocess_without_deadline(self):
        with self.assertRaises(RuntimeError):
            q.command("must-not-execute")

    def test_unexpected_network_paths_refused(self):
        deps = q.bounded_deps(object)

        with self.assertRaises(RuntimeError):
            deps.http_get("unused")

        with self.assertRaises(RuntimeError):
            deps.smoke_get("unused", "unused")


class StructureTests(unittest.TestCase):

    def test_import_did_not_execute_main(self):
        self.assertIsNone(q._deadline)

    def test_acl_refusal_algorithm(self):
        with mock.patch.object(
            q.os,
            "listxattr",
            return_value=[
                "system.posix_acl_access",
            ],
            create=True,
        ):
            with self.assertRaises(RuntimeError):
                q.require_no_acl(10)


if __name__ == "__main__":
    unittest.main(verbosity=2)
