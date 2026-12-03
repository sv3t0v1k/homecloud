#!/usr/bin/env python3
"""Verify signed build-time provenance before using a SEC-03 OCI image."""
import argparse
import base64
import importlib.util
import json
from pathlib import Path
import re
import subprocess


ROOT = Path(__file__).resolve().parents[2]
REPOSITORY = "sv3t0v1k/homecloud"
REPOSITORY_ID = "1361208027"
SOURCE_REF = "refs/heads/исправление-уязвимостей-образов"
BUILD_WORKFLOW = REPOSITORY + "/.github/workflows/sec03-oci-provenance.yml"
SIGNER = REPOSITORY + "/.github/workflows/sec03-oci-transfer.yml"
PREDICATE_TYPE = "https://github.com/sv3t0v1k/homecloud/attestations/sec03-oci-transfer/v1"
ROLES = frozenset(("postgres", "ingress", "buildkit", "gitleaks", "compose"))

spec = importlib.util.spec_from_file_location("sec03_build_evidence", Path(__file__).with_name("sec03-build-evidence.py"))
evidence = importlib.util.module_from_spec(spec)
spec.loader.exec_module(evidence)


def source_recipes_from_github(commit):
    url = ("repos/" + REPOSITORY + "/contents/scripts/ci/sec03-recipes.lock.json?ref=" + commit)
    response = subprocess.run(["gh", "api", url], capture_output=True, text=True, check=False)
    if response.returncode != 0:
        raise ValueError("signed source recipe lock unavailable")
    try:
        blob = json.loads(response.stdout)
        if blob["encoding"] != "base64":
            raise ValueError("unexpected signed source encoding")
        data = json.loads(base64.b64decode("".join(blob["content"].split()), validate=True))
        return data["recipe_sha256"]
    except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
        raise ValueError("malformed signed source recipe lock") from exc


def validate_lock(lock, root, source_recipes):
    if lock.get("schema") != 2 or lock.get("repository") != REPOSITORY or str(lock.get("repository_id")) != REPOSITORY_ID:
        raise ValueError("repository identity lock mismatch")
    if lock.get("build_workflow") != BUILD_WORKFLOW:
        raise ValueError("build signer workflow mismatch")
    if lock.get("signer_workflow") != SIGNER:
        raise ValueError("signer workflow mismatch")
    if lock.get("source_ref") != SOURCE_REF:
        raise ValueError("source ref mismatch")
    source = lock.get("build_source_commit")
    build_sha = lock.get("build_workflow_sha")
    transfer_source = lock.get("transfer_source_commit")
    signer_sha = lock.get("signer_workflow_sha")
    if not isinstance(source, str) or not re.fullmatch(r"[0-9a-f]{40}", source):
        raise ValueError("build source commit mismatch")
    if build_sha != source:
        raise ValueError("build signer SHA must equal the reviewed push commit")
    if not isinstance(transfer_source, str) or not re.fullmatch(r"[0-9a-f]{40}", transfer_source):
        raise ValueError("transfer source commit mismatch")
    if signer_sha != transfer_source:
        raise ValueError("transfer signer SHA must equal the reviewed push commit")
    for key in ("transfer_run_id", "transfer_run_attempt"):
        value = lock.get(key)
        if not isinstance(value, str) or not re.fullmatch(r"[1-9][0-9]*", value):
            raise ValueError("transfer run identity missing")
    recipes = lock.get("recipe_sha256")
    if not isinstance(recipes, dict):
        raise ValueError("recipe lock missing")
    if recipes != source_recipes(source):
        raise ValueError("recipe lock differs from attested source commit")
    evidence.verify_recipes(root, recipes)
    images = lock.get("images")
    if not isinstance(images, dict) or set(images) != ROLES:
        raise ValueError("five signed OCI images required")
    for role, item in images.items():
        ref = item.get("reference") if isinstance(item, dict) else None
        expected_prefix = (
            "ghcr.io/sv3t0v1k/homecloud-sec03-ingress@sha256:"
            if role == "ingress"
            else f"ghcr.io/sv3t0v1k/homecloud-sec02c-{role}@sha256:"
        )
        if not isinstance(ref, str) or not ref.startswith(expected_prefix) or not re.fullmatch(r"[0-9a-f]{64}", ref[len(expected_prefix):]):
            raise ValueError("OCI reference mismatch: " + role)
        if not re.fullmatch(r"[0-9a-f]{64}", item.get("build_archive_sha256", "")):
            raise ValueError("signed build archive digest missing: " + role)
        for key in ("build_run_id", "build_run_attempt"):
            value = item.get(key)
            if not isinstance(value, str) or not re.fullmatch(r"[1-9][0-9]*", value):
                raise ValueError("build run identity missing: " + role)


def verify(role, lock, root=ROOT, run=subprocess.run, source_recipes=source_recipes_from_github,
           reference=None):
    if role not in ROLES:
        raise ValueError("unknown SEC-03 OCI role")
    validate_lock(lock, root, source_recipes)
    ref = lock["images"][role]["reference"]
    if reference is not None and reference != ref:
        raise ValueError("configured OCI reference differs from signed lock")
    command = ["gh", "attestation", "verify", "oci://" + ref, "--bundle-from-oci",
               "--repo", REPOSITORY, "--signer-workflow", SIGNER,
               "--signer-digest", lock["signer_workflow_sha"],
               "--source-digest", lock["transfer_source_commit"],
               "--source-ref", SOURCE_REF, "--predicate-type", PREDICATE_TYPE,
               "--deny-self-hosted-runners", "--format", "json"]
    result = run(command, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise ValueError("OCI signature verification failed: " + result.stderr.strip()[:300])
    try:
        records = json.loads(result.stdout)
        if not isinstance(records, list) or len(records) != 1:
            raise ValueError("expected one verified OCI attestation")
        verified = records[0]["verificationResult"]
        statement = verified["statement"]
        subjects = statement["subject"]
        name, digest = ref.split("@sha256:")
        if subjects != [{"name": name, "digest": {"sha256": digest}}]:
            raise ValueError("OCI subject mismatch")
        if statement.get("predicateType") != PREDICATE_TYPE:
            raise ValueError("transfer predicate type mismatch")
        image = lock["images"][role]
        expected_predicate = {
            "schema": 1, "role": role,
            "build_archive_sha256": image["build_archive_sha256"],
            "build_manifest_digest": "sha256:" + digest,
            "build_source_commit": lock["build_source_commit"],
            "build_workflow_sha": lock["build_workflow_sha"],
            "build_run_id": image["build_run_id"],
            "build_run_attempt": image["build_run_attempt"],
            "recipe_sha256": lock["recipe_sha256"],
        }
        if statement.get("predicate") != expected_predicate:
            raise ValueError("transfer predicate mismatch")
        certificate = verified["signature"]["certificate"]
        if str(certificate.get("sourceRepositoryIdentifier")) != REPOSITORY_ID:
            raise ValueError("repository identity mismatch")
        expected_run = ("https://github.com/" + REPOSITORY + "/actions/runs/" +
                        lock["transfer_run_id"] + "/attempts/" + lock["transfer_run_attempt"])
        if certificate.get("runInvocationURI") != expected_run:
            raise ValueError("transfer run/attempt identity mismatch")
        if (
            certificate.get("runnerEnvironment") != "github-hosted"
            or certificate.get("sourceRepositoryDigest") != lock["transfer_source_commit"]
            or certificate.get("buildSignerDigest") != lock["signer_workflow_sha"]
            or certificate.get("sourceRepositoryRef") != SOURCE_REF
        ):
            raise ValueError("transfer signer certificate mismatch")
        if not verified.get("verifiedTimestamps"):
            raise ValueError("verified timestamp missing")
    except (KeyError, TypeError, json.JSONDecodeError) as exc:
        raise ValueError("malformed verified OCI attestation") from exc
    return ref


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--role", choices=sorted(ROLES), required=True)
    parser.add_argument("--reference")
    parser.add_argument("--lock", type=Path, default=ROOT / "scripts/ci/sec03-provenance.lock.json")
    args = parser.parse_args()
    lock = json.loads(args.lock.read_text())
    ref = verify(args.role, lock, reference=args.reference)
    print("SEC03_SIGNED_OCI_PASS", args.role, ref)


if __name__ == "__main__":
    main()
