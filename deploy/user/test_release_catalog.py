#!/usr/bin/env python3
"""Exercise the signed catalogue and its persistent replay protection."""
import base64
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

from test_bootstrap import FOREIGN_PRIVATE_DER, PUBLIC_B64, bootstrap, openssl_sign


SPEC = importlib.util.spec_from_file_location(
    'release_catalog', Path(__file__).with_name('release-catalog.py'))
catalog = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(catalog)

NOW = 1_796_201_200
RELEASE = {'tag': 'v0.9.0-beta.9', 'manifestSha256': 'a' * 64}
OTHER = {'tag': 'v0.9.0-beta.10', 'manifestSha256': 'b' * 64}
TEST = {'tag': 'test-' + 'c' * 40, 'manifestSha256': 'd' * 64}


def signed_json(payload, private_key=None):
    signature = openssl_sign(payload) if private_key is None else openssl_sign(payload, private_key)
    return json.dumps({'payload': base64.b64encode(payload).decode('ascii'),
                       'signature': signature}).encode('ascii')


def signed_catalog(*, private_key=None, **changes):
    body = {'format': 'homecloud-update-catalog-v1', 'channel': 'release',
            'sequence': 20, 'issuedAt': NOW - 60, 'expiresAt': NOW + 600,
            'entries': [RELEASE]}
    body.update(changes)
    return signed_json(json.dumps(body).encode('ascii'), private_key)


def verify(payload, signature):
    bootstrap.verify_signature(payload, signature, base64.b64decode(PUBLIC_B64))


def transport_unavailable():
    raise catalog.CatalogUnavailable('network unavailable')


class CatalogTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'release.json'

    def load(self, response, **options):
        options = {'channel': 'release', 'now': NOW, **options}
        fetch = response if callable(response) else lambda: response
        return catalog.load_catalog(fetch, verify, self.path, **options)

    def test_release_is_verified_and_cached_for_transport_errors(self):
        envelope = signed_catalog()
        self.assertEqual(self.load(envelope)['entries'], [RELEASE])
        self.assertEqual(self.path.read_bytes(), envelope)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.load(transport_unavailable)['sequence'], 20)

    def test_missing_and_expired_cache_cannot_offer_a_version(self):
        with self.assertRaises(catalog.CatalogUnavailable):
            self.load(transport_unavailable)
        self.load(signed_catalog())
        with self.assertRaises(catalog.CatalogUnavailable):
            self.load(transport_unavailable, now=NOW + 600)
        with self.assertRaises(catalog.CatalogInvalid):
            self.load(signed_catalog(), now=NOW + 600)

    def test_expiry_is_checked_after_the_transport_attempt(self):
        envelope = signed_catalog()
        self.load(envelope)
        for reply, error in ((lambda: envelope, catalog.CatalogInvalid),
                             (transport_unavailable, catalog.CatalogUnavailable)):
            current_time = NOW

            def slow_transport():
                nonlocal current_time
                current_time = NOW + 600
                return reply()

            with self.subTest(error=error.__name__), self.assertRaises(error):
                self.load(slow_transport, now=lambda: current_time)

    def test_replay_is_rejected_after_cache_expiry_without_overwriting_watermark(self):
        self.load(signed_catalog())
        with self.assertRaises(catalog.CatalogInvalid):
            self.load(signed_catalog(sequence=19, expiresAt=NOW + 900), now=NOW + 650)
        self.assertEqual(self.load(signed_catalog(sequence=21, expiresAt=NOW + 900),
                                   now=NOW + 650)['sequence'], 21)

    def test_equivocation_at_current_sequence_is_rejected(self):
        original = signed_catalog()
        self.load(original)
        self.assertEqual(self.load(original)['entries'], [RELEASE])
        with self.assertRaises(catalog.CatalogInvalid):
            self.load(signed_catalog(entries=[OTHER]))
        self.assertEqual(self.load(transport_unavailable)['entries'], [RELEASE])

    def test_bad_online_evidence_does_not_fall_back_to_good_cache(self):
        self.load(signed_catalog())
        for bad in (signed_catalog(sequence=21, private_key=FOREIGN_PRIVATE_DER),
                    b'invalid json', b' ' * 65_537):
            with self.subTest(bad=bad[:20]), self.assertRaises(catalog.CatalogInvalid):
                self.load(bad)
        self.assertEqual(self.load(transport_unavailable)['sequence'], 20)

    def test_cache_cannot_be_substituted_with_symlink(self):
        target = self.path.with_name('other.json')
        target.write_bytes(signed_catalog())
        self.path.symlink_to(target)
        with self.assertRaises(catalog.CatalogInvalid):
            self.load(signed_catalog(sequence=21))
        self.assertTrue(self.path.is_symlink())

    def test_signed_channel_is_enforced(self):
        test = signed_catalog(channel='test', entries=[TEST])
        with self.assertRaises(catalog.CatalogInvalid):
            self.load(test)
        self.assertEqual(self.load(test, channel='test')['entries'], [TEST])

    def test_release_tag_is_rejected_in_test_catalogue(self):
        with self.assertRaises(catalog.CatalogInvalid):
            self.load(
                signed_catalog(channel='test', entries=[RELEASE]),
                channel='test',
            )

    def test_test_catalogue_refuses_ambiguous_candidates(self):
        another = {
            'tag': 'test-' + 'e' * 40,
            'manifestSha256': 'f' * 64,
        }

        with self.assertRaises(catalog.CatalogInvalid):
            self.load(
                signed_catalog(
                    channel='test',
                    entries=[TEST, another],
                ),
                channel='test',
            )

    def test_empty_test_catalogue_supports_revocation(self):
        result = self.load(
            signed_catalog(channel='test', entries=[]),
            channel='test',
        )
        self.assertEqual(result['entries'], [])

    def test_catalogue_rejects_bad_signed_values(self):
        for values in ({'sequence': True}, {'sequence': 2**53},
                       {'issuedAt': NOW + 301}, {'expiresAt': NOW + 31 * 86400},
                       {'entries': [RELEASE, RELEASE]}, {'entries': [TEST]},
                       {'entries': [{'tag': '../releases', 'manifestSha256': 'a' * 64}]},
                       {'entries': [{'tag': RELEASE['tag'], 'manifestSha256': 'a' * 64,
                                     'url': 'https://other.invalid'}]}):
            with self.subTest(values=values), self.assertRaises(catalog.CatalogInvalid):
                self.load(signed_catalog(**values))

    def test_signed_json_with_duplicate_keys_is_rejected(self):
        envelope = signed_catalog()
        payload = base64.b64decode(json.loads(envelope)['payload'])
        duplicate = payload.replace(b'"sequence": 20', b'"sequence": 19, "sequence": 20')
        with self.assertRaises(catalog.CatalogInvalid):
            self.load(signed_json(duplicate))

    def test_empty_new_catalogue_revokes_before_cache_fallback(self):
        self.load(signed_catalog())
        self.assertEqual(self.load(signed_catalog(sequence=21, entries=[]))['entries'], [])
        self.assertEqual(self.load(transport_unavailable)['entries'], [])


if __name__ == '__main__':
    unittest.main()
