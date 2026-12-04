import base64
import hashlib
import json
import os
import tempfile
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path
import runpy
import unittest

MODULE = runpy.run_path(str(
    Path(__file__).with_name('test-bundle.py')
))

ARTIFACT = MODULE['runtime_artifact']
DIGEST = MODULE['digest']

REPO = 'ghcr.io/sv3t0v1k/homecloud/backend'
CONFIG = 'sha256:' + 'c' * 64


def encode(value):
    return json.dumps(value, sort_keys=True).encode()


class RuntimeEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.manifest = encode({
            'schemaVersion': 2,
            'mediaType':
                'application/vnd.oci.image.manifest.v1+json',
            'config': {
                'mediaType':
                    'application/vnd.oci.image.config.v1+json',
                'digest': CONFIG,
            },
            'layers': [],
        })

        self.platform = DIGEST(self.manifest)

        self.index = encode({
            'schemaVersion': 2,
            'mediaType':
                'application/vnd.oci.image.index.v1+json',
            'manifests': [{
                'digest': self.platform,
                'platform': {
                    'os': 'linux',
                    'architecture': 'amd64',
                },
            }],
        })

        self.reference = REPO + '@' + DIGEST(self.index)

        self.routes = {
            self.reference: self.index,
            REPO + '@' + self.platform: self.manifest,
        }

    def test_exact_index_platform_and_config(self):
        result = ARTIFACT(
            self.reference, self.platform, self.routes.__getitem__
        )

        self.assertEqual(result, {
            'reference': self.reference,
            'platform_digest': self.platform,
            'config_digest': CONFIG,
        })

    def test_direct_platform_manifest(self):
        result = ARTIFACT(
            REPO + '@' + self.platform,
            self.platform,
            self.routes.__getitem__,
        )
        self.assertEqual(result['config_digest'], CONFIG)

    def test_tampered_manifest_is_rejected(self):
        self.routes[REPO + '@' + self.platform] += b' '

        with self.assertRaisesRegex(ValueError, 'digest mismatch'):
            ARTIFACT(
                self.reference, self.platform,
                self.routes.__getitem__,
            )

    def test_wrong_platform_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'Platform manifest'):
            ARTIFACT(
                self.reference, 'sha256:' + 'd' * 64,
                self.routes.__getitem__,
            )

    def test_cli_newline_requires_matching_original_digest(self):
        self.routes[self.reference] += b'\n'

        self.assertEqual(
            ARTIFACT(
                self.reference, self.platform,
                self.routes.__getitem__,
            )['config_digest'],
            CONFIG,
        )

    def test_ambiguous_platform_is_rejected(self):
        value = json.loads(self.index)
        value['manifests'] *= 2

        raw = encode(value)
        reference = REPO + '@' + DIGEST(raw)
        self.routes[reference] = raw

        with self.assertRaisesRegex(ValueError, 'Platform manifest'):
            ARTIFACT(
                reference, self.platform,
                self.routes.__getitem__,
            )


class SignedBundleTests(unittest.TestCase):
    def setUp(self):
        self.release = MODULE['release']
        self.validate = MODULE['CATALOG']['validate_test_bundle']
        self.invalid = MODULE['CATALOG']['CatalogInvalid']
        self.required = MODULE['REQUIRED_SOURCE_PATHS']
        self.sign = MODULE['sign_test_bundle']

        commit = 'a' * 40
        tag = 'test-' + commit

        sources = {
            name: 'b' * 64 for name in self.required
        }
        sources[
            'backend/src/migrations/1746825000000-InitialSchema.ts'
        ] = 'b' * 64

        images = {}
        runtime = {}

        for role in ('backend', 'frontend'):
            repository = 'ghcr.io/sv3t0v1k/homecloud/' + role

            images[role] = {
                'repository': repository,
                'digest': 'sha256:' + 'c' * 64,
                'platform_digest': 'sha256:' + 'd' * 64,
                'statement_digest': 'sha256:' + 'e' * 64,
                'revision': commit,
                'version': tag,
            }

            runtime[role] = {
                'reference': repository + '@' + images[role]['digest'],
                'platform_digest': images[role]['platform_digest'],
                'config_digest': 'sha256:' + 'f' * 64,
            }

        for role in ('postgres', 'ingress'):
            platform = 'sha256:' + '1' * 64

            runtime[role] = {
                'reference': (
                    'ghcr.io/sv3t0v1k/homecloud-' + role
                    + '@' + platform
                ),
                'platform_digest': platform,
                'config_digest': 'sha256:' + '2' * 64,
            }

        self.value = {
            'format': 'homecloud-test-bundle-v1',
            'channel': 'test',
            'tag': tag,
            'commit': commit,
            'repository': 'sv3t0v1k/homecloud',
            'platform': 'linux/amd64',
            'images': images,
            'runtime': runtime,
            'source_files': sources,
            'schema_migrations': [
                'InitialSchema1746825000000',
            ],
            'ci': {
                'run_id': '10',
                'attempt': '1',
                'workflow': 'ci-v2-fast.yml',
            },
            'test_manifest_sha256': '3' * 64,
            'deployment_status': 'NOT_DEPLOYED',
        }

        self.rehash()

        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)

        self.path = root / 'test-bundle.json'
        self.signature = root / 'test-bundle.json.sig'
        self.public = root / 'test-public.b64'

        fixture = runpy.run_path(str(
            Path(__file__).with_name('test-release-sign.py')
        ))

        self.private = fixture['PRIVATE_B64']
        self.public.write_text(fixture['PUBLIC_B64'] + '\n')
        self.path.write_text(json.dumps(self.value))

    def rehash(self):
        self.value['manifest_sha256'] = (
            self.release.identity(self.value)
        )

    def test_valid_test_bundle(self):
        self.assertEqual(
            self.validate(
                self.value, required_sources=self.required,
            ),
            self.value,
        )

    def test_release_channel_is_rejected(self):
        self.value['channel'] = 'release'
        self.rehash()

        with self.assertRaises(self.invalid):
            self.validate(self.value)

    def test_missing_source_is_rejected(self):
        self.value['source_files'].pop(
            'deploy/user/update-worker.py'
        )
        self.rehash()

        with self.assertRaises(self.invalid):
            self.validate(
                self.value, required_sources=self.required,
            )

    def test_runtime_substitution_is_rejected(self):
        self.value['runtime']['backend']['platform_digest'] = (
            'sha256:' + '7' * 64
        )
        self.rehash()

        with self.assertRaises(self.invalid):
            self.validate(self.value)

    def test_migration_substitution_is_rejected(self):
        self.value['schema_migrations'] = ['OtherMigration']
        self.rehash()

        with self.assertRaises(self.invalid):
            self.validate(self.value)

    def test_checksum_substitution_is_rejected(self):
        self.value['manifest_sha256'] = '0' * 64

        with self.assertRaises(self.invalid):
            self.validate(self.value)

    def test_signing_uses_only_test_private_key(self):
        with patch.dict(os.environ, {
            'TEST_SIGNING_PRIVATE_KEY_B64': self.private,
            'RELEASE_SIGNING_PRIVATE_KEY_B64': 'INVALID',
        }):
            self.sign(
                self.path, self.signature, self.public,
            )

        self.assertTrue(self.signature.is_file())

        self.release.verify_lock_sig(SimpleNamespace(
            lock=self.path,
            signature=self.signature,
            public_key=self.public,
        ))

    def test_missing_test_secret_cannot_use_release_secret(self):
        with patch.dict(os.environ, {
            'RELEASE_SIGNING_PRIVATE_KEY_B64': self.private,
        }):
            os.environ.pop('TEST_SIGNING_PRIVATE_KEY_B64', None)

            with self.assertRaises(ValueError):
                self.sign(
                    self.path, self.signature, self.public,
                )

        self.assertFalse(self.signature.exists())

    def test_release_public_key_is_rejected(self):
        public = (
            MODULE['ROOT'] / 'deploy/user/release-public.b64'
        )

        with self.assertRaisesRegex(
            ValueError, 'must not use the RELEASE key'
        ):
            self.sign(self.path, self.signature, public)

        self.assertFalse(self.signature.exists())



    def bootstrap_fixture(self):
        module = runpy.run_path(str(
            MODULE['ROOT'] / 'deploy/user/test_bootstrap.py'
        ))

        bootstrap = module['bootstrap']

        files = {
            name: ('fixture:' + name).encode()
            for name in self.value['source_files']
        }

        files['deploy/user/release-public.b64'] = (
            MODULE['ROOT'] / 'deploy/user/release-public.b64'
        ).read_bytes()

        self.value['source_files'] = {
            name: hashlib.sha256(data).hexdigest()
            for name, data in files.items()
        }

        self.rehash()

        self.path.write_text(json.dumps(self.value))

        with patch.dict(os.environ, {
            'TEST_SIGNING_PRIVATE_KEY_B64': self.private,
        }):
            self.sign(
                self.path, self.signature, self.public,
            )

        public_der = base64.b64decode(
            self.public.read_text().strip()
        )

        commit = self.value['commit']

        prefix = (
            bootstrap.CATALOG_BASE
            + 'test/' + commit + '/'
        )

        archive_url = bootstrap.CODELOAD + commit

        routes = {
            prefix + 'test-bundle.json':
                self.path.read_bytes(),

            prefix + 'test-bundle.json.sig':
                self.signature.read_bytes(),

            archive_url: module['make_tarball'](
                files, prefix='homecloud-' + commit + '/',
            ),
        }

        return bootstrap, public_der, routes, archive_url

    def test_bootstrap_fetches_and_verifies_exact_test_commit(self):
        bootstrap, public_der, routes, _ = (
            self.bootstrap_fixture()
        )

        with tempfile.TemporaryDirectory() as directory, \
                patch.object(
                    bootstrap,
                    'assert_trusted_release_destination',
                ):
            directory = str(Path(directory).resolve())
            result = bootstrap.fetch_signed_test(
                self.value['tag'],
                directory,
                public_der,
                expected_identity=self.value['manifest_sha256'],
                fetch=routes.__getitem__,
            )

            self.assertEqual(
                result['tag'], self.value['tag'],
            )

            self.assertEqual(
                bootstrap.verify_local_release(
                    directory, test_public_der=public_der,
                ),
                result,
            )

            # TEST evidence is not admissible as RELEASE.
            with self.assertRaises(bootstrap.Failure):
                bootstrap.verify_local_release(directory)

    def test_test_catalogue_mismatch_refused_before_archive(self):
        bootstrap, public_der, routes, archive_url = (
            self.bootstrap_fixture()
        )

        requested = []

        def fetch(url):
            requested.append(url)
            return routes[url]

        with tempfile.TemporaryDirectory() as directory, \
                patch.object(
                    bootstrap,
                    'assert_trusted_release_destination',
                ):
            directory = str(Path(directory).resolve())
            with self.assertRaisesRegex(
                bootstrap.Failure,
                'каталог и манифест различаются',
            ):
                bootstrap.fetch_signed_test(
                    self.value['tag'],
                    directory,
                    public_der,
                    expected_identity='0' * 64,
                    fetch=fetch,
                )

            self.assertEqual(list(Path(directory).iterdir()), [])

        self.assertNotIn(archive_url, requested)
        self.assertEqual(len(requested), 2)
        self.assertTrue(
            requested[0].endswith('/test-bundle.json')
        )
        self.assertTrue(
            requested[1].endswith('/test-bundle.json.sig')
        )

    def test_test_lock_rejects_release_trust_anchor(self):
        bootstrap, _, _, _ = self.bootstrap_fixture()

        with self.assertRaisesRegex(
            bootstrap.Failure, 'отдельный доверенный ключ',
        ):
            bootstrap.verify_test_lock(
                self.path.read_bytes(),
                self.signature.read_bytes(),
                bootstrap.trusted_public_key(),
            )

    def test_test_catalogue_uses_separate_signature(self):
        bootstrap, public_der, _, _ = (
            self.bootstrap_fixture()
        )

        now = 2000000000

        payload = json.dumps({
            'format': 'homecloud-update-catalog-v1',
            'channel': 'test',
            'sequence': 1,
            'issuedAt': now - 60,
            'expiresAt': now + 600,
            'entries': [{
                'tag': self.value['tag'],
                'manifestSha256': self.value['manifest_sha256'],
            }],
        }).encode()

        fixture = runpy.run_path(str(
            MODULE['ROOT'] / 'deploy/user/test_bootstrap.py'
        ))

        envelope = json.dumps({
            'payload': base64.b64encode(payload).decode(),
            'signature': fixture['openssl_sign'](payload),
        }).encode()

        def fetch(url):
            self.assertEqual(
                url, bootstrap.CATALOG_BASE + 'test.json'
            )
            return envelope

        with patch.object(bootstrap.time, 'time', return_value=now):
            entry = bootstrap.catalogue_entry(
                fetch, channel='test',
                test_public_der=public_der,
            )

        self.assertEqual(entry['tag'], self.value['tag'])

        with self.assertRaises(bootstrap.Failure):
            bootstrap.catalogue_entry(
                fetch, channel='test',
            )



    def worker_module(self):
        return runpy.run_path(str(
            MODULE['ROOT'] / 'deploy/user/update-worker.py'
        ))

    def test_worker_accepts_test_only_in_test_channel(self):
        worker = self.worker_module()

        worker['validate_lock'](
            self.value, channel='test',
        )

        with self.assertRaises(worker['Refusal']):
            worker['validate_lock'](
                self.value, channel='release',
            )

    def test_worker_validator_matches_catalogue_validator(self):
        import ast

        root = MODULE['ROOT']
        bodies = []

        for name in ('release-catalog.py', 'update-worker.py'):
            path = root / 'deploy/user' / name

            node = next(
                item for item in ast.parse(path.read_text()).body
                if isinstance(item, ast.FunctionDef)
                and item.name == 'validate_test_bundle'
            )

            bodies.append(ast.dump(node))

        self.assertEqual(*bodies)

    def test_worker_selects_test_without_semantic_version(self):
        worker = self.worker_module()

        entry = {
            'tag': 'test-' + 'b' * 40,
            'manifestSha256': 'c' * 64,
        }

        catalog = {
            'channel': 'test',
            'entries': [entry],
        }

        self.assertEqual(
            worker['highest_release'](catalog, self.value),
            entry,
        )

        catalog['entries'] = []
        self.assertIsNone(
            worker['highest_release'](catalog, self.value)
        )

        catalog['channel'] = 'release'

        with self.assertRaises(worker['Refusal']):
            worker['highest_release'](catalog, self.value)

    def test_worker_refuses_old_test_publication(self):
        import copy

        worker = self.worker_module()
        candidate = copy.deepcopy(self.value)

        candidate['commit'] = 'b' * 40
        candidate['tag'] = 'test-' + candidate['commit']

        candidate['ci']['run_id'] = '11'

        worker['check_candidate_order'](
            self.value, candidate, 'test',
        )

        candidate['ci']['run_id'] = '9'

        with self.assertRaises(worker['Refusal']):
            worker['check_candidate_order'](
                self.value, candidate, 'test',
            )

    def test_test_compose_binds_all_four_runtime_references(self):
        compatibility = runpy.run_path(str(
            MODULE['ROOT'] / 'deploy/user/update-compatibility.py'
        ))

        refs = {
            role: self.value['runtime'][artifact]['reference']
            for role, artifact in (
                ('db', 'postgres'),
                ('backend', 'backend'),
                ('frontend', 'frontend'),
                ('ingress', 'ingress'),
            )
        }

        compatibility['check_qualified_refs'](
            refs, refs, self.value,
        )

        changed = dict(refs)
        changed['db'] = (
            'ghcr.io/sv3t0v1k/foreign@sha256:' + '9' * 64
        )

        with self.assertRaises(compatibility['Incompatible']):
            compatibility['check_qualified_refs'](
                refs, changed, self.value,
            )



    def test_missing_test_trust_anchor_fails_closed(self):
        module = runpy.run_path(str(
            MODULE['ROOT'] / 'deploy/user/test_bootstrap.py'
        ))
        bootstrap = module['bootstrap']

        with patch.object(
            bootstrap, 'TRUSTED_TEST_PUBLIC_B64', '',
        ):
            with self.assertRaises(bootstrap.Failure):
                bootstrap.trusted_test_public_key()

    def test_cli_routes_test_to_test_verifier(self):
        bootstrap, public_der, routes, _ = (
            self.bootstrap_fixture()
        )

        entry = {
            'tag': self.value['tag'],
            'manifestSha256': self.value['manifest_sha256'],
        }

        with tempfile.TemporaryDirectory() as directory, \
                patch.object(
                    bootstrap, 'TRUSTED_TEST_PUBLIC_B64',
                    base64.b64encode(public_der).decode(),
                ), patch.object(
                    bootstrap, 'catalogue_entry',
                    return_value=entry,
                ) as select, patch.object(
                    bootstrap, 'real_fetch',
                    side_effect=routes.__getitem__,
                ), patch.object(
                    bootstrap, 'assert_trusted_release_destination',
                ):

            directory = str(Path(directory).resolve())

            self.assertEqual(bootstrap.main([
                'fetch', '--latest-test', '--dest', directory,
            ]), 0)

            self.assertEqual(
                select.call_args.kwargs['test_public_der'],
                public_der,
            )

            self.assertEqual(bootstrap.main([
                'verify-local', '--repo-dir', directory,
                '--channel', 'test',
            ]), 0)

            self.assertNotEqual(bootstrap.main([
                'verify-local', '--repo-dir', directory,
                '--channel', 'release',
            ]), 0)



if __name__ == '__main__':
    unittest.main()
