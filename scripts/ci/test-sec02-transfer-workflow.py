#!/usr/bin/env python3
"""Fail-closed contracts for reusing the four signed build archives."""
from pathlib import Path
import unittest


WORKFLOW = Path(__file__).resolve().parents[2] / ".github/workflows/sec02-oci-transfer.yml"
BUILD_SHA = "f7fb1e214963de04b33e7ba008b7f48b36824a4e"


def validate(text):
    for value in (f"ref: {BUILD_SHA}", f"BUILD_SHA: {BUILD_SHA}", "BUILD_RUN: '46236710608'",
                  "BUILD_ATTEMPT: '1'", "--expected \"$RUNNER_TEMP/sec02-built/$ROLE.build.json\"",
                  "artifact_id: '15300357439'", "artifact_id: '15299942540'",
                  "artifact_id: '15300081994'", "artifact_id: '15300352551'",
                  "artifact.get('digest') != os.environ['ARTIFACT_DIGEST']",
                  "run.get('run_attempt') != 1",
                  "certificate'].get('runInvocationURI') != expected_run",
                  "--signer-digest \"$BUILD_SHA\"", "--source-digest \"$BUILD_SHA\"",
                  "--deny-self-hosted-runners", "--preserve-digests", "build_archive_sha256",
                  "build_manifest_digest", "build_run_id", "recipe_sha256", "homecloud-sec02c-$ROLE",
                  "Authenticated registry blob digest mismatch", "config.get('architecture') != 'amd64'",
                  "predicate-type: https://github.com/sv3t0v1k/homecloud/attestations/sec02-oci-transfer/v1"):
        if value not in text:
            raise ValueError("missing signed archive/transfer binding: " + value)
    if text.index("gh attestation verify \"$RUNNER_TEMP/sec02-built/$ROLE.oci.tar\"") >= text.index("skopeo copy --preserve-digests"):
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

    def test_removed_or_late_proof_is_rejected(self):
        original = WORKFLOW.read_text()
        for old, new in (("--signer-digest \"$BUILD_SHA\"", "--signer-digest other"),
                         ("--preserve-digests", "--remove-signatures"),
                         ("run.get('run_attempt') != 1", "False"),
                         ("certificate'].get('runInvocationURI') != expected_run", "certificate'].get('runnerEnvironment') != expected_run"),
                         ("build_archive_sha256", "unsigned_archive")):
            with self.subTest(old=old), self.assertRaises(ValueError):
                validate(original.replace(old, new, 1))


if __name__ == "__main__":
    unittest.main()
