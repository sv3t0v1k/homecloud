#!/usr/bin/env python3
"""Offline contracts for a fresh historical signed TEST update; never provision or submit."""
from contextlib import ExitStack
from datetime import datetime, timezone
from pathlib import Path
import json
import runpy
import subprocess as sp
import tempfile
import time
import unittest
from unittest.mock import patch

support = runpy.run_path(str(Path(__file__).with_name("test_historical_observe.py")))
A, A_ID, B, B_ID, g, h = (support[k] for k in ("A", "A_ID", "B", "B_ID", "g", "h"))

MODE = 'guest-install-b'
BOOT = '01234567-89ab-cdef-0123-456789abcdef'
FID = '0123456789ab'
ORIGIN = 'https://hc-ui-update-'+FID+'.example.test:8443'
FILE_PROOF = 'STOCK_FILE_CONTINUITY_VERIFIED'

def state(commit, ident, *, updated=False, fresh=True):
    lock=dict(format='homecloud-test-bundle-v1', repository='sv3t0v1k/homecloud', channel='test',
              commit=commit, tag='test-'+commit, manifest_sha256=ident)
    candidate=dict(format='homecloud-release-candidate-v1', channel='test', installedManifestSha256=ident,
                   expiresAt=int(time.time())+60, status='available',
                   available=dict(version='test-'+B,gitSha=B,manifestSha256=B_ID))
    receipt=dict(format='homecloud-update-status-v1', status='INSTALLED', phase='COMPLETE',
                 manifestSha256=B_ID, updatedAt=datetime.fromtimestamp(time.time()-(0 if fresh else 60),timezone.utc).isoformat()) if updated else None
    return dict(format='homecloud-ui-update-proof-v1',installed=lock,
                candidate=None if updated else candidate,receipt=receipt)

READONLY = dict(origin=ORIGIN, fixtureId=FID, channel='test',
                baseline=dict(version='test-'+A,commit=A,manifestSha256=A_ID))
REPORT = dict(result='INSTALLED_UI',phase='complete',channel='test',mode='install',historicalInstall=True,
              baseline=A,target=B,manifestSha256=B_ID,submissions=1,queueAcknowledged=True,files=FILE_PROOF)
EVENT = dict(phase='HISTORICAL_UI_DONE',source=A,sourceId=A_ID,target=B,targetId=B_ID,submissions=1,
             queued=True,result='INSTALLED_UI',files=FILE_PROOF)

class HistoricalInstall(unittest.TestCase):
    def plan(self):
        return h.plan(FID,MODE,A)

    def test_exact_fresh_archival_source_and_separate_b_target(self):
        p = self.plan()
        self.assertEqual(p['mode'],'install-published-b')
        self.assertEqual(p['target'],B)
        g.validate_plan(p)
        self.assertEqual(g.historical_fetch_command(p)[-3:],('test-'+A,A_ID,'/opt/hc-ui-update-'+FID+'/repo'))
        for wrong in (dict(p,target=g.MERGE.B_HEAD),dict(p,source=B),dict(p,ssd=False)):
            with self.assertRaises(ValueError):
                g.historical_fetch_command(wrong)

    def test_permit_is_exclusive_bound_to_boot_and_unavailable_in_observer(self):
        with tempfile.TemporaryDirectory() as tmp:
            permit = Path(tmp)/'permit'
            with patch.object(g,'INSTALL_PERMIT',permit),patch.object(g.os,'geteuid',return_value=0):
                with self.assertRaises(ValueError):
                    g.issue_historical_install_permit(h.plan(FID,'guest-observe-b',A),BOOT)
                self.assertFalse(permit.exists())
                g.issue_historical_install_permit(self.plan(),BOOT)
                self.assertEqual(permit.stat().st_mode & 0o777,0o444)
                self.assertEqual(json.loads(permit.read_text()),
                   dict(format='homecloud-ci-historical-install-v1',fixtureId=FID,bootId=BOOT,
                        source=A,sourceId=A_ID,target=B,targetId=B_ID))
                with self.assertRaises(FileExistsError):
                    g.issue_historical_install_permit(self.plan(),BOOT)

    def test_guest_calls_browser_once_after_real_offer_receipt_and_finishes_only_with_independent_native_receipt(self):
        for expected, report, before, after in (
            ('success',REPORT,state(A,A_ID),state(B,B_ID,updated=True)),
            ('report',dict(REPORT,queueAcknowledged=False),state(A,A_ID),state(B,B_ID,updated=True)),
            ('report',dict(REPORT,submissions=2),state(A,A_ID),state(B,B_ID,updated=True)),
            ('report',dict(REPORT,result='PUBLISHED_B_OBSERVED'),state(A,A_ID),state(B,B_ID,updated=True)),
            ('report',dict(REPORT,files=None),state(A,A_ID),state(B,B_ID,updated=True)),
            ('terminal',REPORT,state(A,A_ID),state(B,B_ID,updated=True,fresh=False)),
            ('terminal',REPORT,state(A,A_ID),state(A,A_ID,updated=True)),
            ('busy',REPORT,dict(state(A,A_ID),receipt={}),state(B,B_ID,updated=True)),
        ):
            with self.subTest(expected=expected,report=report,after=after['installed']),ExitStack() as stack:
                p=self.plan()
                catalogue=stack.enter_context(patch.object(g,'published_b_entry'))
                manifest=stack.enter_context(patch.object(g,'verify_published_b_bundle'))
                permit=stack.enter_context(patch.object(g,'issue_historical_install_permit'))
                browser=stack.enter_context(patch.object(g,'run_browser',return_value=report))
                emit=stack.enter_context(patch.object(g,'emit'))
                call=lambda:g.install_published_b(p,READONLY,A_ID,'fixture-password',iter([before,before,after]).__next__,BOOT)
                if expected == 'busy':
                    with self.assertRaises(ValueError):call()
                    browser.assert_not_called();permit.assert_not_called();emit.assert_not_called()
                elif expected in ('report','terminal'):
                    with self.assertRaises(ValueError if expected == 'report' else g.ClosedUiFailure):call()
                    self.assertEqual(browser.call_count,1)
                    emit.assert_not_called()
                else:
                    call()
                    self.assertEqual(browser.call_count,1)
                    self.assertEqual(catalogue.call_count,2)
                    manifest.assert_called_once_with()
                    permit.assert_called_once_with(p,BOOT)
                    self.assertIs(browser.call_args.args[0]['historicalInstall'],True)
                    self.assertEqual(browser.call_args.args[0]['target']['manifestSha256'],B_ID)
                    emit.assert_called_once_with('HISTORICAL_UI_DONE',**{k:v for k,v in EVENT.items() if k!='phase'})

    def test_wrong_live_signed_catalogue_or_manifest_never_arms(self):
        for boundary in ('published_b_entry','verify_published_b_bundle'):
            with self.subTest(boundary=boundary),ExitStack() as stack:
                stack.enter_context(patch.object(g,'published_b_entry',
                    side_effect=ValueError('bad catalogue') if boundary=='published_b_entry' else None))
                stack.enter_context(patch.object(g,'verify_published_b_bundle',
                    side_effect=ValueError('bad manifest') if boundary=='verify_published_b_bundle' else None))
                permit=stack.enter_context(patch.object(g,'issue_historical_install_permit'))
                browser=stack.enter_context(patch.object(g,'run_browser'))
                with self.assertRaises(ValueError):
                    g.install_published_b(self.plan(),READONLY,A_ID,'fixture-password',lambda:state(A,A_ID),BOOT)
                permit.assert_not_called();browser.assert_not_called()

    def test_supervisor_rechecks_current_whole_pair_and_preserves_known_ack_on_refusal(self):
        positive=Path('/reference')
        with patch.object(h.merge,'admit_published_pair',return_value=(A,B)) as admit:
            h.live_binding(positive,A,EVENT)
            admit.assert_called_once_with(positive)
        with patch.object(h.merge,'admit_published_pair',return_value=(A,A)),self.assertRaisesRegex(ValueError,'admitted 1; queued 1'):
            h.live_binding(positive,A,EVENT)

    def test_supervisor_strictly_separates_observer_install_and_old_publication_gates(self):
        h.guard(dict(GITHUB_ACTIONS='true',CI_RUNNER_KIND='github-hosted',RUNNER_OS='Linux',RUNNER_ARCH='X64',
                     GITHUB_REPOSITORY='sv3t0v1k/homecloud',GITHUB_EVENT_NAME='workflow_dispatch',GITHUB_ACTOR='sv3t0v1k',
                     GITHUB_TRIGGERING_ACTOR='sv3t0v1k',GITHUB_REF='refs/heads/main',GITHUB_REF_PROTECTED='true',
                     HC_GUEST_INTENT=MODE),MODE)
        seen=[dict(phase='HOST_READY')]
        self.assertEqual(h.phases(MODE),['HOST_READY','HISTORICAL_UI_DONE'])
        self.assertNotEqual(h.ok_marker(MODE),h.ok_marker('guest-observe-b'))
        self.assertEqual(h.accepted(EVENT,MODE,seen,None),A_ID)
        for wrong in (dict(EVENT,phase='HISTORICAL_B_OBSERVED'),dict(EVENT,phase='UI_DONE'),dict(EVENT,phase='A_READY'),
                      dict(EVENT,phase='B_MERGED'),dict(EVENT,queued=False),dict(EVENT,submissions=True),
                      dict(EVENT,submissions=2),dict(EVENT,files='UNPROVEN'),dict(EVENT,source=B),
                      dict(EVENT,targetId=A_ID),dict(EVENT,target=g.MERGE.B_HEAD)):
            with self.assertRaises(ValueError):h.accepted(wrong,MODE,seen,None)
        for intent in ('guest-observe-b','signed-A-to-B'):
            with self.assertRaises(ValueError):h.accepted(EVENT,intent,seen,None)

    def test_browser_failure_keeps_closed_phase_admissions_and_exact_http_202_proof(self):
        row=dict(result='FAILED',channel='test',mode='install',historicalInstall=True,
                 phase='file_canary_target',error='FILE_CANARY_TARGET_FAILED',submissions=1,queueAcknowledged=True)
        parse=lambda x:g.closed_ui_refusal(sp.CalledProcessError(1,[],output=json.dumps(x).encode()),'install',historical=True)
        closed=('file_canary_target','FILE_CANARY_TARGET_FAILED',1,True)
        self.assertEqual(parse(row),closed)
        for changed in (dict(row,historicalInstall=False),dict(row,submissions=0),dict(row,queueAcknowledged=False),
                        dict(row,phase='post_install_evidence',error='FINAL_SIGNED_CATALOGUE')):
            self.assertIsNone(parse(changed))
        refusal=dict(phase='STOP',stage='SIGNED_BROWSER',updatePhase=closed[0],kind=closed[1],submissions=1,queued=True)
        with self.assertRaisesRegex(ValueError,'admitted 1; queued 1'):
            h.accepted(refusal,MODE,[dict(phase='HOST_READY')],None)
        with self.assertRaisesRegex(ValueError,'malformed refusal'):
            h.accepted(refusal,'guest-observe-b',[dict(phase='HOST_READY')],None)

    def test_worker_refusal_details_require_closed_matching_acked_failure(self):
        diagnostic=dict(status='STOP',phase='PREPARATION',reasonCode='INCOMPATIBLE_DEPLOYMENT')
        row=dict(result='FAILED',channel='test',mode='install',historicalInstall=True,
                 phase='await_host_terminal',error='HOST_REFUSED_UPDATE',submissions=1,queueAcknowledged=True,
                 workerFailure=diagnostic)
        parse=lambda x:g.closed_ui_refusal(sp.CalledProcessError(1,[],output=json.dumps(x).encode()),'install',historical=True)
        self.assertEqual(parse(row),('await_host_terminal','HOST_REFUSED_UPDATE',1,True,diagnostic))
        for bad in (dict(row,queueAcknowledged=False),dict(row,phase='login'),dict(row,error='OTHER'),
                    dict(row,workerFailure=dict(diagnostic,reasonCode='PRIVATE_TOKEN')),
                    dict(row,workerFailure=dict(diagnostic,status='VALIDATION_REQUIRED')),
                    dict(row,workerFailure=dict(diagnostic,phase='STALE_RUN')),
                    dict(row,workerFailure=dict(diagnostic,unknownSecret='never print'))):
            self.assertIsNone(parse(bad))
        event=dict(phase='STOP',stage='SIGNED_BROWSER',updatePhase='await_host_terminal',
                   kind='HOST_REFUSED_UPDATE',submissions=1,queued=True,worker=diagnostic)
        history=[dict(phase='HOST_READY')]
        with self.assertRaisesRegex(ValueError,'WORKER STOP PREPARATION INCOMPATIBLE_DEPLOYMENT; admitted 1; queued 1'):
            h.accepted(event,MODE,history,None)
        for bad in (dict(event,queued=False),dict(event,worker=dict(diagnostic,reasonCode='PRIVATE_TOKEN'))):
            with self.assertRaisesRegex(ValueError,'malformed refusal'):h.accepted(bad,MODE,history,None)

if __name__ == '__main__':
    unittest.main(verbosity=2)
