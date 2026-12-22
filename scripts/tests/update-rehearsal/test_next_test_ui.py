#!/usr/bin/env python3
"""Closed explicit signed TEST A -> current reviewed successor."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import types
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
h = types.SimpleNamespace(**runpy.run_path(str(HERE/'signed-guest-host.py')))
m = h.merge
g = types.SimpleNamespace(**runpy.run_path(str(HERE/'guest.py')))
MODE = m.NEXT_TEST_INTENT
F = 'a'*12
ENV = dict(GITHUB_ACTIONS='true', CI_RUNNER_KIND='github-hosted', RUNNER_OS='Linux', RUNNER_ARCH='X64',
           GITHUB_REPOSITORY='sv3t0v1k/homecloud', GITHUB_EVENT_NAME='workflow_dispatch',
           GITHUB_ACTOR='sv3t0v1k', GITHUB_TRIGGERING_ACTOR='sv3t0v1k', GITHUB_REF='refs/heads/main',
           GITHUB_REF_PROTECTED='true', HC_GUEST_INTENT=MODE)
T = {'tag':'test-'+m.NEXT_TEST_COMMIT, 'commit':m.NEXT_TEST_COMMIT, 'manifest':'b'*64}


class NextTestUi(unittest.TestCase):
    def test_locked_before_image_and_no_fallback_to_old_modes(self):
        for manifest in (None,m.PUBLISHED_A_MANIFEST,m.PUBLISHED_B_MANIFEST,
                         m.PRIOR_NEXT_TEST_MANIFEST,'0'*64):
            with patch.dict(os.environ,ENV,clear=True), patch.object(m,'NEXT_TEST_MANIFEST',manifest), \
                    patch.object(h.host,'image') as provision, self.assertRaisesRegex(ValueError,'not pinned'):
                h.run(MODE)
            provision.assert_not_called()
        for bad in (dict(ENV,GITHUB_REF='refs/heads/test'),dict(ENV,GITHUB_REF_PROTECTED='false'),
                    dict(ENV,GITHUB_TRIGGERING_ACTOR='someone-else'),
                    {k:v for k,v in ENV.items() if k != 'GITHUB_TRIGGERING_ACTOR'}):
            with self.assertRaises(ValueError):
                h.guard(bad,MODE)

    def test_signed_test_authority_has_no_release_or_injected_url(self):
        with patch.object(m,'NEXT_TEST_MANIFEST',T['manifest']), patch.object(m.subprocess,'run') as command:
            self.assertEqual(m.verify_next_test_target('/scratch/bootstrap.py'),T)
        argv = command.call_args.args[0]
        self.assertEqual(argv[-3:],[T['tag'],T['commit'],T['manifest']])
        self.assertIn("verify_test_lock",argv[4])
        self.assertIn("catalogue_entry'](channel='test'",argv[4])
        self.assertNotIn('verify_release_lock',argv[4])
        self.assertTrue(command.call_args.kwargs['check'])

    def test_bootstrap_fetches_immutable_a_and_chain_has_real_bridge(self):
        with patch.object(m,'NEXT_TEST_MANIFEST',T['manifest']), \
                patch.dict(g.MERGE.approved_next_test_target.__globals__,NEXT_TEST_MANIFEST=T['manifest']):
            plan = h.plan(F,MODE,m.PUBLISHED_A)
            g.validate_plan(plan)
            fetch = g.historical_fetch_command(plan)
            self.assertEqual(fetch[-3:],('test-'+m.PUBLISHED_A,m.PUBLISHED_A_MANIFEST,
                                          '/opt/hc-ui-update-'+F+'/repo'))
            self.assertIn('fetch_signed_test',fetch[4])
            with self.assertRaises(ValueError):
                g.validate_plan(dict(plan,target=m.PUBLISHED_B))
        objects = {
            m.PUBLISHED_A:(m.A_TREE,(m.PRE_TEST,m.A_HEAD)),
            m.PUBLISHED_B:(m.B_TREE,(m.PUBLISHED_A,m.B_HEAD)),
            m.PRIOR_NEXT_TEST_COMMIT:(m.PRIOR_NEXT_TEST_TREE,(m.PUBLISHED_B,m.PRIOR_NEXT_TEST_PR_HEAD)),
            m.NEXT_TEST_COMMIT:(m.NEXT_TEST_TREE,(m.PRIOR_NEXT_TEST_COMMIT,m.NEXT_TEST_PR_HEAD)),
        }
        def read(repo,*argv):
            tree,parents = objects[argv[-1]]
            return ('tree '+tree+'\n'+'\n'.join('parent '+x for x in parents)+'\n\nmessage').encode()
        with patch.object(m,'NEXT_TEST_MANIFEST',T['manifest']), patch.object(m,'git',side_effect=read), \
                patch.object(m,'fetch_tree') as fetch_tree, patch.object(m,'test_tip',return_value=T['commit']):
            self.assertEqual(m.admit_next_test_pair(Path('/isolated')),(m.PUBLISHED_A,m.NEXT_TEST_COMMIT))
            self.assertEqual(fetch_tree.call_count,5)
            for commit, invalid in (
                (m.NEXT_TEST_COMMIT, (m.NEXT_TEST_TREE,(m.PUBLISHED_B,m.NEXT_TEST_PR_HEAD))),
                (m.NEXT_TEST_COMMIT, (m.PRIOR_NEXT_TEST_TREE,(m.PRIOR_NEXT_TEST_COMMIT,m.NEXT_TEST_PR_HEAD))),
                (m.PRIOR_NEXT_TEST_COMMIT, (m.PRIOR_NEXT_TEST_TREE,(m.PUBLISHED_A,m.PRIOR_NEXT_TEST_PR_HEAD))),
            ):
                old = objects[commit]
                try:
                    objects[commit] = invalid
                    with self.assertRaises(ValueError):
                        m.admit_next_test_pair(Path('/isolated'))
                finally:
                    objects[commit] = old
            with patch.object(m,'test_tip',side_effect=[T['commit'],m.PRIOR_NEXT_TEST_COMMIT]), \
                    self.assertRaisesRegex(ValueError,'moved'):
                m.admit_next_test_pair(Path('/isolated'))

    def test_independent_host_receipt_needs_exact_one_queue_and_files(self):
        ready = [{'phase':'HOST_READY'}]
        proof = dict(phase='NEXT_TEST_UI_DONE',source=m.PUBLISHED_A,sourceId=m.PUBLISHED_A_MANIFEST,
                     target=T['commit'],targetId=T['manifest'],result='INSTALLED_UI',
                     files=h.FILE_CANARY_PASS,submissions=1,queued=True)
        with patch.object(m,'NEXT_TEST_MANIFEST',T['manifest']):
            self.assertEqual(h.accepted(proof,MODE,ready,None),m.PUBLISHED_A_MANIFEST)
            for bad in (dict(proof,queued=1),dict(proof,queued=False),dict(proof,submissions=True),
                        dict(proof,submissions=2),dict(proof,files='PASS'),dict(proof,target=m.PUBLISHED_B),
                        dict(proof,targetId=m.PUBLISHED_B_MANIFEST)):
                with self.assertRaises(ValueError):
                    h.accepted(bad,MODE,ready,None)

    def test_exact_pins(self):
        d=lambda p: hashlib.sha256(Path(p).read_bytes()).hexdigest()
        self.assertEqual(h.GUEST_PIN,d(HERE/'guest.py'))
        self.assertEqual(h.MERGE_PIN,d(HERE/'merge-evidence.py'))
        for label in ('browser.cjs','host-probe.py'):
            path, pin=h.TOOL_PINS[label]
            self.assertEqual(pin,d(h.REPO/path))
            self.assertEqual(pin,g.PIN[label])


if __name__ == '__main__':
    unittest.main()
