#!/usr/bin/env python3
"""Exercise the publication CLI with real release signatures and trust checks."""
import base64
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest


CI = Path(__file__).resolve().parent
USER_DEPLOY = CI.parents[1] / 'deploy' / 'user'
SIGNER = CI / 'sign-update-catalog.py'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


release_fixtures = load('release_fixtures', CI / 'test-release.py')
signing_fixtures = load('signing_fixtures', CI / 'test-release-sign.py')
catalog = load('catalog', USER_DEPLOY / 'release-catalog.py')
bootstrap = load('bootstrap', USER_DEPLOY / 'bootstrap.py')


class CatalogSigningTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.now = int(time.time())
        self.lock = root / 'release-lock.json'
        self.sig = root / 'release-lock.json.sig'
        self.output = root / 'catalog.json'
        self.key = root / 'public.b64'
        self.key.write_text(signing_fixtures.PUBLIC_B64 + '\n')
        self.value = self.manifest()
        self.sign_lock()

    def manifest(self):
        fixture = SimpleNamespace(commit='a' * 40)
        fixture.qualification = lambda: release_fixtures.ReleaseTests.qualification(fixture)
        value = release_fixtures.ReleaseTests.manifest(fixture)
        repository = 'sv3t0v1k/homecloud'
        value['repository'] = repository
        value['ci']['url'] = 'https://github.com/' + repository + '/actions/runs/1'
        for role, image in value['images'].items():
            image['repository'] = 'ghcr.io/' + repository + '/' + role
            image['provenance_verification']['repository'] = image['repository']
        return value

    def sign_lock(self):
        self.value['manifest_sha256'] = release_fixtures.r.identity(self.value)
        self.lock.write_text(json.dumps(self.value))
        result = signing_fixtures.run_release('sign-lock', '--lock', str(self.lock),
                                              '--signature', str(self.sig), '--public-key', str(self.key),
                                              private=signing_fixtures.PRIVATE_B64)
        self.assertEqual(result.returncode, 0, result.stderr)

    def sign(self, *args, sequence=20, channel='release', output=None, private=True, expiry=None):
        env = dict(os.environ)
        if private:
            env['RELEASE_SIGNING_PRIVATE_KEY_B64'] = signing_fixtures.PRIVATE_B64
        else:
            env.pop('RELEASE_SIGNING_PRIVATE_KEY_B64', None)
        result = subprocess.run(
            [sys.executable, '-B', str(SIGNER), '--channel', channel,
             '--sequence', str(sequence), '--issued-at', str(self.now),
             '--expires-at', str(self.now + 600 if expiry is None else expiry),
             '--public-key', str(self.key), '--output', str(output or self.output), *args],
            capture_output=True, text=True, env=env,
        )
        return result

    def parse(self, channel='release'):
        public = base64.b64decode(signing_fixtures.PUBLIC_B64)
        return catalog.parse_catalog(
            self.output.read_bytes(), lambda payload, sig: bootstrap.verify_signature(payload, sig, public),
            channel=channel, now=self.now,
        )[0]

    def test_release_envelope_matches_client_contract(self):
        result = self.sign('--lock', str(self.lock))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.parse(), {
            'format': 'homecloud-update-catalog-v1', 'channel': 'release',
            'sequence': 20, 'issuedAt': self.now, 'expiresAt': self.now + 600,
            'entries': [{'tag': 'v0.9.1-beta.1', 'manifestSha256': self.value['manifest_sha256']}],
        })

    def test_tampered_or_missing_lock_signature_blocks_publication(self):
        self.lock.write_bytes(self.lock.read_bytes() + b' ')
        self.assertNotEqual(self.sign('--lock', str(self.lock)).returncode, 0)
        self.sig.unlink()
        self.assertNotEqual(self.sign('--lock', str(self.lock)).returncode, 0)
        self.assertFalse(self.output.exists())

    def test_even_signed_unqualified_lock_is_rejected(self):
        self.value['production_qualification']['status'] = 'BLOCKED'
        self.sign_lock()
        self.assertNotEqual(self.sign('--lock', str(self.lock)).returncode, 0)
        self.assertFalse(self.output.exists())

    def test_revocation_is_explicit_and_channel_bound(self):
        self.assertNotEqual(self.sign().returncode, 0)
        self.assertNotEqual(self.sign('--lock', str(self.lock), '--revoke').returncode, 0)
        result = self.sign('--revoke', channel='test')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.parse(channel='test')['entries'], [])
        with self.assertRaises(catalog.CatalogInvalid):
            self.parse(channel='release')

    def test_previous_and_existing_output_are_both_monotonic(self):
        self.assertEqual(self.sign('--lock', str(self.lock)).returncode, 0)
        old = self.output.read_bytes()
        newer = self.output.with_name('newer.json')
        self.assertNotEqual(self.sign('--revoke', '--previous', str(self.output),
                                      sequence=20, output=newer).returncode, 0)
        self.assertNotEqual(self.sign('--revoke', sequence=19).returncode, 0)
        self.assertEqual(self.output.read_bytes(), old)
        result = self.sign('--revoke', '--previous', str(self.output), sequence=21, output=newer)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotEqual(self.sign('--revoke', '--previous', str(self.output),
                                      sequence=21, output=newer).returncode, 0)

    def test_bad_predecessor_cannot_be_used_to_reset_the_sequence(self):
        previous = self.output.with_name('previous.json')
        previous.write_text('{}')
        self.assertNotEqual(self.sign('--revoke', '--previous', str(previous)).returncode, 0)
        self.assertFalse(self.output.exists())

    def test_wrong_expiry_or_missing_private_key_does_not_replace_catalog(self):
        self.assertEqual(self.sign('--lock', str(self.lock)).returncode, 0)
        original = self.output.read_bytes()
        self.assertNotEqual(self.sign('--revoke', sequence=21, expiry=self.now - 1).returncode, 0)
        self.assertNotEqual(self.sign('--revoke', sequence=21, private=False).returncode, 0)
        self.assertEqual(self.output.read_bytes(), original)


if __name__ == '__main__':
    unittest.main()
