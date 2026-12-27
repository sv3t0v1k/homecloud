"""Filesystem tests on a disposable Linux ext4/XFS volume, never on a NAS export."""
import hashlib
import io
import os
import pathlib
import tempfile
import time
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
    def replacement(self, name, data):
        return op('replace', source=[name], destination=[name],
                  expectedSource=identity_at(self.root / name),
                  expectedSourceParent=self.root_id, expectedDestinationParent=self.root_id,
                  contentBytes=len(data), contentSha256=hashlib.sha256(data).hexdigest())
    def _replace(self,req,data):
        staged=self.a.stage_replacement(req,data)
        return self.a.commit_replacement(req,staged['identity']) if staged['state']=='staged' else staged
    def test_resumable_replacement_reopens_durable_cursor_without_namespace_fence(self):
        original=self.file('a',b'first')
        self.file('b',b'unrelated')
        first=b'a'*(8*1024**2);req=self.replacement('a',first+b'def')
        self.assertEqual(self.a.begin_replacement(req)['state'],'receiving')
        self.assertEqual(self.a.append_replacement(req['operationId'],0,hashlib.sha256(first).hexdigest(),first)['offset'],len(first))
        self.tear_open()
        self.assertEqual(self.a.replacement_status(req['operationId'])['offset'],len(first))
        self.assertEqual(self.a.append_replacement(req['operationId'],0,hashlib.sha256(first).hexdigest(),first)['offset'],len(first))
        self.assertEqual(self.a.execute(self.move('b','c'))['state'],'done')
        self.assertEqual(identity_at(self.root/'a'),original)
        self.assertEqual(self.a.append_replacement(req['operationId'],len(first),hashlib.sha256(b'def').hexdigest(),b'def')['offset'],len(first)+3)
        staged=self.a.verify_replacement(req['operationId'])
        self.assertEqual(staged['state'],'captured')
        self.assertEqual(self.a.commit_resumable_replacement(req,staged['identity'])['state'],'done')
        self.assertEqual((self.root/'a').read_bytes(),first+b'def')
        self.assertEqual((self.root/TRASH/req['operationId']).read_bytes(),b'first')

    def test_resumable_capture_rejects_bad_digest_and_preserves_original(self):
        original=self.file('a',b'first');req=self.replacement('a',b'abc')
        self.assertEqual(self.a.begin_replacement(req)['state'],'receiving')
        self.assertEqual(self.a.append_replacement(req['operationId'],0,'0'*64,b'abc')['state'],'rejected')
        self.assertEqual(self.a.replacement_status(req['operationId'])['offset'],0)
        self.assertEqual(self.a.append_replacement(req['operationId'],0,hashlib.sha256(b'bad').hexdigest(),b'bad')['offset'],3)
        self.assertEqual(self.a.verify_replacement(req['operationId'])['state'],'cancelled')
        self.assertEqual(identity_at(self.root/'a'),original)
        self.assertFalse((self.root/TRASH/req['operationId']).exists())
    def test_resumable_capture_capacity_and_same_inode_concurrency(self):
        self.file('a');req=self.replacement('a',b'abc')
        denied=dict(req,contentBytes=2**53-1)
        self.assertEqual(self.a.begin_replacement(denied)['state'],'cancelled')
        req['operationId']=str(uuid.uuid4())
        self.assertEqual(self.a.begin_replacement(req)['state'],'receiving')
        other=dict(req,operationId=str(uuid.uuid4()))
        self.assertEqual(self.a.begin_replacement(other)['state'],'busy')
        self.assertEqual(self.a.cancel_replacement(req['operationId'])['state'],'cancelled')
        self.assertEqual(self.a.begin_replacement(other)['state'],'receiving')
    def test_resumable_capture_cancel_before_delayed_begin(self):
        self.file('a');req=self.replacement('a',b'abc')
        self.assertEqual(self.a.cancel_replacement(req['operationId'])['state'],'cancelled')
        self.assertEqual(self.a.begin_replacement(req)['state'],'rejected')
        self.assertEqual((self.root/'a').read_bytes(),b'original')
    def test_resumable_capture_large_reservation_and_restart(self):
        # Actual >1 GiB allocation, not sparse fixture. Opt in on dedicated ext4.
        if not os.environ.get('HC_TEST_LARGE_CAPTURE'):self.skipTest('large disk qualification opt-in')
        original=self.file('a',b'original');part=b'x'*(8*1024**2);count=129
        digest=hashlib.sha256()
        for _ in range(count):digest.update(part)
        req=self.replacement('a',b'');req.update(contentBytes=len(part)*count,contentSha256=digest.hexdigest())
        operation=req['operationId'];sha=hashlib.sha256(part).hexdigest()
        self.assertEqual(self.a.begin_replacement(req)['state'],'receiving')
        self.assertGreaterEqual((self.root/TRASH/operation).stat().st_blocks*512, req['contentBytes'])
        for n in range(count):
            if n==64:self.tear_open()
            self.assertEqual(self.a.append_replacement(operation,n*len(part),sha,part)['offset'],(n+1)*len(part))
        self.assertEqual(identity_at(self.root/'a'),original)
        self.assertEqual(self.a.start_verify_replacement(operation)['state'],'verifying')
        for _ in range(600):
            stage=self.a.replacement_status(operation)
            if stage['state']!='verifying':break
            self.assertLessEqual(stage['offset'],req['contentBytes'])
            time.sleep(.02)
        self.assertEqual(stage['state'],'captured')
        self.assertEqual(self.a.commit_resumable_replacement(req,stage['identity'])['state'],'done')
        with open(self.root/'a','rb') as f:self.assertEqual(hashlib.file_digest(f,'sha256').hexdigest(),digest.hexdigest())
        self.assertEqual((self.root/TRASH/operation).read_bytes(),b'original')
    def test_explicit_replacement_atomic_preserves_original_in_trash(self):
        original=self.file('a',b'first')
        data=b'replacement'; req=self.replacement('a',data)
        result=self._replace(req,io.BytesIO(data))
        self.assertEqual(result['state'],'done')
        self.assertEqual((self.root/'a').read_bytes(),data)
        old=self.root/TRASH/req['operationId']
        self.assertEqual(identity_at(old),original)
        self.assertEqual(old.read_bytes(),b'first')
        self.assertNotEqual(result['identity'],original)
        self.tear_open()
        self.assertEqual(self._replace(req,io.BytesIO(b'wrong')),result)
        restore=op('restore',trashId=req['operationId'],destination=['old'],
                   expectedSource=original,expectedDestinationParent=self.root_id)
        self.assertEqual(self.a.execute(restore)['state'],'done')
        self.assertEqual((self.root/'old').read_bytes(),b'first')
    def test_replacement_wrong_sha_or_short_body_leaves_original(self):
        original=self.file('a',b'first')
        for data in (b'wrong',b'short'):
            req=self.replacement('a',b'new-value')
            self.assertEqual(self._replace(req,io.BytesIO(data))['state'],'rejected')
            self.assertEqual(identity_at(self.root/'a'),original)
            self.assertEqual((self.root/'a').read_bytes(),b'first')
    def test_replacement_rejects_changed_target_and_folder(self):
        self.file('a',b'first'); req=self.replacement('a',b'new')
        (self.root/'a').rename(self.root/'saved'); self.file('a',b'other')
        self.assertEqual(self._replace(req,io.BytesIO(b'new'))['state'],'rejected')
        self.assertEqual((self.root/'a').read_bytes(),b'other')
        (self.root/'folder').mkdir(); req=self.replacement('folder',b'new')
        self.assertEqual(self._replace(req,io.BytesIO(b'new'))['state'],'rejected')
        self.assertTrue((self.root/'folder').is_dir())
    def test_replacement_seal_prevents_delayed_body(self):
        self.file('a',b'first'); req=self.replacement('a',b'new')
        self.assertEqual(self.a.seal(req)['state'],'rejected')
        self.assertEqual(self._replace(req,io.BytesIO(b'new'))['state'],'rejected')
        self.assertEqual((self.root/'a').read_bytes(),b'first')
    def test_replacement_crash_after_exchange_inspects_without_retry(self):
        original=self.file('a',b'first'); req=self.replacement('a',b'new')
        settle=self.a._settle
        def interrupted(*args): raise SystemExit('lost ACK')
        self.a._settle=interrupted
        staged=self.a.stage_replacement(req,io.BytesIO(b'new'))
        with self.assertRaises(SystemExit): self.a.commit_replacement(req,staged['identity'])
        self.assertEqual((self.root/'a').read_bytes(),b'new')
        self.assertEqual(identity_at(self.root/TRASH/req['operationId']),original)
        self.a._settle=settle; self.tear_open()
        receipt=self.a.inspect(req['operationId'])
        self.assertEqual(receipt['state'],'done')
        self.assertEqual(self._replace(req,io.BytesIO(b'new')),receipt)
    def test_replacement_interruption_during_capture_rejects_without_exchange(self):
        original=self.file('a',b'first'); req=self.replacement('a',b'new')
        class Interrupted:
            def read(self,_): raise SystemExit('lost input')
        with self.assertRaises(SystemExit): self.a.stage_replacement(req,Interrupted())
        self.tear_open()
        self.assertEqual(self.a.inspect(req['operationId'])['state'],'rejected')
        self.assertEqual(identity_at(self.root/'a'),original)
        self.assertEqual((self.root/'a').read_bytes(),b'first')
    def test_replacement_rejects_symlink_and_hardlink(self):
        original=self.file('a',b'first'); req=self.replacement('a',b'new')
        os.link(self.root/'a',self.root/'another')
        self.assertEqual(self._replace(req,io.BytesIO(b'new'))['state'],'rejected')
        self.assertEqual(identity_at(self.root/'a'),original)
        req=self.replacement('a',b'new'); (self.root/'a').unlink()
        (self.root/'a').symlink_to(self.root/'another')
        self.assertEqual(self._replace(req,io.BytesIO(b'new'))['state'],'rejected')
        self.assertEqual((self.root/'another').read_bytes(),b'first')
    def test_replacement_does_not_drop_extended_access_metadata(self):
        original=self.file('a',b'first')
        os.setxattr(self.root/'a','user.fixture',b'restricted metadata')
        req=self.replacement('a',b'new')
        self.assertEqual(self._replace(req,io.BytesIO(b'new'))['state'],'rejected')
        self.assertEqual(identity_at(self.root/'a'),original)
        self.assertEqual(os.getxattr(self.root/'a','user.fixture'),b'restricted metadata')
        self.assertEqual((self.root/'a').read_bytes(),b'first')
    def test_replacement_crash_at_private_stage_creation_resolves_exact_intent(self):
        from unittest.mock import patch
        original=self.file('a',b'first'); req=self.replacement('a',b'new')
        actual=self.a._link_stage
        def interrupted(*args):
            actual(*args);raise SystemExit('crashed immediately after stage link')
        with patch.object(self.a,'_link_stage',side_effect=interrupted):
            with self.assertRaises(SystemExit): self._replace(req,io.BytesIO(b'new'))
        self.tear_open()
        self.assertEqual(self.a.inspect(req['operationId'])['state'],'rejected')
        self.assertEqual(identity_at(self.root/'a'),original)
        self.assertFalse((self.root/TRASH/req['operationId']).exists())
    def test_stage_never_changes_visible_file_and_seal_prevents_commit(self):
        original=self.file('a',b'first');req=self.replacement('a',b'new')
        staged=self.a.stage_replacement(req,io.BytesIO(b'new'))
        self.assertEqual(staged['state'],'staged');self.assertEqual((self.root/'a').read_bytes(),b'first')
        self.tear_open();self.assertEqual(self.a.inspect(req['operationId'])['state'],'pending')
        self.assertEqual(self.a.seal(req)['state'],'rejected')
        self.assertEqual(self.a.commit_replacement(req,staged['identity'])['state'],'rejected')
        self.assertEqual(identity_at(self.root/'a'),original)
    def test_stage_commit_checks_source_after_staging(self):
        original=self.file('a',b'first');req=self.replacement('a',b'new')
        staged=self.a.stage_replacement(req,io.BytesIO(b'new'))
        (self.root/'a').write_bytes(b'changed existing bytes')
        self.assertEqual(self.a.commit_replacement(req,staged['identity'])['state'],'rejected')
        self.assertEqual((self.root/'a').read_bytes(),b'changed existing bytes')
        self.assertEqual(identity_at(self.root/'a'),original)
    def test_replacement_refuses_real_extended_posix_access_acl(self):
        import struct
        original=self.file('a',b'first')
        acl=struct.pack('<I',2)+b''.join(struct.pack('<HHI',tag,perm,user) for tag,perm,user in [(1,6,0xffffffff),(2,4,12345),(4,0,0xffffffff),(16,4,0xffffffff),(32,0,0xffffffff)])
        os.setxattr(self.root/'a','system.posix_acl_access',acl)
        req=self.replacement('a',b'new')
        self.assertEqual(self._replace(req,io.BytesIO(b'new'))['state'],'rejected')
        self.assertEqual(identity_at(self.root/'a'),original)
        self.assertEqual(os.getxattr(self.root/'a','system.posix_acl_access'),acl)
        self.assertEqual((self.root/'a').read_bytes(),b'first')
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
