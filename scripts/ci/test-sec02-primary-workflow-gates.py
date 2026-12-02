#!/usr/bin/env python3
"""Contract checks for SEC-02 OCI verification before CI execution paths."""
from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[2] / ".github/workflows"
JOB = re.compile(r"^  ([a-z][a-z0-9-]+):\n", re.MULTILINE)


def jobs(workflow):
    matches = list(JOB.finditer(workflow))
    return {match.group(1): workflow[match.end():matches[index + 1].start()
            if index + 1 < len(matches) else len(workflow)]
            for index, match in enumerate(matches)}


def require_before(block, check, use):
    if check not in block or use not in block or block.index(check) >= block.index(use):
        raise ValueError("SEC-02 verifier missing or executes after OCI use")


def require_token_for_command(block, command):
    position = block.find(command)
    if position < 0:
        raise ValueError("SEC-02 verifier command missing")
    step = block[block.rfind("      - name:", 0, position):position]
    if "GH_TOKEN: ${{ github.token }}" not in step:
        raise ValueError("SEC-02 verifier lacks attestation token")


def verify_install_step(block, tool):
    marker = f'sh scripts/ci/install-oci-scanner.sh {tool} '
    if marker not in block:
        raise ValueError("SEC-02 OCI installer missing")
    before = block[:block.index(marker)]
    step = before[before.rfind("      - name:"):]
    if "GH_TOKEN: ${{ github.token }}" not in step:
        raise ValueError("SEC-02 OCI installer lacks attestation token")


def validate(workflow, fast):
    parts = jobs(workflow)
    if fast:
        publisher = parts["test-image"]
        require_before(publisher, "sec03-provenance.py --role buildkit", "docker/setup-buildx-action@")
        require_token_for_command(publisher, "sec03-provenance.py --role buildkit")
        buildkit = re.search(r"driver-opts: image=(ghcr\.io/sv3t0v1k/homecloud-sec02c-buildkit@sha256:[0-9a-f]{64})", publisher)
        if not buildkit or f"--role buildkit --reference {buildkit.group(1)}" not in publisher:
            raise ValueError("TEST BuildKit digest is not bound to signed provenance")
        if "attestations: read" not in publisher:
            raise ValueError("TEST publisher lacks verification permissions")
        return
    prerequisite = parts["sec02-provenance"]
    if "packages: read" not in prerequisite or "attestations: read" not in prerequisite:
        raise ValueError("SEC-02 prerequisite lacks verification permissions")
    if "GH_TOKEN: ${{ github.token }}" not in prerequisite:
        raise ValueError("SEC-02 prerequisite lacks attestation token")
    for role in ("postgres", "ingress", "buildkit", "gitleaks", "compose"):
        if f"sec03-provenance.py --role {role}" not in prerequisite:
            raise ValueError("SEC-02 prerequisite missing " + role)
    for name in (
        "configuration", "image-build", "secrets", "support-images",
    ):
        if "needs: sec02-provenance" not in parts[name]:
            raise ValueError(
                "OCI consumer lacks signed provenance dependency: " + name
            )
    verify_install_step(parts["configuration"], "compose")
    verify_install_step(parts["secrets"], "gitleaks")
    image_build = parts["image-build"]
    require_before(image_build, "sec03-provenance.py --role buildkit", "docker/setup-buildx-action@")
    require_token_for_command(image_build, "sec03-provenance.py --role buildkit")
    buildkit = re.search(r"driver-opts: image=(ghcr\.io/sv3t0v1k/homecloud-sec02c-buildkit@sha256:[0-9a-f]{64})", image_build)
    if not buildkit or f"--role buildkit --reference {buildkit.group(1)}" not in image_build:
        raise ValueError("qualification BuildKit digest is not bound to signed provenance")
    require_before(image_build, "sec03-provenance.py --role postgres", 'bash scripts/ci/test-copy-recovery-e2e.sh')
    require_token_for_command(image_build, "sec03-provenance.py --role postgres")
    if "pg_image=$(sed -n 's/^PG_IMAGE=" not in image_build:
        raise ValueError("copy recovery PostgreSQL reference is not read from the executed script")
    support = parts["support-images"]
    require_before(support, 'sec03-provenance.py --role "${{ matrix.role }}"', 'skopeo copy --preserve-digests')
    require_token_for_command(support, 'sec03-provenance.py --role "${{ matrix.role }}"')
    verification_step = support.split(
        "      - name: Verify signed support image provenance before export", 1
    )[1].split("\n      - name:", 1)[0]
    if "if:" in verification_step:
        raise ValueError("support-image verifier must cover every role")
    terminal = parts["gate"]
    if "needs: [sec02-provenance," not in terminal:
        raise ValueError("terminal CI gate omits signed provenance result")


class WorkflowGateTests(unittest.TestCase):
    def setUp(self):
        self.fast = (ROOT / "ci-v2-fast.yml").read_text()
        self.full = (ROOT / "ci.yml").read_text()

    def test_all_real_execution_paths_have_ordered_gates(self):
        validate(self.fast, True)
        validate(self.full, False)

    def test_consumer_dependency_removal_fails(self):
        for name in (
            "configuration", "image-build", "secrets", "support-images",
        ):
            marker = f"  {name}:\n    needs: sec02-provenance\n"
            self.assertEqual(self.full.count(marker), 1)

            damaged = self.full.replace(
                marker, f"  {name}:\n", 1
            )

            with self.subTest(job=name), self.assertRaisesRegex(
                ValueError, "OCI consumer lacks signed provenance"
            ):
                validate(damaged, False)

    def test_unverified_test_builder_fails(self):
        damaged = self.fast.replace("run: python3 -B scripts/ci/sec03-provenance.py --role buildkit --reference", "run: python3 -B scripts/ci/sec03-provenance.py --role unknown --reference", 1)
        with self.assertRaisesRegex(ValueError, "verifier"):
            validate(damaged, True)

    def test_test_publisher_without_verification_token_fails(self):
        damaged = self.fast.replace("GH_TOKEN: ${{ github.token }}\n        run: python3 -B scripts/ci/sec03-provenance.py --role buildkit",
                                    "MISSING_TOKEN: true\n        run: python3 -B scripts/ci/sec03-provenance.py --role buildkit", 1)
        with self.assertRaisesRegex(ValueError, "attestation token"):
            validate(damaged, True)

    def test_support_export_without_verification_fails(self):
        damaged = self.full.replace('sec03-provenance.py --role "${{ matrix.role }}"', 'sec03-provenance.py --role unchecked', 1)
        with self.assertRaisesRegex(ValueError, "verifier"):
            validate(damaged, False)

    def test_copy_recovery_postgres_before_verification_fails(self):
        damaged = self.full.replace('python3 -B scripts/ci/sec03-provenance.py --role postgres --reference "$pg_image"\n', '', 1)
        with self.assertRaisesRegex(ValueError, "verifier"):
            validate(damaged, False)

    def test_installer_without_token_fails(self):
        damaged = self.full.replace("GH_TOKEN: ${{ github.token }}\n        run: |\n          mkdir -p \"$RUNNER_TEMP/homecloud-compose-bin\"",
                                    "run: |\n          mkdir -p \"$RUNNER_TEMP/homecloud-compose-bin\"", 1)
        self.assertNotEqual(damaged, self.full)
        with self.assertRaisesRegex(ValueError, "installer lacks"):
            validate(damaged, False)


if __name__ == "__main__":
    unittest.main()
