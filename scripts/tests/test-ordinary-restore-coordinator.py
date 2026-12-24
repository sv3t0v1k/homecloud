#!/usr/bin/env python3
"""Prove the signed ordinary restore sequencing without a live Docker target."""
import importlib.util
from contextlib import contextmanager, ExitStack
from pathlib import Path
import os
import sys
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
spec=importlib.util.spec_from_file_location('backup_production_ordinary_restore',SCRIPTS/'backup-production.py')
backup=importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)
import recovery_config as config
import recovery_storage as host
import restore_maintenance as restore


class RestoreCoordinatorTests(unittest.TestCase):
    def exercise(self, *, reject=None, nfs=False, local=True, append=False):
        trace=[]
        generation='hc_20261222T123456Z_'+'a'*16
        environment={'HOMECLOUD_ORDINARY_DRAIN_FD':'16'}
        approved={'configuration':{},'intent':{'project':'fixture'},'plan':{}}
        metadata={'storage_archive_sha256':'5'*64,'storage_file_count':3,
                  'db_dump_sha256':'6'*64,'db_dump_size':999}
        window={'snapshot':'physical target set by the signed writer window only','confirm':lambda:None}
        def event(phase):
            trace.append(phase)
            if reject == phase: raise host.StorageError('fixture '+phase)
        reference={'sources':[{}] if local else []}
        if nfs:
            reference.update({'format':backup.APP_NFS_REFERENCE_FORMAT,'nfs_authority_sha256':'8'*64,
                              'nfs_sources':[{'source_key':'nas','source_identity':'nfs-v1:'+'8'*64,
                                              'contents':'reference-only'}]})
        if append:
            reference.update({'format':backup.APP_NFS_APPEND_REFERENCE_FORMAT,'nfs_authority_sha256':'8'*64,'nfs_sources':reference.get('nfs_sources',[]),'nfs_append_sources':[{'source_key':'append','source_identity':'nfs-append-v1:'+'9'*64,'contents':'reference-only'}]})
        if append or nfs:approved['plan']['manual_nfs_reference']=backup.ordinary_reference_nfs(reference)
        prepared={'approved':approved,'metadata':metadata,'receipt':{
                      'application_cipher':{'sha256':'7'*64},'reference':reference},
                  'confirm':lambda:event('confirm-archive'),
                  'check_archive':lambda fd:self.assertEqual(fd,14),
                  'check_dump':lambda fd:self.assertEqual(fd,15),
                  'dump_fd':15,'archive_fd':14}
        @contextmanager
        def prepare(_env,selected):
            self.assertEqual(selected,generation)
            event('isolated-sql-preflight')
            yield prepared
        @contextmanager
        def writer(_env,exact,*,generation,archive_sha256,drain_handoff,confirm_archive):
            self.assertEqual(exact,approved)
            self.assertEqual(archive_sha256,'7'*64)
            self.assertTrue(callable(drain_handoff) and callable(confirm_archive))
            event('writer-fences')
            yield window
            event('original-services-healthy')
        def stage(*args,archive_descriptor):
            self.assertEqual(args,('window',None,'5'*64,3))
            self.assertEqual(archive_descriptor,14)
            event('staged-storage')
        def apply(selected,meta,descriptor,*,verify_dump,verify_current_database,max_sql_bytes):
            self.assertIs(selected,window)
            self.assertIs(meta,metadata)
            verify_dump(descriptor)
            event('durable-commit')
            verify_current_database('fixture-db')
        def history(_window,_env,_approved,cid):
            self.assertEqual(cid,'fixture-db')
            event('current-migrations')
        def switch(*args):
            self.assertEqual(args,('window',None,'5'*64,3))
            event('storage-switch')
        def finish(_window,_approved,*,verify_current_database):
            self.assertTrue(callable(verify_current_database))
            event('quarantine-and-reconcile')
        transport=b"""
from contextlib import contextmanager
@contextmanager
def receive_ssd_drain_channel(fd,descriptors,*,ack_timeout,append_recovery=False):
    if (fd,descriptors,ack_timeout) != ('16',(11,12),120): raise ValueError('bad channel')
    if append_recovery != EXPECTED_APPEND:raise ValueError('incorrect append protocol')
    yield lambda _phase:None
"""
        transport=b'EXPECTED_APPEND='+str(append).encode()+b'\n'+transport
        with ExitStack() as stack:
            for module,key,options in (
                (backup,'prepare_ordinary_application_restore',{'side_effect':prepare}),
                (backup,'verify_ordinary_replayed_database',{'side_effect':history}),
                (host,'verify_user_recovery_identity',{'return_value':({'UPDATE_CHANNEL':'test'},{'manifest_sha256':'9'*64})}),
                (host,'user_recovery_runtime_root',{'return_value':Path('/signed-fixture')}),
                (host,'verify_user_recovery_locks',{'return_value':(11,12)}),
                (config,'signed_recovery_source',{'return_value':transport}),
                (restore,'ordinary_restore_writer_window',{'side_effect':writer}),
                (restore,'ordinary_restore_window_args',{'return_value':('window',)}),
                (restore,'stage_storage',{'side_effect':stage}),
                (restore,'replay_ordinary_restore_database',{'side_effect':apply}),
                (restore,'switch_storage',{'side_effect':switch}),
                (restore,'finish_ordinary_restore_data',{'side_effect':finish}),
            ): stack.enter_context(patch.object(module,key,**options))
            stack.enter_context(patch.dict(os.environ,{},clear=True))
            if reject:
                with self.assertRaises(host.StorageError):
                    backup.run_ordinary_application_restore(environment,generation)
                self.assertNotIn('original-services-healthy',trace)
                self.assertEqual(trace[-1],reject)
            else:
                result=backup.run_ordinary_application_restore(environment,generation)
                self.assertEqual(trace,['isolated-sql-preflight','writer-fences','staged-storage',
                    'durable-commit','current-migrations','storage-switch','quarantine-and-reconcile',
                    'original-services-healthy','confirm-archive'])
                self.assertEqual(result,{'format':'homecloud-ordinary-archive-restore-v1','channel':'test',
                    'manifest_sha256':'9'*64,'generation':generation,'restored':True,
                    'guest_registry_rewritten':False,'external_reindex_required':True,'verified_sources':int(local),
                    **({'reference_only_nfs_sources':int(nfs),'nfs_contents_included':False} if append or nfs else {}),
                    **({'reference_only_nfs_append_sources':1,'nfs_append_contents_included':False} if append else {})})

    def test_application_receipt_is_not_published_before_preflight_reconciliation_and_health(self):
        self.exercise()

    def test_nfs_only_or_mixed_restore_reports_reference_not_remote_contents(self):
        for local in (False,True):
            with self.subTest(local=local): self.exercise(nfs=True,local=local)

    def test_append_restore_selects_extended_owned_protocol_and_reference_receipt(self):
        self.exercise(append=True,nfs=True,local=True)
        self.exercise(append=True,local=False)

    def test_failure_does_not_skip_to_the_next_destructive_phase(self):
        for phase in ('isolated-sql-preflight','staged-storage','durable-commit','quarantine-and-reconcile'):
            with self.subTest(phase=phase):
                self.exercise(reject=phase)


if __name__=='__main__': unittest.main()
