#!/usr/bin/env python3
"""Qualification tests use digest-verified OCI fixtures, never a live host."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import runpy

ROOT = Path(__file__).resolve().parents[2]
QUALIFY = runpy.run_path(str(Path(__file__).with_name("qualify-channel-payload.py")))
BOOTSTRAP = runpy.run_path(str(ROOT / "deploy/user/bootstrap.py"))
REPO = "sv3t0v1k/homecloud"
MANIFEST = "application/vnd.oci.image.manifest.v1+json"
INDEX = "application/vnd.oci.image.index.v1+json"
CONFIG = "application/vnd.oci.image.config.v1+json"
LAYER = "application/vnd.oci.image.layer.v1.tar+gzip"


class RegistryFixture:
    def __init__(self):
        self.blobs = {}

    def add(self, value):
        raw = json.dumps(value, sort_keys=True).encode()
        digest = "sha256:" + hashlib.sha256(raw).hexdigest()
        self.blobs[digest] = raw
        return {"digest": digest, "size": len(raw), "mediaType": value.get("mediaType", CONFIG)}

    def index(self, digest):
        return json.loads(self.blobs[digest])

    def get(self, descriptor, manifest=False):
        raw = self.blobs[descriptor["digest"]]
        if (len(raw) != descriptor["size"]
                or "sha256:" + hashlib.sha256(raw).hexdigest() != descriptor["digest"]):
            raise ValueError("fixture OCI content mismatch")
        return json.loads(raw)


class QualificationTests(unittest.TestCase):
    def setUp(self):
        self.registry = RegistryFixture()
        self.test = self.lock("a", "test-" + "a" * 40, "test")
        self.release = self.lock("b", "v1.0.7", "release")

    def lock(self, seed, tag, channel):
        sources = {
            path: "8" * 64
            for path in BOOTSTRAP["USER_DEPLOYMENT_PATHS"] + BOOTSTRAP["UPGRADE_PATHS"]
        }
        sources["backend/src/migrations/1746825000000-InitialSchema.ts"] = "9" * 64
        lock = {
            "repository": REPO, "tag": tag, "commit": seed * 40,
            "manifest_sha256": seed * 64, "images": {}, "source_files": sources,
            "schema_migrations": ["InitialSchema1746825000000"],
        }
        runtime = {
            "postgres": {"platform_digest": "sha256:" + "1" * 64, "config_digest": "sha256:" + "2" * 64},
            "ingress": {"platform_digest": "sha256:" + "3" * 64, "config_digest": "sha256:" + "4" * 64},
        }
        if channel == "test":
            lock["channel"] = "test"
            lock["runtime"] = runtime
        else:
            lock["production_qualification"] = {"runtime": runtime}

        for role in ("frontend", "backend"):
            self.image(lock, role, created=seed, channel=channel)
        return lock

    def image(self, lock, role, *, channel, env="A=1", layer="5", created="1",
              alter=None, compressed_layer="c"):
        config = {
            "os": "linux", "architecture": "amd64", "created": created,
            "history": [{"created": created}],
            "rootfs": {"type": "layers", "diff_ids": ["sha256:" + layer * 64]},
            "config": {"Env": [env], "Entrypoint": ["/app/start"], "Labels": {
                "org.opencontainers.image.source": "https://github.com/" + REPO,
                "org.opencontainers.image.version": lock["tag"],
                "org.opencontainers.image.revision": lock["commit"],
                "io.homecloud.pair": lock["commit"], "io.homecloud.role": role,
            }},
        }
        if alter:
            alter(config)
        configuration = self.registry.add(config)
        platform = self.registry.add({
            "schemaVersion": 2, "mediaType": MANIFEST, "config": configuration,
            "layers": [{"digest": "sha256:" + compressed_layer * 64, "size": 1, "mediaType": LAYER}],
        })
        platform["platform"] = {"os": "linux", "architecture": "amd64"}
        image = self.registry.add({
            "schemaVersion": 2, "mediaType": INDEX, "manifests": [platform],
        })
        runtime = {
            "platform_digest": platform["digest"],
            "config_digest": configuration["digest"],
        }
        repository = "ghcr.io/" + REPO + "/" + role
        entry = {"repository": repository, "digest": image["digest"]}
        if channel == "test":
            entry["platform_digest"] = platform["digest"]
            runtime["reference"] = repository + "@" + image["digest"]
            lock["runtime"][role] = runtime
        else:
            entry["provenance_verification"] = {"platform_digest": platform["digest"]}
            lock["production_qualification"]["runtime"][role] = runtime
        lock["images"][role] = entry

    def compare(self):
        return QUALIFY["compare_payload"](
            self.test, self.release, registry=lambda _: self.registry,
        )

    def test_delivery_metadata_only_can_differ(self):
        # A merge may change commit labels, without changing deployed bytes.
        self.test["source_files"][".github/workflows/ci-v2-fast.yml"] = "6" * 64
        self.release["source_files"][".github/workflows/ci.yml"] = "7" * 64
        build_manifest = "scripts/ci/production-images.lock.json"
        # This evidence file may differ on the BuildKit entry alone.
        # The signed support artifacts and their actual Compose refs remain pinned.
        self.test["source_files"][build_manifest] = "1" * 64
        self.release["source_files"][build_manifest] = "2" * 64
        self.assertNotEqual(self.test["images"]["frontend"]["digest"],
                            self.release["images"]["frontend"]["digest"])
        self.assertEqual(self.compare()["scope"], "SIGNED_RUNTIME_PAYLOAD_ONLY")

    def test_worker_change_rejects_even_when_images_match(self):
        self.test["source_files"]["deploy/user/update-worker.py"] = "4" * 64
        with self.assertRaisesRegex(ValueError, "deploy/user/update-worker.py"):
            self.compare()

    def test_missing_required_signed_host_file_rejects(self):
        path = "deploy/linux/preflight.py"
        self.test["source_files"].pop(path)
        self.release["source_files"].pop(path)
        with self.assertRaisesRegex(ValueError, path):
            self.compare()

    def test_migration_bytes_not_just_name_are_compared(self):
        self.release["source_files"]["backend/src/migrations/1746825000000-InitialSchema.ts"] = "4" * 64
        with self.assertRaisesRegex(ValueError, "migration"):
            self.compare()

    def test_reordered_or_missing_migration_rejects(self):
        self.release["schema_migrations"].append("Added1820000000000")
        with self.assertRaisesRegex(ValueError, "migration"):
            self.compare()

    def test_support_image_drift_rejects(self):
        self.release["production_qualification"]["runtime"]["ingress"]["config_digest"] = "sha256:" + "a" * 64
        with self.assertRaisesRegex(ValueError, "ingress"):
            self.compare()

    def test_changed_filesystem_rejects(self):
        self.image(self.release, "frontend", channel="release", layer="6")
        with self.assertRaisesRegex(ValueError, "frontend"):
            self.compare()

    def test_declared_rootfs_alone_does_not_authorize_changed_layer_bytes(self):
        self.image(self.release, "frontend", channel="release", compressed_layer="d")
        with self.assertRaisesRegex(ValueError, "frontend.*layer"):
            self.compare()

    def test_changed_runtime_environment_rejects(self):
        self.image(self.release, "backend", channel="release", env="A=2")
        with self.assertRaisesRegex(ValueError, "backend"):
            self.compare()

    def test_non_distribution_label_cannot_be_ignored(self):
        def alter(config):
            config["config"]["Labels"]["arbitrary.label"] = "changed"
        self.image(self.release, "backend", channel="release", alter=alter)
        with self.assertRaisesRegex(ValueError, "backend"):
            self.compare()

    def test_distribution_label_is_bound_before_normalization(self):
        def alter(config):
            config["config"]["Labels"]["org.opencontainers.image.version"] = "wrong"
        self.image(self.release, "backend", channel="release", alter=alter)
        with self.assertRaisesRegex(ValueError, "label"):
            self.compare()

    def test_wrong_qualified_config_digest_rejects(self):
        self.release["production_qualification"]["runtime"]["backend"]["config_digest"] = "sha256:" + "d" * 64
        with self.assertRaisesRegex(ValueError, "config digest"):
            self.compare()

    def test_command_refuses_unsigned_manifests(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            bundle = directory / "bundle.json"
            bundle.write_text("{}")
            signature = directory / "signature"
            signature.write_text("invalid")
            result = subprocess.run(
                [sys.executable, "-B", str(Path(__file__).with_name("qualify-channel-payload.py")),
                 "--test-lock", str(bundle), "--test-signature", str(signature),
                 "--test-commit", "a" * 40, "--release-lock", str(bundle),
                 "--release-signature", str(signature), "--release-commit", "b" * 40,
                 "--release-tag", "v1.0.7"],
                capture_output=True, text=True, timeout=5,
            )
        self.assertEqual(result.returncode, 1)
        self.assertFalse(result.stdout)
        self.assertIn("CHANNEL PAYLOAD NOT QUALIFIED", result.stderr)

    def test_index_must_bind_exact_platform(self):
        self.test["images"]["frontend"]["platform_digest"] = "sha256:" + "d" * 64
        with self.assertRaisesRegex(ValueError, "platform"):
            self.compare()


if __name__ == "__main__":
    unittest.main()
