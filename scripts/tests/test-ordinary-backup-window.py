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
    def exercise(self, *, interrupt=False, lost_ownership=False, early=False):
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
                yield verify_writer_inhibition
                verify_writer_inhibition()
                events.append('ssd-fence-exit')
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
                'ordinary_ssd_writer_fence':{'side_effect':fenced},
                'check_ordinary_backup_pending':{'side_effect':lambda *_:events.append('pending-clean'),'create':True},
                'finish_backup_maintenance':{'side_effect':lambda *_a,**_k:events.append('clear-marker')},
                'restart_existing_services':{'side_effect':lambda *_:events.append('start')},
            }
            for key,kwargs in context.items(): stack.enter_context(patch.object(host,key,**kwargs))
            stack.enter_context(patch.object(config,'load_ordinary_ssd_recovery_config',return_value=evidence))
            stack.enter_context(patch.object(config,'ordinary_recovery_commands',return_value=nullcontext()))
            stack.enter_context(patch.dict(os.environ,{**env,'HDD_STORAGE_DIR':str(data)},clear=True))

            def drain(phase):
                events.append(phase)
                if early and phase=='before-intent': raise host.StorageError('drain not idle')
            def run():
                with host.ordinary_backup_window(env,evidence,drain_handoff=drain) as capture_scope:
                    events.append('body')
                    capture_scope['confirm']()
                    if interrupt: raise RuntimeError('capture aborted')
            if interrupt or lost_ownership or early:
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
                self.assertEqual(events[-3:],['pending-clean','clear-marker','start'])

    def test_orders_drain_both_fences_and_start_only_after_verified_capture(self):
        self.exercise()

    def test_refusals_do_not_create_or_clear_unowned_writer_state(self):
        for opts in ({'interrupt':True},{'lost_ownership':True},{'early':True}):
            with self.subTest(opts=opts): self.exercise(**opts)


if __name__=='__main__': unittest.main()
