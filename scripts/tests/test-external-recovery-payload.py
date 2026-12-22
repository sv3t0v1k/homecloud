#!/usr/bin/env python3
"""Independent external source payload, private synthetic staging only."""
from contextlib import contextmanager
import hashlib
import importlib.util
import io
import os
from pathlib import Path
import tempfile
import sys
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
spec = importlib.util.spec_from_file_location('external_payload',SCRIPTS/'backup-production.py')
payload = importlib.util.module_from_spec(spec)
spec.loader.exec_module(payload)
import recovery_storage
import restore_storage

LIMITS={'max_entries': 6, 'max_bytes': 512}
SOURCE='archive'
IDENTITY='a' * 64
RAW=b'synthetic external bytes\n'

def manifest():
    return {'version':1, 'entries':[
        {'kind':'directory','path':['Проекты']},
        {'kind':'file','path':['Проекты','Пример.txt'],'blob':'blob-00000002',
         'sha256':hashlib.sha256(RAW).hexdigest(),'size':len(RAW)},
        {'kind':'file','path':['Проекты','пустой'],'blob':'blob-00000003',
         'sha256':hashlib.sha256(b'').hexdigest(),'size':0},
    ]}

@contextmanager
def stage(path):
    fd=os.open(path,os.O_DIRECTORY|os.O_NOFOLLOW)
    opened=os.fstat(fd)
    def revalidate(checked):
        current=os.fstat(checked)
        visible=path.stat(follow_symlinks=False)
        if (opened.st_dev,opened.st_ino)!=(current.st_dev,current.st_ino) or \
           (opened.st_dev,opened.st_ino)!=(visible.st_dev,visible.st_ino):
            raise recovery_storage.StorageError('fixture stage identity changed')
    try:
        yield fd,revalidate
    finally:
        os.close(fd)

class SourcePayload(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root=Path(tmp.name)
        self.before=root/'before';self.before.mkdir(mode=0o700)
        self.after=root/'after';self.after.mkdir(mode=0o700)
        self.source_bytes=manifest()
        (self.before/'blob-00000002').write_bytes(RAW)
        (self.before/'blob-00000003').write_bytes(b'')
        for path in self.before.iterdir():path.chmod(0o600)
        # Native mount-ID floor is tested separately on Linux.
        fake=patch.object(restore_storage,'external_mount_id',return_value=9)
        fake.start();self.addCleanup(fake.stop)

    def pack(self):
        output=io.BytesIO()
        with stage(self.before) as (fd,pin):
            receipt=payload.write_external_source_payload(output,fd,SOURCE,IDENTITY,self.source_bytes,
                                                         revalidate_stage=pin,limits=LIMITS)
        return output.getvalue(),receipt

    def unpack(self,value,receipt, *, source=SOURCE, authority=IDENTITY):
        with stage(self.after) as (fd,pin):
            return payload.read_external_source_payload(io.BytesIO(value),fd,receipt,
                        expected_source_key=source,expected_source_authority=authority,
                        revalidate_stage=pin,limits=LIMITS)

    def test_roundtrip_preserves_names_empty_files_and_bytes(self):
        data,receipt=self.pack()
        self.assertRegex(receipt,r'^[a-f0-9]{64}$')
        self.assertEqual(self.unpack(data,receipt),self.source_bytes)
        self.assertEqual((self.after/'blob-00000002').read_bytes(),RAW)
        self.assertEqual((self.after/'blob-00000003').read_bytes(),b'')
        self.assertEqual({p.name for p in self.after.iterdir()},{'blob-00000002','blob-00000003'})

    def test_unrelated_source_and_corrupt_index_refuse_before_private_extraction(self):
        data,receipt=self.pack()
        for source,identity,digest in ((SOURCE,'b'*64,receipt),('different',IDENTITY,receipt),
                                       (SOURCE,IDENTITY,'c'*64)):
            with self.subTest(source=source,identity=identity),self.assertRaises((ValueError,OSError)):
                self.unpack(data,digest,source=source,authority=identity)
            self.assertEqual(list(self.after.iterdir()),[])

    def test_wrong_bytes_truncation_and_trailing_content_fail_and_remove_owned_stage(self):
        data,receipt=self.pack()
        for bad in (data[:-1], data[:-1]+bytes([RAW[-1]^3]), data+b'extra'):
            with self.subTest(length=len(bad)),self.assertRaises((ValueError,OSError)):
                self.unpack(bad,receipt)
            self.assertEqual(list(self.after.iterdir()),[])

    def test_malformed_header_or_nonempty_stage_never_changes_existing(self):
        good,receipt=self.pack()
        for bad in (b'',b'wrong'+good,good[:len(payload.EXTERNAL_PAYLOAD_MAGIC)]+b'\xff'*8):
            with self.assertRaises((ValueError,OSError)):
                self.unpack(bad,receipt)
            self.assertEqual(list(self.after.iterdir()),[])
        extra=self.after/'unrelated'
        extra.write_bytes(b'leave in place')
        with self.assertRaises((ValueError,OSError)):
            self.unpack(good,receipt)
        self.assertEqual(extra.read_bytes(),b'leave in place')
        self.assertEqual([x.name for x in self.after.iterdir()],['unrelated'])

if __name__=='__main__':unittest.main()
