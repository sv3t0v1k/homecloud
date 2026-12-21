#!/usr/bin/env python3
"""Closed tests for exact already-published TEST observation; never boot or submit."""
import importlib.util
import json
from pathlib import Path
import subprocess as sp
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent

def load(name, file):
    s = importlib.util.spec_from_file_location(name, ROOT / file)
    m = importlib.util.module_from_spec(s)
    s.loader.exec_module(m)
    return m

m = load('historical_merge', 'merge-evidence.py')
g = load('historical_guest', 'guest.py')
h = load('historical_supervisor', 'signed-guest-host.py')
MODE = 'guest-observe-b'
A = 'f153b5680e8be2b7f2ac13a3df7ed41c16e21f48'
B = '0d853c2fb04774c44f8f4d1186b3fe15f9af9fdd'
A_ID = '44aabd45654d76fa5ed127d0f62bd132a9890f2736866facf32165ed183b0ab1'
B_ID = '103108204a660d3613dfbf5e7aa90501483fabab78aeec7613e6171335bd94ea'
REPO = Path('/fixture')

class HistoricalObserve(unittest.TestCase):
    def test_exact_historical_a_and_current_actual_b(self):
        with patch.object(m,'pull',return_value=A) as pull, patch.object(m,'fetch_tree') as fetch, \
             patch.object(m,'git',return_value=b'raw') as git, patch.object(m,'merge_parents') as parents, \
             patch.object(m,'admit',return_value=B) as admit:
            self.assertEqual(m.admit_published_pair(REPO),(A,B))
        pull.assert_called_once_with('A')
        fetch.assert_called_once_with(REPO,A,m.A_TREE)
        git.assert_called_once_with(REPO,'cat-file','-p',A)
        parents.assert_called_once_with(b'raw',m.A_TREE,(m.PRE_TEST,m.A_HEAD))
        admit.assert_called_once_with(REPO,'B',source=A,exact=B,prelaunch=False)
        for wrong in (None,B,'a'*40):
            with patch.object(m,'pull',return_value=wrong),patch.object(m,'admit') as admit,\
                 self.assertRaises((ValueError,m.Pending)):
                m.admit_published_pair(REPO)
            admit.assert_not_called()

    def test_fixed_signed_archival_fetch_cannot_select_another_source(self):
        p = h.plan('0123456789ab',MODE,A)
        argv = g.historical_fetch_command(p)
        self.assertEqual(argv[-3:],('test-'+A,A_ID,'/opt/hc-ui-update-0123456789ab/repo'))
        self.assertIn("m['fetch_signed_test']",argv[4])
        self.assertIn("m['trusted_test_public_key']()",argv[4])
        self.assertNotIn('--ref',argv)
        for changed in (dict(p, source=B),dict(p, mode='signed-ui'),dict(p, host='vm100'),dict(p,ssd=False)):
            with self.assertRaises(ValueError):
                g.historical_fetch_command(changed)

    def test_no_publication_gate_and_strict_zero_submission_proof(self):
        rows = [{'phase':'HOST_READY'}]
        self.assertEqual(h.phases(MODE),['HOST_READY','HISTORICAL_B_OBSERVED'])
        proof = dict(phase='HISTORICAL_B_OBSERVED',source=A,sourceId=A_ID,target=B,targetId=B_ID,submissions=0)
        self.assertEqual(h.accepted(proof,MODE,rows,None),A_ID)
        for x in (dict(proof,submissions=True),dict(proof,submissions=1),dict(proof,source=B),
                  dict(proof,target=m.B_HEAD),dict(proof,targetId=A_ID),dict(proof,phase='UI_DONE'),
                  dict(proof,phase='B_MERGED')):
            with self.assertRaises(ValueError):
                h.accepted(x,MODE,rows,None)
        self.assertNotEqual(h.ok_marker(MODE),h.ok_marker('signed-A-to-B'))

    def test_closed_browser_failure_never_exports_raw_values(self):
        valid = dict(result='FAILED',channel='test',mode='install',phase='await_host_terminal',
                     error='HOST_REFUSED_UPDATE',submissions=1,queueAcknowledged=True,secret='DO NOT LOG')
        make = lambda obj: sp.CalledProcessError(1, ['do-not-print'],output=json.dumps(obj).encode())
        allowed = g.closed_ui_refusal(make(valid),'install')
        self.assertEqual(allowed,('await_host_terminal','HOST_REFUSED_UPDATE',1,True))
        self.assertNotIn('DO NOT LOG', repr(allowed))
        for altered in (dict(valid,phase='secret'),dict(valid,submissions=True),dict(valid,submissions=0),
                        dict(valid,queueAcknowledged='false'),dict(valid,result='INSTALLED_UI'),
                        dict(valid,channel='release'),dict(valid,mode='observe')):
            self.assertIsNone(g.closed_ui_refusal(make(altered),'install'))
        self.assertIsNone(g.closed_ui_refusal(make(dict(valid,mode='observe')),'observe'))
        self.assertEqual(g.closed_ui_refusal(make(dict(valid,error='private text')),'install')[1],'OTHER')

    def test_rejects_receipt_mismatch_and_preserves_probe_stage(self):
        def fail(): raise PermissionError('SECRET')
        with self.assertRaises(PermissionError):
            g.await_candidate(fail,A_ID,A,B,1)
        self.assertEqual(g.STAGE,'SIGNED_PROBE')
        forged={'installed':{'format':'test-do-not-trust'}, 'candidate':None}
        with self.assertRaises((ValueError, KeyError)):
            g.await_candidate(lambda: forged,A_ID,A,B,1)
        self.assertEqual(g.STAGE,'SIGNED_RECEIPT')

    def test_native_signed_catalogue_drift_is_refused(self):
        entry={'tag':'test-'+B,'manifestSha256':B_ID}
        with patch.object(g,'official_entry',return_value=entry),patch.object(g.MERGE,'test_tip',return_value=B):
            self.assertEqual(g.published_b_entry(),entry)
        for tip,offer in ((A,entry),(B,dict(entry,tag='test-'+A)),(B,dict(entry,manifestSha256=A_ID))):
            with patch.object(g,'official_entry',return_value=offer),patch.object(g.MERGE,'test_tip',return_value=tip),                 self.assertRaises(ValueError):
                g.published_b_entry()

    def test_observer_uses_only_read_only_browser_and_rechecks_afterward(self):
        source={'version':'test-'+A,'commit':A,'manifestSha256':A_ID}
        readonly={'baseline':source,'origin':'https://hc-ui-update-0123456789ab.example.test:8443',
                  'fixtureId':'0123456789ab','channel':'test'}
        good=dict(result='PUBLISHED_B_OBSERVED',channel='test',mode='observe',baseline=A,target=B,
                  manifestSha256=B_ID,submissions=0,queueAcknowledged=False)
        root={'receipt':None}
        for bad in (None,dict(good,submissions=1),dict(good,queueAcknowledged=True),dict(good,result='INSTALLED_UI')):
            with patch.object(g,'await_candidate',return_value=B_ID),patch.object(g,'published_b_entry') as catalog,                 patch.object(g,'run_browser',return_value=bad or good) as browser,                 patch.object(g,'read_offer',return_value=B_ID),patch.object(g,'emit') as emit:
                if bad:
                    with self.assertRaises(ValueError):
                        g.observe_published_b(readonly,A_ID,'fixture-password',lambda:root)
                    emit.assert_not_called()
                else:
                    g.observe_published_b(readonly,A_ID,'fixture-password',lambda:root)
                    self.assertEqual(catalog.call_count,2)
                    emit.assert_called_once_with('HISTORICAL_B_OBSERVED',source=A,sourceId=A_ID,target=B,targetId=B_ID,submissions=0)
                self.assertEqual(browser.call_count,1)
                self.assertEqual(browser.call_args.args[0]['mode'],'observe')
                self.assertEqual(browser.call_args.args[1],'browser.cjs')

    def test_bounded_timeout_uses_closed_last_observation(self):
        a={'format':'homecloud-test-bundle-v1','channel':'test','repository':'sv3t0v1k/homecloud',
           'commit':A,'tag':'test-'+A,'manifest_sha256':A_ID}
        current={'format':'homecloud-release-candidate-v1','channel':'test','installedManifestSha256':A_ID,
                 'expiresAt':110,'status':'current','available':None}
        for record,label in ((None,'MISSING'),(current,'CURRENT'),(dict(current,expiresAt=99),'STALE'),
                             (dict(current,status='check_unavailable'),'UNAVAILABLE')):
            with patch.object(g.time,'monotonic',side_effect=[0,0,.2*60]),patch.object(g.time,'time',return_value=100),                 patch.object(g.time,'sleep'),self.assertRaises(ValueError):
                g.await_candidate(lambda:{'installed':a,'candidate':record},A_ID,A,B,1)
            self.assertEqual(g.STAGE,'OFFER_TIMEOUT_'+label)

    def test_diagnostic_rejects_duplicate_values_and_invalid_supervisor_counts(self):
        wire=b'{"result":"FAILED","channel":"test","mode":"observe","phase":"open_updates","error":"RUNNER_ERROR","queueAcknowledged":false,"submissions":1,"submissions":0}'
        self.assertIsNone(g.closed_ui_refusal(sp.CalledProcessError(1,[],output=wire),'observe'))
        history=[{'phase':'HOST_READY'}]
        row=dict(phase='STOP',stage='SIGNED_BROWSER',updatePhase='open_updates',kind='RUNNER_ERROR',submissions=0,queued=False)
        with self.assertRaisesRegex(ValueError,'admitted 0; queued 0'):
            h.accepted(row,MODE,history,None)
        for bad in (dict(row,submissions=1),dict(row,queued=True),dict(row,kind='unexpected text'),dict(row,updatePhase=[])):
            with self.assertRaisesRegex(ValueError,'malformed refusal'):
                h.accepted(bad,MODE,history,None)

if __name__ == '__main__':
    unittest.main(verbosity=2)
