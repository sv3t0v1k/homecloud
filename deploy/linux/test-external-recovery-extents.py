#!/usr/bin/env python3
"""Read-only extent qualification tests. Mount/device evidence is simulated."""
from contextlib import contextmanager
from pathlib import Path
import json
import os
import runpy
import tempfile
import unittest
from unittest.mock import patch

planner=runpy.run_path(str(Path(__file__).with_name('preflight.py')))
UUID='00000000-0000-0000-0000-000000000033'
PROTECTED_UUID='00000000-0000-0000-0000-000000000011'
DEVICE=os.makedev(8,48)
STAMP=1767225601123456789
PROTECTED=Path('/srv/homecloud-protected')


class ExtentFixture(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        self.path=self.root/'mount'
        self.path.mkdir(mode=0o700)
        self.protected_uuids=[PROTECTED_UUID]

    def approval(self,role='source'):
        return {'version':1,'role':role,'path':str(self.path),'source_key':'archive',
                'source_authority':'a'*64,'identity':{
                    'filesystemUuid':UUID,'filesystemRoot':'/','filesystemType':'ext4',
                    'inode':str(self.path.stat().st_ino),'birthtimeNs':str(STAMP)}}

    def mountinfo(self,mode='ro',supermode=None,extra=''):
        return f'21 2 8:48 / {self.path} {mode},nosuid - ext4 /dev/sdd {supermode or mode}\n'+extra

    @contextmanager
    def fixture(self,*,mountinfo=None,block=True,uuids=None,devices=None,observe=None):
        def fake_open(path,*,profile=False):
            return os.open(path,os.O_PATH|os.O_NOFOLLOW|os.O_DIRECTORY)
        def fake_fd(fd,mount):
            info=os.fstat(fd)
            return DEVICE, info.st_ino, info.st_uid, info.st_gid, info.st_mode
        with patch.dict(planner['qualify_external_profile'].__globals__,{
                '_ext_mountinfo':lambda:self.mountinfo() if mountinfo is None else mountinfo,
                '_ext_uuid_devices':lambda:{UUID:{DEVICE}} if uuids is None else uuids,
                '_ext_protected_devices':lambda paths:{os.makedev(8,1)} if devices is None else devices,
                '_ext_open':fake_open,'_ext_recovery_fd_state':fake_fd,
                '_ext_observe':observe or (lambda path,mount,registry=False:(DEVICE,path.stat().st_ino,STAMP)),
                '_ext_recovery_block_readonly':lambda device:block,
                '_ext_recovery_vfs_readonly':lambda fd:True if mountinfo is None else ' rw,' not in mountinfo,
            }):
            yield planner['qualify_external_recovery_extent']

    def enter(self,qualify,approval):
        return qualify(approval,protected_paths=[PROTECTED],protected_uuids=self.protected_uuids)

    def test_source_full_readonly_mount_and_block(self):
        (self.path/'fixture').write_bytes(b'source remains untouched')
        with self.fixture() as qualify,self.enter(qualify,self.approval()) as (fd,pin):
            pin(fd)
            self.assertEqual(os.listdir(fd),['fixture'])
        self.assertEqual((self.path/'fixture').read_bytes(),b'source remains untouched')

    def test_source_rejects_vfs_only_ro_block_rw_alias_and_nested_mount(self):
        cases=[
            {'mountinfo':self.mountinfo('ro','rw')},
            {'mountinfo':self.mountinfo('rw','ro')},
            {'block':False},
            {'mountinfo':self.mountinfo(extra='22 2 8:48 / /mnt/alias ro - ext4 /dev/sdd ro\n')},
            {'mountinfo':self.mountinfo(extra=f'22 21 8:49 / {self.path}/nested ro - ext4 /dev/sde ro\n')},
            {'mountinfo':self.mountinfo().replace('8:48 / ','8:48 /subtree ')},
        ]
        for case in cases:
            with self.subTest(case=case),self.fixture(**case) as qualify:
                with self.assertRaises(ValueError),self.enter(qualify,self.approval()):pass

    def test_source_rejects_duplicate_uuid_protected_device_and_root_binding(self):
        for case in ({'uuids':{UUID:{DEVICE,os.makedev(8,49)}}},{'devices':{DEVICE}},
                     {'observe':lambda path,mount,registry=False:(DEVICE,1,1)}):
            with self.subTest(case=case),self.fixture(**case) as qualify:
                with self.assertRaises(ValueError),self.enter(qualify,self.approval()):pass
        self.protected_uuids.append(UUID)
        with self.fixture() as qualify:
            with self.assertRaises(ValueError),self.enter(qualify,self.approval()):pass

    def test_replacement_empty_once_then_revalidates_own_writes(self):
        with self.fixture(mountinfo=self.mountinfo('rw'),block=False) as qualify:
            with self.enter(qualify,self.approval('replacement')) as (fd,pin):
                new=os.open('new',os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600,dir_fd=fd)
                os.close(new)
                pin(fd)
            with self.assertRaises(ValueError),self.enter(qualify,self.approval('replacement')):pass
            self.assertTrue((self.path/'new').exists())

    def test_replacement_never_deletes_lost_found_and_rejects_readonly(self):
        with self.fixture() as qualify:
            with self.assertRaises(ValueError),self.enter(qualify,self.approval('replacement')):pass
        (self.path/'lost+found').mkdir()
        with self.fixture(mountinfo=self.mountinfo('rw'),block=False) as qualify:
            with self.assertRaises(ValueError),self.enter(qualify,self.approval('replacement')):pass
        self.assertTrue((self.path/'lost+found').is_dir())

    def test_root_swap_invalidates_descriptor(self):
        with self.fixture() as qualify:
            with self.assertRaises(ValueError):
                with self.enter(qualify,self.approval()) as (fd,pin):
                    self.path.rename(self.root/'old')
                    self.path.mkdir(mode=0o700)
                    pin(fd)

    def test_rejects_archive_fields_and_noncanonical_approval(self):
        for alter in ({'archive_path':'/tmp/untrusted'},{'source_authority':'x'*64},
                      {'role':'other'},{'version':True},{'path':str(self.path)+'/../mount'}):
            with self.subTest(alter=alter),self.fixture() as qualify:
                with self.assertRaises(ValueError),self.enter(qualify,self.approval()|alter):pass

    def test_second_enumeration_detects_changed_uuid_mapping(self):
        observations=iter([{UUID:{DEVICE}},{UUID:{DEVICE,os.makedev(8,49)}}])
        entered=False
        with self.fixture() as qualify,patch.dict(qualify.__wrapped__.__globals__,{
                '_ext_uuid_devices':lambda:next(observations)}):
            with self.assertRaises(ValueError),self.enter(qualify,self.approval()):
                entered=True
        self.assertTrue(entered)

    def test_active_block_mode_loss_refuses_after_open(self):
        flags=[True]
        with self.fixture() as qualify,patch.dict(qualify.__wrapped__.__globals__,{
                '_ext_recovery_block_readonly':lambda device:flags[0]}):
            with self.assertRaises(ValueError),self.enter(qualify,self.approval()) as (fd,pin):
                flags[0]=False
                pin(fd)
        self.assertEqual(list(self.path.iterdir()),[])

    def test_protected_logical_ancestor_refuses_before_open(self):
        with self.fixture() as qualify:
            with self.assertRaises(ValueError),qualify(self.approval(),
                    protected_paths=[self.root],protected_uuids=self.protected_uuids):pass

    def test_root_approval_reader_rejects_missing_duplicate_or_received_fields(self):
        read=planner['read_external_recovery_extent_approval']
        valid=json.dumps(self.approval()).encode()
        duplicate=valid.replace(b'"version": 1',b'"version": 1,"version": 1')
        wrong=json.dumps(self.approval()|{'archive_path':'/untrusted'}).encode()
        for raw in (None,duplicate,wrong):
            with self.subTest(raw=raw),patch.dict(read.__globals__,{'_ext_read_profile':lambda path:raw}):
                with self.assertRaises(ValueError):read('/etc/homecloud/approved-source.json')
        with patch.dict(read.__globals__,{'_ext_read_profile':lambda path:valid}):
            self.assertEqual(read('/etc/homecloud/approved-source.json'),self.approval())

if __name__=='__main__':unittest.main()
