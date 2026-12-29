#!/usr/bin/env python3
"""Signed external NFS v2 authority tests, no Docker or live mounts."""
import contextlib
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

spec=importlib.util.spec_from_file_location('worker_nfs',Path(__file__).with_name('update-worker.py'))
w=importlib.util.module_from_spec(spec);spec.loader.exec_module(w)
SOURCE={'version':2,'kind':'nfs4-readonly','key':'nas','server':'10.77.0.1','exportPath':'/','filesystemRoot':'/','minor':2,'security':'sys','rootHandleSha256':'a'*64,'markerSha256':'b'*64}
NFS_RAW=json.dumps({'version':2,'sources':[SOURCE]},sort_keys=True,separators=(',',':')).encode()
LOCAL_RAW=b'{"version":1,"sources":[{"key":"disk"}],"writers":[],"guestRegistry":null}'
LOCAL_PLAN={'services':{'backend':{'environment':{'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES':'[{"key":"disk","root":"/external-libraries/disk"}]','HOMECLOUD_EXTERNAL_LIBRARY_WRITERS':''},'volumes':[]}}}
NFS_PLAN={'services':{'backend':{'environment':{'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES':'[]','HOMECLOUD_EXTERNAL_LIBRARY_WRITERS':'','HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES':json.dumps([SOURCE],sort_keys=True,separators=(',',':'))},'volumes':[{'type':'bind','source':'/mnt/homecloud-external/nas','target':'/external-libraries/nas','read_only':True,'bind':{'create_host_path':False}}]}}}

def sha(raw):return hashlib.sha256(raw).hexdigest()

class NfsSignedAuthorityTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.root=Path(self.temp.name)
        self.config={'channel':'test','compose_project_dir':'/opt/homecloud','runtime_env':str(self.root/'runtime.env'),'docker_config':'/etc/homecloud/docker'}
        self.local=self.root/'external-libraries.json';self.nfs=self.root/'external-libraries-nfs.json';self.pending=self.root/'external-libraries-nfs.pending.json';self.journal=self.root/'external-libraries-nfs.activation.json';self.overlay=self.root/'external-libraries.compose.json'
        self.legacy=mock.Mock(return_value=LOCAL_PLAN);self.combined=mock.Mock(return_value=NFS_PLAN)
        self.preflight={'qualify_external_profile':self.legacy,'qualify_external_sources':self.combined,'EXTERNAL_NFS_PROFILE_PROTOCOL':'external-nfs-readonly-v2'}
        inventory={'ssd':{'mount':'/srv/db'},'hdd':{'mount':'/srv/files'},'upload':{'mount':'/srv/buffer'}}
        self.stack=contextlib.ExitStack();self.addCleanup(self.stack.close)
        for patcher in (mock.patch.object(w,'CONFIG_PATH',self.root/'update-config.json'),mock.patch.object(w,'verify_deployment_parents'),mock.patch.object(w,'verify_deployment_directory'),mock.patch.object(w,'require_clean_ssd_baseline'),mock.patch.object(w,'load_signed_module',return_value=self.preflight),mock.patch.object(w,'read_upload_lifecycle_inventory',return_value=(self.root,inventory,b'inventory')),mock.patch.object(w,'read_upload_lifecycle_contract',return_value={'mode':'on'}),mock.patch.object(w,'read_upload_config_bytes',side_effect=lambda path,*a,**k:Path(path).read_bytes())):
            self.stack.enter_context(patcher)
    def publish(self,plan):
        raw=(w.canonical(plan)+'\n').encode('ascii');self.overlay.write_bytes(raw);return raw
    def test_v1_byte_exact_authority_and_original_helper(self):
        self.local.write_bytes(LOCAL_RAW);raw=self.publish(LOCAL_PLAN)
        binding=w.qualified_external_compose(self.config,{})
        self.assertEqual(binding['authority_sha256'],sha(w.canonical({'profile_sha256':sha(LOCAL_RAW),'overlay_sha256':sha(raw)}).encode('ascii')))
        self.legacy.assert_called_once();self.combined.assert_not_called()
    def test_nfs_only_signed_helper_and_authority_include_nfs_profile(self):
        self.nfs.write_bytes(NFS_RAW);raw=self.publish(NFS_PLAN)
        binding=w.qualified_external_compose(self.config,{})
        expected={'format':'external-libraries-parity-v2','local_profile_sha256':None,'nfs_profile_sha256':sha(NFS_RAW),'overlay_sha256':sha(raw)}
        self.assertEqual(binding['authority_sha256'],sha(w.canonical(expected).encode('ascii')))
        self.assertEqual(self.combined.call_args.args,(self.local,self.nfs));self.assertFalse(self.combined.call_args.kwargs['enrollment']);self.legacy.assert_not_called()
        self.local.write_bytes(LOCAL_RAW)
        another=w.qualified_external_compose(self.config,{})
        self.assertNotEqual(another['authority_sha256'],binding['authority_sha256'])
    def test_nfs_never_falls_back_to_old_signed_helper_or_stale_overlay(self):
        self.nfs.write_bytes(NFS_RAW);self.publish(NFS_PLAN)
        del self.preflight['qualify_external_sources']
        with self.assertRaises(w.Refusal):w.qualified_external_compose(self.config,{})
        self.preflight['qualify_external_sources']=self.combined
        self.overlay.write_bytes(b'old overlay')
        with self.assertRaises(w.Refusal):w.qualified_external_compose(self.config,{})
    def test_unwired_append_active_profile_or_activation_fail_closed(self):
        for name in ('external-libraries-nfs-append.json','external-libraries-nfs-append.activation.json'):
            path=self.root/name;path.write_bytes(b'v3')
            try:
                with self.assertRaisesRegex(w.Refusal,'append'):
                    w.qualified_external_compose(self.config,{})
                self.legacy.assert_not_called();self.combined.assert_not_called()
            finally:path.unlink()
    def test_v3_opt_in_combined_authority_and_prospective_gate(self):
        append=self.root/w.EXTERNAL_NFS_APPEND_PROFILE_NAME;pending=self.root/w.EXTERNAL_NFS_APPEND_PENDING_NAME
        raw=b'{"version":3,"synthetic":"profile"}'
        plan={'services':{'backend':{'environment':{w.EXTERNAL_NFS_APPEND_ENV:'fixture'},'volumes':[]},'nfs-append-writer':{'fixture':True}}}
        signed=mock.Mock(return_value=plan)
        self.preflight.update(EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL=w.EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL,qualify_external_append_sources=signed)
        pending.write_bytes(raw)
        enrolled=w.qualified_external_compose(self.config,{},append_qualification=True,append_enrollment=True)
        self.assertEqual(signed.call_args.args,(self.local,self.nfs,pending));self.assertTrue(signed.call_args.kwargs['enrollment'])
        append.write_bytes(raw);payload=self.publish(plan)
        binding=w.qualified_external_compose(self.config,{},append_qualification=True)
        expect={'format':'external-libraries-parity-v3','local_profile_sha256':None,'nfs_profile_sha256':None,'nfs_append_profile_sha256':sha(raw),'overlay_sha256':sha(payload)}
        self.assertEqual(binding['authority_sha256'],sha(w.canonical(expect).encode('ascii')))
        self.assertEqual(binding,enrolled);self.assertEqual(binding['append_writer'],plan['services']['nfs-append-writer'])
        self.assertEqual(w.qualified_external_compose(self.config,{}),binding)
        with self.assertRaises(w.Refusal):w.qualified_external_compose(self.config,{},append_qualification=False)
        del self.preflight['qualify_external_append_sources']
        with self.assertRaises(w.Refusal):w.qualified_external_compose(self.config,{},append_qualification=True)
        self.preflight['qualify_external_append_sources']=signed;self.overlay.write_bytes(b'wrong')
        with self.assertRaises(w.Refusal):w.qualified_external_compose(self.config,{},append_qualification=True)
        self.legacy.assert_not_called();self.combined.assert_not_called()

    def test_capture_is_separate_exact_root_authority_and_fences_old_modes(self):
        append=self.root/w.EXTERNAL_NFS_APPEND_PROFILE_NAME
        capture=self.root/'external-libraries-nfs-capture.json'
        pending=self.root/'external-libraries-nfs-capture.pending.json'
        journal=self.root/'external-libraries-nfs-capture.activation.json'
        raw=b'v3-profile';proof=b'native-capability-proof'
        plan={'services':{'backend':{'environment':{w.EXTERNAL_NFS_APPEND_ENV:'fixture'},'volumes':[]},'nfs-append-writer':{'fixture':True}}}
        projected=json.loads(json.dumps(plan));projected['services']['backend']['environment']['HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_CAPTURE_SOURCES']='fixture'
        projected['services']['nfs-append-writer']['capture']='fixture'
        signed=mock.Mock(return_value=plan);projection=mock.Mock(return_value=projected)
        self.preflight.update(EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL=w.EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL,qualify_external_append_sources=signed,
                              EXTERNAL_NFS_CAPTURE_PROFILE_PROTOCOL='external-nfs-resumable-capture-v1',project_qualified_capture_envelope=projection)
        append.write_bytes(raw);old_payload=self.publish(plan)
        original=w.qualified_external_compose(self.config,{})
        pending.write_bytes(proof)
        self.assertEqual(original,w.qualified_external_compose(self.config,{}));projection.assert_not_called()
        prospect=w.qualified_external_compose(self.config,{},capture_enrollment=True)
        self.assertEqual(self.overlay.read_bytes(),old_payload);projection.assert_called_once_with(plan,raw,proof)
        self.assertNotEqual(prospect['authority_sha256'],original['authority_sha256'])
        journal.write_bytes(b'activation intent')
        with self.assertRaises(w.Refusal):w.qualified_external_compose(self.config,{})
        self.assertEqual(prospect,w.qualified_external_compose(self.config,{},capture_enrollment=True))
        capture.write_bytes(proof);payload=self.publish(projected)
        journal.unlink()
        expected={'format':'external-libraries-parity-v3-capture-v1','local_profile_sha256':None,'nfs_profile_sha256':None,
                  'nfs_append_profile_sha256':sha(raw),'nfs_capture_capability_sha256':sha(proof),'overlay_sha256':sha(payload)}
        actual=w.qualified_external_compose(self.config,{})
        self.assertEqual(actual,prospect)
        self.assertEqual(actual['authority_sha256'],sha(w.canonical(expected).encode('ascii')))
        for option in ({'enrollment':True},{'nfs_enrollment':True},{'append_enrollment':True},{'append_qualification':False}):
            with self.assertRaises(w.Refusal):w.qualified_external_compose(self.config,{},**option)
        del self.preflight['project_qualified_capture_envelope']
        with self.assertRaises(w.Refusal):w.qualified_external_compose(self.config,{})
        self.preflight['project_qualified_capture_envelope']=projection
        self.overlay.write_bytes(old_payload)
        with self.assertRaises(w.Refusal):w.qualified_external_compose(self.config,{})
        append.unlink()
        with self.assertRaises(w.Refusal):w.qualified_external_compose(self.config,{})

    def test_prospective_enrollment_uses_pending_and_pending_journal_fences_other_modes(self):
        self.pending.write_bytes(NFS_RAW);self.journal.write_bytes(b'activation')
        with self.assertRaisesRegex(w.Refusal,'NFS activation'):w.qualified_external_compose(self.config,{})
        binding=w.qualified_external_compose(self.config,{},nfs_enrollment=True)
        self.assertIsNotNone(binding);self.assertEqual(self.combined.call_args.args,(self.local,self.pending));self.assertTrue(self.combined.call_args.kwargs['enrollment'])
        self.journal.unlink();self.nfs.write_bytes(NFS_RAW)
        with self.assertRaises(w.Refusal):w.qualified_external_compose(self.config,{},enrollment=True)

class NfsActivationStateTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.root=Path(self.temp.name)
        self.root.mkdir(exist_ok=True)
        self.nfs=self.root/'external-libraries-nfs.json';self.pending=self.root/'external-libraries-nfs.pending.json';self.overlay=self.root/'external-libraries.compose.json';self.journal=self.root/'external-libraries-nfs.activation.json';self.local=self.root/'external-libraries.json'
        self.local.write_bytes(LOCAL_RAW);self.overlay.write_bytes(b'local overlay');self.pending.write_bytes(NFS_RAW)
        self.ssd={'mode':'on','override':'/etc/homecloud/upload-ssd.compose.json'};payload=(w.canonical(NFS_PLAN)+'\n').encode('ascii')
        self.binding={'payload':payload,'sha256':sha(payload),'authority_sha256':sha(w.canonical({'format':'external-libraries-parity-v2','local_profile_sha256':sha(LOCAL_RAW),'nfs_profile_sha256':sha(NFS_RAW),'overlay_sha256':sha(payload)}).encode('ascii')),'ssd':self.ssd}
        self.manifest='d'*64;self.inventory=b'inventory'
        def parse(raw):return {source['key']:source for source in json.loads(raw)['sources']}
        self.parse=parse
        self.stack=contextlib.ExitStack();self.addCleanup(self.stack.close)
        self.stack.enter_context(mock.patch.object(w,'read_upload_config_bytes',side_effect=lambda path,*a,**k:Path(path).read_bytes()))
    def publish(self):
        return w.publish_nfs_activation_authority(self.root,self.binding,self.manifest,self.inventory,self.ssd,self.parse,**({} if self.journal.exists() else {'expected_old_overlay_sha256':sha(b'local overlay')}))
    def test_append_only_same_raw_or_strict_additions(self):
        extra={**SOURCE,'key':'second','server':'10.77.0.2','markerSha256':'e'*64}
        appended=json.dumps({'version':2,'sources':[SOURCE,extra]},sort_keys=True,separators=(',',':')).encode()
        w.validate_nfs_profile_append(NFS_RAW,NFS_RAW,self.parse);w.validate_nfs_profile_append(NFS_RAW,appended,self.parse)
        for changed in (json.dumps({'version':2,'sources':[{**SOURCE,'server':'10.77.0.9'}]}).encode(),json.dumps({'version':2,'sources':[extra]}).encode(),NFS_RAW+b'\n'):
            with self.assertRaises(w.Refusal):w.validate_nfs_profile_append(NFS_RAW,changed,self.parse)
    def test_first_publication_requires_exact_old_overlay_receipt(self):
        for options in ({},{'expected_old_overlay_sha256':'0'*64}):
            with mock.patch.object(w,'write_private_file') as write:
                with self.assertRaises(w.Refusal):
                    w.publish_nfs_activation_authority(self.root,self.binding,self.manifest,self.inventory,self.ssd,self.parse,**options)
                write.assert_not_called()

    def test_binding_from_changed_pending_or_local_never_publishes(self):
        for path,wrong in ((self.local,b'changed-local'),(self.pending,NFS_RAW+b' ')):
            original=path.read_bytes();path.write_bytes(wrong)
            try:
                with mock.patch.object(w,'write_private_file') as write:
                    with self.assertRaises(w.Refusal):self.publish()
                    write.assert_not_called()
            finally:path.write_bytes(original)

    def test_partial_profile_publication_replays_exact_pending_without_touching_local(self):
        writes=[]
        def interrupted(path,data,**kwargs):
            writes.append(path)
            if path==self.overlay:raise OSError('synthetic interruption')
            path.write_bytes(data)
        with mock.patch.object(w,'write_private_file',side_effect=interrupted):
            with self.assertRaises(OSError):self.publish()
        self.assertEqual(self.local.read_bytes(),LOCAL_RAW);self.assertEqual(self.nfs.read_bytes(),NFS_RAW)
        self.assertEqual(self.overlay.read_bytes(),b'local overlay');self.assertTrue(self.journal.exists())
        self.assertEqual(writes,[self.journal,self.nfs,self.overlay]);journal=self.journal.read_bytes();writes.clear()
        def complete(path,data,**kwargs):writes.append(path);path.write_bytes(data)
        with mock.patch.object(w,'write_private_file',side_effect=complete):receipt=self.publish()
        self.assertEqual(writes,[self.overlay]);self.assertEqual(self.journal.read_bytes(),journal);self.assertEqual(self.overlay.read_bytes(),self.binding['payload']);self.assertEqual(self.local.read_bytes(),LOCAL_RAW)
        self.assertEqual(receipt['desired_authority_sha256'],self.binding['authority_sha256'])
        writes.clear()
        with mock.patch.object(w,'write_private_file',side_effect=complete):self.publish()
        self.assertEqual(writes,[])
    def test_partial_replay_refuses_changed_local_pending_inventory_manifest_or_overlay(self):
        with mock.patch.object(w,'write_private_file',side_effect=lambda path,data,**kw: path.write_bytes(data) if path!=self.overlay else (_ for _ in ()).throw(OSError('interrupted'))):
            with self.assertRaises(OSError):self.publish()
        cases=[(self.local,b'changed-local'),(self.pending,NFS_RAW+b' '),(self.overlay,b'unknown overlay'),(self.nfs,b'wrong profile')]
        for path,wrong in cases:
            before=path.read_bytes();path.write_bytes(wrong)
            try:
                with mock.patch.object(w,'write_private_file') as write:
                    with self.assertRaises(w.Refusal):self.publish()
                    write.assert_not_called()
            finally:path.write_bytes(before)
        self.inventory=b'changed inventory'
        with self.assertRaises(w.Refusal):self.publish()
        self.inventory=b'inventory';self.manifest='f'*64
        with self.assertRaises(w.Refusal):self.publish()
    def test_nfs_activation_worker_cli_does_not_replace_local_enrollment(self):
        for command,options in (('activate-external-nfs-libraries',{}),('activate-external-nfs-libraries-test',{'channel':'test'})):
            with mock.patch.object(w,'activate_external_nfs_libraries',create=True) as activate:
                deps=mock.Mock();w.main([command],deps);activate.assert_called_once_with(deps,**options)


class NfsActivationEntryTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.root=Path(self.temp.name)
        self.config={'channel':'test','compose_project_dir':'/opt/homecloud','runtime_env':str(self.root/'runtime.env'),'docker_config':'/etc/homecloud/docker'}
        (self.root/'external-libraries-nfs.pending.json').write_bytes(NFS_RAW)
        self.installed={'manifest_sha256':'d'*64};self.ssd={'mode':'on','override':str(self.root/'upload-ssd.compose.json')}
        self.preflight={'_ext_parse_nfs_profile':lambda raw:{source['key']:source for source in json.loads(raw)['sources']},'EXTERNAL_NFS_PROFILE_PROTOCOL':'external-nfs-readonly-v2'}
        self.helper={'EXTERNAL_AUTHORITY_HANDOFF':w.EXTERNAL_AUTHORITY_HANDOFF,'EXTERNAL_NFS_PROFILE_PROTOCOL':'external-nfs-readonly-v2'}
        self.running=True
        def load(_config,_lock,name,**_kwargs):return self.preflight if name=='preflight.py' else self.helper
        def command(_config,_deps,argv,**_kwargs):
            if 'ps' in argv:return 'live' if self.running else ''
            raise AssertionError('unexpected command under gate')
        self.stack=contextlib.ExitStack();self.addCleanup(self.stack.close)
        mocks={'CONFIG_PATH':self.root/'update-config.json','BASE_DIR':self.root/'update',
               '__homecloud_ssd_launcher_protocol__':w.SSD_LAUNCHER_PROTOCOL}
        for name,value in mocks.items():self.stack.enter_context(mock.patch.object(w,name,value,create=True))
        self.stack.enter_context(mock.patch.object(w.sys,'platform','linux'));self.stack.enter_context(mock.patch.object(w.os,'geteuid',return_value=0))
        for name,value in {
            'load_config':self.config,'configured_channel':'test','check_ssd_setup':True,'acquire_operation_locks':(1,2),
            'verify_ssd_rollback_locks':None,'assert_no_foreign_operation':None,'journal_exists':False,
            'checkpoint_intent':self.root/'checkpoint','load_public_key':b'key','read_installed_lock':(self.installed,b'signed'),
            'verify_local_deployment':(self.installed,b'signed'),'verify_ssd_update_source_protocol':None,
            'require_bound_runtime_launcher':None,'verify_recovery_runtime':('project','b'*64),
            'read_upload_lifecycle_contract':self.ssd,'read_upload_lifecycle_inventory':(self.root,{},b'inventory'),
            'release_operation_locks':None}.items():self.stack.enter_context(mock.patch.object(w,name,return_value=value))
        self.stack.enter_context(mock.patch.object(w,'load_signed_module',side_effect=load))
        self.stack.enter_context(mock.patch.object(w,'check_output',side_effect=command))
        self.stack.enter_context(mock.patch.object(w,'read_upload_config_bytes',side_effect=lambda path,*a,**k:Path(path).read_bytes()))
    def test_running_stack_blocks_changed_nfs_enrollment_before_any_write(self):
        with mock.patch.object(w,'write_private_file') as write, mock.patch.object(w,'qualified_external_compose') as qualify:
            with self.assertRaisesRegex(w.Refusal,'stop the verified stack'):w.activate_external_nfs_libraries(mock.Mock(),channel='test')
            write.assert_not_called();qualify.assert_not_called()
    def test_signed_nfs_checkpoint_capability_required_before_any_write(self):
        self.running=False;del self.helper['EXTERNAL_NFS_PROFILE_PROTOCOL']
        with mock.patch.object(w,'write_private_file') as write:
            with self.assertRaisesRegex(w.Refusal,'NFS'):w.activate_external_nfs_libraries(mock.Mock(),channel='test')
            write.assert_not_called()
    def test_running_exact_pending_profile_is_idempotent(self):
        (self.root/'external-libraries-nfs.json').write_bytes(NFS_RAW);(self.root/'external-libraries.compose.json').write_bytes(b'overlay')
        binding={'backend':NFS_PLAN['services']['backend'],'ssd':self.ssd}
        with mock.patch.object(w,'qualified_external_compose',return_value=binding),mock.patch.object(w,'qualify_upload_runtime') as runtime,mock.patch.object(w,'write_private_file') as write:
            w.activate_external_nfs_libraries(mock.Mock(),channel='test');runtime.assert_called_once();write.assert_not_called()


    def _stopped_fixture(self, *, mismatch=False, interrupt_overlay=False):
        self.running=False
        root=self.root
        overlay=root/'external-libraries.compose.json'
        active=root/'external-libraries-nfs.json'
        journal=root/'external-libraries-nfs.activation.json'
        payload=(w.canonical(NFS_PLAN)+'\n').encode('ascii')
        authority=sha(w.canonical({'format':'external-libraries-parity-v2','local_profile_sha256':None,
                                   'nfs_profile_sha256':sha(NFS_RAW),'overlay_sha256':sha(payload)}).encode('ascii'))
        binding={'backend':NFS_PLAN['services']['backend'],'path':str(overlay),'ssd':self.ssd,
                 'payload':payload,'sha256':sha(payload),'authority_sha256':authority}
        Path(self.ssd['override']).write_text('{"services":{"backend":{}}}')
        baseline={'name':'project','services':{key:{'image':key} for key in ('db','backend','frontend','ingress')}}
        rendered={**baseline,'services':{**baseline['services'],'backend':{**baseline['services']['backend'],**binding['backend']}}}
        compat={'without_qualified_external':lambda project,backend:baseline if not mismatch else {},
                'without_qualified_upload':mock.Mock()}
        prior_loader=w.load_signed_module.side_effect
        w.load_signed_module.side_effect=lambda *a,**kw:compat if a[2]=='update-compatibility.py' else prior_loader(*a,**kw)
        def qualify(_config,_lock,**kw):
            if kw.get('nfs_enrollment'):return binding
            return binding if active.exists() and overlay.exists() else None
        def command(_config,_deps,argv,**kw):
            if 'ps' in argv:return ''
            if 'config' in argv:
                self.assertTrue(journal.exists())
                return json.dumps(rendered if str(overlay) in argv else baseline)
            if 'up' in argv:
                self.assertFalse(journal.exists());self.assertEqual(active.read_bytes(),NFS_RAW)
                self.assertEqual(overlay.read_bytes(),payload);return 'running'
            raise AssertionError(argv)
        def write(path,data,**kw):
            if interrupt_overlay and path == overlay:raise OSError('synthetic interruption')
            path.write_bytes(data)
        w.check_output.side_effect=command
        self.stack.enter_context(mock.patch.object(w,'qualified_external_compose',side_effect=qualify))
        self.stack.enter_context(mock.patch.object(w,'write_private_file',side_effect=write))
        self.stack.enter_context(mock.patch.object(w,'lock_image_refs',return_value=('backend','frontend')))
        self.stack.enter_context(mock.patch.object(w,'base_compose_command',side_effect=lambda *a,**kw:['docker','compose']))
        self.stack.enter_context(mock.patch.object(w,'fsync_dir'))
        runtime=self.stack.enter_context(mock.patch.object(w,'qualify_upload_runtime'))
        return active,overlay,journal,runtime,binding
    def test_stopped_activation_removes_journal_only_after_render_and_signed_proof(self):
        active,overlay,journal,runtime,binding=self._stopped_fixture()
        w.activate_external_nfs_libraries(mock.Mock(),channel='test')
        self.assertEqual(active.read_bytes(),NFS_RAW);self.assertEqual(overlay.read_bytes(),binding['payload'])
        self.assertFalse(journal.exists());runtime.assert_called_once()
    def test_render_mismatch_keeps_journal_and_never_starts(self):
        active,overlay,journal,runtime,_=self._stopped_fixture(mismatch=True)
        with self.assertRaisesRegex(w.Refusal,'signed project identity'):
            w.activate_external_nfs_libraries(mock.Mock(),channel='test')
        self.assertTrue(journal.exists());runtime.assert_not_called()
        self.assertFalse(any('up' in call.args[2] for call in w.check_output.call_args_list))
    def test_interrupted_overlay_never_starts(self):
        active,overlay,journal,runtime,_=self._stopped_fixture(interrupt_overlay=True)
        with self.assertRaises(OSError):w.activate_external_nfs_libraries(mock.Mock(),channel='test')
        self.assertTrue(journal.exists());self.assertEqual(active.read_bytes(),NFS_RAW)
        self.assertFalse(overlay.exists());runtime.assert_not_called()


class CaptureActivationStateTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup);self.root=Path(self.temp.name).resolve()
        self.profile=self.root/'external-libraries-nfs-append.json';self.pending=self.root/'external-libraries-nfs-capture.pending.json'
        self.active=self.root/'external-libraries-nfs-capture.json';self.overlay=self.root/'external-libraries.compose.json'
        self.journal=self.root/'external-libraries-nfs-capture.activation.json'
        self.local=self.root/'external-libraries.json'
        self.profile.write_bytes(b'v3-profile');self.overlay.write_bytes(b'old overlay');self.local.write_bytes(b'local profile')
        self.capability=(w.canonical({'format':'homecloud-nfs-capture-capability-v1','profileSha256':sha(self.profile.read_bytes()),'sourceIdentity':'nfs-append-v1:'+'b'*64,'allocation':'native-fallocate-statx-v1'})+'\n').encode('ascii');self.pending.write_bytes(self.capability)
        inventory=b'inventory';self.inventory=inventory;self.manifest='d'*64
        old_payload=b'old overlay';new_payload=b'new overlay';ssd={'mode':'on'}
        prior={'format':'external-libraries-parity-v3','local_profile_sha256':sha(self.local.read_bytes()),'nfs_profile_sha256':None,
               'nfs_append_profile_sha256':sha(self.profile.read_bytes()),'overlay_sha256':sha(old_payload)}
        self.old={'payload':old_payload,'sha256':sha(old_payload),'authority_sha256':sha(w.canonical(prior).encode('ascii')),'ssd':ssd,'append_writer':{}}
        next_authority={**prior,'format':'external-libraries-parity-v3-capture-v1','nfs_capture_capability_sha256':sha(self.pending.read_bytes()),'overlay_sha256':sha(new_payload)}
        self.new={'payload':new_payload,'sha256':sha(new_payload),'authority_sha256':sha(w.canonical(next_authority).encode('ascii')),'ssd':ssd,'append_writer':{}}
        self.proof={'format':w._APPEND_GENERATION_FORMAT,'phase':'retired','generationId':'11111111-1111-4111-8111-111111111111',
                   'bootId':'22222222-2222-4222-8222-222222222222','containerId':'a'*64,'sourceIdentity':'nfs-append-v1:'+'b'*64,
                   'authoritySha256':self.old['authority_sha256'],'startedAt':'2026-12-28T01:00:00Z','cgroup':'/docker/'+'a'*64}
        self.stack=contextlib.ExitStack();self.addCleanup(self.stack.close)
        # The real production contract remains uid/gid 0. Unit fixtures run
        # without privilege on hosted Linux and emulate only the authority IDs
        # with their own real filesystem owner; stat/inode/mode checks stay real.
        owner=self.root.stat()
        self.stack.enter_context(mock.patch.object(w,'ROOT_UID',owner.st_uid))
        self.stack.enter_context(mock.patch.object(w,'ROOT_GID',owner.st_gid))
        self.stack.enter_context(mock.patch.object(w,'read_upload_config_bytes',side_effect=lambda path,*a,**k:Path(path).read_bytes()))
    def publish(self,proof=None):
        return w.publish_capture_activation(self.root,self.old,self.new,self.manifest,self.inventory,self.proof if proof is None else proof)
    def test_reconstruct_previous_binding_only_exact_capture_pair(self):
        reader='HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_CAPTURE_SOURCES';writer='HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES'
        raw='[{"protocol":"append-resumable-v1"}]'
        backend={'environment':{'old-reader':'yes',reader:raw},'volumes':[]}
        append={'environment':{'old-writer':'yes',writer:raw},'volumes':[]}
        new={**self.new,'backend':backend,'append_writer':append,'path':str(self.overlay)}
        new['payload']=(w.canonical({'services':{'backend':backend,'nfs-append-writer':append}})+'\n').encode('ascii')
        new['sha256']=sha(new['payload'])
        new_authority={'format':'external-libraries-parity-v3-capture-v1','local_profile_sha256':sha(self.local.read_bytes()),
                       'nfs_profile_sha256':None,'nfs_append_profile_sha256':sha(self.profile.read_bytes()),
                       'nfs_capture_capability_sha256':sha(self.pending.read_bytes()),'overlay_sha256':new['sha256']}
        new['authority_sha256']=sha(w.canonical(new_authority).encode('ascii'))
        expected={'services':{'backend':{'environment':{'old-reader':'yes'},'volumes':[]},'nfs-append-writer':{'environment':{'old-writer':'yes'},'volumes':[]}}}
        snapshot=w.capture_activation_snapshot(self.root)
        prior=w.reconstruct_capture_previous_binding(snapshot,new)
        self.assertEqual(prior['payload'],(w.canonical(expected)+'\n').encode('ascii'))
        self.assertEqual(prior['sha256'],sha(prior['payload']))
        self.assertEqual(prior['backend'],expected['services']['backend']);self.assertEqual(prior['append_writer'],expected['services']['nfs-append-writer'])
        self.assertEqual(new['backend']['environment'][reader],raw)
        modified=json.loads(json.dumps({'backend':backend,'append_writer':append}))
        modified['append_writer']['environment'][writer]='foreign'
        with self.assertRaises(w.Refusal):w.reconstruct_capture_previous_binding(snapshot,{**new,**modified})
        with self.assertRaises(w.Refusal):w.reconstruct_capture_previous_binding(snapshot,{**new,'payload':b'foreign'})
    def test_reverse_publication_replays_only_exact_capability_and_overlay(self):
        self.active.write_bytes(self.capability);self.overlay.write_bytes(self.new['payload'])
        retired=dict(self.proof,authoritySha256=self.new['authority_sha256'])
        def interrupted(path,data,**kw):
            if path==self.overlay:raise OSError('fixture power loss')
            path.write_bytes(data)
        with mock.patch.object(w,'write_private_file',side_effect=interrupted):
            with self.assertRaises(OSError):w.publish_capture_deactivation(self.root,self.new,self.old,self.manifest,self.inventory,retired)
        self.assertFalse(self.active.exists());self.assertEqual(self.pending.read_bytes(),self.capability)
        self.assertEqual(self.overlay.read_bytes(),self.new['payload']);self.assertTrue(self.journal.exists())
        self.overlay.write_bytes(b'foreign')
        with self.assertRaises(w.Refusal):w.publish_capture_deactivation(self.root,self.new,self.old,self.manifest,self.inventory,retired)
        self.overlay.write_bytes(self.new['payload'])
        result=w.publish_capture_deactivation(self.root,self.new,self.old,self.manifest,self.inventory,retired)
        self.assertEqual(result['old_authority_sha256'],self.new['authority_sha256'])
        self.assertEqual(result['new_authority_sha256'],self.old['authority_sha256'])
        self.assertEqual(self.overlay.read_bytes(),self.old['payload']);self.assertFalse(self.active.exists())
        self.assertEqual(w.publish_capture_deactivation(self.root,self.new,self.old,self.manifest,self.inventory,retired),result)
        self.assertEqual(self.profile.read_bytes(),b'v3-profile')

    def test_reverse_cutover_preserves_exact_direction_and_archives_proof(self):
        self.active.write_bytes(self.capability);self.overlay.write_bytes(self.new['payload'])
        root=self.root/'maintenance';root.mkdir(mode=0o711);root.chmod(0o711)
        active=dict(self.proof,phase='active',authoritySha256=self.new['authority_sha256'])
        roles={'backend':'1'*64,'db':'2'*64,'frontend':'3'*64,'ingress':'4'*64}
        state=w.begin_capture_cutover(root,self.new,self.manifest,self.inventory,'fixture',active,roles,lambda:None,runtime_sha256='9'*64,reverse=True)
        self.assertEqual(state['format'],w.CAPTURE_REVERSE_FORMAT)
        retired=dict(active,phase='retired');state=w.capture_mark_stopped(root,state,retired,lambda:None)
        receipt=w.publish_capture_deactivation(self.root,self.new,self.old,self.manifest,self.inventory,retired)
        with self.assertRaises(w.Refusal):w.validate_capture_cutover(dict(state,format=w.CAPTURE_CUTOVER_FORMAT,phase='published',publication=receipt))
        state=w.capture_mark_published(root,state,receipt,lambda:None)
        w.capture_finish_publication(root,state);state=w.capture_begin_start(root,state,lambda:None)
        current=dict(active,generationId='44444444-4444-4444-8444-444444444444',containerId='5'*64,cgroup='/docker/'+'5'*64,authoritySha256=self.old['authority_sha256'])
        state=w.capture_mark_committing(root,state,current,dict(roles,backend='6'*64),lambda:None)
        w.archive_reverse_pending(root,state);self.assertFalse(self.pending.exists())
        self.assertEqual(w.reverse_pending_archive(self.root,receipt['capability_sha256']).read_bytes(),self.capability)
        w.archive_reverse_pending(root,state);w.capture_retire_cutover(root,state,lambda:None)
        self.assertIsNone(w.read_capture_cutover(root));self.assertEqual(self.overlay.read_bytes(),self.old['payload'])

    def test_exact_retired_prior_and_interrupted_publication(self):
        writes=[]
        def interrupted(path,data,**kw):
            writes.append(path)
            if path==self.overlay:raise OSError('fixture')
            path.write_bytes(data)
        with mock.patch.object(w,'write_private_file',side_effect=interrupted):
            with self.assertRaises(OSError):self.publish()
        self.assertEqual(writes,[self.journal,self.active,self.overlay])
        self.assertEqual(self.profile.read_bytes(),b'v3-profile');self.assertEqual(self.overlay.read_bytes(),b'old overlay')
        journal=self.journal.read_bytes();writes.clear()
        def complete(path,data,**kw):writes.append(path);path.write_bytes(data)
        with mock.patch.object(w,'write_private_file',side_effect=complete):
            result=self.publish();self.assertEqual(writes,[self.overlay]);writes.clear()
            self.assertEqual(self.publish(),result);self.assertEqual(writes,[])
        self.assertEqual(journal,self.journal.read_bytes());self.assertEqual(self.overlay.read_bytes(),self.new['payload'])
        self.assertEqual(self.active.read_bytes(),self.pending.read_bytes())
        self.assertEqual(result['retired_generation_sha256'],sha(w.canonical(self.proof).encode('ascii')))
    def test_changed_authority_and_unretired_proof_never_publishes(self):
        for proof in (dict(self.proof,phase='active'),dict(self.proof,authoritySha256='0'*64),dict(self.proof,sourceIdentity='nfs-append-v1:'+'c'*64)):
            with mock.patch.object(w,'write_private_file') as write:
                with self.assertRaises(w.Refusal):self.publish(proof)
                write.assert_not_called()
        for path in (self.local,self.profile,self.pending,self.overlay):
            initial=path.read_bytes();path.write_bytes(b'changed')
            try:
                with mock.patch.object(w,'write_private_file') as write:
                    with self.assertRaises(w.Refusal):self.publish()
                    write.assert_not_called()
            finally:path.write_bytes(initial)
    def test_stopped_coordinator_checks_ledger_and_render_before_returning(self):
        reader='HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_CAPTURE_SOURCES';writer='HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES'
        raw='[{"protocol":"append-resumable-v1"}]'
        backend={'environment':{'old-reader':'yes',reader:raw},'volumes':[]}
        append={'environment':{'old-writer':'yes',writer:raw},'volumes':[]}
        new={**self.new,'backend':backend,'append_writer':append,'path':str(self.overlay)}
        new['payload']=(w.canonical({'services':{'backend':backend,'nfs-append-writer':append}})+'\n').encode('ascii')
        new['sha256']=sha(new['payload'])
        authority={'format':'external-libraries-parity-v3-capture-v1','local_profile_sha256':sha(self.local.read_bytes()),
                   'nfs_profile_sha256':None,'nfs_append_profile_sha256':sha(self.profile.read_bytes()),
                   'nfs_capture_capability_sha256':sha(self.pending.read_bytes()),'overlay_sha256':new['sha256']}
        new['authority_sha256']=sha(w.canonical(authority).encode('ascii'))
        old=w.reconstruct_capture_previous_binding(w.capture_activation_snapshot(self.root),new)
        self.overlay.write_bytes(old['payload'])
        retired={**self.proof,'authoritySha256':old['authority_sha256']}
        installed={'manifest_sha256':self.manifest};signed=b'lock';inventory=self.inventory
        config={'runtime_env':'fixture'};deps=mock.Mock();descriptors=mock.Mock();project='fixture'
        confirm=mock.Mock()
        preflight={'EXTERNAL_NFS_CAPTURE_PROFILE_PROTOCOL':w.EXTERNAL_NFS_CAPTURE_PROFILE_PROTOCOL,
                   '_ext_parse_append_profile':lambda raw:{'nas':{'key':'nas'}},
                   'observe_nfs_capture_capability':lambda path,key:json.loads(self.capability)}
        actual={'name':project,'services':{'backend':{},'db':{},'frontend':{},'ingress':{},'nfs-append-writer':{}}}
        baseline={'name':project,'services':{'backend':{},'db':{},'frontend':{},'ingress':{}}}
        with contextlib.ExitStack() as stack:
            ledger=stack.enter_context(mock.patch.object(w,'append_ledger_read',side_effect=lambda _d,name:None if name=='active.json' else retired))
            for patcher in (
                mock.patch.object(w,'CONFIG_PATH',self.root/'update-config.json'),
                mock.patch.object(w,'_APPEND_IPC',self.root/'ipc'),
                mock.patch.object(w,'append_ledger_directory',return_value=self.root/'ledger'),
                mock.patch.object(w,'verify_ssd_rollback_locks'),
                mock.patch.object(w,'verify_local_deployment',return_value=(installed,signed)),
                mock.patch.object(w,'read_installed_lock',return_value=(installed,signed)),
                mock.patch.object(w,'load_public_key',return_value=b'key'),
                mock.patch.object(w,'read_upload_lifecycle_inventory',return_value=(self.root,{},inventory)),
                mock.patch.object(w,'read_upload_lifecycle_contract',return_value=old['ssd']),
                mock.patch.object(w,'load_signed_module',side_effect=lambda *a,**kw:preflight if a[2]=='preflight.py' else
                    {'NFS_CAPTURE_REFERENCE_RECOVERY_PROTOCOL':'nfs-capture-reference-only-v1','ConfigError':ValueError,
                     'ordinary_ssd_append_reference_inventory':lambda b:{'reference':{'nfs_authority_sha256':b['authority_sha256'],
                       'nfs_append_sources':[{'source_key':'nas','source_identity':retired['sourceIdentity'],'contents':'reference-only'}]}}} if a[2]=='recovery_config.py' else {}),
                mock.patch.object(w,'qualified_external_compose',side_effect=lambda *a,**kw:new if kw.get('capture_enrollment') else old),
                mock.patch.object(w,'qualified_active_site_edge',return_value=None),
                mock.patch.object(w,'base_compose_command',return_value=['docker','compose']),
                mock.patch.object(w,'qualified_compose_command',return_value=['docker','compose','-f','new']),
                mock.patch.object(w,'check_output',side_effect=lambda _c,_d,argv,**kw:'' if 'ps' in argv else json.dumps(actual if 'new' in argv else baseline)),
                mock.patch.object(w,'write_private_file',side_effect=lambda path,data,**kw:path.write_bytes(data)),
            ):stack.enter_context(patcher)
            normalize=stack.enter_context(mock.patch.object(w,'normalize_external_compose',return_value={}))
            args=(config,deps,descriptors,installed,signed,project,retired['generationId'],confirm)
            with self.assertRaises(w.Refusal):w.publish_stopped_capture_binding(*args)
            self.assertTrue(self.journal.exists());self.assertEqual(self.overlay.read_bytes(),new['payload'])
            normalize.return_value=baseline
            binding,receipt=w.publish_stopped_capture_binding(*args)
            self.assertEqual(binding,new);self.assertEqual(receipt['retired_generation_id'],retired['generationId'])
            self.assertTrue(self.journal.exists());self.assertGreater(confirm.call_count,3)
            ledger.side_effect=lambda _d,name:retired
            with self.assertRaises(w.Refusal):w.publish_stopped_capture_binding(*args)
            self.assertEqual(self.overlay.read_bytes(),new['payload'])

    def test_capture_cutover_root_rejects_foreign_owner_and_mode(self):
        root=self.root/'owner-bound-maintenance';root.mkdir(mode=0o711);root.chmod(0o711)
        self.assertEqual(w.capture_cutover_root(root),root)
        with mock.patch.object(w,'ROOT_UID',root.stat().st_uid+1):
            with self.assertRaisesRegex(w.Refusal,'invalid NFS capture cutover root'):
                w.capture_cutover_root(root)
        root.chmod(0o700)
        with self.assertRaisesRegex(w.Refusal,'invalid NFS capture cutover root'):
            w.capture_cutover_root(root)

    def test_cutover_durable_drain_fence_requires_exact_owner_and_replays_link(self):
        root=self.root/'maintenance';root.mkdir(mode=0o711);root.chmod(0o711)
        active={**self.proof,'phase':'active'}
        roles={name:digit*64 for name,digit in (('db','1'),('backend','2'),('frontend','3'),('ingress','4'))}
        confirm=mock.Mock();marker=root/'maintenance.inhibit';pending=root/'nfs-capture.pending.json'
        with mock.patch.object(w.os,'link',side_effect=OSError('synthetic crash before marker link')):
            with self.assertRaises(OSError):
                w.begin_capture_cutover(root,self.old,self.manifest,self.inventory,'fixture',active,roles,confirm,runtime_sha256='9'*64)
        self.assertTrue(pending.exists());self.assertFalse(marker.exists())
        state=w.read_capture_cutover(root)
        self.assertEqual(state['phase'],'drained');self.assertEqual(state['oldGeneration'],active)
        self.assertEqual(state['oldAuthoritySha256'],self.old['authority_sha256'])
        w.finish_capture_inhibitor_publication(root,state)
        self.assertTrue(marker.exists());self.assertEqual(marker.read_bytes(),b'homecloud-maintenance-v1\n')
        self.assertEqual(w.os.getxattr(marker,'user.homecloud.update-operation'),state['operationId'].encode())
        w.finish_capture_inhibitor_publication(root,state)
        with self.assertRaises(w.Refusal):w.begin_capture_cutover(root,self.old,self.manifest,self.inventory,'fixture',active,roles,confirm,runtime_sha256='9'*64)
        marker.unlink();marker.write_bytes(b'foreign');marker.chmod(0o600)
        with self.assertRaises(w.Refusal):w.finish_capture_inhibitor_publication(root,state)
        self.assertEqual(marker.read_bytes(),b'foreign');self.assertEqual(w.read_capture_cutover(root),state)
        self.assertGreaterEqual(confirm.call_count,2)

    def begin_cutover_fixture(self):
        root=self.root/'maintenance';root.mkdir(mode=0o711);root.chmod(0o711)
        roles={name:digit*64 for name,digit in (('db','1'),('backend','2'),('frontend','3'),('ingress','4'))}
        state=w.begin_capture_cutover(root,self.old,self.manifest,self.inventory,'fixture',dict(self.proof,phase='active'),roles,lambda:None,runtime_sha256='9'*64)
        return root,state

    def test_cutover_durable_stopped_publish_start_and_commit_recovery(self):
        root,state=self.begin_cutover_fixture()
        stopped=mock.Mock()
        with self.assertRaises(w.Refusal):w.capture_mark_stopped(root,state,dict(self.proof,containerId='f'*64),stopped)
        self.assertEqual(w.read_capture_cutover(root),state)
        state=w.capture_mark_stopped(root,state,self.proof,stopped)
        self.assertEqual(state['phase'],'stopped')
        receipt=self.publish()
        with self.assertRaises(w.Refusal):w.capture_mark_published(root,state,dict(receipt,new_authority_sha256='e'*64),stopped)
        state=w.capture_mark_published(root,state,receipt,stopped)
        self.assertEqual(state['phase'],'published')
        self.assertTrue(self.journal.exists())
        # Power loss after removal has an exact outer copy of the receipt.
        w.capture_finish_publication(root,state)
        self.assertFalse(self.journal.exists());w.capture_finish_publication(root,state)
        marker=root/'maintenance.inhibit'
        with mock.patch.object(w.Path,'unlink',side_effect=OSError('synthetic crash before inhibitor unlink')):
            with self.assertRaises(OSError):w.capture_begin_start(root,state,stopped)
        state=w.read_capture_cutover(root)
        self.assertEqual(state['phase'],'starting');self.assertTrue(marker.exists())
        w.capture_complete_start_handoff(root,state);w.capture_complete_start_handoff(root,state)
        self.assertFalse(marker.exists());self.assertEqual(w.read_capture_cutover(root),state)
        new=dict(self.proof,phase='active',generationId='33333333-3333-4333-8333-333333333333',
                 containerId='e'*64,cgroup='/docker/'+'e'*64,authoritySha256=self.new['authority_sha256'])
        roles=dict(state['roleIds'],backend='5'*64)
        with self.assertRaises(w.Refusal):w.capture_mark_committing(root,state,dict(new,authoritySha256='f'*64),roles,stopped)
        state=w.capture_mark_committing(root,state,new,roles,stopped)
        self.assertEqual(state['phase'],'committing')
        edge=mock.Mock(side_effect=w.Refusal('edge is closed'))
        with self.assertRaises(w.Refusal):w.capture_retire_cutover(root,state,edge)
        self.assertEqual(w.read_capture_cutover(root),state)
        edge.side_effect=None
        w.capture_retire_cutover(root,state,edge)
        self.assertIsNone(w.read_capture_cutover(root))

    def test_capture_fence_bypass_is_exact_and_foreign_marker_refused(self):
        root,state=self.begin_cutover_fixture();marker=root/'maintenance.inhibit'
        with mock.patch.object(w,'CONFIG_PATH',self.root/'update-config.json'),mock.patch.object(w,'verify_deployment_parents'),mock.patch.object(w,'verify_deployment_directory'),mock.patch.object(w,'nas_read_state',return_value=None):
            with self.assertRaises(w.Refusal):w.assert_no_foreign_operation()
            w.assert_no_foreign_operation(capture_state=state)
            with self.assertRaises(w.Refusal):w.assert_no_foreign_operation(capture_state=dict(state,manifestSha256='e'*64))
            with self.assertRaises(w.Refusal):w.assert_no_foreign_operation(capture_state=state,allow_nfs_activation=True)
            with self.assertRaises(w.Refusal):w.assert_no_foreign_operation(capture_state=state,nas_state={})
            marker.unlink();marker.write_bytes(b'foreign');marker.chmod(0o600)
            with self.assertRaises(w.Refusal):w.assert_no_foreign_operation(capture_state=state)
            self.assertEqual(marker.read_bytes(),b'foreign')

    def test_outer_publication_refuses_edited_receipt_or_profile_and_start_has_own_marker(self):
        root,state=self.begin_cutover_fixture()
        state=w.capture_mark_stopped(root,state,self.proof,lambda:None)
        receipt=self.publish()
        state=w.capture_mark_published(root,state,receipt,lambda:None)
        self.journal.write_bytes(b'foreign')
        with self.assertRaises(w.Refusal):w.capture_finish_publication(root,state)
        self.assertTrue(self.journal.exists())
        self.journal.write_bytes((w.canonical(receipt)+'\n').encode('ascii'))
        w.capture_finish_publication(root,state)
        self.overlay.write_bytes(b'foreign')
        with self.assertRaises(w.Refusal):w.capture_begin_start(root,state,lambda:None)
        self.assertEqual(w.read_capture_cutover(root),state)
        self.overlay.write_bytes(self.new['payload'])
        marker=root/'maintenance.inhibit';marker.unlink();marker.write_bytes(b'foreign');marker.chmod(0o600)
        with self.assertRaises(w.Refusal):w.capture_begin_start(root,state,lambda:None)
        self.assertEqual(marker.read_bytes(),b'foreign')
        self.assertEqual(w.read_capture_cutover(root),state)

    def test_capture_site_edge_allows_only_committing_exact_runtime(self):
        root,state=self.begin_cutover_fixture()
        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.object(w,'CONFIG_PATH',self.root/'update-config.json'))
            stack.enter_context(mock.patch.object(w,'verify_deployment_parents'))
            stack.enter_context(mock.patch.object(w,'verify_deployment_directory'))
            stack.enter_context(mock.patch.object(w,'verify_ssd_rollback_locks'))
            stack.enter_context(mock.patch.object(w,'journal_exists',return_value=False))
            stack.enter_context(mock.patch.object(w,'BASE_DIR',self.root/'base'))
            stack.enter_context(mock.patch.object(w,'checkpoint_intent',return_value=self.root/'absent'))
            with self.assertRaises(w.Refusal):w.require_site_edge_host_idle((1,2),capture_state=state)
            state=w.capture_mark_stopped(root,state,self.proof,lambda:None)
            state=w.capture_mark_published(root,state,self.publish(),lambda:None)
            w.capture_finish_publication(root,state)
            state=w.capture_begin_start(root,state,lambda:None)
            with self.assertRaises(w.Refusal):w.require_site_edge_host_idle((1,2),capture_state=state)
            new=dict(self.proof,phase='active',generationId='33333333-3333-4333-8333-333333333333',
                     containerId='e'*64,cgroup='/docker/'+'e'*64,authoritySha256=self.new['authority_sha256'])
            roles=dict(state['roleIds'],backend='5'*64)
            state=w.capture_mark_committing(root,state,new,roles,lambda:None)
            w.require_site_edge_host_idle((1,2),capture_state=state)
            proof={'manifest_sha256':self.manifest,'runtime_sha256':'9'*64,'project':'fixture','containers':{r:{'container_id':cid} for r,cid in roles.items()},'upload':self.new['ssd']}
            stack.enter_context(mock.patch.object(w,'qualified_external_compose',return_value=self.new))
            stack.enter_context(mock.patch.object(w,'append_ledger_directory',return_value=self.root/'ledger'))
            ledger=stack.enter_context(mock.patch.object(w,'append_ledger_read',side_effect=lambda _d,name:new if name=='active.json' else self.proof))
            inspect=stack.enter_context(mock.patch.object(w,'inspect_qualified_append_writer',return_value={'receipt':new,'stopped':False}))
            installed={'manifest_sha256':self.manifest}
            w.capture_verify_ready_runtime({},object(),installed,'fixture',proof,state)
            wrong=dict(proof,containers={**proof['containers'],'backend':{'container_id':'f'*64}})
            with self.assertRaises(w.Refusal):w.capture_verify_ready_runtime({},object(),installed,'fixture',wrong,state)
            inspect.return_value={'receipt':dict(new,generationId='44444444-4444-4444-8444-444444444444'),'stopped':False}
            with self.assertRaises(w.Refusal):w.capture_verify_ready_runtime({},object(),installed,'fixture',proof,state)
            ledger.side_effect=None;ledger.return_value=None
            with self.assertRaises(w.Refusal):w.capture_verify_ready_runtime({},object(),installed,'fixture',proof,state)
            with self.assertRaises(w.Refusal):w.require_site_edge_host_idle((1,2),capture_state=state,nas_state={})

    def test_capture_old_stack_never_stops_a_foreign_container(self):
        root,state=self.begin_cutover_fixture()
        all_ids=dict(state['roleIds'],**{w._APPEND_ROLE:state['oldGeneration']['containerId']})
        states={role:'running' for role in all_ids}
        def output(_config,_deps,args,**kw):
            if args[:2]==['docker','compose']:
                return all_ids.get(args[-1],'')
            if args[:2]==['docker','ps']:
                if args[-1].startswith('label=com.docker.compose.service='):
                    return all_ids.get(args[-1].split('=',2)[-1],'')
                return '\n'.join(all_ids.values())
            if args[:3]==['docker','container','inspect']:
                cid=args[-1];role=next(key for key,val in all_ids.items() if val==cid);status=states[role]
                return '\n'.join([cid,json.dumps({'com.docker.compose.project':'fixture','com.docker.compose.service':role,
                  'com.docker.compose.oneoff':'False','com.docker.compose.project.working_dir':'/opt/homecloud'}),
                  json.dumps({'Status':status,'Running':status=='running','Pid':5 if status=='running' else 0,
                              'Paused':False,'Restarting':False,'Dead':False})])
            raise AssertionError(args)
        cfg={'compose_project_dir':'/opt/homecloud'}
        with mock.patch.object(w,'check_output',side_effect=output):
            observed=w.capture_old_role_states(cfg,object(),['docker','compose'],state)
            self.assertEqual(observed['backend'],('2'*64,'running'))
            all_ids['backend']='f'*64
            with self.assertRaises(w.Refusal):w.capture_old_role_states(cfg,object(),['docker','compose'],state)
            all_ids['backend']='2'*64
            all_ids['foreign']='f'*64
            with self.assertRaises(w.Refusal):w.capture_old_role_states(cfg,object(),['docker','compose'],state)
            del all_ids['foreign'];del all_ids[w._APPEND_ROLE]
            self.assertNotIn(w._APPEND_ROLE,w.capture_old_role_states(cfg,object(),['docker','compose'],state))

    def test_capture_old_stop_holds_drain_until_app_stop_then_db_stop(self):
        root,state=self.begin_cutover_fixture()
        states={role:(cid,'running') for role,cid in state['roleIds'].items()}
        states[w._APPEND_ROLE]=(state['oldGeneration']['containerId'],'running')
        cfg={};dep=object();installed={'manifest_sha256':self.manifest};handoff=mock.Mock();auth=mock.Mock()
        retired=False;order=[]
        def retire(*a,**kw):
            nonlocal retired
            a[-1]();assert not retired;retired=True;states.pop(w._APPEND_ROLE);order.append('retire')
            return self.proof
        def verify_retired(*a,**kw):
            if not retired:raise w.Refusal('not retired')
            self.assertNotIn(w._APPEND_ROLE,states);return self.proof
        def output(_c,_d,args,**kw):
            self.assertEqual(args[:4],['docker','stop','--time','30'])
            for cid in args[4:]:
                role=next(r for r,v in states.items() if v[0]==cid)
                states[role]=(cid,'exited');order.append(role)
            return ''
        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.object(w,'capture_old_role_states',side_effect=lambda *a,**kw:dict(states)))
            stack.enter_context(mock.patch.object(w,'capture_verify_retired_writer',side_effect=verify_retired))
            stack.enter_context(mock.patch.object(w,'retire_qualified_append_generation',side_effect=retire))
            stack.enter_context(mock.patch.object(w,'append_ledger_directory',return_value=self.root/'ledger'))
            stack.enter_context(mock.patch.object(w,'append_ledger_read',side_effect=lambda _d,name:self.proof if name.startswith('retired') and retired else state['oldGeneration'] if name=='active.json' and not retired else None))
            stack.enter_context(mock.patch.object(w,'close_active_site_edge',return_value=True))
            stack.enter_context(mock.patch.object(w,'check_output',side_effect=output))
            stack.enter_context(mock.patch.object(w,'qualified_compose_command',return_value=['docker','compose']))
            with self.assertRaises(w.Refusal):w.capture_stop_old_apps(cfg,dep,(1,2),installed,root,state,self.old,auth,None)
            self.assertEqual(order,[])
            w.capture_stop_old_apps(cfg,dep,(1,2),installed,root,state,self.old,auth,handoff)
            self.assertEqual(order[0],'retire')
            self.assertEqual(states['db'][1],'running');self.assertEqual(handoff.call_count>=2,True)
            w.capture_stop_old_apps(cfg,dep,(1,2),installed,root,state,self.old,auth,None)
            self.assertEqual(states['db'][1],'running')
            state=w.capture_finish_old_stop(cfg,dep,root,state,self.old,auth)
            self.assertEqual(order[-1],'db');self.assertEqual(state['phase'],'stopped')
            self.assertTrue(all(v[1]=='exited' for v in states.values()))

    def test_capture_startup_never_recreates_unqualified_new_role(self):
        root,state=self.begin_cutover_fixture()
        state=w.capture_mark_stopped(root,state,self.proof,lambda:None)
        state=w.capture_mark_published(root,state,self.publish(),lambda:None)
        w.capture_finish_publication(root,state);state=w.capture_begin_start(root,state,lambda:None)
        observed={role:(cid,'exited') for role,cid in state['roleIds'].items()}
        observed['backend']=('f'*64,'created')
        cfg={};dep=object();installed={'manifest_sha256':self.manifest};command=['docker','compose']
        def qualify(*a,**kw):
            role=kw['roles'][0]
            self.assertTrue(kw.get('capture_startup'))
            return {'manifest_sha256':self.manifest,'runtime_sha256':'9'*64,'project':'fixture',
                    'upload':self.new['ssd'],'containers':{role:{'container_id':observed[role][0],'forward_state':'created'}}}
        with mock.patch.object(w,'capture_project_role_states',side_effect=lambda *a,**kw:dict(observed)),mock.patch.object(w,'qualify_upload_runtime',side_effect=qualify) as check:
            w.capture_qualify_start_selection(cfg,dep,installed,command,root,state,self.new)
            self.assertEqual(check.call_count,1)
            check.side_effect=w.Refusal('foreign new backend')
            with self.assertRaises(w.Refusal):w.capture_qualify_start_selection(cfg,dep,installed,command,root,state,self.new)
            observed['backend']=(state['roleIds']['backend'],'running')
            with self.assertRaises(w.Refusal):w.capture_qualify_start_selection(cfg,dep,installed,command,root,state,self.new)
            observed['backend']=('f'*64,'exited')
            with self.assertRaises(w.Refusal):w.capture_qualify_start_selection(cfg,dep,installed,command,root,state,self.new)

    def test_capture_created_writer_is_started_only_with_exact_absent_transport(self):
        root,state=self.begin_cutover_fixture()
        state=w.capture_mark_stopped(root,state,self.proof,lambda:None)
        state=w.capture_mark_published(root,state,self.publish(),lambda:None)
        w.capture_finish_publication(root,state);state=w.capture_begin_start(root,state,lambda:None)
        cfg={};dep=object();installed={'manifest_sha256':self.manifest}
        cid='e'*64;created={'containerId':cid,'startedAt':'0001-01-01T00:00:00Z','created':True}
        new=dict(self.proof,phase='active',generationId='33333333-3333-4333-8333-333333333333',
                 containerId=cid,cgroup='/docker/'+cid,authoritySha256=self.new['authority_sha256'])
        auth=mock.Mock();ipc=self.root/'ipc';ipc.mkdir()
        ledger=self.root/'ledger';ledger.mkdir()
        def output(_c,_d,args,**kw):
            if args[:2]==['docker','compose']:return cid
            if args[:2]==['docker','start']:return cid
            if args[:3]==['docker','container','inspect']:return 'healthy'
            raise AssertionError(args)
        with contextlib.ExitStack() as stack:
            stack.enter_context(mock.patch.object(w,'_APPEND_IPC',ipc))
            stack.enter_context(mock.patch.object(w,'append_ledger_directory',return_value=ledger))
            stack.enter_context(mock.patch.object(w,'append_ledger_read',return_value=None))
            stack.enter_context(mock.patch.object(w,'qualified_compose_command',return_value=['docker','compose']))
            stack.enter_context(mock.patch.object(w,'inspect_qualified_append_writer',return_value=created))
            stack.enter_context(mock.patch.object(w,'start_registered_append_writer',return_value=new))
            calls=stack.enter_context(mock.patch.object(w,'check_output',side_effect=output))
            (ipc/'writer.sock').write_bytes(b'foreign')
            with self.assertRaises(w.Refusal):w.capture_start_writer(cfg,dep,installed,'fixture',self.new,auth)
            self.assertFalse(any(c.args[2][:2]==['docker','start'] for c in calls.call_args_list))
            (ipc/'writer.sock').unlink()
            self.assertEqual(w.capture_start_writer(cfg,dep,installed,'fixture',self.new,auth),new)
            self.assertTrue(any(c.args[2]==['docker','start',cid] for c in calls.call_args_list))
    def test_capture_drive_stopped_replays_to_ready_before_retiring_outer_intent(self):
        root,state=self.begin_cutover_fixture()
        state=w.capture_mark_stopped(root,state,self.proof,lambda:None)
        receipt=self.publish()
        new=dict(self.proof,phase='active',generationId='33333333-3333-4333-8333-333333333333',
                 containerId='e'*64,cgroup='/docker/'+'e'*64,authoritySha256=self.new['authority_sha256'])
        roles=dict(state['roleIds'],backend='5'*64)
        proof={'manifest_sha256':self.manifest,'runtime_sha256':'9'*64,'project':'fixture',
               'upload':self.new['ssd'],'containers':{r:{'container_id':cid} for r,cid in roles.items()}}
        old_observed={r:(cid,'exited') for r,cid in state['roleIds'].items()}
        installed={'manifest_sha256':self.manifest};signed=b'signed'
        order=[]
        def start(*args,**kwargs):
            self.assertEqual(w.read_capture_cutover(root)['phase'],'starting')
            self.assertFalse((root/'maintenance.inhibit').exists())
            order.append('start');return new,proof
        def open_gate(*args,**kwargs):
            state=kwargs['capture_state'];self.assertEqual(w.read_capture_cutover(root),state)
            self.assertEqual(state['phase'],'committing');order.append('public');return True
        with contextlib.ExitStack() as stack:
            for name,value in [('capture_verify_host_authority',mock.Mock()),('qualified_external_compose',mock.Mock(return_value=self.new)),
               ('base_compose_command',mock.Mock(return_value=['docker','compose'])),('qualified_active_site_edge',mock.Mock(return_value={'path':'edge'})),
               ('capture_old_role_states',mock.Mock(return_value=old_observed)),('capture_verify_retired_writer',mock.Mock(return_value=self.proof)),
               ('publish_stopped_capture_binding',mock.Mock(return_value=(self.new,receipt))),
               ('capture_start_application',mock.Mock(side_effect=start)),('capture_verify_ready_runtime',mock.Mock()),
               ('qualify_upload_runtime',mock.Mock(return_value=proof)),('close_active_site_edge',mock.Mock(return_value=True)),
               ('verify_database_migrations',mock.Mock()),('inspect_qualified_append_writer',mock.Mock(return_value={'receipt':new,'stopped':False})),
               ('append_ledger_directory',mock.Mock(return_value=self.root/'ledger')),('append_ledger_read',mock.Mock(return_value=new)),
               ('open_active_site_edge',mock.Mock(side_effect=open_gate))]:
                stack.enter_context(mock.patch.object(w,name,value))
            w.drive_capture_cutover({},object(),(1,2),installed,signed,'fixture',self.new['ssd'],self.inventory,'9'*64,root,state)
        self.assertEqual(order,['start','public']);self.assertIsNone(w.read_capture_cutover(root));self.assertFalse(self.journal.exists())

    def test_capture_recovery_contract_refuses_before_activation_without_signed_capability(self):
        for helper in ({}, {'NFS_CAPTURE_REFERENCE_RECOVERY_PROTOCOL':'wrong','ordinary_ssd_append_reference_inventory':lambda _:None},
                       {'NFS_CAPTURE_REFERENCE_RECOVERY_PROTOCOL':'nfs-capture-reference-only-v1'}):
            with self.subTest(helper=helper),self.assertRaises(w.Refusal):
                w.require_capture_recovery_helper(helper)
        w.require_capture_recovery_helper({'NFS_CAPTURE_REFERENCE_RECOVERY_PROTOCOL':'nfs-capture-reference-only-v1',
                                           'ordinary_ssd_append_reference_inventory':lambda _:None,'ConfigError':ValueError})

    def test_capture_cli_dispatch_is_explicit_and_never_uses_user_selectors(self):
        deps=object()
        with mock.patch.object(w,'activate_external_nfs_capture_libraries') as activate:
            w.main(['activate-external-nfs-capture-libraries-test'],deps)
            activate.assert_called_once_with(deps,channel='test')
            activate.reset_mock()
            w.main(['activate-external-nfs-capture-libraries'],deps)
            activate.assert_called_once_with(deps)
            activate.reset_mock()
            with self.assertRaises(w.Refusal):w.main(['activate-external-nfs-capture-libraries-test','some-container'],deps)
            activate.assert_not_called()
        with mock.patch.object(w.os,'geteuid',return_value=1001),mock.patch.object(w,'acquire_operation_locks') as locks:
            with self.assertRaises(w.Refusal):w.activate_external_nfs_capture_libraries(deps)
            locks.assert_not_called()
    def test_capture_startup_restart_policy_does_not_weaken_legacy_forward_gate(self):
        cid='a'*64;restart={'Name':'unless-stopped','MaximumRetryCount':0}
        state={'Paused':False,'Restarting':False,'Dead':False,'StartedAt':'0001-01-01T00:00:00Z',
               'Pid':0,'ExitCode':0,'Error':'','Status':'created','Running':False}
        def output(*args,**kwargs):
            return '\n'.join(json.dumps(x) for x in (cid,['sh','/run/homecloud/startup-gate.sh','db'],['postgres'],restart,False,0,state))
        with mock.patch.object(w,'check_output',side_effect=output):
            with self.assertRaises(w.Refusal):w.verify_ssd_forward_service_state({},object(),['docker'],cid,'db')
            self.assertEqual(w.verify_ssd_forward_service_state({},object(),['docker'],cid,'db',capture_restart='unless-stopped'),'created')
            state.update(Status='running',Running=True,Pid=17,StartedAt='2026-12-28T00:00:00Z',Health={'Status':'starting'})
            self.assertEqual(w.verify_ssd_forward_service_state({},object(),['docker'],cid,'db',capture_restart='unless-stopped'),'starting')
            with self.assertRaises(w.Refusal):w.verify_ssd_forward_service_state({},object(),['docker'],cid,'db',capture_restart='no')
            state.update(Health={'Status':'unhealthy'})
            with self.assertRaises(w.Refusal):w.verify_ssd_forward_service_state({},object(),['docker'],cid,'db',capture_restart='unless-stopped')

    def test_future_signed_update_requires_capture_capable_worker(self):
        binding={'append_writer':{'environment':{'HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES':'fixture'}},
                 'backend':{'environment':{}},'ssd':{'mode':'on'}}
        old={'manifest_sha256':self.manifest};candidate={'schema_migrations':['AddNfsResumableCapture1792834500000']}
        module={'EXTERNAL_PROFILE_PROTOCOL':w.EXTERNAL_PROFILE_PROTOCOL,'EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL':w.EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL,
                'NFS_APPEND_RUNTIME_ENABLED':True}
        with mock.patch.object(w,'render_upload_compose_pair',return_value=({}, {}, binding['ssd'])),mock.patch.object(w,'external_compose_pair',return_value=binding),mock.patch.object(w,'load_signed_module',return_value=module),mock.patch.object(w,'normalize_external_compose'),mock.patch.object(w,'require_external_checkpoint_helper') as backup:
            with self.assertRaisesRegex(w.Refusal,'candidate signed worker cannot resume NFS capture'):
                w.qualify_upload_compose_pair({'runtime_env':'fixture'},object(),old,{'external_binding':binding},candidate)
            backup.assert_not_called()

    def test_partial_never_accepts_foreign_receipt_or_unjournaled_overlay(self):
        self.active.write_bytes(self.capability);self.overlay.write_bytes(self.new['payload'])
        with mock.patch.object(w,'write_private_file') as write:
            with self.assertRaises(w.Refusal):self.publish()
            write.assert_not_called()
        self.active.unlink();self.overlay.write_bytes(self.old['payload'])
        with mock.patch.object(w,'write_private_file',side_effect=lambda path,data,**kw:path.write_bytes(data) if path!=self.overlay else (_ for _ in ()).throw(OSError('fixture'))):
            with self.assertRaises(OSError):self.publish()
        self.active.write_bytes(b'foreign')
        with mock.patch.object(w,'write_private_file') as write:
            with self.assertRaises(w.Refusal):self.publish()
            write.assert_not_called()


class NfsRecoveryReceiptTests(unittest.TestCase):
    def setUp(self):
        self.identity={'channel':'test','manifest_sha256':'d'*64}
        self.generation='hc_20261224T120000Z_0123456789abcdef'
        self.window=w.ManualSSDRecoveryWindow(self.identity,True,{},(),mock.Mock(),1,0)
        self.stack=contextlib.ExitStack();self.addCleanup(self.stack.close)
        self.stack.enter_context(mock.patch.object(w,'manual_ssd_recovery_window',side_effect=lambda *a,**kw:contextlib.nullcontext(self.window)))
    def check_receipts(self,counts):
        receipts=[
            (w.ordinary_application_backup,(), 'run_ordinary_backup_producer',
             {'format':'homecloud-ordinary-archive-backup-v1','generation':self.generation,'offsite_verified':True,'source_cut_verified':True}),
            (w.ordinary_archive_inspection,(self.generation,), 'run_ordinary_archive_inspection_probe',
             {'format':'homecloud-ordinary-archive-inspection-v1','generation':self.generation,'application_members':4,'sql_validated':False}),
            (w.ordinary_archive_validation,(self.generation,), 'run_ordinary_archive_inspection_probe',
             {'format':'homecloud-ordinary-archive-validation-v1','generation':self.generation,'application_members':4,'sql_validated':True}),
            (w.ordinary_application_restore,(self.generation,), 'run_ordinary_writer_producer',
             {'format':'homecloud-ordinary-archive-restore-v1','generation':self.generation,'restored':True,'guest_registry_rewritten':False,'external_reindex_required':True}),
        ]
        for function,args,helper,base in receipts:
            good={**base,**self.identity,**counts}
            with mock.patch.object(w,helper,return_value=good):
                self.assertEqual(function(mock.Mock(),*args),good)
            for wrong in ({'verified_sources':True},{'verified_sources':99},
                          {'reference_only_nfs_sources':0},{'reference_only_nfs_sources':True},
                          {'nfs_contents_included':True},{'nfs_contents_included':0}):
                with self.subTest(operation=function.__name__,wrong=wrong):
                    with mock.patch.object(w,helper,return_value={**good,**wrong}):
                        with self.assertRaises(w.Refusal):function(mock.Mock(),*args)
            for key in ('reference_only_nfs_sources','nfs_contents_included'):
                missing={k:v for k,v in good.items() if k != key}
                with mock.patch.object(w,helper,return_value=missing):
                    with self.assertRaises(w.Refusal):function(mock.Mock(),*args)
    def test_nfs_only_ordinary_backup_inspection_validation_restore(self):
        self.check_receipts({'verified_sources':0,'reference_only_nfs_sources':1,'nfs_contents_included':False})
    def test_mixed_local_nfs_counts(self):
        self.window=self.window._replace(reference_only_nfs_sources=2,local_external_sources=3)
        self.check_receipts({'verified_sources':3,'reference_only_nfs_sources':2,'nfs_contents_included':False})
    def test_legacy_recovery_has_no_nfs_fields(self):
        self.window=w.ManualSSDRecoveryWindow(self.identity,True,{},(),mock.Mock())
        good={**self.identity,'format':'homecloud-ordinary-archive-backup-v1','generation':self.generation,'offsite_verified':True,'source_cut_verified':True,'verified_sources':1}
        with mock.patch.object(w,'run_ordinary_backup_producer',return_value=good):
            self.assertEqual(w.ordinary_application_backup(mock.Mock()),good)
        with mock.patch.object(w,'run_ordinary_backup_producer',return_value={**good,'reference_only_nfs_sources':0,'nfs_contents_included':False}):
            with self.assertRaises(w.Refusal):w.ordinary_application_backup(mock.Mock())


if __name__=='__main__':unittest.main()
