#!/usr/bin/env python3
"""Fail-closed contracts for reusing the five signed build archives."""
from pathlib import Path
import hashlib
import io
import json
import subprocess
import tarfile
import tempfile
import textwrap
import unittest


WORKFLOW = Path(__file__).resolve().parents[2] / ".github/workflows/sec03-oci-transfer.yml"
BUILD_SHA = "16913ef7113adf9ed001aa45b2d81d90de1a8fe5"


def validate(text):
    for value in (f"ref: {BUILD_SHA}", f"BUILD_SHA: {BUILD_SHA}", "BUILD_RUN: '50007036716'",
                  "BUILD_ATTEMPT: '1'", "--expected \"$RUNNER_TEMP/sec03-built/$ROLE.build.json\"",
                  "artifact_id: '17094196937'", "artifact_id: '17094920094'",
                  "artifact_id: '17093192866'", "artifact_id: '17093253217'",
                  "artifact.get('digest') != os.environ['ARTIFACT_DIGEST']",
                  "run.get('run_attempt') != 1",
                  "certificate'].get('runInvocationURI') != expected_run",
                  "--signer-digest \"$BUILD_SHA\"", "--source-digest \"$BUILD_SHA\"",
                  "--deny-self-hosted-runners", "--preserve-digests", "build_archive_sha256",
                  "build_manifest_digest", "build_run_id", "recipe_sha256", "homecloud-sec02c-$ROLE",
                  "Authenticated registry blob digest mismatch", "config.get('architecture') != 'amd64'",
                  "predicate-type: https://github.com/sv3t0v1k/homecloud/attestations/sec03-oci-transfer/v1"):
        if value not in text:
            raise ValueError("missing signed archive/transfer binding: " + value)
    if text.index("gh attestation verify \"$RUNNER_TEMP/sec03-built/$ROLE.oci.tar\"") >= text.index("skopeo copy --preserve-digests"):
        raise ValueError("archive verification after publication")
    if text.index("sha256sum \"$RUNNER_TEMP/registry-manifest.json\"") >= text.index("uses: actions/attest@"):
        raise ValueError("registry digest not compared before signature")
    if text.index('"docker://$image@$digest" "oci-archive:$RUNNER_TEMP/roundtrip.oci.tar"') >= text.index("uses: actions/attest@"):
        raise ValueError("authenticated blob roundtrip after signature")
    if text.count("skopeo copy --preserve-digests") != 2 or "--remove-signatures" in text:
        raise ValueError("copy or roundtrip may change signed manifest")
    if "gh run download" in text:
        raise ValueError("build artifact name is not a custody identity")
    if "docker/build-push-action@" in text or "docker build " in text:
        raise ValueError("transfer workflow must not rebuild")
    if "packages: write" not in text or "attestations: write" not in text:
        raise ValueError("publication permissions missing")


class TransferWorkflowTests(unittest.TestCase):
    def test_real_workflow_has_build_proof_then_exact_transfer(self):
        validate(WORKFLOW.read_text())

    def test_exact_transfer_source_qualifies_skopeo_only_after_build_verification(self):
        text = WORKFLOW.read_text()
        verify = text.index("Проверить build-time подпись")
        checkout = text.index("uses: actions/checkout@", verify)
        login = text.index("uses: docker/login-action@")
        self.assertLess(checkout, login)
        self.assertIn("ref: " + BUILD_SHA, text[:verify])
        qualification = text[checkout:login]
        for marker in (
            "actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5",
            "ref: ${{ github.sha }}", "persist-credentials: false",
            "path: .transfer-qualification", "sparse-checkout: scripts/ci",
            "working-directory: .transfer-qualification", "set -euo pipefail",
            'test "$(git -C "$GITHUB_WORKSPACE" rev-parse HEAD)" = "$BUILD_SHA"',
            'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',
            'bash scripts/ci/qualify-apt-tool.sh skopeo "$RUNNER_TEMP/apt-skopeo-transfer-${{ matrix.role }}"',
        ):
            self.assertIn(marker, qualification)
        self.assertLess(qualification.index('git rev-parse HEAD'), qualification.index('qualify-apt-tool.sh'))
        self.assertEqual(text.count('qualify-apt-tool.sh skopeo'), 1)
        for bypass in ("continue-on-error:", "if: always()", "|| true", "apt-get install"):
            self.assertNotIn(bypass, text[:login])

    def test_five_role_custody_and_publication_scope(self):
        text = WORKFLOW.read_text()
        self.assertIn("artifact_id: '17094136242'", text)
        self.assertIn("homecloud-sec03-ingress", text)
        self.assertEqual(text.count("artifact_id:"), 5)
        self.assertEqual(text.count("artifact_digest:"), 5)
        self.assertIn("run.get('conclusion') != 'success'", text)
        self.assertIn("run.get('status') != 'completed'", text)
        self.assertIn("run.get('head_branch')", text)
        self.assertLess(
            text.index("Проверить build-time подпись"),
            text.index("docker/login-action@"),
        )

    def test_removed_or_late_proof_is_rejected(self):
        original = WORKFLOW.read_text()
        for old, new in (("--signer-digest \"$BUILD_SHA\"", "--signer-digest other"),
                         ("--preserve-digests", "--remove-signatures"),
                         ("run.get('run_attempt') != 1", "False"),
                         ("certificate'].get('runInvocationURI') != expected_run", "certificate'].get('runnerEnvironment') != expected_run"),
                         ("build_archive_sha256", "unsigned_archive")):
            with self.subTest(old=old), self.assertRaises(ValueError):
                validate(original.replace(old, new, 1))

    def roundtrip(self, *, corrupt=False, platform="amd64"):
        text = WORKFLOW.read_text()
        start = 'python3 - "$RUNNER_TEMP/sec03-built/$ROLE.build.json" "$RUNNER_TEMP/roundtrip.oci.tar" <<\'PY\'\n'
        checker = textwrap.dedent(text.split(start, 1)[1].split('\n          PY', 1)[0])
        def digest(data):
            return 'sha256:' + hashlib.sha256(data).hexdigest()
        config = json.dumps({'os': 'linux', 'architecture': platform}).encode()
        layer = b'layer'
        manifest = json.dumps({'config': {'digest': digest(config)},
                               'layers': [{'digest': digest(layer)}]}).encode()
        index = json.dumps({'manifests': [{'digest': digest(manifest)}]}).encode()
        blobs = {'index.json': index, 'oci-layout': b'{"imageLayoutVersion":"1.0.0"}',
                 'blobs/sha256/' + digest(manifest)[7:]: manifest,
                 'blobs/sha256/' + digest(config)[7:]: config,
                 'blobs/sha256/' + digest(layer)[7:]: b'changed' if corrupt else layer}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive = root / 'roundtrip.tar'
            with tarfile.open(archive, 'w') as stream:
                for name, data in blobs.items():
                    member = tarfile.TarInfo(name)
                    member.size = len(data)
                    stream.addfile(member, io.BytesIO(data))
            build = root / 'build.json'
            build.write_text(json.dumps({'manifest_digest': digest(manifest)}))
            return subprocess.run(['python3', '-c', checker, str(build), str(archive)],
                                  capture_output=True, text=True, check=False)

    def test_skopeo_roundtrip_without_index_platform_is_accepted(self):
        result = self.roundtrip()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_corrupt_blob_or_platform_is_rejected_before_signature(self):
        for options in ({'corrupt': True}, {'platform': 'arm64'}):
            with self.subTest(options=options):
                self.assertNotEqual(self.roundtrip(**options).returncode, 0)


if __name__ == "__main__":
    unittest.main()
