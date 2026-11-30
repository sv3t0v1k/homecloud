#!/usr/bin/env python3
"""Execute launcher against a recording fake Docker, never a daemon."""
import hashlib
import io
import json
import os
import tarfile
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
FAKE = r'''
import json,os,sys
a=sys.argv[1:]
with open(os.environ['HC_TEST_DOCKER_LOG'],'a') as f:
    f.write(json.dumps(a)+'\n')
if a[0]=='info':
    if '--format' in a: print(os.environ.get('HC_TEST_ENGINE','linux/aarch64'))
elif a[:2]==['image','inspect']:
    if '--format' in a:
        fmt=a[a.index('--format')+1]
        if '.Architecture' in fmt:
            arch=os.environ.get('HC_TEST_IMAGE_ARCH','arm64')
            if a[2]=='homecloud-restore-e2e-runner:local':
                arch=os.environ.get('HC_TEST_BASE_ARCH',arch)
            print('linux/'+arch)
        elif '.Id' in fmt:
            value='sha256:'+'1'*64
            if os.environ.get('HC_TEST_SUBSTITUTION') and a[2]=='homecloud-restore-e2e-backend:local':
                value='sha256:'+'2'*64
            if os.environ.get('HC_TEST_STUB_SUBSTITUTION') and a[2]=='homecloud-restore-e2e-stub:local':
                value='sha256:'+'2'*64
            print(value)
elif a[0]=='build' and a[-1]=='-':
    sys.stdin.buffer.read()
elif a[0]=='save':
    sys.stdout.buffer.write(b'disposable fake image stream')
elif a[0]=='run':
    if '-i' in a: sys.stdin.buffer.read()
    if '--entrypoint' in a and a[a.index('--entrypoint')+1]=='node' and os.environ.get('HC_TEST_NATIVE_FAILURE'):
        sys.exit(1)
'''


class LauncherTests(unittest.TestCase):
    def invoke(self, options=(), **extra):
        with tempfile.TemporaryDirectory(prefix="hc-e2e-launcher-") as directory:
            path = Path(directory)
            docker = path / "docker"
            docker.write_text("#!" + sys.executable + "\n" + FAKE)
            docker.chmod(0o755)
            python = path / "python3"
            python.write_text("#!" + sys.executable + "\n" + r'''
import json, os, sys
from pathlib import Path
args = sys.argv[1:]
if args[:2] == ['-B', 'scripts/ci/sec02-provenance.py']:
    lock = json.loads(Path('scripts/ci/sec02-provenance.lock.json').read_text())
    expected = ['--role', 'compose', '--reference', lock['images']['compose']['reference']]
    if args[2:] != expected:
        sys.exit('unexpected Compose provenance arguments')
    if os.environ.get('HC_TEST_PROVENANCE_REFUSED'):
        sys.exit('synthetic provenance refusal')
    sys.exit(0)
os.execv(sys.executable, [sys.executable, *args])
''')
            python.chmod(0o755)
            log = path / "calls.jsonl"
            env = {key: value for key, value in os.environ.items()
                   if not key.startswith(("HOMECLOUD_E2E_", "HC_TEST_"))}
            env.update(PATH=str(path) + os.pathsep + env["PATH"], HC_TEST_DOCKER_LOG=str(log), **extra)
            result = subprocess.run(["bash", "scripts/ci/run-restore-e2e-local.sh", "linux/arm64", *options],
                                    cwd=ROOT, env=env, capture_output=True, text=True, timeout=20)
            calls = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
            return result, calls

    def test_provenance_refusal_precedes_every_docker_call(self):
        result, calls = self.invoke(HC_TEST_PROVENANCE_REFUSED="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("synthetic provenance refusal", result.stderr)
        self.assertEqual(calls, [])

    def test_emulated_daemon_is_refused_before_builds(self):
        result, calls = self.invoke(HC_TEST_ENGINE="linux/x86_64")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("native Docker Engine", result.stderr)
        self.assertTrue(all(call[0] == "info" for call in calls))

    def test_foreign_nested_image_refused_before_builds(self):
        result, calls = self.invoke(HC_TEST_IMAGE_ARCH="amd64")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(call[0] in ("build", "run") for call in calls))

    def test_wrong_base_metadata_cannot_reach_backend_or_privileged_run(self):
        result, calls = self.invoke(HC_TEST_BASE_ARCH="amd64")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(sum(call[0] == "build" for call in calls), 1)
        self.assertFalse(any(call[0] == "run" for call in calls))

    def test_native_failure_stops_before_nested_daemon(self):
        result, calls = self.invoke(HC_TEST_NATIVE_FAILURE="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any("--privileged" in call or call[0] == "save" for call in calls))

    def test_encrypted_flow_builds_native_base_and_preflights_before_privileged(self):
        result, calls = self.invoke(("--encrypted-only",))
        self.assertEqual(result.returncode, 0, result.stderr)
        builds = [call for call in calls if call[0] == "build"]
        self.assertEqual(len(builds), 3)  # tooling base, one product, runtime context
        self.assertEqual(builds[0][-1], "-")
        self.assertEqual(builds[1][-1], "backend")
        for call in calls:
            if "--platform" in call:
                self.assertEqual(call[call.index("--platform") + 1], "linux/arm64")
        runs = [call for call in calls if call[0] == "run"]
        self.assertEqual(len(runs), 3)  # native product, runtime trust/tools, DinD
        self.assertIn("--strict", runs[0])
        self.assertNotIn("--privileged", runs[1])
        self.assertIn("--privileged", runs[2])
        self.assertEqual(runs[1][runs[1].index('--entrypoint') + 2], runs[2][-1])
        self.assertRegex(runs[2][-1], r'^sha256:[a-f0-9]{64}$')
        self.assertIn("--cgroupns=private", runs[2])
        self.assertIn("HOMECLOUD_E2E_ENCRYPTED=1", runs[2])
        for call in runs[1:]:
            self.assertIn("HOMECLOUD_E2E_PLATFORM=linux/arm64", call)
        self.assertNotIn("seccomp=unconfined", str(calls))
        self.assertNotIn("type=bind", str(calls))

    def test_retained_oci_candidate_is_not_rebuilt(self):
        result, calls = self.invoke(HOMECLOUD_E2E_BACKEND_IMAGE="retained-candidate")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(any(call[0] == "build" and call[-1] == "backend" for call in calls))
        self.assertIn(["tag", "sha256:" + "1" * 64, "homecloud-restore-e2e-backend:local"], calls)

    def test_digest_stub_crosses_save_load_as_exact_id_checked_tag(self):
        reference = 'node:qualified@sha256:' + 'a' * 64
        result, calls = self.invoke(HOMECLOUD_E2E_STUB_IMAGE=reference)
        self.assertEqual(result.returncode, 0, result.stderr)
        identity = 'sha256:' + '1' * 64
        self.assertIn(['tag', identity, 'homecloud-restore-e2e-stub:local'], calls)
        exported = next(call for call in calls if call[0] == 'save')
        self.assertIn('homecloud-restore-e2e-stub:local', exported)
        self.assertNotIn(reference, exported)
        nested = next(call for call in calls if '--privileged' in call)
        self.assertIn('HOMECLOUD_E2E_STUB_IMAGE_ID=' + identity, nested)
        self.assertIn('HOMECLOUD_E2E_STUB_IMAGE=homecloud-restore-e2e-stub:local', nested)
        source = (ROOT / 'scripts/ci/test-restore-e2e-local.sh').read_text()
        self.assertLess(source.index('docker load'), source.index('Expected loaded stub image ID'))
        self.assertLess(source.index('Expected loaded stub image ID'), source.index('=== NESTED RESOURCE LIMIT PREFLIGHT ==='))

    def test_stub_tag_substitution_stops_before_build_or_run(self):
        result, calls = self.invoke(HC_TEST_STUB_SUBSTITUTION='1')
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(call[0] in ('build', 'run', 'save') for call in calls))

    def test_historical_mode_has_distinct_flag_and_does_not_select_encrypted(self):
        result, calls = self.invoke(("--historical-schema-only",))
        self.assertEqual(result.returncode, 0, result.stderr)
        nested = next(call for call in calls if '--privileged' in call)
        self.assertIn('HOMECLOUD_E2E_HISTORICAL_SCHEMA=1', nested)
        self.assertIn('HOMECLOUD_E2E_ENCRYPTED=0', nested)

    def test_fault_mode_has_a_validated_separate_flag(self):
        result, calls = self.invoke(("--fault-case=staged",))
        self.assertEqual(result.returncode, 0, result.stderr)
        nested = next(call for call in calls if '--privileged' in call)
        self.assertIn('HOMECLOUD_E2E_FAULT_CASE=staged', nested)
        self.assertIn('HOMECLOUD_E2E_ENCRYPTED=0', nested)
        self.assertIn('HOMECLOUD_E2E_HISTORICAL_SCHEMA=0', nested)
        rejected, commands = self.invoke(("--fault-case=unqualified",))
        self.assertEqual(rejected.returncode, 2)
        self.assertEqual(commands, [])

    def test_retained_candidate_substitution_is_fatal(self):
        result, calls = self.invoke(HOMECLOUD_E2E_BACKEND_IMAGE="retained-candidate", HC_TEST_SUBSTITUTION="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(any(call[0] == "run" for call in calls))


    def test_expected_backend_id_is_used_for_run_save_and_nested(self):
        identity = "sha256:" + "1" * 64

        result, calls = self.invoke(
            HOMECLOUD_E2E_BACKEND_IMAGE=identity,
            HOMECLOUD_E2E_BACKEND_IMAGE_ID=identity,
        )

        self.assertEqual(result.returncode, 0, result.stderr)

        native = next(
            call for call in calls
            if call[0] == "run" and "--strict" in call
        )

        self.assertIn(identity, native)
        self.assertIn("--pull=never", native)
        self.assertNotIn("homecloud-restore-e2e-backend:local", native)

        exported = next(call for call in calls if call[0] == "save")
        # Export uses a verified transport tag, not an untagged ID.
        # Native execution and nested verification remain digest-pinned.
        self.assertIn("homecloud-restore-e2e-backend:local", exported)
        self.assertNotIn(identity, exported)

        nested = next(call for call in calls if "--privileged" in call)
        self.assertIn("HOMECLOUD_E2E_BACKEND_IMAGE_ID=" + identity, nested)

    def test_expected_backend_id_mismatch_stops_before_runtime(self):
        result, calls = self.invoke(
            HOMECLOUD_E2E_BACKEND_IMAGE="retained-candidate",
            HOMECLOUD_E2E_BACKEND_IMAGE_ID="sha256:" + "2" * 64,
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(
            any(call[0] in ("run", "save") for call in calls)
        )

    def test_invalid_expected_backend_ids_are_refused_before_docker(self):
        for invalid in (
            "sha256:invalid",
            "sha256:" + "A" * 64,
            "sha256:" + "1" * 63,
            "sha256:" + "1" * 65,
            "sha256:" + "1" * 63 + "g",
            "other:" + "1" * 64,
        ):
            with self.subTest(invalid=invalid):
                result, calls = self.invoke(
                    HOMECLOUD_E2E_BACKEND_IMAGE="retained-candidate",
                    HOMECLOUD_E2E_BACKEND_IMAGE_ID=invalid,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(calls, [])

    def test_expected_backend_id_cannot_request_local_rebuild(self):
        result, calls = self.invoke(
            HOMECLOUD_E2E_BACKEND_IMAGE_ID="sha256:" + "1" * 64,
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(calls, [])

    def test_nested_backend_guard_blocks_wrong_loaded_identity(self):
        source = (
            ROOT / "scripts/ci/test-restore-e2e-local.sh"
        ).read_text()

        start = source.index("# Verify the retained backend")
        end = source.index(
            'test "$(docker image inspect "$HOMECLOUD_E2E_STUB_IMAGE"',
            start,
        )

        guard = source[start:end]
        identity = "sha256:" + "1" * 64

        with tempfile.TemporaryDirectory(
            prefix="hc-nested-id-fixture-"
        ) as directory:
            path = Path(directory)
            docker = path / "docker"

            docker.write_text("#!" + sys.executable + "\n" + FAKE)
            docker.chmod(0o755)

            env = {
                k: v for k, v in os.environ.items()
                if not k.startswith(("HOMECLOUD_E2E_", "HC_TEST_"))
            }

            env.update(
                PATH=str(path) + os.pathsep + env["PATH"],
                HC_TEST_DOCKER_LOG=str(path / "calls.jsonl"),
                HOMECLOUD_E2E_PLATFORM="linux/arm64",
                HOMECLOUD_E2E_BACKEND_IMAGE_ID=identity,
            )

            def execute(**overrides):
                return subprocess.run(
                    ["bash", "-c", guard],
                    env=dict(env, **overrides),
                    capture_output=True,
                    text=True,
                    timeout=10,
                )

            accepted = execute()
            self.assertEqual(accepted.returncode, 0, accepted.stderr)

            for overrides in (
                {
                    "HOMECLOUD_E2E_BACKEND_IMAGE_ID":
                        "sha256:" + "2" * 64
                },
                {"HOMECLOUD_E2E_BACKEND_IMAGE_ID": ""},
                {"HOMECLOUD_E2E_BACKEND_IMAGE_ID": "invalid"},
                {"HC_TEST_IMAGE_ARCH": "amd64"},
            ):
                rejected = execute(**overrides)
                self.assertNotEqual(rejected.returncode, 0)
                self.assertNotIn("PASS:", rejected.stdout)

        self.assertLess(
            source.index("docker load"),
            source.index("# Verify the retained backend"),
        )

        self.assertLess(
            source.index("# Verify the retained backend"),
            source.index("=== NESTED RESOURCE LIMIT PREFLIGHT ==="),
        )

        self.assertIn(
            'export BACKEND_IMAGE="$EXPECTED_BACKEND_ID"',
            source,
        )

        self.assertIn(
            'docker inspect --format \'{{.Image}}\' "$BACKEND_CONTAINER_ID"',
            source,
        )


    def test_unknown_mode_is_refused_before_docker(self):
        result, calls = self.invoke(("--unknown",))
        self.assertEqual(result.returncode, 2)
        self.assertEqual(calls, [])



class PortableImageIdentityTests(unittest.TestCase):
    BACKEND_TAG = "homecloud-restore-e2e-backend:local"
    STUB_TAG = "homecloud-restore-e2e-stub:local"

    @staticmethod
    def encode(obj):
        return json.dumps(obj, sort_keys=True).encode()

    @staticmethod
    def sha(data):
        return "sha256:" + hashlib.sha256(data).hexdigest()

    def fixture(self, modern=True):
        files = {}

        def add_blob(data):
            identity = self.sha(data)
            name = "blobs/sha256/" + identity.split(":", 1)[1]
            files[name] = data
            return {
                "digest": identity,
                "size": len(data),
            }, name

        docker_manifest = []
        index = []
        identities = []

        for tag in [self.BACKEND_TAG, self.STUB_TAG]:
            layer = ("fixture layer for " + tag).encode()
            layer_desc, layer_name = add_blob(layer)

            config = self.encode({
                "os": "linux",
                "architecture": "arm64",
                "rootfs": {
                    "type": "layers",
                    "diff_ids": [self.sha(layer)],
                },
            })

            config_desc, config_name = add_blob(config)

            native_desc, _ = add_blob(self.encode({
                "schemaVersion": 2,
                "config": config_desc,
                "layers": [layer_desc],
            }))

            native_desc["platform"] = {
                "os": "linux",
                "architecture": "arm64",
            }

            outer_desc, _ = add_blob(self.encode({
                "schemaVersion": 2,
                "manifests": [
                    native_desc,
                    {
                        "digest": "sha256:" + "a" * 64,
                        "size": 99,
                        "platform": {
                            "os": "unknown",
                            "architecture": "unknown",
                        },
                    },
                ],
            }))

            docker_manifest.append({
                "Config": config_name,
                "RepoTags": [tag],
                "Layers": [layer_name],
            })

            index.append(outer_desc)

            identities.append((
                outer_desc["digest"] if modern else config_desc["digest"],
                config_desc["digest"],
            ))

        files["manifest.json"] = self.encode(docker_manifest)

        if modern:
            files["index.json"] = self.encode({
                "schemaVersion": 2,
                "manifests": index,
            })

        return files, identities

    def execute(self, files, identities, platform="linux/arm64"):
        source = (
            ROOT / "scripts/ci/test-restore-e2e-local.sh"
        ).read_text()

        code = source.split(
            "<<'IMAGE_VERIFY_PY'\n", 1,
        )[1].split("\nIMAGE_VERIFY_PY", 1)[0]

        with tempfile.TemporaryDirectory(
            prefix="hc-image-transfer-test-",
        ) as directory:
            archive = Path(directory) / "fixture.tar"

            with tarfile.open(archive, "w") as writer:
                for name, data in files.items():
                    entry = tarfile.TarInfo(name)
                    entry.size = len(data)
                    writer.addfile(entry, io.BytesIO(data))

            return subprocess.run(
                [
                    sys.executable, "-B", "-c", code,
                    str(archive), platform,
                    identities[0][0],
                    identities[1][0],
                    self.STUB_TAG,
                ],
                cwd=ROOT,
                capture_output=True,
                text=True,
                timeout=10,
            )

    def test_classic_config_identity_is_preserved(self):
        files, identities = self.fixture(modern=False)
        result = self.execute(files, identities)

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            result.stdout.strip(),
            identities[0][1] + " " + identities[1][1],
        )

    def test_oci_index_resolves_native_config_and_ignores_attestation(self):
        files, identities = self.fixture()
        result = self.execute(files, identities)

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotEqual(identities[0][0], identities[0][1])

        self.assertEqual(
            result.stdout.strip(),
            identities[0][1] + " " + identities[1][1],
        )

    def test_wrong_outer_identity_is_rejected(self):
        files, identities = self.fixture()

        identities[0] = (
            "sha256:" + "f" * 64,
            identities[0][1],
        )

        result = self.execute(files, identities)

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("outer OCI descriptor not found", result.stderr)

    def test_wrong_native_platform_is_rejected(self):
        files, identities = self.fixture()
        result = self.execute(files, identities, "linux/amd64")

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("wrong config architecture", result.stderr)

    def test_tampered_config_is_rejected(self):
        files, identities = self.fixture()

        manifest = json.loads(files["manifest.json"])
        name = manifest[0]["Config"]

        config = json.loads(files[name])
        config["config"] = {"User": "0"}
        files[name] = self.encode(config)

        result = self.execute(files, identities)

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("config differ", result.stderr)

    def test_tampered_layer_is_rejected(self):
        files, identities = self.fixture()

        manifest = json.loads(files["manifest.json"])
        name = manifest[0]["Layers"][0]

        data = bytearray(files[name])
        data[0] ^= 1

        files[name] = bytes(data)

        result = self.execute(files, identities)

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("layer digest mismatch", result.stderr)

    def test_tampered_index_blob_is_rejected(self):
        files, identities = self.fixture()

        name = (
            "blobs/sha256/"
            + identities[0][0].split(":", 1)[1]
        )

        obj = json.loads(files[name])
        obj["extra"] = True

        files[name] = self.encode(obj)

        result = self.execute(files, identities)

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("descriptor digest mismatch", result.stderr)

    def test_missing_transport_tag_is_rejected(self):
        files, identities = self.fixture()

        manifest = json.loads(files["manifest.json"])
        manifest[0]["RepoTags"] = []
        files["manifest.json"] = self.encode(manifest)

        result = self.execute(files, identities)

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("exactly one Docker archive entry", result.stderr)

    def test_duplicate_transport_tag_is_rejected(self):
        files, identities = self.fixture()

        manifest = json.loads(files["manifest.json"])
        manifest.append(manifest[0])
        files["manifest.json"] = self.encode(manifest)

        result = self.execute(files, identities)

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("exactly one Docker archive entry", result.stderr)

    def test_stub_identity_is_independently_verified(self):
        files, identities = self.fixture()

        identities[1] = (
            "sha256:" + "e" * 64,
            identities[1][1],
        )

        result = self.execute(files, identities)

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("outer OCI descriptor not found", result.stderr)
        self.assertEqual(result.stdout, "")


if __name__ == "__main__":
    unittest.main()
