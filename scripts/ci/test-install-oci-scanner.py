#!/usr/bin/env python3
"""Негативные тесты OCI-установщика без доступа к Docker."""

import hashlib
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest

INSTALLER = Path(__file__).with_name(
    "install-oci-scanner.sh"
)

FAKE_DOCKER = r'''#!/bin/sh
set -eu
printf '%s\n' "$1" >> "$MOCK_DOCKER_LOG"
[ "${MOCK_FAIL:-}" != "$1" ] || exit 77
case "$1" in
  pull)
    test "$2" = '--platform'
    test "$3" = 'linux/amd64'
    case "$4" in
      ghcr.io/aquasecurity/trivy@sha256:2549d88efbca87517ad102cbd43e741624b5ecd04cb86fa17798774f5a80844c|ghcr.io/sv3t0v1k/homecloud-sec02c-gitleaks@sha256:2c18fed3f051481f6e1947245c20ac297b1a04302b40fd84eec8083c8fbf6465|ghcr.io/sv3t0v1k/homecloud-sec02c-compose@sha256:e86f5abb9dc79f8a2073e375049c6aaeecae21159bd1b7ae55e67d5930c4781e)
        ;;
      *) exit 77 ;;
    esac
    ;;
  image)
    printf '%s\n' "${MOCK_PLATFORM:-linux/amd64}"
    ;;
  create)
    printf '%s\n' 'scanner-test-container'
    ;;
  cp)
    case "$2" in
      scanner-test-container:/usr/local/bin/trivy|scanner-test-container:/usr/bin/gitleaks|scanner-test-container:/docker-compose)
        ;;
      *) exit 2 ;;
    esac
    cp "$MOCK_SCANNER" "$3"
    ;;
  rm)
    exit 0
    ;;
  *)
    exit 2
    ;;
esac
'''


class InstallerTests(unittest.TestCase):
    def invoke(self, tool="trivy", version="Version: 0.77.0",
               exit_code=0, platform="linux/amd64",
               missing=False, existing=False, symlink=False,
               wrong_digest=False, wrong_binary=False,
                fail_operation='', attestation_ok=True):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bindir = root / "bin"
            bindir.mkdir()

            docker = bindir / "docker"
            docker.write_text(FAKE_DOCKER)
            docker.chmod(0o755)

            scanner = root / "scanner"
            scanner.write_text(
                "#!/bin/sh\n"
                "printf '%s\\n' " + shlex.quote(version) + "\n"
                "exit " + str(exit_code) + "\n"
            )
            scanner.chmod(0o755)

            if missing:
                scanner.unlink()

            target = root / "installed"
            if existing:
                target.write_text("existing")
            if symlink:
                target.symlink_to(root / "outside")

            # Меняем SHA только в изолированной тестовой копии:
            # проверка реального содержимого остаётся активной.
            script = root / "test-installer.sh"
            source = INSTALLER.read_text()

            image_digests = {
                "trivy": "2549d88efbca87517ad102cbd43e741624b5ecd04cb86fa17798774f5a80844c",
                "gitleaks": "2c18fed3f051481f6e1947245c20ac297b1a04302b40fd84eec8083c8fbf6465",
                "compose": "e86f5abb9dc79f8a2073e375049c6aaeecae21159bd1b7ae55e67d5930c4781e",
            }

            binary_digests = {
                "trivy": "ced1c210b96d6c27142c6d08b2abcd5a818cc3248c9d98deb23e8f93ed39ac37",
                "gitleaks": "08d065b993c8eac08a88c9ab7eaf6589a2b4f0e9e8e34b25998271776c2e2909",
                "compose": "723f62efe9dfb25a6833a3ec11ebb559caf666d05d901d86cb7e3c0c074895c0",
            }

            if tool in binary_digests and not missing and not wrong_binary:
                expected = hashlib.sha256(scanner.read_bytes()).hexdigest()
                source = source.replace(binary_digests[tool], expected)

            if wrong_digest:
                self.assertEqual(source.count(image_digests[tool]), 1)
                source = source.replace(image_digests[tool], "0" * 64)
                self.assertNotIn(image_digests[tool], source)

            script.write_text(source)
            verifier = root / "sec03-provenance.py"
            verifier.write_text(
                "import os, sys\n"
                "if sys.argv[1:3] not in ([\"--role\", \"gitleaks\"], [\"--role\", \"compose\"]): sys.exit(70)\n"
                "sys.exit(0 if os.environ.get('MOCK_ATTESTATION') == 'pass' else 71)\n"
            )

            env = dict(os.environ)
            env["PATH"] = str(bindir) + os.pathsep + env["PATH"]
            env["MOCK_SCANNER"] = str(scanner)
            env["MOCK_PLATFORM"] = platform
            env["MOCK_FAIL"] = fail_operation
            env["MOCK_ATTESTATION"] = "pass" if attestation_ok else "fail"
            env["MOCK_DOCKER_LOG"] = str(root / "docker.log")

            result = subprocess.run(
                ["sh", str(script), tool, str(target)],
                env=env,
                capture_output=True,
                text=True,
            )
            result.docker_calls = (root / "docker.log").read_text().splitlines() if (root / "docker.log").exists() else []
            return result

    def test_valid_trivy(self):
        self.assertEqual(self.invoke().returncode, 0)

    def test_previous_scanner_version_blocks(self):
        self.assertNotEqual(self.invoke(version="Version: 0.76.2").returncode, 0)

    def test_wrong_trivy_binary_blocks(self):
        result = self.invoke(wrong_binary=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("OCI tool binary SHA256 mismatch", result.stderr)
        self.assertNotIn("PASS: verified", result.stdout)

    def test_valid_gitleaks(self):
        self.assertEqual(
            self.invoke("gitleaks", "v8.30.1").returncode,
            0,
        )

    def test_valid_compose(self):
        self.assertEqual(self.invoke("compose", "5.8.1").returncode, 0)

    def test_gitleaks_rejects_missing_attestation_before_pull(self):
        result = self.invoke("gitleaks", "v8.30.1", attestation_ok=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.docker_calls, [])

    def test_compose_rejects_missing_attestation_before_pull(self):
        result = self.invoke("compose", "5.8.1", attestation_ok=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.docker_calls, [])

    def test_old_compose_version_blocks(self):
        self.assertNotEqual(self.invoke("compose", "5.6.0").returncode, 0)

    def test_wrong_compose_image_digest_blocks(self):
        result = self.invoke("compose", "5.8.1", wrong_digest=True)
        self.assertNotEqual(result.returncode, 0)

    def test_wrong_gitleaks_image_digest_blocks(self):
        result = self.invoke("gitleaks", "8.30.1", wrong_digest=True)
        self.assertNotEqual(result.returncode, 0)

    def test_wrong_compose_binary_blocks(self):
        result = self.invoke("compose", "5.8.1", wrong_binary=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("OCI tool binary SHA256 mismatch", result.stderr)

    def test_wrong_gitleaks_binary_blocks(self):
        result = self.invoke("gitleaks", "8.30.1", wrong_binary=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("OCI tool binary SHA256 mismatch", result.stderr)

    def test_compose_pull_failure_blocks(self):
        result = self.invoke("compose", "5.8.1", fail_operation="pull")
        self.assertNotEqual(result.returncode, 0)

    def test_gitleaks_copy_failure_blocks(self):
        result = self.invoke("gitleaks", "8.30.1", fail_operation="cp")
        self.assertNotEqual(result.returncode, 0)

    def test_trivy_stdout_with_error_exit_blocks(self):
        result = self.invoke(exit_code=7)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("PASS: verified", result.stdout)

    def test_wrong_version_blocks(self):
        self.assertNotEqual(
            self.invoke(version="Version: 0.1.0").returncode,
            0,
        )

    def test_wrong_platform_blocks(self):
        self.assertNotEqual(
            self.invoke(platform="linux/arm64").returncode,
            0,
        )

    def test_wrong_digest_blocks(self):
        self.assertNotEqual(
            self.invoke(wrong_digest=True).returncode,
            0,
        )

    def test_missing_binary_blocks(self):
        self.assertNotEqual(
            self.invoke(missing=True).returncode,
            0,
        )

    def test_existing_destination_blocks(self):
        self.assertNotEqual(
            self.invoke(existing=True).returncode,
            0,
        )

    def test_symlink_destination_blocks(self):
        self.assertNotEqual(
            self.invoke(symlink=True).returncode,
            0,
        )


if __name__ == "__main__":
    unittest.main()
