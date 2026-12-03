#!/usr/bin/env python3
"""Negative contracts for direct local execution of signed SEC-02 images."""
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[2]


def copy_recovery_gate(text):
    marker = 'sec03-provenance.py" --role postgres --reference "$PG_IMAGE"'
    if marker not in text or text.index(marker) > text.index('TOKEN="hc-copy-e2e-'):
        raise ValueError("PostgreSQL signature must precede copy recovery Docker use")


def local_qualification_gates(text):
    pg = '"scripts/ci/sec03-provenance.py", "--role", "postgres", "--reference", pg_reference'
    compose = '"scripts/ci/sec03-provenance.py", "--role", "compose", "--reference", images[0]'
    if pg not in text or text.index(pg) > text.index('self.command(["docker", "pull", "--platform", self.platform, pg_reference])'):
        raise ValueError("local PostgreSQL pull lacks signed provenance")
    if compose not in text or text.index(compose) > text.index('self.command(["docker", "build", "--platform", TOOLING_PLATFORM,'):
        raise ValueError("local Compose builder lacks signed provenance")


def restore_runner_gate(text):
    marker = 'sec03-provenance.py --role compose --reference "$COMPOSE_IMAGE"'
    if marker not in text or text.index(marker) > text.index('docker build --platform "$TOOL_PLATFORM" -t homecloud-restore-e2e-runner:local'):
        raise ValueError("restore runner Compose base lacks signed provenance")


def phase3_drill_gate(text):
    marker = "'scripts/ci/sec03-provenance.py'), '--role', 'postgres', '--reference', IMAGE"
    if marker not in text or text.index(marker) > text.index('            postgres(name)'):
        raise ValueError("standalone backup drill lacks PostgreSQL provenance gate")


class DirectConsumerTests(unittest.TestCase):
    def test_real_direct_consumers_require_verifier(self):
        copy_recovery_gate((ROOT / "scripts/ci/test-copy-recovery-e2e.sh").read_text())
        local_qualification_gates((ROOT / "scripts/ci/run-pr45-qualification-local.py").read_text())
        restore_runner_gate((ROOT / "scripts/ci/run-restore-e2e-local.sh").read_text())
        phase3_drill_gate((ROOT / "scripts/ci/phase3-backup-drill.py").read_text())

    def test_removed_verifier_is_rejected(self):
        script = (ROOT / "scripts/ci/test-copy-recovery-e2e.sh").read_text()
        with self.assertRaises(ValueError):
            copy_recovery_gate(script.replace('sec03-provenance.py"', 'missing.py"'))

    def test_removed_restore_runner_verifier_is_rejected(self):
        script = (ROOT / "scripts/ci/run-restore-e2e-local.sh").read_text()
        with self.assertRaises(ValueError):
            restore_runner_gate(script.replace('sec03-provenance.py --role compose', 'missing.py --role compose'))

    def test_removed_phase3_drill_verifier_is_rejected(self):
        script = (ROOT / "scripts/ci/phase3-backup-drill.py").read_text()
        with self.assertRaises(ValueError):
            phase3_drill_gate(script.replace("'scripts/ci/sec03-provenance.py'), '--role'", "'missing.py'), '--role'"))


if __name__ == "__main__":
    unittest.main()
