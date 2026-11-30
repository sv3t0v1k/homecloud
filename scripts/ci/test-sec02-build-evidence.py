#!/usr/bin/env python3
"""Negative contracts for the SEC-02.12C build artifact."""
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
import hashlib


HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("sec02_build_evidence", HERE / "sec02-build-evidence.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


class BuildEvidenceTest(unittest.TestCase):
    def make_archive(self, *, platform="amd64", corrupt=False):
        config = json.dumps({"os": "linux", "architecture": platform}).encode()
        layer = b"layer"
        manifest = json.dumps({"schemaVersion": 2, "config": {"digest": digest(config)},
                               "layers": [{"digest": digest(layer)}]}).encode()
        index = json.dumps({"schemaVersion": 2, "manifests": [
            {"digest": digest(manifest), "platform": {"os": "linux", "architecture": platform}}
        ]}).encode()
        blobs = {"index.json": index, "oci-layout": b'{"imageLayoutVersion":"1.0.0"}',
                 "blobs/sha256/" + digest(manifest)[7:]: manifest,
                 "blobs/sha256/" + digest(config)[7:]: config,
                 "blobs/sha256/" + digest(layer)[7:]: b"changed" if corrupt else layer}
        file = Path(self.tmp.name) / "image.tar"
        with tarfile.open(file, "w") as tar:
            for name, content in blobs.items():
                info = tarfile.TarInfo(name)
                info.size = len(content)
                tar.addfile(info, io.BytesIO(content))
        return file, digest(manifest)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.tmp.cleanup()

    def test_accepts_exact_single_amd64_manifest(self):
        path, expected = self.make_archive()
        self.assertEqual(module.inspect_archive(path)["manifest_digest"], expected)

    def test_rejects_wrong_platform(self):
        path, _ = self.make_archive(platform="arm64")
        with self.assertRaisesRegex(ValueError, "platform"):
            module.inspect_archive(path)

    def test_rejects_mutated_layer(self):
        path, _ = self.make_archive(corrupt=True)
        with self.assertRaisesRegex(ValueError, "digest"):
            module.inspect_archive(path)

    def test_rejects_modified_recipe(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            expected = {}
            for index in range(26):
                name = f"recipe-{index}"
                (root / name).write_text("original")
                expected[name] = hashlib.sha256(b"original").hexdigest()
            (root / "recipe-13").write_text("changed")
            with self.assertRaisesRegex(ValueError, "recipe"):
                module.verify_recipes(root, expected)


if __name__ == "__main__":
    unittest.main()
