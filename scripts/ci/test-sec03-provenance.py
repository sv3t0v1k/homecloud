#!/usr/bin/env python3
"""Fail-closed policy tests for signed SEC-03 OCI digest use."""
import copy
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock


spec = importlib.util.spec_from_file_location("sec03_provenance", Path(__file__).with_name("sec03-provenance.py"))
policy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(policy)

SHA = "a" * 40
TRANSFER_SHA = "c" * 40
DIGEST = "b" * 64
ARCHIVE_SHA = "d" * 64
IMAGE = "ghcr.io/sv3t0v1k/homecloud-sec02c-postgres@sha256:" + DIGEST


class ProvenanceTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        recipes = {}
        for name in sorted(policy.evidence.RECIPE_PATHS):
            (self.root / name).parent.mkdir(parents=True, exist_ok=True)
            (self.root / name).write_text("original")
            recipes[name] = hashlib.sha256(b"original").hexdigest()
        self.lock = {"schema": 2, "repository": "sv3t0v1k/homecloud", "repository_id": "1361208027",
                     "build_source_commit": SHA,
                     "build_workflow": "sv3t0v1k/homecloud/.github/workflows/sec03-oci-provenance.yml",
                     "build_workflow_sha": SHA,
                     "transfer_source_commit": TRANSFER_SHA,
                     "source_ref": "refs/heads/исправление-уязвимостей-образов",
                     "signer_workflow": "sv3t0v1k/homecloud/.github/workflows/sec03-oci-transfer.yml",
                     "signer_workflow_sha": TRANSFER_SHA, "recipe_sha256": recipes,
                     "transfer_run_id": "456", "transfer_run_attempt": "1",
                     "images": {role: {"reference": (f"ghcr.io/sv3t0v1k/homecloud-sec03-ingress@sha256:{DIGEST}"
                                                     if role == "ingress"
                                                     else f"ghcr.io/sv3t0v1k/homecloud-sec02c-{role}@sha256:{DIGEST}"),
                                       "build_archive_sha256": ARCHIVE_SHA,
                                       "build_run_id": "123", "build_run_attempt": "1"}
                                for role in ("postgres", "ingress", "buildkit", "gitleaks", "compose")}}
        self.output = [{"verificationResult": {"statement": {
            "subject": [{"name": IMAGE.split("@")[0], "digest": {"sha256": DIGEST}}],
            "predicateType": "https://github.com/sv3t0v1k/homecloud/attestations/sec03-oci-transfer/v1",
            "predicate": {"schema": 1, "role": "postgres", "build_archive_sha256": ARCHIVE_SHA,
                          "build_manifest_digest": "sha256:" + DIGEST,
                          "build_source_commit": SHA, "build_workflow_sha": SHA,
                          "build_run_id": "123", "build_run_attempt": "1",
                          "recipe_sha256": recipes}},
            "signature": {"certificate": {"sourceRepositoryIdentifier": "1361208027",
                                          "runnerEnvironment": "github-hosted",
                                          "sourceRepositoryDigest": TRANSFER_SHA,
                                          "buildSignerDigest": TRANSFER_SHA,
                                          "sourceRepositoryRef": policy.SOURCE_REF,
                                          "runInvocationURI": "https://github.com/sv3t0v1k/homecloud/actions/runs/456/attempts/1"}},
            "verifiedTimestamps": [{"type": "transparencyLog"}]}}]
        self.run = Mock(return_value=Mock(returncode=0, stdout=json.dumps(self.output), stderr=""))

    def tearDown(self):
        self.temp.cleanup()

    def verify(self, lock=None):
        return policy.verify("postgres", lock or self.lock, self.root, self.run,
                             source_recipes=lambda _: self.lock["recipe_sha256"])

    def test_accepts_matching_verified_attestation_and_passes_exact_flags(self):
        self.assertEqual(self.verify(), IMAGE)
        command = self.run.call_args.args[0]
        for value in ("--signer-workflow", self.lock["signer_workflow"], "--signer-digest", TRANSFER_SHA,
                      "--source-digest", TRANSFER_SHA, "--source-ref", self.lock["source_ref"],
                      "--deny-self-hosted-runners", "--bundle-from-oci", "--repo", "sv3t0v1k/homecloud"):
            self.assertIn(value, command)

    def test_rejects_changed_recipe_bytes(self):
        (self.root / "scripts/ci/ingress/Dockerfile").write_text("changed")
        with self.assertRaisesRegex(ValueError, "recipe"):
            self.verify()
        self.run.assert_not_called()

    def test_rejects_recipe_lock_not_present_in_signed_source(self):
        lock = copy.deepcopy(self.lock)
        lock["recipe_sha256"]["scripts/ci/ingress/Dockerfile"] = "c" * 64
        with self.assertRaisesRegex(ValueError, "attested source commit"):
            self.verify(lock)
        self.run.assert_not_called()

    def test_rejects_other_signer_identity_in_lock(self):
        lock = copy.deepcopy(self.lock)
        lock["signer_workflow"] = "evil/repo/.github/workflows/build.yml"
        with self.assertRaisesRegex(ValueError, "signer"):
            self.verify(lock)
        self.run.assert_not_called()

    def test_rejects_unreviewed_source_ref(self):
        lock = copy.deepcopy(self.lock)
        lock["source_ref"] = "refs/heads/test"
        with self.assertRaisesRegex(ValueError, "source ref"):
            self.verify(lock)

    def test_rejects_wrong_subject_digest(self):
        self.output[0]["verificationResult"]["statement"]["subject"][0]["digest"]["sha256"] = "c" * 64
        self.run.return_value.stdout = json.dumps(self.output)
        with self.assertRaisesRegex(ValueError, "subject"):
            self.verify()

    def test_rejects_wrong_build_archive_in_transfer_claim(self):
        self.output[0]["verificationResult"]["statement"]["predicate"]["build_archive_sha256"] = "e" * 64
        self.run.return_value.stdout = json.dumps(self.output)
        with self.assertRaisesRegex(ValueError, "transfer predicate"):
            self.verify()

    def test_rejects_wrong_role_or_recipe_in_transfer_claim(self):
        for key, value in (("role", "compose"), ("recipe_sha256", {})):
            with self.subTest(key=key):
                output = copy.deepcopy(self.output)
                output[0]["verificationResult"]["statement"]["predicate"][key] = value
                self.run.return_value.stdout = json.dumps(output)
                with self.assertRaisesRegex(ValueError, "transfer predicate"):
                    self.verify()

    def test_rejects_configured_image_drift_before_signature_lookup(self):
        with self.assertRaisesRegex(ValueError, "configured OCI reference"):
            policy.verify("postgres", self.lock, self.root, self.run,
                          source_recipes=lambda _: self.lock["recipe_sha256"],
                          reference=IMAGE.replace(DIGEST, "c" * 64))
        self.run.assert_not_called()

    def test_rejects_wrong_repository_id(self):
        self.output[0]["verificationResult"]["signature"]["certificate"]["sourceRepositoryIdentifier"] = "1"
        self.run.return_value.stdout = json.dumps(self.output)
        with self.assertRaisesRegex(ValueError, "repository identity"):
            self.verify()

    def test_rejects_wrong_transfer_run_attempt(self):
        self.output[0]["verificationResult"]["signature"]["certificate"]["runInvocationURI"] = (
            "https://github.com/sv3t0v1k/homecloud/actions/runs/456/attempts/2")
        self.run.return_value.stdout = json.dumps(self.output)
        with self.assertRaisesRegex(ValueError, "run/attempt"):
            self.verify()

    def test_rejects_empty_or_ambiguous_verified_result(self):
        for result in ([], self.output * 2):
            self.run.return_value.stdout = json.dumps(result)
            with self.assertRaisesRegex(ValueError, "one verified"):
                self.verify()

    def test_rejects_missing_ingress(self):
        lock = copy.deepcopy(self.lock)
        del lock["images"]["ingress"]
        with self.assertRaisesRegex(ValueError, "five signed"):
            self.verify(lock)

    def test_rejects_ingress_namespace_drift(self):
        lock = copy.deepcopy(self.lock)
        lock["images"]["ingress"]["reference"] = IMAGE
        with self.assertRaisesRegex(ValueError, "OCI reference"):
            self.verify(lock)

    def test_rejects_wrong_certificate_fields(self):
        for key in ("runnerEnvironment", "sourceRepositoryDigest",
                    "buildSignerDigest", "sourceRepositoryRef"):
            with self.subTest(key=key):
                output = copy.deepcopy(self.output)
                output[0]["verificationResult"]["signature"]["certificate"][key] = "wrong"
                self.run.return_value.stdout = json.dumps(output)
                with self.assertRaisesRegex(ValueError, "signer certificate"):
                    self.verify()

    def test_rejects_old_sec02_signer(self):
        lock = copy.deepcopy(self.lock)
        lock["signer_workflow"] = lock["signer_workflow"].replace("sec03", "sec02")
        with self.assertRaisesRegex(ValueError, "signer workflow"):
            self.verify(lock)

    def test_rejects_signature_verification_failure(self):
        self.run.return_value.returncode = 1
        with self.assertRaisesRegex(ValueError, "signature"):
            self.verify()


if __name__ == "__main__":
    unittest.main()
