#!/usr/bin/env python3
import importlib.util
import io
from pathlib import Path
import tarfile
import tempfile
import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import unittest

spec = importlib.util.spec_from_file_location('backup_production', Path(__file__).resolve().parents[1] / 'backup-production.py')
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)

NAMES = ('homecloud_db_20261222_010203_1234abcd.sql.gz',
         'homecloud_storage_20261222_010203_1234abcd.tar.gz',
         'homecloud_20261222_010203_1234abcd.meta',
         'homecloud_20261222_010203_1234abcd.meta.sha256')
GEN = 'hc_20261222T010203Z_1234567890abcdef'
ROW = dict(source_key='source-1', source_authority='a'*64, index_sha256='b'*64,
           sha256='c'*64, size=1, generation=GEN)
REF = dict(format='homecloud-app-external-references-v1', generation=GEN,
           project='homecloud-user', sources=[ROW])

class FramingTests(unittest.TestCase):
    def test_validate_before_materialization_and_exact_member_shape(self):
        import json
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tar, dest = root/'archive.tar', root/'dest'
            dest.mkdir()
            ref = 'external-sources.json'
            for names, reference, valid in (
                (NAMES, REF, False),
                ((*NAMES,ref,ref), REF, False),
                ((*NAMES,ref,'../escape'), REF, False),
                ((*NAMES,ref), dict(REF,project='other-project'), False),
                ((*NAMES,ref), dict(REF,sources=[]), False),
                ((*NAMES,ref), dict(REF,sources=[dict(ROW,size=True)]), False),
                ((*NAMES,ref), dict(REF,sources=[dict(ROW,sha256='d'*64)]), False),
                ((*NAMES,ref), REF, True),
            ):
                with self.subTest(names=names, valid=valid):
                    with tarfile.open(tar, 'w') as archive:
                        for name in names:
                            payload = json.dumps(reference, sort_keys=True, separators=(',', ':')).encode() if name == ref else b'fixture'
                            t = tarfile.TarInfo(name)
                            t.size = len(payload)
                            archive.addfile(t, io.BytesIO(payload))
                    with tarfile.open(tar, 'r:') as archive:
                        if valid:
                            backup.extract_application_members(archive, dest, expected=REF)
                            self.assertEqual(sorted(p.name for p in dest.iterdir()), sorted(NAMES))
                        else:
                            with self.assertRaises(ValueError):
                                backup.extract_application_members(archive, dest, expected=REF)
                            self.assertFalse(list(dest.iterdir()))

    def test_writer_and_explicit_legacy_framing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tar, dest = root/'archive.tar', root/'dest'
            dest.mkdir()
            members = []
            for name in NAMES:
                path = root/name
                path.write_bytes(b'fixture')
                members.append(path)
            for reference in (None, REF):
                with tarfile.open(tar, 'w') as archive:
                    backup.write_application_members(archive, members, reference=reference)
                with tarfile.open(tar, 'r:') as archive:
                    self.assertEqual(len(archive.getnames()), 4 + (reference is not None))
                    backup.extract_application_members(archive, dest, expected=reference)
                self.assertEqual({p.name for p in dest.iterdir()}, set(NAMES))
                for p in dest.iterdir():
                    p.unlink()

if __name__ == '__main__':
    unittest.main()
