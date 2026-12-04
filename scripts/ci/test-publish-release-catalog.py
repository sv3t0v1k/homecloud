import runpy
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

MODULE = runpy.run_path(str(
    Path(__file__).with_name('publish-release-catalog.py')
))

PLAN = MODULE['scheduled_entries']
NOW = 2000000000

OLD = {
    'tag': 'v0.9.0-beta.8',
    'manifestSha256': 'a' * 64,
}

NEW = {
    'tag': 'v0.9.0-beta.9',
    'manifestSha256': 'b' * 64,
}

ASSETS = [
    {'name': name}
    for name in (
        'release-lock.json',
        'release-lock.json.sig',
        'upgrade-bootstrap.py',
        'upgrade-bootstrap.py.sig',
    )
]


class PublicationTests(unittest.TestCase):
    def plan(self, previous, latest, result):
        discover = Mock(return_value=latest)
        verify = Mock(return_value=result)

        with patch.dict(PLAN.__globals__, {
            'latest_published_release': discover,
            'read_published_release': verify,
        }):
            entries = PLAN(previous, None, NOW)

        return entries, discover, verify

    def test_missed_event_publishes_new_release(self):
        previous = {
            'entries': [OLD],
            'expiresAt': NOW + 20 * 86400,
        }

        entries, _, verify = self.plan(
            previous,
            {'tag_name': NEW['tag'], 'assets': ASSETS},
            NEW,
        )

        self.assertEqual(entries, [NEW])
        verify.assert_called_once_with(NEW['tag'], None)

    def test_initial_catalogue_recovers_missed_event(self):
        entries, _, _ = self.plan(
            None,
            {'tag_name': NEW['tag'], 'assets': ASSETS},
            NEW,
        )
        self.assertEqual(entries, [NEW])

    def test_fresh_catalogue_is_not_rewritten(self):
        entries, _, verify = self.plan(
            {'entries': [OLD], 'expiresAt': NOW + 20 * 86400},
            {'tag_name': OLD['tag']},
            OLD,
        )
        self.assertIsNone(entries)
        verify.assert_not_called()

    def test_expiring_catalogue_is_revalidated(self):
        entries, _, verify = self.plan(
            {'entries': [OLD], 'expiresAt': NOW + 86400},
            {'tag_name': OLD['tag']},
            OLD,
        )
        self.assertEqual(entries, [OLD])
        verify.assert_called_once_with(OLD['tag'], None)

    def test_revocation_is_not_reversed_by_schedule(self):
        entries, discover, verify = self.plan(
            {'entries': [], 'expiresAt': NOW + 86400},
            {'tag_name': NEW['tag'], 'assets': ASSETS},
            NEW,
        )
        self.assertIsNone(entries)
        discover.assert_not_called()
        verify.assert_not_called()

    def test_legacy_release_cannot_bootstrap_catalogue(self):
        entries, _, verify = self.plan(
            None,
            {'tag_name': OLD['tag'], 'assets': []},
            OLD,
        )
        self.assertIsNone(entries)
        verify.assert_not_called()

    def test_new_incomplete_release_is_refused(self):
        with self.assertRaises(ValueError):
            self.plan(
                {'entries': [OLD], 'expiresAt': NOW + 86400},
                {'tag_name': NEW['tag'], 'assets': []},
                NEW,
            )


if __name__ == '__main__':
    unittest.main()
