#!/usr/bin/env python3
"""Read-only final mount proof. Directory rename simulates MOVE; no real mount."""
from pathlib import Path
import os
import runpy
import stat
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

planner=runpy.run_path(str(Path(__file__).with_name('preflight.py')))
UUID='00000000-0000-0000-0000-000000000033'
OLD_UUID='00000000-0000-0000-0000-000000000011'
REGISTRY_UUID='00000000-0000-0000-0000-000000000022'
DEVICE=os.makedev(8,48)
STAMP=1767225601123456789
FAILURES=(OSError,ValueError)


class MoveProof(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)
        self.staging=self.root/'staging'
        self.staging.mkdir(mode=0o700)
        (self.staging/'fixture').write_bytes(b'copied fixture unchanged')
        self.base=self.root/'external'
        self.base.mkdir(mode=0o700)
        self.final=self.base/'archive'
        self.final.mkdir(mode=0o700)
        self.registry=self.root/'registry'
        self.registry.mkdir()
        self.internal=self.root/'protected'
        self.internal.mkdir()
        self.fd=os.open(self.staging,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        self.addCleanup(lambda:os.close(self.fd) if self.fd is not None else None)
        self.info=os.fstat(self.fd)
        self.approval={'version':1,'role':'replacement','path':str(self.staging),
                       'source_key':'archive','source_authority':'a'*64,
                       'identity':{'filesystemUuid':UUID,'filesystemRoot':'/','filesystemType':'ext4',
                                   'inode':str(self.info.st_ino),'birthtimeNs':str(STAMP)}}
        self.mounts=self.mountinfo(self.staging)
        self.uuids={UUID:{DEVICE},OLD_UUID:{os.makedev(8,16)},REGISTRY_UUID:{os.makedev(8,32)}}
        self.protected={os.makedev(8,1),os.makedev(8,32)}
        def fake_open(path,*,profile=False):
            return os.open(path,os.O_PATH|os.O_NOFOLLOW|os.O_DIRECTORY)
        def fake_state(fd,mount):
            info=os.fstat(fd)
            return DEVICE,info.st_ino,info.st_uid,info.st_gid,info.st_mode
        self.globals=planner['qualify_external_profile'].__globals__
        self.mocks=patch.dict(self.globals,{
            '_EXT_BASE':self.base,'_EXT_REGISTRY':self.registry,
            '_EXT_REPLACEMENT_UID':os.geteuid(),'_EXT_REPLACEMENT_GID':os.getegid(),
            '_EXT_PLACEHOLDER_UID':os.geteuid(),
            '_ext_mountinfo':lambda:self.mounts,'_ext_uuid_devices':lambda:self.uuids,
            '_ext_protected_devices':lambda paths:self.protected,
            '_ext_open':fake_open,'_ext_recovery_fd_state':fake_state,
            '_ext_observe':lambda path,mount,registry=False:(DEVICE,path.stat().st_ino,STAMP),
            '_ext_recovery_block_readonly':lambda device:False,
            '_ext_recovery_vfs_readonly':lambda fd:False,
        })
        self.mocks.start()
        self.addCleanup(self.mocks.stop)

    def mountinfo(self,path,id=21,extra=''):
        return f'{id} 2 8:48 / {path} rw,nosuid - ext4 /dev/sdd rw\n'+extra

    def revalidate(self,fd):
        if (fd!=self.fd or os.fstat(fd).st_ino!=self.info.st_ino
                or self.staging.stat().st_ino!=self.info.st_ino):
            raise ValueError('fixture staging root changed')

    def pin(self):
        return planner['pin_external_replacement_mount_move'](
            self.approval,self.fd,revalidate_target=self.revalidate,
            protected_paths=[self.internal],protected_uuids=[OLD_UUID,REGISTRY_UUID],
        )

    def move(self):
        self.final.rmdir()
        self.staging.rename(self.final)
        self.staging.mkdir(mode=0o700)
        self.mounts=self.mountinfo(self.final)

    def test_exact_retained_fd_visible_at_final_and_repeat_readonly(self):
        with self.pin() as (retained,verify):
            self.assertNotEqual(retained,self.fd)
            with self.assertRaises(FAILURES):verify()
            self.move()
            evidence=verify()
            self.assertEqual(evidence,{
                'path':str(self.final),'source_key':'archive','identity':self.approval['identity'],
                'new_descriptor':{'device':str(DEVICE),'inode':str(self.info.st_ino),'mount_id':21},
            })
            self.assertEqual(os.fstat(retained).st_ino,self.final.stat().st_ino)
            self.assertEqual(verify(),evidence)
            self.assertEqual((self.final/'fixture').read_bytes(),b'copied fixture unchanged')
        with self.assertRaises(OSError):os.fstat(retained)
        with self.assertRaises(FAILURES):verify()

    def test_original_extent_descriptor_can_close_before_move(self):
        with self.pin() as (retained,verify):
            os.close(self.fd)
            self.fd=None
            self.move()
            self.assertEqual(verify()['new_descriptor']['mount_id'],21)
            self.assertEqual(os.listdir(retained),['fixture'])

    def test_nonreadable_opath_and_symlink_placeholder_refuse(self):
        with patch.object(self,'fd',os.open(self.staging,os.O_PATH|os.O_DIRECTORY)):
            try:
                with self.assertRaises(FAILURES),self.pin():pass
            finally:
                os.close(self.fd)
        self.final.rmdir()
        self.final.symlink_to(self.internal,target_is_directory=True)
        with self.assertRaises(FAILURES),self.pin():pass
        self.assertTrue(self.final.is_symlink())

    def test_explicit_backend_root_access_policy_refuses_privileged_mode_or_acl(self):
        check=planner['_ext_move_backend_root']
        valid=SimpleNamespace(st_uid=1001,st_gid=65533,st_mode=stat.S_IFDIR|0o700)
        with patch.dict(self.globals,{'_EXT_REPLACEMENT_UID':1001,'_EXT_REPLACEMENT_GID':65533}), \
             patch.object(os,'fstat',return_value=valid),patch.object(os,'listxattr',return_value=[]):
            check(1)
        for info,acl in (
            (SimpleNamespace(st_uid=0,st_gid=65533,st_mode=stat.S_IFDIR|0o700),[]),
            (SimpleNamespace(st_uid=1001,st_gid=65533,st_mode=stat.S_IFDIR|0o777),[]),
            (valid,['system.posix_acl_default']),
        ):
            with self.subTest(info=info,acl=acl),patch.dict(self.globals,{'_EXT_REPLACEMENT_UID':1001,'_EXT_REPLACEMENT_GID':65533}), \
                 patch.object(os,'fstat',return_value=info),patch.object(os,'listxattr',return_value=acl):
                with self.assertRaises(ValueError):check(1)

    def test_initial_final_must_be_vacant_unmounted_and_empty(self):
        self.mounts=self.mountinfo(self.staging,extra=f'22 2 8:49 / {self.final} rw - ext4 /dev/sde rw\n')
        with self.assertRaises(FAILURES),self.pin():pass
        self.mounts=self.mountinfo(self.staging)
        marker=self.final/'preserve'
        marker.write_bytes(b'owner file')
        with self.assertRaises(FAILURES),self.pin():pass
        self.assertEqual(marker.read_bytes(),b'owner file')

    def test_wrong_final_mount_id_and_extra_alias_or_nested_refuse(self):
        with self.pin() as (_,verify):
            self.move()
            for mounts in (
                self.mountinfo(self.final,id=99),
                self.mountinfo(self.final,extra=f'22 2 8:48 / {self.staging} rw - ext4 /dev/sdd rw\n'),
                self.mountinfo(self.final,extra=f'22 21 8:49 / {self.final}/child rw - ext4 /dev/sde rw\n'),
                self.mountinfo(self.final,extra=f'22 2 8:49 / {self.staging}/child rw - ext4 /dev/sde rw\n'),
            ):
                self.mounts=mounts
                with self.assertRaises(FAILURES):verify()

    def test_stale_fd_after_final_root_replacement_refuse(self):
        with self.pin() as (_,verify):
            self.move()
            self.final.rename(self.root/'former-target')
            self.final.mkdir(mode=0o700)
            with self.assertRaises(FAILURES):verify()
            self.assertEqual((self.root/'former-target'/'fixture').read_bytes(),b'copied fixture unchanged')

    def test_final_uuid_protected_device_birthtime_and_backend_access_refuse(self):
        with self.pin() as (_,verify):
            self.move()
            self.uuids[UUID]={DEVICE,os.makedev(8,49)}
            with self.assertRaises(FAILURES):verify()
            self.uuids[UUID]={DEVICE}
            self.protected.add(DEVICE)
            with self.assertRaises(FAILURES):verify()
            self.protected.remove(DEVICE)
            with patch.dict(self.globals,{'_ext_observe':lambda path,mount,registry=False:(DEVICE,self.info.st_ino,STAMP+1)}):
                with self.assertRaises(FAILURES):verify()
            self.final.chmod(0o755)
            with self.assertRaises(FAILURES):verify()

    def test_old_staging_placeholder_must_remain_vacant(self):
        with self.pin() as (_,verify):
            self.move()
            marker=self.staging/'preserve'
            marker.write_bytes(b'not ours')
            with self.assertRaises(FAILURES):verify()
            self.assertEqual(marker.read_bytes(),b'not ours')

if __name__=='__main__':unittest.main()
