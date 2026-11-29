#!/usr/bin/env python3
"""Negative contracts for SEC-02.12C gates outside the primary CI workflows."""
from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[2] / ".github/workflows"


def step(text, name):
    marker = "      - name: " + name
    start = text.index(marker)
    end = text.find("\n      - ", start + len(marker))
    return text[start:] if end < 0 else text[start:end]


def require_gate(text, name, roles, before):
    body = step(text, name)
    if "GH_TOKEN: ${{ github.token }}" not in body:
        raise ValueError("missing authenticated verifier token")
    for role in roles:
        if f"sec02-provenance.py --role {role}" not in body:
            raise ValueError("missing signed OCI role: " + role)
    if text.index("      - name: " + name) >= text.index(before):
        raise ValueError("signed OCI gate runs too late")


def check_recovery(text):
    require_gate(text, "Проверить подпись BuildKit до запуска builder", ("buildkit",),
                 "- uses: docker/setup-buildx-action@")
    require_buildkit_reference(text)
    require_gate(text, "Проверить подпись PostgreSQL до copy recovery", ("postgres",),
                 "test-copy-recovery-e2e.sh")
    if "GH_TOKEN: ${{ github.token }}" not in step(text, "Real copy recovery and maintenance admission on the production image"):
        raise ValueError("copy recovery direct verifier lacks token")
    require_gate(text, "Проверить подпись PostgreSQL до сценария", ("postgres",),
                 "docker pull --platform linux/amd64 \"$pg_image\"")
    scenario = step(text, "Run one fresh isolated Backup Restore scenario")
    if 'sec02-provenance.py --role postgres --reference "$pg_image"' not in scenario or \
            scenario.index('sec02-provenance.py --role postgres --reference "$pg_image"') > scenario.index('docker pull --platform linux/amd64 "$pg_image"'):
        raise ValueError("scenario PostgreSQL pull differs from signed reference")


def check_frontend(text):
    require_gate(text, "Проверить подпись BuildKit до запуска builder", ("buildkit",),
                 "- uses: docker/setup-buildx-action@")
    require_buildkit_reference(text)


def require_buildkit_reference(text):
    driver = re.search(r"driver-opts: image=(ghcr\.io/sv3t0v1k/homecloud-sec02c-buildkit@sha256:[a-f0-9]{64})", text)
    gate = step(text, "Проверить подпись BuildKit до запуска builder")
    if not driver or f"--role buildkit --reference {driver.group(1)}" not in gate:
        raise ValueError("BuildKit driver differs from signed reference")


def check_phase3(text):
    require_gate(text, "Проверить подпись PostgreSQL до backup drill", ("postgres",),
                 "phase3-backup-drill.py")


def check_release(text):
    name = "Проверить происхождение support-образов до публикации"
    body = step(text, name)
    if "GH_TOKEN: ${{ github.token }}" not in body:
        raise ValueError("missing authenticated verifier token")
    if "for role in postgres buildkit gitleaks compose; do" not in body or \
            'sec02-provenance.py --role "$role"' not in body:
        raise ValueError("missing signed OCI role")
    if '"$role" --reference "$image"' not in body or 'production-images.lock.json' not in body:
        raise ValueError("release support image differs from signed reference")
    if text.index("      - name: " + name) >= text.index(
            "- name: Prepare publication tools and qualify actual publication environment"):
        raise ValueError("signed OCI gate runs too late")
    caller = text.split("\n  ci:", 1)[1].split("\n  images:", 1)[0]
    if "      packages: read" not in caller or "      attestations: read" not in caller:
        raise ValueError("release qualification lacks attestation read permission")


class WorkflowGateTests(unittest.TestCase):
    def read(self, name):
        return (ROOT / name).read_text()

    def test_all_real_workflows_have_ordered_gates(self):
        for name, check in (("recovery-native.yml", check_recovery),
                            ("frontend-runtime-qualification.yml", check_frontend),
                            ("phase3-host-drills.yml", check_phase3),
                            ("release.yml", check_release)):
            with self.subTest(name=name):
                check(self.read(name))

    def test_missing_or_late_gate_is_rejected(self):
        for name, check, phrase in (
            ("recovery-native.yml", check_recovery, "sec02-provenance.py --role buildkit"),
            ("frontend-runtime-qualification.yml", check_frontend, "sec02-provenance.py --role buildkit"),
            ("phase3-host-drills.yml", check_phase3, "sec02-provenance.py --role postgres"),
            ("release.yml", check_release, "for role in postgres buildkit gitleaks compose; do"),
        ):
            with self.subTest(name=name):
                original = self.read(name)
                with self.assertRaises(ValueError):
                    check(original.replace(phrase, "true", 1))

    def test_d5_reusable_caller_keeps_attestation_read(self):
        caller = self.read("d5-1-qualification-only.yml").split("\n  qualify:", 1)[1]
        self.assertIn("      packages: read", caller)
        self.assertIn("      attestations: read", caller)

    def test_buildkit_driver_pin_drift_is_rejected(self):
        for name, check in (("recovery-native.yml", check_recovery),
                            ("frontend-runtime-qualification.yml", check_frontend)):
            with self.subTest(name=name):
                source = self.read(name)
                driver = re.search(r"driver-opts: image=([^\n]+)", source).group(1)
                replacement = driver[:-1] + ("0" if driver[-1] != "0" else "1")
                altered = source.replace("driver-opts: image=" + driver,
                                         "driver-opts: image=" + replacement, 1)
                with self.assertRaisesRegex(ValueError, "BuildKit driver"):
                    check(altered)


if __name__ == "__main__":
    unittest.main()
