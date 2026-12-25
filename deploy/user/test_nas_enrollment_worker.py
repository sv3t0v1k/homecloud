#!/usr/bin/env python3
"""NAS host job boundary tests; no Docker, NFS or live systemd operations."""
import importlib.util
import json
from pathlib import Path
import unittest
from unittest import mock
import tempfile
import os

spec = importlib.util.spec_from_file_location('nas_worker', Path(__file__).with_name('update-worker.py'))
w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)


class NasInboxTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        self.base = Path(temp.name); (self.base/'inbox').mkdir(); (self.base/'status').mkdir()
        for name, value in {'BASE_DIR': self.base,'BACKEND_UID': os.getuid(),'GID': os.getgid(),
                            'ROOT_UID': os.getuid(),'ROOT_GID': os.getgid()}.items():
            patcher=mock.patch.object(w,name,value); patcher.start();self.addCleanup(patcher.stop)
        self.path=self.base/'inbox'/'request.json'

    def write(self, payload):
        self.path.write_bytes(payload); self.path.chmod(0o600)

    def test_detect_only_exact_typed_request_and_preserve_ordinary_format(self):
        self.write(b'{"format":"homecloud-update-request-v1","channel":"test","manifestSha256":"' + b'a'*64+b'"}')
        self.assertIsNone(w.read_nas_inbox())
        self.assertEqual(w.read_request('test'), 'a'*64)
        self.write(b'{"format":"homecloud-nas-enrollment-v1","action":"probe"}')
        raw, identity = w.read_nas_inbox()
        self.assertEqual(json.loads(raw)['action'], 'probe')
        self.assertEqual(identity[1], self.path.stat().st_ino)
        w.consume_nas_inbox(raw, identity)
        self.assertFalse(self.path.exists())

    def test_unsafe_or_changed_request_not_consumed(self):
        self.write(b'{"format":"homecloud-nas-enrollment-v1","action":"probe"}')
        raw, identity=w.read_nas_inbox()
        self.write(b'{"format":"homecloud-nas-enrollment-v1","action":"cancel"}')
        with self.assertRaises(w.Refusal):w.consume_nas_inbox(raw,identity)
        self.assertTrue(self.path.exists())
        self.path.chmod(0o644)
        with self.assertRaises(w.Refusal):w.read_nas_inbox()
        self.path.unlink(); (self.base/'outside').write_text('{}'); self.path.symlink_to(self.base/'outside')
        with self.assertRaises((OSError,w.Refusal)):w.read_nas_inbox()

    @unittest.skipUnless(hasattr(os,"setxattr") and hasattr(os,"listxattr"),"Linux ownership xattr required")
    def test_resume_exact_marker_publication_and_starting_unlink_prefix(self):
        config=self.base/'config';config.mkdir(mode=0o700);(config/'maintenance').mkdir(mode=0o711)
        verified={'format':'homecloud-nas-private-v1','phase':'verified','request':{'requestId':'9ced6fe1-852e-4e51-95a0-db4a87c9b337'},'receiptSha256':'f'*64}
        with mock.patch.object(w,'CONFIG_PATH',config/'update-worker.json'),mock.patch.object(w,'verify_deployment_parents'),mock.patch.object(w,'verify_deployment_directory'):
            w.nas_write_state(verified)
            with mock.patch.object(w,'nas_finish_marker_publication',side_effect=RuntimeError('lost before publication')):
                with self.assertRaises(RuntimeError):w.nas_begin_activation(dict(verified,pendingBeforeHex=None))
            state=w.nas_read_state();self.assertEqual(state['phase'],'activating')
            self.assertIn('activationIdentity',state);self.assertIn('inhibitorIdentity',state)
            self.assertFalse(w.nas_pending_activation().exists())
            os.link(w.nas_marker_stage(state,'activation'),w.nas_pending_activation())
            w.nas_finish_marker_publication(state)
            self.assertTrue(w.nas_pending_activation().exists());self.assertEqual(w.nas_pending_activation().stat().st_nlink,1)
            inhibitor=config/'maintenance'/'maintenance.inhibit';self.assertTrue(inhibitor.exists())
            with mock.patch.object(w,'nas_complete_inhibitor_handoff',side_effect=RuntimeError('lost before unlink')):
                with self.assertRaises(RuntimeError):w.nas_release_inhibitor_for_start(state)
            self.assertEqual(w.nas_read_state()['phase'],'starting');self.assertTrue(inhibitor.exists())
            w.nas_complete_inhibitor_handoff(w.nas_read_state());self.assertFalse(inhibitor.exists())
            self.assertTrue(w.nas_pending_activation().exists())
            # A foreign marker at the same path must not be retired.
            inhibitor.write_bytes(b'homecloud-maintenance-v1\n');inhibitor.chmod(0o600)
            with self.assertRaises(w.Refusal):w.nas_complete_inhibitor_handoff(w.nas_read_state())
            self.assertTrue(inhibitor.exists())

    def test_receipt_uses_stable_pid1_mount_id_not_private_service_namespace(self):
        request={'mode':'read-only','sourceKey':'nas'};auth={'local':None,'nfs':None,'append':None}
        local=[{'mountId':'71','devMajor':'0','devMinor':'9'}];host=[{'mountId':'41','devMajor':'0','devMinor':'9'}]
        preflight={'observe_nas_enrollment':mock.Mock(return_value=(b'profile',local)),
                   '_ext_parse_nfs_profile':mock.Mock(return_value={'nas':{'filesystemRoot':'/'}})}
        with mock.patch.object(w,'nas_host_mount_identity',return_value=('/',host)):
            self.assertEqual(w.nas_observe_physical(preflight,request,auth),(b'profile',host))
        with mock.patch.object(w,'nas_host_mount_identity',side_effect=[('/',host),('/',[dict(host[0],mountId='44')])]):
            with self.assertRaises(w.Refusal):w.nas_observe_physical(preflight,request,auth)
        with mock.patch.object(w,'nas_host_mount_identity',return_value=('/',[dict(host[0],devMinor='10')])):
            with self.assertRaises(w.Refusal):w.nas_observe_physical(preflight,request,auth)

    def test_local_wrapper_preserves_exact_traversal_under_worker_umask(self):
        path=self.base/'new-wrapper';previous=os.umask(0o077)
        try:w.nas_local_wrapper(path)
        finally:os.umask(previous)
        self.assertEqual(path.stat().st_mode & 0o777,0o755)
        path.chmod(0o700)
        with self.assertRaises(w.Refusal):w.nas_local_wrapper(path,existing=True)
        self.assertEqual(path.stat().st_mode & 0o777,0o700)

    def test_policy_absent_or_strict_root_file(self):
        config=self.base/'config';config.mkdir(mode=0o700)
        parser=mock.Mock(return_value=frozenset({'192.168.20.25'}))
        with mock.patch.object(w,'CONFIG_PATH',config/'update-worker.json'), mock.patch.object(w,'verify_deployment_parents'), mock.patch.object(w,'verify_deployment_directory'):
            self.assertEqual(w.read_nas_policy({'parse_nas_enrollment_policy':parser}),(None,frozenset()))
            policy=config/'nas-enrollment-policy.json';policy.write_bytes(b'{"version":1,"allowedServers":["192.168.20.25"]}');policy.chmod(0o600)
            self.assertEqual(w.read_nas_policy({'parse_nas_enrollment_policy':parser}),(policy.read_bytes(),frozenset({'192.168.20.25'})))
            policy.chmod(0o644)
            with self.assertRaises(w.Refusal):w.read_nas_policy({'parse_nas_enrollment_policy':parser})

    def test_status_is_atomic_typed_and_does_not_expose_host_details(self):
        request={'requestId':'9ced6fe1-852e-4e51-95a0-db4a87c9b337','sourceKey':'nas','server':'192.168.20.25',
                 'exportPath':'/exports/media','mode':'read-only','markerSha256':'a'*64,'unexpected':'private path'}
        w.publish_nas_status('verified', frozenset({'192.168.20.25'}), request, receipt='b'*64)
        path=self.base/'status'/'nas-enrollment.json'; result=json.loads(path.read_bytes())
        self.assertEqual(result['format'],'homecloud-nas-enrollment-status-v1')
        self.assertEqual(result['state'],'verified'); self.assertEqual(result['markerSha256'],'a'*64)
        self.assertIsNone(result['uploadDirectory']); self.assertNotIn('unexpected',result)
        self.assertEqual(path.stat().st_mode & 0o777, 0o640)
        with self.assertRaises(w.Refusal):w.publish_nas_status('verified',frozenset({'192.168.20.25'}), request)


class NasJobTests(unittest.TestCase):
    def setUp(self):
        self.request={'format':w.NAS_ENROLLMENT_FORMAT,'action':'probe','requestId':'9ced6fe1-852e-4e51-95a0-db4a87c9b337',
                      'sourceKey':'nas','server':'192.168.20.25','exportPath':'/exports/media','mode':'read-only','markerSha256':'a'*64}
        self.allowed=frozenset({'192.168.20.25'});self.policy=b'policy';self.installed={'manifest_sha256':'1'*64};self.payload=b'signed'
        self.authorities={'local':None,'nfs':None,'append':None,'overlay':None};self.mounts=[{'mountId':'42','devMajor':'0','devMinor':'3'}]
        self.profile=b'profile';self.state=None
        self.preflight={'authorize_nas_enrollment_probe':mock.Mock(),'nas_enrollment_precheck':mock.Mock(),
                        'parse_nas_enrollment_request':mock.Mock(return_value=self.request),'nas_enrollment_receipt':mock.Mock(return_value='f'*64)}
        self.status=mock.Mock();self.consumed=mock.Mock();self.cleanup=mock.Mock()
        original={
            'nas_read_state':lambda:self.state,'nas_write_state':lambda state:setattr(self,'state',state.copy()),
            'nas_remove_state':lambda state:setattr(self,'state',None),
            'nas_authorities':lambda:self.authorities,'nas_ensure_pending_available':mock.Mock(),
            'publish_nas_status':self.status,'consume_nas_inbox':self.consumed,'verify_ssd_rollback_locks':mock.Mock(),
            'read_nas_policy':lambda preflight:(self.policy,self.allowed),'read_installed_lock':lambda:(self.installed,self.payload),
            'load_public_key':lambda:b'key','verify_local_deployment':lambda *args:(self.installed,self.payload),
            'nas_observe':mock.Mock(return_value=(self.profile,self.mounts)),
            'nas_cleanup_unverified_mounts':self.cleanup,'nas_release_staged_mounts':mock.Mock(),
            'nas_stage_mounts':mock.Mock(side_effect=lambda p,r,confirm,claim,record:(claim(),record(self.mounts),confirm())),
        }
        for name,value in original.items():
            patcher=mock.patch.object(w,name,value);patcher.start();self.addCleanup(patcher.stop)

    def probe(self):
        w.nas_probe_job({},mock.Mock(),(1,2),self.installed,self.payload,'fixture',self.preflight,self.policy,self.allowed,self.request,b'raw',('id',))

    def test_probe_then_explicit_cancel_never_activates(self):
        self.probe(); self.assertEqual(self.state['phase'],'verified'); self.assertEqual(self.state['receiptSha256'],'f'*64)
        self.assertEqual(self.status.call_args.args[0],'verified'); self.assertEqual(self.consumed.call_count,1)
        self.assertEqual(self.state['profileHex'],self.profile.hex())
        self.assertEqual(self.state['mountIds'],self.mounts)
        cancel={'action':'cancel','requestId':self.request['requestId'],'receiptSha256':'f'*64}
        w.nas_cancel_job(self.preflight,self.allowed,cancel,self.state,b'cancel',('id',))
        self.assertIsNone(self.state);w.nas_release_staged_mounts.assert_called_once_with(self.preflight,self.request,self.mounts)
        self.assertEqual(self.status.call_args.kwargs['reason'],'CANCELLED')

    def test_probe_marker_mismatch_cleans_own_mounts_and_returns_retriable_failure(self):
        w.nas_observe.side_effect=ValueError('bad marker')
        with self.assertRaises(ValueError):self.probe()
        self.cleanup.assert_called_once_with(self.preflight,self.request,self.mounts)
        self.assertIsNone(self.state);self.assertEqual(self.status.call_args.kwargs['reason'],'IDENTITY_MISMATCH')

    def test_unqualified_cleanup_preserves_root_journal(self):
        w.nas_observe.side_effect=ValueError('bad marker');self.cleanup.side_effect=w.Refusal('lost stop reply')
        with self.assertRaises(ValueError):self.probe()
        self.assertEqual(self.state['phase'],'probing');self.assertEqual(self.status.call_args.args[0],'manual-recovery-required')

    def test_unmatched_confirmation_cannot_touch_host(self):
        self.probe(); previous=self.state.copy()
        cancel={'action':'cancel','requestId':self.request['requestId'],'receiptSha256':'e'*64}
        with self.assertRaises(w.Refusal):w.nas_cancel_job(self.preflight,self.allowed,cancel,self.state,b'cancel',('id',))
        self.assertEqual(self.state,previous);w.nas_release_staged_mounts.assert_not_called()


if __name__=='__main__':unittest.main()
