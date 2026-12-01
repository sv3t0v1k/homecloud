#!/usr/bin/env python3
"""Negative HEAD/base binding cases for the PR candidate check."""
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('ci_v2_candidate', Path(__file__).with_name('ci-v2-candidate.py'))
candidate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(candidate)


class CandidateTests(unittest.TestCase):
    def setUp(self):
        self.head, self.base = 'a'*40, 'b'*40
        self.event = {'pull_request': {'head': {'sha': self.head}, 'base': {'sha': self.base}}}
        self.live = {'head': {'sha': self.head}, 'base': {'sha': self.base}}

    def check(self):
        return candidate.validate(self.event, self.live, self.head)

    def test_unchanged_candidate_passes(self):
        self.assertEqual(self.check(), {'head_sha': self.head, 'base_sha': self.base})

    def test_changed_head_or_base_blocks(self):
        for field in ('head', 'base'):
            with self.subTest(field=field):
                self.live[field]['sha'] = 'c'*40
                with self.assertRaisesRegex(ValueError, 'changed'):
                    self.check()
                self.live[field]['sha'] = self.head if field == 'head' else self.base

    def test_checkout_mismatch_blocks(self):
        with self.assertRaisesRegex(ValueError, 'changed'):
            candidate.validate(self.event, self.live, 'c'*40)

    def test_test_push_requires_live_head(self):
        event = {'ref': 'refs/heads/test', 'after': self.head}
        live = {'commit': {'sha': self.head}}
        self.assertEqual(candidate.validate_push(event, live, self.head, 'test')['head_sha'], self.head)
        live['commit']['sha'] = 'c'*40
        with self.assertRaisesRegex(ValueError, 'changed'):
            candidate.validate_push(event, live, self.head, 'test')
        live['commit']['sha'] = self.head
        with self.assertRaisesRegex(ValueError, 'branch'):
            candidate.validate_push(event, live, self.head, 'main')



    def test_manual_dispatch_exact_protected_head(self):
        event = {
            'ref': 'test',
            'inputs': {'commit': self.head},
        }
        live = {
            'protected': True,
            'commit': {'sha': self.head},
        }

        for ref in ('test', 'refs/heads/test'):
            event['ref'] = ref
            self.assertEqual(
                candidate.validate_dispatch(
                    event, live, self.head, 'test', self.head
                ),
                {'head_sha': self.head, 'branch': 'test'}
            )

    def test_manual_dispatch_rejects_source_mismatch(self):
        event = {
            'ref': 'test',
            'inputs': {'commit': self.head},
        }
        live = {
            'protected': True,
            'commit': {'sha': self.head},
        }

        for values in (
            ({**event, 'ref': 'main'}, live, self.head, 'test', self.head),
            (event, {**live, 'protected': False}, self.head, 'test', self.head),
            (event, {**live, 'commit': {'sha': self.base}}, self.head, 'test', self.head),
            (event, live, self.base, 'test', self.head),
            (event, live, self.head, 'main', self.head),
            (event, live, self.head, 'test', self.base),
            ({**event, 'inputs': {'commit': self.base}}, live, self.head, 'test', self.head),
        ):
            with self.subTest(values=values), self.assertRaises(ValueError):
                candidate.validate_dispatch(*values)

    def publication(self, run_id=123, **changes):
        item = dict(
            id=run_id,
            event='workflow_dispatch',
            head_branch='test',
            head_sha=self.head,
            path='.github/workflows/ci-v2-fast.yml',
            status='in_progress',
            conclusion=None,
        )
        item.update(changes)
        return item

    def inventory(self, *items):
        return {
            'workflow_runs': list(items),
            'total_count': len(items),
        }

    def check_publications(self, *items):
        return candidate.validate_publication_inventory(
            self.inventory(*items), self.head, '123'
        )

    def test_manual_publication_unique_run(self):
        self.assertEqual(
            self.check_publications(self.publication())['run_id'],
            '123'
        )

    def test_failed_previous_run_does_not_block_retry(self):
        self.check_publications(
            self.publication(),
            self.publication(
                124, status='completed', conclusion='failure'
            )
        )

    def test_duplicate_successful_publication_refused(self):
        for event in ('push', 'workflow_dispatch'):
            with self.subTest(event=event), self.assertRaisesRegex(
                ValueError, 'already published'
            ):
                self.check_publications(
                    self.publication(),
                    self.publication(
                        124, event=event,
                        status='completed', conclusion='success'
                    )
                )

    def test_incomplete_inventory_refused(self):
        inventory = self.inventory(self.publication())
        inventory['total_count'] = 2

        with self.assertRaisesRegex(ValueError, 'incomplete'):
            candidate.validate_publication_inventory(
                inventory, self.head, '123'
            )

    def test_missing_current_run_refused(self):
        with self.assertRaisesRegex(ValueError, 'current manual'):
            self.check_publications(self.publication(124))



    def terminal_inventory(self, **changes):
        item = dict(
            id=456,
            name='test-channel-2',
            expired=False,
            workflow_run={
                'id': 123,
                'head_sha': self.head,
            }
        )
        item.update(changes)
        return {'total_count': 1, 'artifacts': [item]}

    def check_terminal(self, inventory):
        return candidate.validate_terminal_artifact(
            inventory, self.head, '123', '2', '456'
        )

    def test_terminal_artifact_exact_identity(self):
        item = self.check_terminal(self.terminal_inventory())
        self.assertEqual(item['id'], 456)

    def test_terminal_artifact_substitutions_rejected(self):
        for changes in (
            {'id': 457},
            {'id': True},
            {'name': 'test-channel-1'},
            {'expired': True},
            {'expired': None},
            {'workflow_run': None},
            {'workflow_run': {
                'id': 124, 'head_sha': self.head,
            }},
            {'workflow_run': {
                'id': 123, 'head_sha': self.base,
            }},
        ):
            with self.subTest(changes=changes):
                with self.assertRaises(ValueError):
                    self.check_terminal(
                        self.terminal_inventory(**changes)
                    )

    def test_terminal_artifact_inventory_fail_closed(self):
        for count in (None, True, 0, 2, '1'):
            data = self.terminal_inventory()
            data['total_count'] = count
            with self.subTest(count=count):
                with self.assertRaises(ValueError):
                    self.check_terminal(data)

        missing = self.terminal_inventory()
        del missing['total_count']

        with self.assertRaises(ValueError):
            self.check_terminal(missing)

        duplicate = self.terminal_inventory()
        duplicate['artifacts'].append(
            dict(duplicate['artifacts'][0], id=999)
        )
        duplicate['total_count'] = 2

        with self.assertRaisesRegex(ValueError, 'ambiguous'):
            self.check_terminal(duplicate)

    def test_terminal_attempt_must_be_current(self):
        inventory = self.inventory(
            self.publication(run_attempt=2)
        )

        candidate.validate_publication_inventory(
            inventory, self.head, '123', '2'
        )

        for attempt in ('1', '3', '0', '', None):
            if attempt is None:
                continue
            with self.assertRaisesRegex(ValueError, 'attempt'):
                candidate.validate_publication_inventory(
                    inventory, self.head, '123', attempt
                )

        del inventory['workflow_runs'][0]['run_attempt']

        with self.assertRaisesRegex(ValueError, 'attempt'):
            candidate.validate_publication_inventory(
                inventory, self.head, '123', '2'
            )

    def test_terminal_head_move_and_unprotected_branch_rejected(self):
        event = {
            'ref': 'test',
            'inputs': {'commit': self.head},
        }

        for live in (
            {'protected': True, 'commit': {'sha': self.base}},
            {'protected': False, 'commit': {'sha': self.head}},
        ):
            with self.assertRaises(ValueError):
                candidate.validate_dispatch(
                    event, live, self.head, 'test', self.head
                )


if __name__ == '__main__':
    unittest.main()
