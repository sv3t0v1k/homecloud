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
        if f"sec03-provenance.py --role {role}" not in body:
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
    if 'sec03-provenance.py --role postgres --reference "$pg_image"' not in scenario or \
            scenario.index('sec03-provenance.py --role postgres --reference "$pg_image"') > scenario.index('docker pull --platform linux/amd64 "$pg_image"'):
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
    if "for role in postgres ingress buildkit gitleaks compose; do" not in body or \
            'sec03-provenance.py --role "$role"' not in body:
        raise ValueError("missing signed OCI role")
    if '"$role" --reference "$image"' not in body or 'production-images.lock.json' not in body:
        raise ValueError("release support image differs from signed reference")
    scan = text.index("release-publication-environment.sh qualify")
    provenance = text.index("      - name: " + name)
    login = text.index("docker/login-action", scan)
    if not scan < provenance < login:
        raise ValueError("signed OCI gate must use qualified gh before registry writes")
    if 'test "$(command -v gh)" = "$RUNNER_TEMP/homecloud-publication/bin/gh"' not in body:
        raise ValueError("qualified gh path not bound for support OCI verification")
    if "publication-check release-environment" not in body:
        raise ValueError("qualified tool evidence not revalidated before use")
    caller = text.split("\n  ci:", 1)[1].split("\n  images:", 1)[0]
    if "      packages: read" not in caller or "      attestations: read" not in caller:
        raise ValueError("release qualification lacks attestation read permission")



def check_ingress(text):
    name = "Проверить подпись ingress до обращения к образу"
    require_gate(text, name, ("ingress",), "skopeo inspect --raw")

    gate = step(text, name)
    source = step(text, "Bind selected source to exact production pin")
    export = step(text, "Export locked linux/amd64 OCI without publishing")
    versions = step(text, "Pull exact locked digest and verify installed versions")
    final = step(text, "Require complete passing qualification")

    namespace = r"ghcr\.io/sv3t0v1k/homecloud-sec03-ingress@sha256:[a-f0-9]{64}"
    if namespace not in source:
        raise ValueError("wrong ingress namespace")

    if "assert os.environ['IMAGE'] in image['RepoDigests']" not in versions:
        raise ValueError("missing exact ingress RepoDigest binding")

    if 'SOURCE="$IMAGE"' not in export:
        raise ValueError("ingress export reference drift")

    if 'sec03-provenance.py --role ingress --reference "$IMAGE"' not in gate:
        raise ValueError("ingress verifier reference drift")

    if "IMAGE: ${{ steps.source.outputs.image }}" not in gate:
        raise ValueError("ingress verifier input drift")

    if "set -euo pipefail" not in gate or "id: provenance" not in gate:
        raise ValueError("ingress provenance failure not bound")

    if "if:" in gate or "continue-on-error:" in text:
        raise ValueError("conditional or bypassable ingress gate")

    for body in (export, versions):
        if "success() && steps.provenance.outcome == 'success'" not in body:
            raise ValueError("ingress access without successful provenance")

    if text.index(name) >= text.index("docker pull --platform"):
        raise ValueError("ingress provenance runs after pull")

    if "'${{ steps.provenance.outcome }}'" not in final:
        raise ValueError("missing terminal provenance outcome")

    if "evidence/provenance.txt" not in final:
        raise ValueError("missing retained provenance evidence")

    if 'grep -Fx "SEC03_SIGNED_OCI_PASS ingress $(cat evidence/production-pin.txt)" evidence/provenance.txt' not in final:
        raise ValueError("missing terminal provenance identity")

    if "packages: read" not in text or "attestations: read" not in text:
        raise ValueError("missing ingress attestation read permissions")


class WorkflowGateTests(unittest.TestCase):
    def read(self, name):
        return (ROOT / name).read_text()

    def test_ingress_gate(self):
        check_ingress(self.read("ingress-runtime-qualification.yml"))

    def test_ingress_negative_workflow_mutations(self):
        original = self.read("ingress-runtime-qualification.yml")

        for old, new in (
            (
                r"ghcr\.io/sv3t0v1k/homecloud-sec03-ingress",
                r"docker\.io/library/nginx",
            ),
            (
                "assert os.environ['IMAGE'] in image['RepoDigests']",
                "assert image['RepoDigests']",
            ),
            (
                'sec03-provenance.py --role ingress --reference "$IMAGE"',
                'sec03-provenance.py --role ingress',
            ),
            (
                "sec03-provenance.py --role ingress",
                "true",
            ),
            (
                "success() && steps.provenance.outcome == 'success'",
                "always()",
            ),
            (
                "'${{ steps.provenance.outcome }}'",
                "'success'",
            ),
            (
                'grep -Fx "SEC03_SIGNED_OCI_PASS ingress',
                'echo "SEC03_SIGNED_OCI_PASS ingress',
            ),
            (
                "set -euo pipefail\n          python3 -B scripts/ci/sec03-provenance.py",
                "set -eu\n          python3 -B scripts/ci/sec03-provenance.py",
            ),
            (
                'SOURCE="$IMAGE"',
                'SOURCE="unverified"',
            ),
        ):
            with self.subTest(mutation=old):
                self.assertIn(old, original)
                mutated = original.replace(old, new, 1)
                self.assertNotEqual(mutated, original)
                with self.assertRaises(ValueError):
                    check_ingress(mutated)

    def test_ingress_actual_namespace_and_repodigest_assertions(self):
        import os
        from unittest.mock import patch

        original = self.read("ingress-runtime-qualification.yml")
        check_ingress(original)

        source = step(original, "Bind selected source to exact production pin")
        versions = step(original, "Pull exact locked digest and verify installed versions")

        namespace_assertion = next(
            line.strip() for line in source.splitlines()
            if "assert re.fullmatch(" in line
        )

        digest_assertion = next(
            line.strip() for line in versions.splitlines()
            if "assert os.environ['IMAGE'] in" in line
        )

        prefix = "ghcr.io/sv3t0v1k/homecloud-sec03-ingress@sha256:"
        reference = prefix + "a" * 64

        exec(namespace_assertion, {"re": re, "image": reference})

        for wrong in (
            "docker.io/library/nginx:1.30.7-alpine3.24-slim@sha256:" + "a" * 64,
            "ghcr.io/other/homecloud-sec03-ingress@sha256:" + "a" * 64,
            prefix + "a" * 63,
            prefix + "z" * 64,
        ):
            with self.subTest(reference=wrong):
                with self.assertRaises(AssertionError):
                    exec(namespace_assertion, {"re": re, "image": wrong})

        with patch.dict(os.environ, {"IMAGE": reference}):
            exec(digest_assertion, {
                "os": os,
                "image": {"RepoDigests": [reference]},
            })

            for wrong in (
                [],
                [prefix + "b" * 64],
                ["ghcr.io/other/homecloud-sec03-ingress@sha256:" + "a" * 64],
                ["docker.io/library/nginx@sha256:" + "a" * 64],
            ):
                with self.subTest(digests=wrong):
                    with self.assertRaises(AssertionError):
                        exec(digest_assertion, {
                            "os": os,
                            "image": {"RepoDigests": wrong},
                        })

    def test_all_real_workflows_have_ordered_gates(self):
        for name, check in (("recovery-native.yml", check_recovery),
                            ("frontend-runtime-qualification.yml", check_frontend),
                            ("phase3-host-drills.yml", check_phase3),
                            ("release.yml", check_release)):
            with self.subTest(name=name):
                check(self.read(name))

    def test_missing_or_late_gate_is_rejected(self):
        for name, check, phrase in (
            ("recovery-native.yml", check_recovery, "sec03-provenance.py --role buildkit"),
            ("frontend-runtime-qualification.yml", check_frontend, "sec03-provenance.py --role buildkit"),
            ("phase3-host-drills.yml", check_phase3, "sec03-provenance.py --role postgres"),
            ("release.yml", check_release, "for role in postgres ingress buildkit gitleaks compose; do"),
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
