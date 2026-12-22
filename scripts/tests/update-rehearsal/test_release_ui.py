#!/usr/bin/env python3
"""Offline contracts for the locked, fresh official RELEASE A→B CI fixture."""
import json
import os
import socket
import subprocess
from datetime import datetime, timezone
from pathlib import Path
import runpy
import tempfile
import time
import unittest
from unittest.mock import patch

support=runpy.run_path(str(Path(__file__).with_name('test_historical_observe.py')))
g,h=support['g'],support['h']
load=support['load']
manager=load('release_manager','managed-signed-job.py')
probe=load('release_probe','../signed-update-host-probe.py')
MODE='guest-release-ui'
A='9f76b4b71fed2af1cb4ba562511b145e604424cf'
A_ID='080cf8599c37f365d92114727494b8d39e75663afc95b1c579d6fc87812f3cbe'
T={'tag':'v1.0.7','commit':'d'*40,'manifest':'e'*64,'tag_object':'f'*40}
FIXTURE='0123456789ab'
BOOT='01234567-89ab-cdef-0123-456789abcdef'
DOMAIN='hc-ui-update-'+FIXTURE+'.example.test'
SOURCE={'origin':'https://'+DOMAIN+':8443','fixtureId':FIXTURE,'channel':'release',
        'baseline':{'version':'v1.0.6','commit':A,'manifestSha256':A_ID}}
FILES='STOCK_FILE_CONTINUITY_VERIFIED'
ENV={'GITHUB_ACTIONS':'true','CI_RUNNER_KIND':'github-hosted','RUNNER_OS':'Linux','RUNNER_ARCH':'X64',
     'GITHUB_REPOSITORY':'sv3t0v1k/homecloud','GITHUB_EVENT_NAME':'workflow_dispatch','GITHUB_ACTOR':'sv3t0v1k',
     'GITHUB_TRIGGERING_ACTOR':'sv3t0v1k','GITHUB_REF':'refs/heads/main','GITHUB_REF_PROTECTED':'true',
     'HC_GUEST_INTENT':MODE}

def proof(*, installed=False, busy=False):
    lock=dict(format='homecloud-ci-candidate-v1',repository='sv3t0v1k/homecloud',
              tag=T['tag'] if installed else 'v1.0.6',commit=T['commit'] if installed else A,
              manifest_sha256=T['manifest'] if installed else A_ID)
    candidate=dict(format='homecloud-release-candidate-v1',channel='release',installedManifestSha256=A_ID,
                   status='available',expiresAt=int(time.time())+60,
                   available=dict(version=T['tag'],gitSha=T['commit'],manifestSha256=T['manifest']))
    terminal=dict(format='homecloud-update-status-v1',status='INSTALLED',phase='COMPLETE',manifestSha256=T['manifest'],
                  updatedAt=datetime.now(timezone.utc).isoformat()) if installed else {} if busy else None
    return dict(format='homecloud-ui-update-proof-v1',installed=lock,candidate=candidate,receipt=terminal)

class ReleaseUi(unittest.TestCase):
    def test_absent_pins_refuse_before_runner_or_external_access(self):
        with patch.dict(h.merge.__dict__,RELEASE_TARGET=None), \
             patch.dict(os.environ,ENV,clear=True),patch.object(h.host,'image') as provision, \
             self.assertRaisesRegex(ValueError,'signed RELEASE target is not pinned'):
            h.run(MODE)
        provision.assert_not_called()

    def test_no_supervisor_or_authority_fallback_with_unset_pins(self):
        with patch.dict(manager.outer.merge.__dict__,RELEASE_TARGET=None), \
             patch.dict(os.environ,ENV,clear=True),patch.object(manager,'location') as location, \
             patch.object(manager,'launch') as launch,self.assertRaisesRegex(ValueError,'not pinned'):
            manager.entry(['launch',MODE])
        location.assert_not_called();launch.assert_not_called()
        for changed in (dict(ENV,GITHUB_ACTOR='contributor'),dict(ENV,GITHUB_TRIGGERING_ACTOR='contributor'),
                        {k:v for k,v in ENV.items() if k!='GITHUB_TRIGGERING_ACTOR'},
                        dict(ENV,GITHUB_EVENT_NAME='pull_request'),dict(ENV,GITHUB_REF_PROTECTED='false'),
                        dict(ENV,GITHUB_REF='refs/heads/test'),dict(ENV,CI_RUNNER_KIND='self-hosted')):
            with self.assertRaises(ValueError):h.guard(changed,MODE)

    def test_only_exact_new_stable_pins_can_be_admitted(self):
        for target in (T,dict(T,tag='v1.0.7-beta.1'),dict(T,tag='v1.0.6'),
                       dict(T,manifest=A_ID),dict(T,commit=g.MERGE.PUBLISHED_B),dict(T,tag_object=T['commit'])):
            with patch.dict(h.merge.__dict__,RELEASE_TARGET=target):
                if target==T:self.assertEqual(h.merge.approved_release_target(),T)
                else:
                    with self.assertRaises(ValueError):h.merge.approved_release_target()

    def test_archival_fetch_never_resolves_latest_and_uses_stock_compatible_origin(self):
        with patch.dict(h.merge.__dict__,RELEASE_TARGET=T),patch.dict(g.MERGE.approved_release_target.__globals__,RELEASE_TARGET=T):
            p=h.plan(FIXTURE,MODE,A);g.validate_plan(p)
            self.assertEqual(p['target'],T['commit'])
            argv=g.release_source_command(p)
            self.assertEqual(argv[-3:],('v1.0.6',A_ID,'/opt/hc-ui-update-'+FIXTURE+'/repo'))
            self.assertIn("m['fetch_signed']",argv[4])
            self.assertIn("require_upgrade=True",argv[4])
            self.assertNotIn('--latest-release',argv)
            self.assertEqual(g.fixture_origin(p),SOURCE['origin'])
            settings=g.answers(p,{'backend':'x','frontend':'y'})
            self.assertEqual((settings['update_channel'],settings['public_host'],settings['public_bind_ip']),
                             ('release',DOMAIN,'127.0.0.1'))
            with self.assertRaises(ValueError):g.release_source_command(dict(p,source=g.MERGE.PUBLISHED_A))
            with tempfile.TemporaryDirectory() as tmp:
                permit=Path(tmp)/'permit'
                with patch.object(g,'RELEASE_PERMIT',permit),patch.object(g.os,'geteuid',return_value=0):
                    g.issue_release_install_permit(p,BOOT)
                    self.assertEqual(permit.stat().st_mode & 0o777,0o444)
                    with self.assertRaises(FileExistsError):g.issue_release_install_permit(p,BOOT)

    def test_only_named_boot_scoped_release_probe_can_use_exact_ipv4_loopback(self):
        cfg={'public_host':DOMAIN,'https_port':8443,'channel':'release'}
        local=(socket.AF_INET,socket.SOCK_STREAM,6,'',('127.0.0.1',0))
        with patch.object(probe.socket,'getaddrinfo',return_value=[local]) as lookup:
            probe.check_fixture_endpoint(FIXTURE,SOURCE['origin'],cfg,release_fixture=True)
        lookup.assert_called_once_with(DOMAIN,None,family=socket.AF_UNSPEC,type=socket.SOCK_STREAM)
        for actual,config,ips,marked in (
            (SOURCE['origin'],cfg,[local],False),
            (SOURCE['origin'],dict(cfg,channel='test'),[local],True),
            (SOURCE['origin'],cfg,[local,(socket.AF_INET,1,6,'',('192.0.2.1',0))],True),
            (SOURCE['origin']+'/',cfg,[local],True),
            ('https://127.0.0.1:8443',dict(cfg,public_host='127.0.0.1'),[local],True),
        ):
            with patch.object(probe.socket,'getaddrinfo',return_value=ips),self.assertRaises(ValueError):
                probe.check_fixture_endpoint(FIXTURE,actual,config,release_fixture=marked)

    def test_runtime_ingress_ports_are_checked_before_and_after_browser(self):
        good={'80/tcp':[{'HostIp':'127.0.0.1','HostPort':'8080'}],
              '443/tcp':[{'HostIp':'127.0.0.1','HostPort':'8443'}]}
        bad={'80/tcp':good['80/tcp'],'443/tcp':[{'HostIp':'0.0.0.0','HostPort':'8443'}]}
        with patch.dict(h.merge.__dict__,RELEASE_TARGET=T),patch.dict(g.MERGE.approved_release_target.__globals__,RELEASE_TARGET=T), \
             patch.object(g.os,'geteuid',return_value=0):
            p=h.plan(FIXTURE,MODE,A)
            for bindings,valid in ((good,True),(bad,False),(dict(good,extra=good['443/tcp']),False)):
                with patch.object(g,'txt',return_value='e'*64) as ps, patch.object(g,'cmd',return_value=json.dumps(bindings).encode()) as inspect:
                    if valid:g.verify_release_loopback_bind(p)
                    else:
                        with self.assertRaises(ValueError):g.verify_release_loopback_bind(p)
                    self.assertIn('label=com.docker.compose.project='+p['host'],ps.call_args.args)
                    self.assertIn('label=com.docker.compose.service=ingress',ps.call_args.args)
                    self.assertEqual(inspect.call_args.args[-1],'e'*64)

    def test_immutable_target_and_catalogue_use_only_stock_release_authority(self):
        bootstrap=Path('/fixed/bootstrap.py')
        with patch.dict(h.merge.__dict__,RELEASE_TARGET=T),patch.object(h.merge.subprocess,'run') as command:
            self.assertEqual(h.merge.verify_official_release_target(bootstrap),T)
            argv=command.call_args.args[0]
            self.assertEqual(argv[-5:], [str(bootstrap),T['tag'],T['commit'],T['manifest'],T['tag_object']])
            self.assertIn("['catalogue_entry'](channel='release')",argv[4])
            self.assertIn("['verify_release_lock']",argv[4])
            self.assertNotIn('latest',argv[4])
            self.assertNotIn('TEST',argv[4])
            self.assertNotIn('GITHUB_TOKEN',command.call_args.kwargs['env'])
            command.side_effect=subprocess.CalledProcessError(2,argv,output=b'not printed')
            with self.assertRaises(subprocess.CalledProcessError):h.merge.verify_official_release_target(bootstrap)

    def test_exact_native_receipt_and_one_browser_ack_are_both_required(self):
        report=dict(result='INSTALLED_UI',phase='complete',channel='release',mode='install',releaseFixture=True,
                    baseline=A,target=T['commit'],manifestSha256=T['manifest'],submissions=1,queueAcknowledged=True,files=FILES)
        for expected,result,before in (('pass',report,proof()),('ack',dict(report,queueAcknowledged=False),proof()),
                                       ('duplicate',dict(report,submissions=2),proof()),('busy',report,proof(busy=True))):
            with self.subTest(case=expected),patch.dict(h.merge.__dict__,RELEASE_TARGET=T), \
                 patch.dict(g.MERGE.approved_release_target.__globals__,RELEASE_TARGET=T), \
                 patch.object(g.MERGE,'verify_official_release_target',return_value=T) as official, \
                 patch.object(g,'verify_release_loopback_bind') as check_bind, \
                 patch.object(g,'issue_release_install_permit') as permit,patch.object(g,'run_browser',return_value=result) as browser, \
                 patch.object(g,'emit') as emit:
                p=h.plan(FIXTURE,MODE,A)
                def check():
                    values=iter([before,before,proof(installed=True)])
                    g.install_release_ui(p,SOURCE,A_ID,'fixture-password',values.__next__,BOOT)
                if expected=='pass':
                    check()
                    plan=browser.call_args.args[0]
                    self.assertTrue(plan['releaseFixture'])
                    self.assertEqual(plan['target'],{'version':T['tag'],'commit':T['commit'],'manifestSha256':T['manifest']})
                    self.assertEqual((official.call_count,check_bind.call_count),(2,2));permit.assert_called_once_with(p,BOOT)
                    emit.assert_called_once_with('RELEASE_UI_DONE',source=A,sourceId=A_ID,target=T['commit'],targetTag=T['tag'],
                        targetId=T['manifest'],submissions=1,queued=True,result='INSTALLED_UI',files=FILES)
                else:
                    with self.assertRaises(ValueError):check()
                    emit.assert_not_called()
                self.assertEqual(browser.call_count,0 if expected=='busy' else 1)

    def test_native_terminal_drift_keeps_one_acked_submission_but_cannot_be_success(self):
        report=dict(result='INSTALLED_UI',phase='complete',channel='release',mode='install',releaseFixture=True,
                    baseline=A,target=T['commit'],manifestSha256=T['manifest'],submissions=1,queueAcknowledged=True,files=FILES)
        for violation,expect in (('stale','FINAL_SIGNED_RECEIPT'),('lock','FINAL_SIGNED_RECEIPT'),
                                 ('ports','FINAL_LOOPBACK_BIND'),('catalogue','FINAL_SIGNED_CATALOGUE')):
            final=proof(installed=True)
            if violation=='stale':final['receipt']['updatedAt']='2020-01-01T00:00:00+00:00'
            if violation=='lock':final['installed']['manifest_sha256']=A_ID
            target_after={} if violation=='catalogue' else T
            bind_after=ValueError('bad bind') if violation=='ports' else None
            with self.subTest(case=violation),patch.dict(h.merge.__dict__,RELEASE_TARGET=T), \
                 patch.dict(g.MERGE.approved_release_target.__globals__,RELEASE_TARGET=T), \
                 patch.object(g.MERGE,'verify_official_release_target',side_effect=[T,target_after]), \
                 patch.object(g,'verify_release_loopback_bind',side_effect=[None,bind_after]), \
                 patch.object(g,'issue_release_install_permit'),patch.object(g,'run_browser',return_value=report) as browser, \
                 patch.object(g,'emit') as emit,self.assertRaises(g.ClosedUiFailure) as caught:
                p=h.plan(FIXTURE,MODE,A)
                values=iter([proof(),proof(),final])
                g.install_release_ui(p,SOURCE,A_ID,'fixture-password',values.__next__,BOOT)
            self.assertEqual(caught.exception.details,('post_install_evidence',expect,1,True))
            browser.assert_called_once();emit.assert_not_called()

    def test_success_and_failure_markers_cannot_be_confused_with_test_or_observation(self):
        event=dict(phase='RELEASE_UI_DONE',source=A,sourceId=A_ID,target=T['commit'],targetTag=T['tag'],
                   targetId=T['manifest'],submissions=1,queued=True,result='INSTALLED_UI',files=FILES)
        seen=[dict(phase='HOST_READY')]
        with patch.dict(h.merge.__dict__,RELEASE_TARGET=T):
            self.assertEqual(h.phases(MODE),['HOST_READY','RELEASE_UI_DONE'])
            self.assertEqual(h.ok_marker(MODE),'SIGNED_RELEASE_UI_VERIFIED')
            self.assertEqual(h.accepted(event,MODE,seen,None),A_ID)
            for different in (dict(event,phase='HISTORICAL_UI_DONE'),dict(event,source=g.MERGE.PUBLISHED_A),
                              dict(event,targetId=A_ID),dict(event,queued=False),dict(event,submissions=2),dict(event,files='UNPROVEN')):
                with self.assertRaises(ValueError):h.accepted(different,MODE,seen,None)
            for other in ('guest-observe-b','guest-install-b'):
                with self.assertRaises(ValueError):h.accepted(event,other,seen,None)

if __name__ == '__main__':
    unittest.main(verbosity=2)
