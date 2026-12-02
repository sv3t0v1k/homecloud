#!/usr/bin/env python3
"""Проверки доверенной сборки SEC-03."""

import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]

spec = importlib.util.spec_from_file_location(
    "sec03", HERE / "sec03-build-evidence.py"
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class RecipeTests(unittest.TestCase):

    def setUp(self):
        self.lock = json.loads(
            (HERE / "sec03-recipes.lock.json").read_text()
        )
        self.recipes = self.lock["recipe_sha256"]

    def test_exact_five_roles(self):
        self.assertEqual(
            module.ROLES,
            {"postgres", "ingress", "buildkit", "gitleaks", "compose"},
        )

    def test_real_recipe_inventory(self):
        self.assertEqual(len(self.recipes), 27)
        module.verify_recipes(ROOT, self.recipes)

    def test_missing_recipe_rejected(self):
        altered = dict(self.recipes)
        altered.pop(next(iter(altered)))
        with self.assertRaises(ValueError):
            module.verify_recipes(ROOT, altered)

    def test_substituted_recipe_path_rejected(self):
        altered = dict(self.recipes)
        sha = altered.pop(next(iter(altered)))
        altered["../unexpected"] = sha
        with self.assertRaises(ValueError):
            module.verify_recipes(ROOT, altered)

    def test_incorrect_checksum_rejected(self):
        altered = dict(self.recipes)
        altered[next(iter(altered))] = "0" * 64
        with self.assertRaises(ValueError):
            module.verify_recipes(ROOT, altered)

    def test_mutated_recipe_rejected(self):
        with tempfile.TemporaryDirectory(
            dir=ROOT / ".runtime/sec03"
        ) as directory:
            root = Path(directory)
            expected = {}

            for name in module.RECIPE_PATHS:
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"original")
                expected[name] = hashlib.sha256(b"original").hexdigest()

            module.verify_recipes(root, expected)

            (root / "scripts/ci/ingress/Dockerfile").write_bytes(b"changed")

            with self.assertRaises(ValueError):
                module.verify_recipes(root, expected)

    def test_lock_not_authorized_for_release(self):
        self.assertIs(self.lock["release_authorized"], False)
        self.assertIs(self.lock["active_production_lock"], False)

    def test_workflow_build_only_and_scan_before_attestation(self):
        workflow = (
            ROOT / ".github/workflows/sec03-oci-provenance.yml"
        ).read_text()

        self.assertNotIn("packages: write", workflow)
        self.assertNotIn("docker/login-action@", workflow)
        self.assertNotIn("\n  publish:", workflow)
        self.assertIn("push: false", workflow)
        self.assertIn("branches: ['исправление-уязвимостей-образов']", workflow)
        self.assertIn(
            "role: [postgres, ingress, buildkit, gitleaks, compose]",
            workflow,
        )
        self.assertLess(
            workflow.index("Строгая проверка собранного OCI"),
            workflow.index("Проверить идентичность просканированного OCI"),
        )
        self.assertLess(
            workflow.index("Проверить идентичность просканированного OCI"),
            workflow.index("uses: actions/attest@"),
        )


if __name__ == "__main__":
    unittest.main()
