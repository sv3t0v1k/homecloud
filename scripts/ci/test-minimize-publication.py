#!/usr/bin/env python3

import copy
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "minimize_publication",
    Path(__file__).with_name("minimize-publication.py"),
)

module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.source = "a" * 40

        self.github = {
            "run_id": "123",
            "run_attempt": "1",
            "sha": self.source,
            "job": "images",
            "runner_environment": "github-hosted",
            "runner_os": "Linux",
            "runner_arch": "X64",
            "image_os": "ubuntu24",
            "image_version": "20261122.23.1",
        }

        self.record = {
            "format": module.FORMAT,
            "source_commit": self.source,
            "github": self.github.copy(),
            "status": "REMOVED_BEFORE_WORKLOAD",
            "absent_after": True,
            "rootfs_scope_changed": False,
            "provider_runtime_changed": False,
            "removed_roots": [
                "/usr/local/lib/node_modules",
                "/opt/hostedtoolcache/node/24.22.3/x64/lib/node_modules",
            ],
            "provider_npm_manifests": {
                "/opt/runner-cache/externals/node24/lib/node_modules/npm/package.json":
                    "b" * 64
            },
        }

    def check(self, record):
        module.validate_record(
            record, self.source, self.github
        )

    def test_valid(self):
        self.check(self.record)

    def test_wrong_source(self):
        self.record["source_commit"] = "c" * 40
        with self.assertRaises(ValueError):
            self.check(self.record)

    def test_wrong_attempt(self):
        self.record["github"]["run_attempt"] = "2"
        with self.assertRaises(ValueError):
            self.check(self.record)

    def test_wrong_job(self):
        self.record["github"]["job"] = "other"
        with self.assertRaises(ValueError):
            self.check(self.record)

    def test_wrong_runner(self):
        self.record["github"]["runner_environment"] = "self-hosted"
        with self.assertRaises(ValueError):
            self.check(self.record)

    def test_not_removed(self):
        self.record["absent_after"] = False
        with self.assertRaises(ValueError):
            self.check(self.record)

    def test_scope_change(self):
        self.record["rootfs_scope_changed"] = True
        with self.assertRaises(ValueError):
            self.check(self.record)

    def test_provider_change(self):
        self.record["provider_runtime_changed"] = True
        with self.assertRaises(ValueError):
            self.check(self.record)

    def test_missing_provider(self):
        self.record["provider_npm_manifests"] = {}
        with self.assertRaises(ValueError):
            self.check(self.record)

    def test_forbidden_roots(self):
        for root in (
            "/",
            "/usr",
            "/usr/lib/node_modules",
            "/home/runner",
            "/opt/runner-cache/externals/node24/lib/node_modules",
            "/opt/hostedtoolcache/node/../../lib/node_modules",
        ):
            with self.subTest(root=root):
                record = copy.deepcopy(self.record)
                record["removed_roots"] = [root]

                with self.assertRaises(ValueError):
                    self.check(record)

    def test_empty_roots(self):
        self.record["removed_roots"] = []
        with self.assertRaises(ValueError):
            self.check(self.record)

    def test_duplicate_roots(self):
        self.record["removed_roots"] *= 2
        with self.assertRaises(ValueError):
            self.check(self.record)

    def test_invalid_provider_hash(self):
        for path in self.record["provider_npm_manifests"]:
            self.record["provider_npm_manifests"][path] = "invalid"

        with self.assertRaises(ValueError):
            self.check(self.record)


if __name__ == "__main__":
    unittest.main()
