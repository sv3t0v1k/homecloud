#!/usr/bin/env python3
"""Ordinary restore keeps owned maintenance until the reconciled state."""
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
import restore_maintenance as restore


class OrdinaryRestoreWriterWindowTests(unittest.TestCase):
    def exercise(self, *, interrupt=False, reconciled=True, append=False, restart_refuses=False):
        with tempfile.TemporaryDirectory() as temp,ExitStack() as stack:
            root=Path(temp).resolve()
            data=root/'storage'
            data.mkdir(mode=0o700)
            state=root/'maintenance'
            state.mkdir()
            marker=state/host.MAINTENANCE_MARKER
            lock=state/'operation.lock'
            snapshot={'project':'fixture','source':str(data),'target':'/storage','type':'bind'}
            generation='hc_20261222T123456Z_'+'a'*16
            approved={'intent':{'project':'fixture'},'configuration':{'HDD_STORAGE_DIR':str(data)}}
            if append:approved['plan']={'manual_nfs_reference':{'nfs_append_sources':[{'source_key':'nas'}]}}
            env={'fixture':'signed restore environment'}
            receipt={'phase':'ROOT_FENCED'}
            events=[]
            def begin(_snapshot,_state,_lock,_op,_token,*,drain_handoff):
                drain_handoff('before-intent')
                marker.write_bytes(host.MAINTENANCE_PAYLOAD)
                events.append('marker')
                drain_handoff('before-stop')
            def pending(*_):
                events.append('pending-clean')
            def drain(phase):
                events.append(phase)
                if restart_refuses and phase=='before-restart':raise host.StorageError('no writer restart proof')
            def archive():
                events.append('archive')
            @contextmanager
            def fenced(_env,_approved,_fd,*,action,generation,verify_writer_inhibition):
                self.assertEqual(action,'restore')
                events.append('ssd-fence-enter')
                def probe(*,full=True):
                    events.append('ssd-probe' if full else 'ssd-pin')
                    if full: verify_writer_inhibition()
                yield probe
                events.append('ssd-fence-leave')
            def finish(*_args,**_kwargs):
                self.assertEqual(receipt['phase'],'RECONCILED')
                self.assertTrue(marker.exists())
                if 'before_restart' in _kwargs:_kwargs['before_restart']()
                events.append('start')
            mocks=[
                (config,'ordinary_recovery_commands',{'return_value':nullcontext()}),
                (host,'verify_user_recovery_locks',{'return_value':(11,12)}),
                (host,'backup_local_daemon',{}),(host,'resolve_storage',{'return_value':snapshot}),
                (host,'check_ordinary_backup_pending',{'side_effect':pending}),
                (host,'ordinary_ssd_writer_fence',{'side_effect':fenced}),
                (host,'backup_fence',{}),(host,'verify_upload_workspace_flock',{}),
                (restore,'ordinary_restore_authority',{'return_value':nullcontext()}),
                (restore,'runtime',{'return_value':(state,lock)}),(restore,'hold_operation',{}),
                (restore,'begin',{'side_effect':begin}),(restore,'acquire_root',{}),
                (restore,'verify_ordinary_restore_inhibition',{'return_value':receipt}),
                (restore,'finish_ordinary_restore_activation',{'side_effect':finish}),
            ]
            for module,key,options in mocks: stack.enter_context(patch.object(module,key,**options))
            if append:stack.enter_context(patch.object(config,'verify_ordinary_append_retired',side_effect=lambda *_:events.append('retired')))
            if sys.platform!='linux':stack.enter_context(patch('restore_storage.external_mount_id',return_value='71'))
            def run():
                with restore.ordinary_restore_writer_window(
                        env,approved,generation=generation,archive_sha256='1'*64,
                        drain_handoff=drain,confirm_archive=archive) as window:
                    self.assertTrue(marker.exists())
                    self.assertEqual(window['snapshot'],snapshot)
                    self.assertEqual(os.fstat(window['root_fd']).st_ino,data.stat().st_ino)
                    events.append('body')
                    window['pulse']()
                    if interrupt: raise RuntimeError('interrupted during SQL')
                    if reconciled: receipt['phase']='RECONCILED'
            if interrupt or not reconciled or restart_refuses:
                with self.assertRaises((RuntimeError,host.StorageError)): run()
                self.assertNotIn('start',events)
                self.assertTrue(marker.exists())
            else:
                run()
                self.assertEqual(events[0],'archive')
                ordered=['before-intent','marker','before-stop','pending-clean','ssd-fence-enter',
                         'writers-fenced','body','ssd-fence-leave','start']
                self.assertEqual(sorted(ordered,key=events.index),ordered)
                if append:
                    self.assertLess(events.index('body'),events.index('before-restart'))
                    self.assertLess(events.index('before-restart'),events.index('start'))
                    self.assertIn('retired',events)

    def test_only_exact_reconciled_scope_is_allowed_to_release_and_restart(self):
        self.exercise()

    def test_append_restart_handoff_stops_failed_restoration(self):
        self.exercise(append=True)
        self.exercise(append=True,restart_refuses=True)

    def test_restart_never_runs_after_interruption_or_missing_reconciliation(self):
        self.exercise(interrupt=True)
        self.exercise(reconciled=False)


if __name__=='__main__': unittest.main()
