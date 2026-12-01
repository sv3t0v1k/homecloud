#!/usr/bin/env python3
"""Offline tests with the real TEST manifest contract."""
import copy
import importlib.util
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/ci"))
sys.path.insert(0, str(ROOT / "deploy/linux"))

def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

contract = load("test_channel_contract",
                ROOT / "scripts/ci/test-channel.py")
evidence = load("update_evidence",
                ROOT / "deploy/linux/update_evidence.py")


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        repo = sorted(evidence.REPOSITORIES)[0]
        sha = "b" * 40

        def image(role):
            return {
                "repository": f"ghcr.io/{repo}/{role}",
                "digest": "sha256:" + "1" * 64,
                "platform_digest": "sha256:" + "2" * 64,
                "statement_digest": "sha256:" + "3" * 64,
                "revision": sha,
                "version": "test-" + sha,
            }

        self.manifest = {
            "format": contract.FORMAT,
            "repository": repo,
            "commit": sha,
            "platform": "linux/amd64",
            "images": {
                "backend": image("backend"),
                "frontend": image("frontend"),
            },
            "schema_migrations": [{
                "name": "MigrationOne",
                "file": "123-MigrationOne.ts",
                "sha256": "4" * 64,
            }],
            "source_files": {
                name: "5" * 64 for name in contract.FILES
            },
            "ci": {
                "run_id": "123",
                "attempt": "1",
                "workflow": "ci-v2-fast.yml",
            },
        }
        self.manifest["manifest_sha256"] = contract.identity(
            self.manifest
        )
        self.request_hash = self.manifest["manifest_sha256"]
        self.branch = {
            "protected": True,
            "commit": {"sha": sha},
        }
        self.run = {
            "id": 123,
            "run_attempt": 1,
            "event": "push",
            "head_branch": "test",
            "head_sha": sha,
            "path": ".github/workflows/ci-v2-fast.yml",
            "status": "completed",
            "conclusion": "success",
        }
        self.artifact = {
            "id": 42,
            "expired": False,
            "name": "test-channel-1",
            "workflow_run": {
                "id": 123,
                "head_sha": sha,
            },
        }

    def check(self, **overrides):
        values = {
            "request_hash": self.request_hash,
            "branch": self.branch,
            "run": self.run,
            "artifact": self.artifact,
            "manifest": self.manifest,
        }
        values.update(overrides)
        return evidence.verify(
            values["request_hash"],
            values["branch"],
            values["run"],
            values["artifact"],
            values["manifest"],
            contract.shape,
        )

    def test_valid_evidence(self):
        self.assertEqual(self.check(), self.manifest)

    def test_manual_publication_evidence(self):
        self.run["event"] = "workflow_dispatch"
        self.assertEqual(self.check(), self.manifest)

    def test_valid_evidence_with_either_repository_name(self):
        for repo in evidence.REPOSITORIES:
            manifest = json.loads(json.dumps(self.manifest))
            manifest["repository"] = repo
            for role in ("backend", "frontend"):
                manifest["images"][role]["repository"] = f"ghcr.io/{repo}/{role}"
            manifest["manifest_sha256"] = contract.identity(manifest)
            self.assertEqual(
                self.check(request_hash=manifest["manifest_sha256"], manifest=manifest),
                manifest,
            )

    def test_rejects_unknown_repository_name(self):
        manifest = json.loads(json.dumps(self.manifest))
        manifest["repository"] = "sv3t0v1k/someone-else"
        for role in ("backend", "frontend"):
            manifest["images"][role]["repository"] = (
                f"ghcr.io/{manifest['repository']}/{role}"
            )
        manifest["manifest_sha256"] = contract.identity(manifest)
        with self.assertRaises(evidence.EvidenceError):
            self.check(request_hash=manifest["manifest_sha256"], manifest=manifest)

    def test_invalid_request_identity(self):
        with self.assertRaises(evidence.EvidenceError):
            self.check(request_hash="f" * 64)

    def test_tampered_manifest(self):
        altered = copy.deepcopy(self.manifest)
        altered["schema_migrations"][0]["sha256"] = "6" * 64
        with self.assertRaises(ValueError):
            self.check(manifest=altered)

    def test_invalid_branch(self):
        for change in (
            {"protected": False},
            {"commit": {"sha": "c" * 40}},
        ):
            with self.subTest(change=change):
                with self.assertRaises(evidence.EvidenceError):
                    self.check(branch={**self.branch, **change})

    def test_invalid_ci(self):
        for change in (
            {"conclusion": "failure"},
            {"head_sha": "c" * 40},
            {"run_attempt": 2},
            {"event": "pull_request"},
        ):
            with self.subTest(change=change):
                with self.assertRaises(evidence.EvidenceError):
                    self.check(run={**self.run, **change})

    def test_invalid_artifact(self):
        for change in (
            {"expired": True},
            {"name": "test-channel-2"},
            {"workflow_run": {
                "id": 999,
                "head_sha": self.manifest["commit"],
            }},
        ):
            with self.subTest(change=change):
                with self.assertRaises(evidence.EvidenceError):
                    self.check(artifact={
                        **self.artifact, **change
                    })



class SourceTests(EvidenceTests):
    def source(self, branch_override=None, duplicate=False,
               duplicate_run=False, incomplete=False):
        import update_source

        owner = self

        class Client:
            def __init__(self):
                self.branch_reads = 0

            def api_json(self, path):
                if path == "/branches/test":
                    self.branch_reads += 1
                    if branch_override and self.branch_reads == 2:
                        return branch_override
                    return owner.branch
                if path.startswith("/actions/runs?"):
                    items = [owner.run]
                    if duplicate_run:
                        items.append({
                            **owner.run,
                            "id": 124,
                            "event": "workflow_dispatch",
                        })
                    return {
                        "workflow_runs": items,
                        "total_count": len(items) + int(incomplete),
                    }
                if path.endswith("/artifacts?per_page=100"):
                    items = [owner.artifact]
                    if duplicate:
                        items.append(dict(owner.artifact))
                    return {"artifacts": items, "total_count": len(items)}
                raise AssertionError(path)

            def artifact_json(self, artifact_id):
                assert artifact_id == owner.artifact["id"]
                return owner.manifest

        return update_source.fetch_test_evidence(
            self.request_hash, contract.shape, Client()
        )


    def test_strict_inventory_contract(self):
        import update_source

        for key in ("workflow_runs", "artifacts"):
            valid = {key: [{}], "total_count": 1}
            self.assertEqual(
                update_source.complete_inventory(valid, key), [{}]
            )

            invalid = [{key: [{}]}]

            invalid.extend(
                {key: [{}], "total_count": count}
                for count in (None, True, "1", 0, 2, 1.5)
            )

            invalid.extend([
                {key: [{}] * 100, "total_count": 100},
                {key: [None], "total_count": 1},
                {key: [[]], "total_count": 1},
            ])

            for item in invalid:
                with self.subTest(key=key, item=item):
                    with self.assertRaises(update_source.SourceError):
                        update_source.complete_inventory(item, key)

    def test_artifact_selector_rejects_bad_identity(self):
        import update_source

        for changes in (
            {"id": True},
            {"id": "42"},
            {"id": 0},
            {"id": 9007199254740992},
            {"expired": True},
            {"workflow_run": None},
            {"workflow_run": {
                "id": True,
                "head_sha": self.run["head_sha"],
            }},
        ):
            with self.subTest(changes=changes):
                class Client:
                    def api_json(inner, path):
                        return {
                            "artifacts": [
                                dict(self.artifact, **changes)
                            ],
                            "total_count": 1,
                        }

                with self.assertRaises(update_source.SourceError):
                    update_source.select_test_artifact(
                        Client(), self.run["head_sha"], self.run
                    )

    def test_source_success(self):
        self.assertEqual(self.source(), self.manifest)

    def test_source_manual_publication(self):
        self.run["event"] = "workflow_dispatch"
        self.assertEqual(self.source(), self.manifest)

    def test_source_rejects_ambiguous_publications(self):
        import update_source
        with self.assertRaises(update_source.SourceError):
            self.source(duplicate_run=True)

    def test_source_rejects_incomplete_inventory(self):
        import update_source
        with self.assertRaises(update_source.SourceError):
            self.source(incomplete=True)

    def test_source_rejects_branch_move(self):
        import update_source
        with self.assertRaises(update_source.SourceError):
            self.source(branch_override={
                "protected": True,
                "commit": {"sha": "c" * 40},
            })

    def test_source_rejects_duplicate_artifacts(self):
        import update_source
        with self.assertRaises(update_source.SourceError):
            self.source(duplicate=True)

    def test_blob_redirect_host(self):
        import update_source
        good = "https://productionresultssa30.blob.core.windows.net/file"
        self.assertEqual(update_source.verify_blob_url(good), good)
        for bad in (
            "http://productionresultssa30.blob.core.windows.net/file",
            "https://productionresultssa30.blob.core.windows.net.evil.test/",
            "https://user@productionresultssa30.blob.core.windows.net/",
            "https://productionresultssa30.blob.core.windows.net:444/",
        ):
            with self.subTest(url=bad):
                with self.assertRaises(update_source.SourceError):
                    update_source.verify_blob_url(bad)


if __name__ == "__main__":
    unittest.main()
