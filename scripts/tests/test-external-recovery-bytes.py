import os
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import restore_storage as r

class ExternalBytesTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source, self.stage, self.target = [self.root / p for p in ('source','stage','target')]
        self.fds = []
        for p in (self.source, self.stage, self.target):
            p.mkdir(mode=0o700)
            fd = os.open(p, os.O_RDONLY | os.O_DIRECTORY)
            self.fds.append(fd)
            self.addCleanup(os.close, fd)
        self.s, self.b, self.t = self.fds
        self.limits = {'max_entries': 16, 'max_bytes': 1024}
        self.mount = patch.object(r, 'external_mount_id', return_value=7)
        self.mount.start()
        self.addCleanup(self.mount.stop)
    def guard(self, fd):
        p = dict(zip(self.fds, (self.source,self.stage,self.target)))[fd]
        if r.identity(p.stat()) != r.identity(os.fstat(fd)):
            raise r.storage.StorageError('root swapped')
    def capture(self):
        return r.capture_external_bytes(self.s,self.b,revalidate_source=self.guard,revalidate_stage=self.guard,limits=self.limits)
    def validate(self,m):
        return r.validate_external_bytes(self.b,m,revalidate_stage=self.guard,limits=self.limits)
    def restore(self,m):
        return r.restore_external_bytes(self.b,self.t,m,revalidate_stage=self.guard,revalidate_target=self.guard,limits=self.limits)
    def test_roundtrip(self):
        (self.source/'empty').mkdir()
        (self.source/'текст').mkdir()
        (self.source/'текст'/'файл').write_bytes(b'abc')
        (self.source/'zero').touch()
        m=self.capture()
        self.validate(m)
        self.restore(m)
        self.assertEqual((self.target/'текст'/'файл').read_bytes(),b'abc')
        self.assertTrue((self.target/'empty').is_dir())
        self.assertEqual((self.target/'zero').read_bytes(),b'')
        self.assertEqual((self.source/'текст'/'файл').read_bytes(),b'abc')
        self.assertEqual((self.target/'текст'/'файл').stat().st_mode & 0o777, 0o600)
    def test_capture_refuses_symlink_hardlink_special_reserved_and_budget(self):
        for kind in ('symlink','hardlink','fifo','reserved','too-large'):
            with self.subTest(kind=kind):
                path=self.source/'item'
                if kind=='symlink': path.symlink_to(self.target)
                elif kind=='hardlink': os.link(self.root/'hard',path) if (self.root/'hard').exists() else ((self.root/'hard').touch(),os.link(self.root/'hard',path))
                elif kind=='fifo': os.mkfifo(path)
                elif kind=='reserved': path=self.source/'.homecloud-publisher'; path.touch()
                else: path.write_bytes(b'x'*1025)
                with self.assertRaises((r.storage.StorageError,OSError)): self.capture()
                self.assertEqual(list(self.stage.iterdir()),[])
                path.unlink()
    def test_tampered_blob_refused_before_any_target_write(self):
        (self.source/'one').write_bytes(b'one')
        (self.source/'two').write_bytes(b'two')
        m=self.capture()
        (self.stage/m['entries'][-1]['blob']).write_bytes(b'xxx')
        with self.assertRaises(r.storage.StorageError): self.restore(m)
        self.assertEqual(list(self.target.iterdir()),[])
    def test_nonempty_target_and_extra_stage_refuse(self):
        (self.source/'one').write_bytes(b'one')
        m=self.capture()
        (self.target/'one').write_bytes(b'KEEP')
        with self.assertRaises(r.storage.StorageError): self.restore(m)
        self.assertEqual((self.target/'one').read_bytes(),b'KEEP')
        (self.target/'one').unlink()
        (self.stage/'extra').touch()
        with self.assertRaises(r.storage.StorageError): self.restore(m)
        self.assertEqual(list(self.target.iterdir()),[])
    def test_manifest_alias_and_missing_parent_refuse(self):
        (self.source/'one').write_bytes(b'one')
        m=self.capture()
        for path in (['..','other'],['/absolute'],['missing','file'],['.homecloud-publisher'],['a\\b']):
            with self.subTest(path=path):
                bad={'version':1,'entries':[dict(m['entries'][0],path=path)]}
                with self.assertRaises(r.storage.StorageError): self.restore(bad)
                self.assertEqual(list(self.target.iterdir()),[])
    def test_mount_or_root_swap_refuse(self):
        (self.source/'one').write_bytes(b'one')
        with patch.object(r,'external_mount_id',side_effect=lambda fd: 7 if fd in self.fds else 8):
            with self.assertRaises(r.storage.StorageError): self.capture()
        self.assertEqual(list(self.stage.iterdir()),[])
        m=self.capture()
        self.target.rename(self.root/'old-target')
        self.target.mkdir()
        with self.assertRaises(r.storage.StorageError): self.restore(m)
        self.assertEqual(list(self.target.iterdir()),[])
    def test_partial_capture_cleans_only_owned_blobs(self):
        (self.source/'first').write_bytes(b'abc')
        (self.source/'second').symlink_to(self.target)
        with self.assertRaises(r.storage.StorageError): self.capture()
        self.assertEqual(list(self.stage.iterdir()),[])
    def test_count_ceiling_and_alias_refused(self):
        (self.source/'a').touch()
        (self.source/'b').touch()
        self.limits['max_entries']=1
        with self.assertRaises(r.storage.StorageError): self.capture()
        self.assertEqual(list(self.stage.iterdir()),[])
        self.limits['max_entries']=16
        with self.assertRaises(r.storage.StorageError):
            r.capture_external_bytes(self.s,self.s,revalidate_source=self.guard,revalidate_stage=self.guard,limits=self.limits)
    def test_interrupted_replay_keeps_new_files_and_retry_refuses(self):
        (self.source/'one').write_bytes(b'one')
        (self.source/'two').write_bytes(b'two')
        m=self.capture()
        real=r._ext_blob
        def fail_second(stage,mount,row,check,output=None):
            if output is not None and row['path']==['two']:
                raise r.storage.StorageError('simulated interrupt')
            return real(stage,mount,row,check,output)
        with patch.object(r,'_ext_blob',side_effect=fail_second):
            with self.assertRaises(r.storage.StorageError): self.restore(m)
        self.assertEqual((self.target/'one').read_bytes(),b'one')
        with self.assertRaises(r.storage.StorageError): self.restore(m)
        self.assertEqual((self.target/'one').read_bytes(),b'one')
    def test_real_linux_mount_id_roundtrip_if_supported(self):
        if not Path('/proc/self/fdinfo').is_dir():
            self.skipTest('requires Linux mount identity, not simulated')
        self.mount.stop()
        try:
            (self.source/'real').write_bytes(b'Linux fd mount identity')
            m=self.capture()
            self.restore(m)
            self.assertEqual((self.target/'real').read_bytes(),b'Linux fd mount identity')
        finally:
            self.mount.start()
if __name__=='__main__': unittest.main()
