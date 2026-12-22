#!/usr/bin/env python3
"""Inert replacement journal; synthetic private files, no profile publication."""
from copy import deepcopy
import hashlib
import json
import os
from pathlib import Path
import tempfile
import sys
import unittest
from unittest.mock import patch

SCRIPTS=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
import recovery_config as config
import recovery_storage as host
from restore_storage import external_mount_id

FAILURES=(ValueError,OSError,host.StorageError)
PHASES=('PREPARED','COPIED_VERIFIED','PROFILE_PUBLISHED','OVERLAY_VERIFIED','RECONCILED')


def canonical(value):
    return json.dumps(value,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')+b'\n'


class ReplacementJournalTests(unittest.TestCase):
    def setUp(self):
        self.base=Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.target=self.base/'replacement'
        self.target.mkdir(mode=0o700)
        self.fd=os.open(self.target,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        self.addCleanup(os.close,self.fd)
        info=os.fstat(self.fd)
        inode=info.st_ino if info.st_ino < 2**63 else info.st_ino-2**64
        old={'filesystemUuid':'00000000-0000-0000-0000-000000000001',
             'filesystemRoot':'/','filesystemType':'ext4','inode':'2','birthtimeNs':'1760000000000000000'}
        new={**old,'filesystemUuid':'00000000-0000-0000-0000-000000000002',
             'inode':str(inode),'birthtimeNs':'1760000000000000001'}
        self.scope={'format':'homecloud-replacement-cutover-approval-v1','attempt':'1'*32,
                    'channel':'test','project':'hc-fixture','runtime_sha256':'2'*64,'manifest_sha256':'3'*64,
                    'generation':'hc_20261222T123456Z_'+'a'*16,'offsite_reference_sha256':'4'*64,
                    'source_key':'archive','old_profile_sha256':'5'*64,'desired_profile_sha256':'6'*64,
                    'old_overlay_sha256':'7'*64,'desired_overlay_sha256':'8'*64,
                    'old_source':old,'new_source':new,
                    'new_descriptor':{'device':str(info.st_dev),'inode':str(inode),'mount_id':external_mount_id(self.fd)}}
        self.approved=deepcopy(self.scope)
        self.environment={'HOMECLOUD_CONFIG_MODE':'user-recovery-v1',
                          'HOMECLOUD_RECOVERY_PROJECT':'hc-fixture',
                          'HOMECLOUD_RECOVERY_RUNTIME_SHA256':'2'*64,
                          'HOMECLOUD_RECOVERY_MANIFEST_SHA256':'3'*64}
        self.directory=self.base/'replacement-cutover'/'test'/'hc-fixture'/'archive'
        self.directory.mkdir(mode=0o700,parents=True)
        self.observed={'profile_sha256':'5'*64,'overlay_sha256':'7'*64}
        self.enterContext(patch.object(host,'RELEASE_MAINTENANCE_ROOT',self.base/'maintenance'))
        self.enterContext(patch.object(host,'BACKUP_STATE_UID',os.geteuid()))
        self.enterContext(patch.object(host,'BACKUP_STATE_GID',os.getegid()))
        self.enterContext(patch.object(host,'qualified_state_path',return_value=None))
        self.locks=self.enterContext(patch.object(host,'verify_user_recovery_locks',return_value=(101,102)))
        self.runtime=self.enterContext(patch.object(host,'verify_user_recovery_identity',return_value=(
            {'UPDATE_CHANNEL':'test','COMPOSE_PROJECT_NAME':'hc-fixture'},{'manifest_sha256':'3'*64})))

    def pinned_target(self,fd):
        info=os.fstat(fd)
        visible=self.target.stat(follow_symlinks=False)
        if fd!=self.fd or (info.st_dev,info.st_ino)!=(visible.st_dev,visible.st_ino):
            raise ValueError('fixture target changed')

    def check_approval(self,scope):
        if scope!=self.approved:raise ValueError('fixture approval differs')

    def open(self,scope=None):
        return config.replacement_cutover_journal(
            self.environment,self.directory,self.scope if scope is None else scope,target_fd=self.fd,
            revalidate_target=self.pinned_target,revalidate_approval=self.check_approval,
            observe_current=lambda:dict(self.observed),
        )

    def evidence(self,phase):
        if phase=='PROFILE_PUBLISHED':
            self.observed['profile_sha256']=self.scope['desired_profile_sha256']
        elif phase=='OVERLAY_VERIFIED':
            self.observed['overlay_sha256']=self.scope['desired_overlay_sha256']
        return {**self.observed,'receipt_sha256':str(PHASES.index(phase))*64}

    def test_exact_complete_chain_and_historical_no_retry(self):
        with self.open() as journal:
            previous=journal.prepare()
            self.assertEqual(previous['phase'],'PREPARED')
            self.assertEqual(journal.read(),previous)
            for phase in PHASES[1:]:
                given=previous
                previous=journal.advance(given,phase,evidence=self.evidence(phase))
                self.assertEqual(previous['previous_sha256'],hashlib.sha256(canonical(given)).hexdigest())
                self.assertEqual(journal.read(),previous)
            self.assertEqual(previous['phase'],'RECONCILED')
            with self.assertRaises(FAILURES):journal.prepare()
        self.assertEqual(len(list(self.directory.iterdir())),5)
        with self.open() as journal:
            self.assertEqual(journal.read(),previous)
            with self.assertRaises(FAILURES):journal.prepare()
            with self.assertRaises(FAILURES):journal.advance(previous,'RECONCILED',evidence=self.evidence('RECONCILED'))

    def test_interrupted_publish_remains_inert_even_if_desired_profile_exists(self):
        with self.open() as journal:
            first=journal.prepare()
            copied=journal.advance(first,'COPIED_VERIFIED',evidence=self.evidence('COPIED_VERIFIED'))
        # Simulate crash after an external profile publication before receipt.
        published=self.evidence('PROFILE_PUBLISHED')
        with self.open() as journal:
            self.assertEqual(journal.read(),copied)
            with self.assertRaises(FAILURES):journal.prepare()
            with self.assertRaises(FAILURES):journal.advance(copied,'PROFILE_PUBLISHED',evidence=published)
        self.assertEqual(len(list(self.directory.iterdir())),2)

    def test_phase_compare_and_current_profile_evidence_required(self):
        with self.open() as journal:
            initial=journal.prepare()
            with self.assertRaises(FAILURES):
                journal.advance(initial,'PROFILE_PUBLISHED',evidence={**self.observed,'receipt_sha256':'1'*64})
            copied=journal.advance(initial,'COPIED_VERIFIED',evidence=self.evidence('COPIED_VERIFIED'))
            with self.assertRaises(FAILURES):
                journal.advance(initial,'PROFILE_PUBLISHED',evidence=self.evidence('PROFILE_PUBLISHED'))
            # Desired profile and overlay already active is not the expected
            # profile-only observation; do not infer a skipped transition.
            self.observed['overlay_sha256']=self.scope['desired_overlay_sha256']
            with self.assertRaises(FAILURES):
                journal.advance(copied,'PROFILE_PUBLISHED',evidence={**self.observed,'receipt_sha256':'2'*64})
            self.assertEqual(journal.read(),copied)
        self.assertEqual(len(list(self.directory.iterdir())),2)

    def test_foreign_pending_or_altered_prior_record_never_overwritten(self):
        foreign=self.directory/'.pending-unknown'
        foreign.write_bytes(b'owner unknown')
        with self.open() as journal:
            with self.assertRaises(FAILURES):journal.read()
            with self.assertRaises(FAILURES):journal.prepare()
        self.assertEqual(foreign.read_bytes(),b'owner unknown')
        foreign.unlink()
        with self.open() as journal:
            first=journal.prepare()
            path=next(self.directory.iterdir())
            raw=path.read_bytes()
            path.rename(self.base/'original-receipt')
            path.write_bytes(raw)
            path.chmod(0o600)
            with self.assertRaises(FAILURES):journal.advance(first,'COPIED_VERIFIED',evidence=self.evidence('COPIED_VERIFIED'))
        self.assertEqual(path.read_bytes(),raw)
        self.assertEqual((self.base/'original-receipt').read_bytes(),raw)

    def test_same_old_new_and_wrong_target_refuse_without_journal(self):
        for changed in (
            {'new_source':self.scope['old_source']},
            {'desired_profile_sha256':self.scope['old_profile_sha256']},
            {'desired_overlay_sha256':self.scope['old_overlay_sha256']},
            {'new_descriptor':{**self.scope['new_descriptor'],'mount_id':self.scope['new_descriptor']['mount_id']+1}},
        ):
            with self.subTest(changed=changed):
                candidate=self.scope|changed
                self.approved=deepcopy(candidate)
                with self.assertRaises(FAILURES),self.open(candidate):pass
        self.assertEqual(list(self.directory.iterdir()),[])

    def test_changed_lock_and_target_refuse_advance(self):
        with self.open() as journal:
            initial=journal.prepare()
            self.locks.return_value=(101,103)
            with self.assertRaises(FAILURES):
                journal.advance(initial,'COPIED_VERIFIED',evidence=self.evidence('COPIED_VERIFIED'))
            self.locks.return_value=(101,102)
            self.target.rename(self.base/'old-target')
            self.target.mkdir(mode=0o700)
            with self.assertRaises(FAILURES):
                journal.advance(initial,'COPIED_VERIFIED',evidence=self.evidence('COPIED_VERIFIED'))
        self.assertEqual(len(list(self.directory.iterdir())),1)
        self.assertEqual(list(self.target.iterdir()),[])

    def test_interrupted_overlay_publish_remains_inert_and_foreign_attempt_refuses(self):
        with self.open() as journal:
            initial=journal.prepare()
            copied=journal.advance(initial,'COPIED_VERIFIED',evidence=self.evidence('COPIED_VERIFIED'))
            published=journal.advance(copied,'PROFILE_PUBLISHED',evidence=self.evidence('PROFILE_PUBLISHED'))
        overlay=self.evidence('OVERLAY_VERIFIED')
        with self.open() as journal:
            self.assertEqual(journal.read(),published)
            with self.assertRaises(FAILURES):journal.advance(published,'OVERLAY_VERIFIED',evidence=overlay)
        other=self.scope|{'attempt':'b'*32}
        self.approved=deepcopy(other)
        with self.open(other) as journal:
            with self.assertRaises(FAILURES):journal.read()
            with self.assertRaises(FAILURES):journal.prepare()
        self.assertEqual(len(list(self.directory.iterdir())),3)

    def test_reused_effect_receipt_and_tampered_chain_refuse(self):
        with self.open() as journal:
            initial=journal.prepare()
            copied=journal.advance(initial,'COPIED_VERIFIED',evidence=self.evidence('COPIED_VERIFIED'))
            duplicate=self.evidence('PROFILE_PUBLISHED')
            duplicate['receipt_sha256']=copied['evidence']['receipt_sha256']
            with self.assertRaises(FAILURES):journal.advance(copied,'PROFILE_PUBLISHED',evidence=duplicate)
        first=self.directory/'01-PREPARED.json'
        old=json.loads(first.read_bytes())
        old['scope']['attempt']='b'*32
        first.write_bytes(canonical(old))
        with self.open() as journal:
            with self.assertRaises(FAILURES):journal.read()
            with self.assertRaises(FAILURES):journal.prepare()
        self.assertEqual(len(list(self.directory.iterdir())),2)

    def test_changed_observation_after_atomic_link_retains_inert_pending(self):
        real_link=os.link
        def interrupted(*args,**kwargs):
            real_link(*args,**kwargs)
            self.observed['profile_sha256']=self.scope['desired_profile_sha256']
        with self.open() as journal,patch.object(os,'link',side_effect=interrupted):
            with self.assertRaises(FAILURES):journal.prepare()
        names={p.name for p in self.directory.iterdir()}
        self.assertIn('01-PREPARED.json',names)
        self.assertTrue(any(name.startswith('.pending-') for name in names))
        with self.open() as journal:
            with self.assertRaises(FAILURES):journal.read()
            with self.assertRaises(FAILURES):journal.prepare()

    def test_interrupted_append_retains_pending_inert(self):
        with self.open() as journal,patch.object(os,'link',side_effect=OSError('synthetic append interruption')):
            with self.assertRaises(OSError):journal.prepare()
        files=list(self.directory.iterdir())
        self.assertEqual(len(files),1)
        self.assertTrue(files[0].name.startswith('.pending-'))
        before=files[0].read_bytes()
        with self.open() as journal:
            with self.assertRaises(FAILURES):journal.read()
            with self.assertRaises(FAILURES):journal.prepare()
        self.assertEqual(files[0].read_bytes(),before)

if __name__=='__main__':unittest.main()
