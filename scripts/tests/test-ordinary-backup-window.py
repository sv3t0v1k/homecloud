#!/usr/bin/env python3
"""The ordinary backup window never uses checkpoint authority or starts on failure."""
from contextlib import contextmanager, ExitStack, nullcontext
import os
from pathlib import Path
import tempfile
import sys
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
import recovery_config as config
import recovery_storage as host


class OrdinaryBackupWindowTests(unittest.TestCase):
    def exercise(self, *, interrupt=False, lost_ownership=False, early=False, append=False, restart_refuses=False):
        with tempfile.TemporaryDirectory() as temp,ExitStack() as stack:
            root=Path(temp).resolve()
            data=root/'storage';data.mkdir(mode=0o700)
            gate=root/'maintenance';gate.mkdir(mode=0o700)
            marker=gate/host.MAINTENANCE_MARKER
            stat=data.stat()
            snapshot={'project':'hc-ordinary','type':'bind','target':'/storage','source':str(data),
                      'bind_identity':[stat.st_dev,stat.st_ino],'container_id':'5'*64}
            evidence={'intent':{'action':'backup','generation':None,'project':'hc-ordinary'},
                      'plan':{'upload_mount':str(root/'ssd'),'manual_external_paths':[str(root/'library')]},
                      'configuration':{'HDD_STORAGE_DIR':str(data),'COMPOSE_PROJECT_NAME':'hc-ordinary'}}
            if append:evidence['plan']['manual_nfs_reference']={'nfs_append_sources':[{'source_key':'nas'}]}
            env={config.MANUAL_SSD_INTENT:'test fixture','HOMECLOUD_CONFIG_MODE':'user-recovery-v1'}
            events=[]
            def create():
                events.append('marker');marker.write_bytes(host.MAINTENANCE_PAYLOAD)
            def capture(*args,**kwargs):
                self.assertEqual(kwargs,{'upload_root':root/'ssd'/'homecloud-upload',
                                         'external_roots':(root/'library',)})
                events.append('verified-ownership')
                if lost_ownership: raise host.StorageError('its writer marker changed')
            def call(*args,**kwargs):
                events.append(('compose',args))
            @contextmanager
            def fenced(_environment,approved,fd,*,action,generation,verify_writer_inhibition):
                self.assertEqual((approved,fd,action,generation),(evidence,11,'backup',None))
                events.append('ssd-fence-enter')
                verify_writer_inhibition()
                def confirm(*,full=True):
                    if full: verify_writer_inhibition()
                    else: events.append('ssd-pin')
                yield confirm
                verify_writer_inhibition()
                events.append('ssd-fence-exit')
            def finish(*_args,**kwargs):
                if 'before_restart' in kwargs:kwargs['before_restart']()
                events.append('clear-marker')
            context={
                'RELEASE_MAINTENANCE_ROOT':{'new':gate},'BACKUP_STORAGE_UID':{'new':os.geteuid()},
                'test_channel':{'return_value':False},'backup_local_daemon':{},
                'release_recovery_root':{'return_value':SCRIPTS.parent},
                'release_backup_operation_lock':{'return_value':nullcontext(11)},
                'assert_no_release_foreign_transaction':{},
                'resolve_storage':{'return_value':snapshot},
                'release_service_inventory':{'return_value':{'backend':{}}},
                'release_backend_admission':{},
                'create_release_inhibit':{'side_effect':create},
                'verify_backup_inhibitor':{},
                'release_compose':{'side_effect':call},
                'checked_storage':{'return_value':snapshot},
                'verify_backup_capture':{'side_effect':capture},
                'backup_fence':{'side_effect':lambda *_a,**_k:events.append('permanent-fence')},
                'verify_upload_workspace_flock':{'side_effect':lambda *_a,**_k:events.append('permanent-pin')},
                'ordinary_ssd_writer_fence':{'side_effect':fenced},
                'check_ordinary_backup_pending':{'side_effect':lambda *_:events.append('pending-clean'),'create':True},
                'finish_backup_maintenance':{'side_effect':finish},
                'restart_existing_services':{'side_effect':lambda *_:events.append('start')},
            }
            for key,kwargs in context.items(): stack.enter_context(patch.object(host,key,**kwargs))
            stack.enter_context(patch.object(config,'load_ordinary_ssd_recovery_config',return_value=evidence))
            stack.enter_context(patch.object(config,'ordinary_recovery_commands',return_value=nullcontext()))
            if sys.platform!='linux':stack.enter_context(patch('restore_storage.external_mount_id',return_value='71'))
            stack.enter_context(patch.dict(os.environ,{**env,'HDD_STORAGE_DIR':str(data)},clear=True))

            def drain(phase):
                events.append(phase)
                if early and phase=='before-intent': raise host.StorageError('drain not idle')
                if restart_refuses and phase=='before-restart':raise host.StorageError('writer restart unproved')
            def run():
                with host.ordinary_backup_window(env,evidence,drain_handoff=drain) as capture_scope:
                    events.append('body')
                    capture_scope['confirm']()
                    capture_scope['pulse']()
                    if interrupt: raise RuntimeError('capture aborted')
            if interrupt or lost_ownership or early or restart_refuses:
                with self.assertRaises((RuntimeError,host.StorageError)): run()
                self.assertNotIn('clear-marker',events)
                self.assertNotIn('start',events)
                if early:
                    self.assertFalse(marker.exists())
                    self.assertNotIn('marker',events)
                else:
                    self.assertTrue(marker.exists())
                if early or lost_ownership:
                    self.assertNotIn('writers-fenced',events)
                    self.assertNotIn('body',events)
            else:
                run()
                stop=next(i for i,event in enumerate(events) if isinstance(event,tuple))
                self.assertLess(events.index('before-intent'),events.index('marker'))
                self.assertLess(events.index('marker'),events.index('before-stop'))
                self.assertLess(events.index('before-stop'),stop)
                self.assertLess(stop,events.index('permanent-fence'))
                self.assertLess(events.index('ssd-fence-enter'),events.index('writers-fenced'))
                self.assertLess(events.index('writers-fenced'),events.index('body'))
                self.assertLess(events.index('ssd-fence-exit'),events.index('clear-marker'))
                self.assertEqual(events[-4:] if append else events[-3:],
                                 ['pending-clean','before-restart','clear-marker','start'] if append else ['pending-clean','clear-marker','start'])

    def test_stream_checks_owned_fences_continuously_and_paces_full_probes(self):
        from unittest.mock import Mock
        now=[0.0]
        full,pin=Mock(),Mock()
        pulse=host.ordinary_backup_stream_proof(full,pin,clock=lambda:now[0])
        for tick in (0.0,0.2,0.3,1.0,14.9,15.0,15.01,30.01):
            now[0]=tick
            pulse()
        self.assertEqual(full.call_count,3)
        self.assertEqual(pin.call_count,8)
        pin.side_effect=host.StorageError('owned fence lost')
        with self.assertRaisesRegex(host.StorageError,'fence lost'): pulse()
        self.assertEqual(full.call_count,3)

    def test_orders_drain_both_fences_and_start_only_after_verified_capture(self):
        self.exercise()

    def test_append_restart_handoff_before_marker_clear_and_refusal_keeps_marker(self):
        self.exercise(append=True)
        self.exercise(append=True,restart_refuses=True)

    def test_refusals_do_not_create_or_clear_unowned_writer_state(self):
        for opts in ({'interrupt':True},{'lost_ownership':True},{'early':True}):
            with self.subTest(opts=opts): self.exercise(**opts)


if __name__=='__main__': unittest.main()
