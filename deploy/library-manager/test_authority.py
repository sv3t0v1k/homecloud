"""Filesystem tests on a disposable Linux ext4/XFS volume, never on a NAS export."""
import hashlib
import os
import pathlib
import tempfile
import unittest
import uuid

from authority import Authority, identity_at, TRASH

def op(operation, **fields):
    value = dict(operationId=str(uuid.uuid4()), operation=operation,
                 source=None, destination=None, expectedSource=None,
                 expectedSourceParent=None, expectedDestinationParent=None,
                 generation=str(uuid.uuid4()), revision="0", trashId=None)
    value.update(fields)
    return value

class AuthorityTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = pathlib.Path(self.temp.name)
        self.root = self.base / "root"
        self.root.mkdir(mode=0o700)
        (self.root / TRASH).mkdir(mode=0o700)
        self.journal = self.base / "journal"
        self.journal.mkdir(mode=0o700)
        self.root_id = identity_at(self.root)
        self.trash_id = identity_at(self.root / TRASH)
        self.a = self.authority()
    def authority(self):
        return Authority(self.root, self.journal, self.root_id, self.trash_id)
    def tearDown(self):
        self.a.close()
        self.temp.cleanup()
    def file(self, name, data=b'original'):
        p = self.root / name
        p.write_bytes(data)
        return identity_at(p)
    def move(self, src, dest):
        return op('move', source=[src], destination=[dest],
                  expectedSource=identity_at(self.root / src),
                  expectedSourceParent=self.root_id, expectedDestinationParent=self.root_id)
    def tear_open(self):
        self.a.close()
        self.a = self.authority()
    def test_read_projection_group_access_keeps_trash_private(self):
        self.a.close()
        self.root.chmod(0o750)
        self.a=self.authority()
        req=op('mkdir',destination=['readable'],expectedDestinationParent=self.root_id)
        self.assertEqual(self.a.execute(req)['state'],'done')
        self.assertEqual((self.root/'readable').stat().st_mode & 0o777,0o750)
        self.assertEqual((self.root/'readable').stat().st_gid,self.root.stat().st_gid)
        self.assertEqual((self.root/TRASH).stat().st_mode & 0o777,0o700)
    def test_unknown_inspect_is_not_terminal_rejection(self):
        self.assertEqual(self.a.inspect(str(uuid.uuid4()))['state'],'pending')
    def test_seal_unknown_prevents_delayed_execute(self):
        self.file('a')
        req=self.move('a','b')
        self.assertEqual(self.a.inspect(req['operationId'])['state'],'pending')
        result=self.a.seal(req)
        self.assertEqual(result['state'],'rejected')
        self.tear_open()
        self.assertEqual(self.a.execute(req),result)
        self.assertTrue((self.root/'a').exists())
        self.assertFalse((self.root/'b').exists())
    def test_seal_known_returns_existing_result(self):
        self.file('a')
        req=self.move('a','b')
        result=self.a.execute(req)
        self.assertEqual(self.a.seal(req),result)
        req['destination']=['c']
        self.assertEqual(self.a.seal(req)['state'],'ambiguous')
        self.assertTrue((self.root/'b').exists())
    def test_move_never_replaces(self):
        original = self.file('a', b'first')
        self.file('b', b'second')
        req = self.move('a', 'b')
        self.assertEqual(self.a.execute(req)['state'], 'conflict')
        self.assertEqual(identity_at(self.root/'a'), original)
        self.assertEqual((self.root/'a').read_bytes(), b'first')
        self.assertEqual((self.root/'b').read_bytes(), b'second')
    def test_move_same_request_after_restart(self):
        original = self.file('a')
        req = self.move('a', 'b')
        result = self.a.execute(req)
        self.assertEqual(result['state'], 'done')
        self.assertEqual(result['identity'], original)
        self.tear_open()
        self.assertEqual(self.a.inspect(req['operationId']), result)
        self.assertEqual(self.a.execute(req), result)
        self.assertFalse((self.root/'a').exists())
        self.assertEqual((self.root/'b').read_bytes(), b'original')
    def test_two_requests_one_destination(self):
        self.file('a',b'first')
        self.file('b',b'second')
        first, second = self.move('a','c'), self.move('b','c')
        self.assertEqual(self.a.execute(first)['state'],'done')
        self.assertEqual(self.a.execute(second)['state'],'conflict')
        self.assertEqual((self.root/'c').read_bytes(),b'first')
        self.assertEqual((self.root/'b').read_bytes(),b'second')
    def test_changed_source_denied(self):
        self.file('a')
        req = self.move('a','b')
        (self.root/'a').rename(self.root/'old')
        self.file('a', b'replacement')
        self.assertEqual(self.a.execute(req)['state'],'rejected')
        self.assertFalse((self.root/'b').exists())
        self.assertEqual((self.root/'a').read_bytes(),b'replacement')
    def test_symlink_denied(self):
        outside = self.base/'outside'
        outside.write_bytes(b'protected')
        (self.root/'link').symlink_to(outside)
        req = op('move', source=['link'], destination=['b'],
                 expectedSource=identity_at(outside), expectedSourceParent=self.root_id,
                 expectedDestinationParent=self.root_id)
        self.assertEqual(self.a.execute(req)['state'],'rejected')
        self.assertEqual(outside.read_bytes(),b'protected')
    def test_path_escape_and_reserved_denied(self):
        self.file('a')
        for path in [['..','b'],[TRASH,'b'],['foo/bar'],['.'],[]]:
            req = self.move('a','b')
            req['destination'] = path
            self.assertEqual(self.a.execute(req)['state'],'rejected')
        self.assertTrue((self.root/'a').exists())
    def test_changed_parent_denied(self):
        self.file('a')
        folder = self.root/'folder'
        folder.mkdir()
        old_id = identity_at(folder)
        folder.rename(self.root/'old')
        folder.mkdir()
        req = self.move('a','b')
        req.update(destination=['folder','b'], expectedDestinationParent=old_id)
        self.assertEqual(self.a.execute(req)['state'],'rejected')
        self.assertFalse((folder/'b').exists())
    def test_mkdir_without_replace(self):
        req = op('mkdir', destination=['folder'],expectedDestinationParent=self.root_id)
        result = self.a.execute(req)
        self.assertEqual(result['state'],'done')
        self.assertEqual(identity_at(self.root/'folder'),result['identity'])
        self.assertEqual(self.a.execute(req),result)
        req['operationId']=str(uuid.uuid4())
        self.assertEqual(self.a.execute(req)['state'],'conflict')
    def test_trash_and_restore_keep_identity_and_sha(self):
        original = self.file('a', b'canary')
        checksum = hashlib.sha256((self.root/'a').read_bytes()).digest()
        req = op('trash',source=['a'],expectedSource=original,expectedSourceParent=self.root_id)
        self.assertEqual(self.a.execute(req)['state'],'done')
        self.assertFalse((self.root/'a').exists())
        self.tear_open()
        restore = op('restore',trashId=req['operationId'],destination=['a'],
                     expectedSource=original,expectedDestinationParent=self.root_id)
        self.file('a', b'collision')
        self.assertEqual(self.a.execute(restore)['state'],'conflict')
        self.assertEqual((self.root/'a').read_bytes(), b'collision')
        restore.update(operationId=str(uuid.uuid4()),destination=['restored'])
        result = self.a.execute(restore)
        self.assertEqual(result['state'],'done')
        self.assertEqual(identity_at(self.root/'restored'),original)
        self.assertEqual(hashlib.sha256((self.root/'restored').read_bytes()).digest(),checksum)
    def test_reused_id_changed_payload_denied(self):
        self.file('a')
        req=self.move('a','b')
        self.assertEqual(self.a.execute(req)['state'],'done')
        req.update(destination=['c'])
        self.assertEqual(self.a.execute(req)['state'],'rejected')
        self.assertTrue((self.root/'b').exists())
    def test_root_replaced_denied(self):
        self.file('a')
        req=self.move('a','b')
        self.root.rename(self.base/'oldroot')
        self.root.mkdir(mode=0o700)
        (self.root/TRASH).mkdir(mode=0o700)
        self.assertEqual(self.a.execute(req)['state'],'rejected')
        self.assertTrue((self.base/'oldroot'/'a').exists())
    def test_mkdir_conflict_replay_does_not_create(self):
        (self.root/'folder').mkdir()
        req = op('mkdir', destination=['folder'],expectedDestinationParent=self.root_id)
        self.assertEqual(self.a.execute(req)['state'],'conflict')
        (self.root/'folder').rename(self.root/'old')
        self.assertEqual(self.a.execute(req)['state'],'conflict')
        self.assertFalse((self.root/'folder').exists())
    def test_move_directory_rejects_embedded_symlink(self):
        folder=self.root/'a'
        folder.mkdir()
        (folder/'link').symlink_to(self.base)
        req=self.move('a','b')
        self.assertEqual(self.a.execute(req)['state'],'rejected')
        self.assertTrue(folder.exists())
    def test_destination_parent_other_writer_rejected(self):
        self.file('a')
        folder=self.root/'folder'
        folder.mkdir()
        folder.chmod(0o777)
        req=self.move('a','b')
        req.update(destination=['folder','b'],expectedDestinationParent=identity_at(folder))
        self.assertEqual(self.a.execute(req)['state'],'rejected')
        self.assertFalse((folder/'b').exists())
    def test_crash_after_rename_reconciles_exact_inode(self):
        original=self.file('a')
        req=self.move('a','b')
        self.a.close()
        child=os.fork()
        if child==0:
            try:
                a=self.authority()
                a._settle=lambda *args: os._exit(71)
                a.execute(req)
            finally: os._exit(72)
        _,status=os.waitpid(child,0)
        self.a=self.authority()
        self.assertEqual(os.waitstatus_to_exitcode(status),71)
        self.assertEqual(self.a.inspect(req['operationId'])['state'],'done')
        self.assertEqual(identity_at(self.root/'b'),original)
        self.assertFalse((self.root/'a').exists())
    def test_crash_before_rename_never_retries(self):
        from authority import LIBC
        original=self.file('a')
        req=self.move('a','b')
        self.a.close()
        child=os.fork()
        if child==0:
            try:
                a=self.authority()
                LIBC.renameat2=lambda *args: os._exit(73)
                a.execute(req)
            finally: os._exit(74)
        _,status=os.waitpid(child,0)
        self.a=self.authority()
        self.assertEqual(os.waitstatus_to_exitcode(status),73)
        self.assertEqual(self.a.inspect(req['operationId'])['state'],'rejected')
        self.assertEqual(self.a.execute(req)['state'],'rejected')
        self.assertEqual(identity_at(self.root/'a'),original)
        self.assertFalse((self.root/'b').exists())
    def test_ambiguous_result_blocks_next_request(self):
        self.file('a')
        self.file('c')
        req=self.move('a','b')
        new_req=self.move('c','d')
        self.a.close()
        child=os.fork()
        if child==0:
            try:
                a=self.authority()
                a._settle=lambda *args: os._exit(75)
                a.execute(req)
            finally: os._exit(76)
        _,status=os.waitpid(child,0)
        self.a=self.authority()
        self.assertEqual(os.waitstatus_to_exitcode(status),75)
        # Violate deployment exclusivity deliberately to prove ambiguity fences.
        (self.root/'b').rename(self.root/'elsewhere')
        self.assertEqual(self.a.inspect(req['operationId'])['state'],'ambiguous')
        self.assertEqual(self.a.execute(new_req)['state'],'pending')
        self.assertFalse((self.root/'d').exists())
    def test_rename_directory_into_child_denied(self):
        folder=self.root/'a'
        folder.mkdir()
        child=folder/'child'
        child.mkdir()
        req = op('move',source=['a'],destination=['a','child','new'],
                 expectedSource=identity_at(folder),expectedSourceParent=self.root_id,
                 expectedDestinationParent=identity_at(child))
        self.assertEqual(self.a.execute(req)['state'],'rejected')

if __name__ == '__main__':
    unittest.main(verbosity=2)
