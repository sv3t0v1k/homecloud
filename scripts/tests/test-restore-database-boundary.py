#!/usr/bin/env python3
"""The exact durable replay boundary cannot be mistaken for a safe retry."""
from contextlib import ExitStack
from pathlib import Path
import os
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
import restore_maintenance as restore
import recovery_storage as host


class RestoreDatabaseBoundaryTests(unittest.TestCase):
    def setUp(self):
        stack=self.enterContext(ExitStack())
        self.state=Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        self.lock=self.state/'operation.lock'
        self.marker=self.state/host.MAINTENANCE_MARKER
        self.marker.write_bytes(host.MAINTENANCE_PAYLOAD)
        self.marker.chmod(0o600)
        stack.enter_context(patch.object(host,'BACKUP_STATE_UID',os.geteuid()))
        stack.enter_context(patch.object(host,'BACKUP_STATE_GID',os.getegid()))
        self.token='1'*32
        self.snapshot={'project':'fixture','source':'/fixture'}
        self.args=(self.snapshot,self.state,self.lock,12,13,self.token)
        self.receipt={'format':restore.FORMAT,'token':self.token,'phase':'STORAGE_STAGED',
                      'snapshot':self.snapshot,'marker_identity':restore.marker_identity(self.state),
                      'staged_storage':{'fixture':True},'services':{'backend':{'Id':'fixture','Image':'fixture-image'}}}
        restore.write_receipt(self.state,self.receipt,first=True)
        for owner,name in ((restore,'hold_operation'),(restore.restore,'assert_root'),
                           (restore.restore,'verify_staged_storage'),(host,'backup_fence'),
                           (host,'verify_backup_writers'),(host,'verify_backup_inhibitor')):
            setattr(self,name,stack.enter_context(patch.object(owner,name)))
        stack.enter_context(patch.object(host,'release_service_inventory',return_value=self.receipt['services']))
        self.events=[]
        self.original_writer=restore.write_receipt
        def persist(state, record, **kwargs):
            result=self.original_writer(state,record,**kwargs)
            self.events.append(restore.read_receipt(state,self.snapshot,self.token)['phase'])
            return result
        stack.enter_context(patch.object(restore,'write_receipt',side_effect=persist))

    def phase(self):
        return restore.read_receipt(self.state,self.snapshot,self.token)['phase']

    def test_prepared_state_cannot_assert_database_was_restored(self):
        with self.assertRaises(host.StorageError): restore.mark_database_restored(*self.args)
        self.assertEqual(self.phase(),'STORAGE_STAGED')
        self.assertEqual(self.events,[])

    def test_in_flight_is_durable_before_db_and_never_admits_second_attempt(self):
        restore.mark_database_replay_started(*self.args)
        self.assertEqual(self.phase(),'DB_IN_FLIGHT')
        self.assertEqual(self.events,['DB_IN_FLIGHT'])
        self.verify_backup_inhibitor.assert_called_once()
        with self.assertRaises(host.StorageError): restore.mark_database_replay_started(*self.args)
        self.assertEqual(self.phase(),'DB_IN_FLIGHT')
        restore.mark_database_restored(*self.args)
        self.assertEqual(self.events,['DB_IN_FLIGHT','DB_RESTORED'])
        with self.assertRaises(host.StorageError): restore.mark_database_replay_started(*self.args)

    def test_lost_fence_or_changed_stage_leaves_prepared_phase(self):
        for check in (self.verify_staged_storage,self.backup_fence,self.verify_backup_inhibitor):
            with self.subTest(check=check):
                check.side_effect=host.StorageError('fixture fence lost')
                with self.assertRaises(host.StorageError): restore.mark_database_replay_started(*self.args)
                self.assertEqual(self.phase(),'STORAGE_STAGED')
                check.side_effect=None
        self.assertEqual(self.events,[])

    def test_stock_destructive_restore_persists_intent_before_postgres(self):
        shell=(SCRIPTS/'restore.sh').read_text()
        self.assertLess(shell.index('db-apply-begin "$RESTORE_TOKEN"'),
                        shell.index('# Reset and replay in one PostgreSQL transaction.'))
        self.assertLess(shell.index('DROP SCHEMA public CASCADE; CREATE SCHEMA public;'),
                        shell.index('db-restored "$RESTORE_TOKEN"'))


if __name__=='__main__': unittest.main()
