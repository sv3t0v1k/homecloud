#!/usr/bin/env python3
"""An ordinary restore receipt cannot be consumed through legacy authority."""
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


class OrdinaryRestoreAuthorityTests(unittest.TestCase):
    def setUp(self):
        self.state=Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        marker=self.state/host.MAINTENANCE_MARKER
        marker.write_bytes(host.MAINTENANCE_PAYLOAD)
        marker.chmod(0o600)
        for key,value in (('BACKUP_STATE_UID',os.geteuid()),('BACKUP_STATE_GID',os.getegid())):
            self.enterContext(patch.object(host,key,value))
        self.snapshot={'project':'homecloud','source':'/fixture'}
        self.generation='hc_20261222T123456Z_'+'a'*16
        self.token='1'*32
        self.archive='2'*64
        self.intent={'action':'restore','generation':self.generation,'channel':'test','project':'homecloud',
                     'manifest_sha256':'5'*64,'runtime_sha256':'6'*64,'external':
                     {'overlay_sha256':'7'*64,'authority_sha256':'8'*64}}
        self.approved={'intent':self.intent,'policy_sha256':'4'*64,'compose_argv':['qualified-fixture']}
        self.env={'fixture':'signed restore environment'}
        self.scope=self.enterContext(patch.object(config,'checked_ordinary_command_scope',
                                                  return_value=tuple(self.approved['compose_argv'])))
        self.lookup=self.enterContext(patch.object(config,'load_ordinary_ssd_recovery_config',
                                                  return_value=self.approved))
        self.intent_lookup=self.enterContext(patch.object(config,'read_manual_ssd_recovery_intent',
                                                         return_value=self.intent))
        self.locks=self.enterContext(patch.object(host,'verify_user_recovery_locks',return_value=(11,12)))
        self.receipt={'format':restore.FORMAT,'token':self.token,'phase':'ROOT_FENCED',
                      'snapshot':self.snapshot,'marker_identity':restore.marker_identity(self.state)}

    def authority(self, *, generation=None, archive=None):
        return restore.ordinary_restore_authority(self.env,self.approved,
            generation=self.generation if generation is None else generation,
            archive_sha256=self.archive if archive is None else archive)

    def test_exact_native_scope_reads_ordinary_record_but_legacy_cannot(self):
        with self.authority() as binding:
            self.assertEqual(binding['generation'],self.generation)
            self.assertEqual(binding['archive_sha256'],self.archive)
            self.assertEqual(binding['external'],self.intent['external'])
            receipt={**self.receipt,'ordinary':binding}
            restore.write_receipt(self.state,receipt,first=True)
            self.assertEqual(restore.read_receipt(self.state,self.snapshot,self.token),receipt)
        with self.assertRaises(host.StorageError): restore.read_receipt(self.state,self.snapshot,self.token)
        with self.authority(archive='3'*64), self.assertRaises(host.StorageError):
            restore.read_receipt(self.state,self.snapshot,self.token)
        with self.assertRaises(host.StorageError): restore.write_receipt(self.state,receipt)

    def test_ordinary_scope_refuses_legacy_receipt_and_drift_before_transition(self):
        restore.write_receipt(self.state,self.receipt,first=True)
        with self.authority() as binding:
            with self.assertRaises(host.StorageError): restore.read_receipt(self.state,self.snapshot,self.token)
            self.intent_lookup.return_value={**self.intent,'generation':self.generation[:-1]+'b'}
            with self.assertRaises(host.StorageError):
                restore.write_receipt(self.state,{**self.receipt,'ordinary':binding})
        self.assertEqual(restore.read_receipt(self.state,self.snapshot,self.token),self.receipt)

    def test_exact_compose_live_action_and_both_locks_required(self):
        with self.assertRaises(host.StorageError),self.authority(generation=self.generation[:-1]+'b'):
            self.fail('unexpected authorization for a different generation')
        with self.assertRaises(host.StorageError),self.authority(archive='not-a-hash'):
            self.fail('unexpected malformed ciphertext identity authorization')
        self.scope.return_value=None
        with self.assertRaises(host.StorageError),self.authority():
            self.fail('ambient environment provided command authority')
        self.scope.return_value=tuple(self.approved['compose_argv'])
        with self.authority():
            self.locks.return_value=(11,13)
            with self.assertRaises(host.StorageError): restore.checked_ordinary_restore_binding()


    def exercise_signed_begin(self, *, reject=None):
        data=self.state/'data'
        data.mkdir(mode=0o700)
        info=data.stat()
        snapshot={'project':'homecloud','source':str(data),'type':'bind','target':'/storage',
                  'bind_identity':[info.st_dev,info.st_ino],'preview_worker':True}
        lock=self.state/'operation.lock'
        marker=self.state/host.MAINTENANCE_MARKER
        marker.unlink()
        observed=[]
        def drain(phase):
            observed.append(phase)
            self.assertEqual(marker.exists(),phase=='before-stop')
            if phase==reject: raise host.StorageError('drain not transferred')
        def create(root):
            observed.append('marker')
            self.assertEqual(root,self.state)
            marker.write_bytes(host.MAINTENANCE_PAYLOAD)
            marker.chmod(0o600)
        def stop(*args):
            observed.append(('stop',args))
        with self.authority() as binding,self.enterContext(patch.object(host,'test_channel',return_value=False)):
            for owner,name,change in (
                (host,'assert_no_release_foreign_transaction',{}),
                (host,'release_service_inventory',{'return_value':{'backend':{'Id':'b','Image':'b'},'preview-worker':{'Id':'p','Image':'p'}}}),
                (host,'verify_backup_inhibitor',{}),(host,'checked_storage',{}),(host,'verify_backup_writers',{}),
                (host,'release_compose',{'side_effect':stop}),
                (restore,'hold_operation',{}),(restore,'validate_backend',{'return_value':{}}),
                (restore,'create_inhibit',{'side_effect':create}),
                (restore.restore,'reject_nested_mounts',{}),
                (restore.restore,'RESTORE_UID',{'new':os.geteuid()}),(restore.restore,'RESTORE_GID',{'new':os.getegid()}),
            ):
                self.enterContext(patch.object(owner,name,**change))
            with self.assertRaises(host.StorageError):
                restore.begin(snapshot,self.state,lock,11,self.token)
            self.assertEqual(observed,[])
            if reject:
                with self.assertRaisesRegex(host.StorageError,'not transferred'):
                    restore.begin(snapshot,self.state,lock,11,self.token,drain_handoff=drain)
                if reject=='before-intent':
                    self.assertFalse(marker.exists())
                    self.assertFalse((self.state/restore.RECEIPT).exists())
                else:
                    self.assertTrue(marker.exists())
                    self.assertEqual(restore.read_receipt(self.state,snapshot,self.token)['phase'],'INHIBITED')
                self.assertFalse(any(isinstance(event,tuple) for event in observed))
            else:
                result=restore.begin(snapshot,self.state,lock,11,self.token,drain_handoff=drain)
                self.assertEqual(result['ordinary'],binding)
                self.assertEqual(result['phase'],'WRITERS_STOPPED')
                self.assertEqual(observed,['before-intent','marker','before-stop',
                    ('stop',('stop','--timeout','60','ingress','frontend','backend','preview-worker'))])

    def test_signed_begin_orders_writer_drain_and_all_active_writer_roles(self):
        self.exercise_signed_begin()

    def test_refused_before_intent_has_no_writer_or_journal_mutation(self):
        self.exercise_signed_begin(reject='before-intent')

    def test_refused_handoff_never_stops_and_keeps_own_marker(self):
        self.exercise_signed_begin(reject='before-stop')


if __name__=='__main__': unittest.main()
