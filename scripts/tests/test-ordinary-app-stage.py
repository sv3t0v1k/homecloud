#!/usr/bin/env python3
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import sys
import tarfile
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
MODULE = runpy.run_path(str(SCRIPTS / 'backup-production.py'))
MANIFEST = 'a' * 64
BACKUP = '20261222_010203_1234abcd'


class OrdinaryAppStageTests(unittest.TestCase):
    def exercise(self, *, update=None, name='file.bin', tamper=False, extra=False, expected=MANIFEST):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp)
            pg = path / ('homecloud_db_' + BACKUP + '.sql.gz')
            pg.write_bytes(b'isolated SQL fixture; SQL replay is not this helper')
            storage = path / ('homecloud_storage_' + BACKUP + '.tar.gz')
            with tarfile.open(storage, 'w:gz') as archive:
                item = tarfile.TarInfo(name)
                item.size = 3
                archive.addfile(item, io.BytesIO(b'abc'))
            digest = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
            meta = dict(format_version='2', share_policy={'version':1, 'configuration':{}},
                        backup_id=BACKUP, timestamp='20261222_010203', created_at='2026-12-22T01:02:03Z',
                        db_dump=pg.name, storage_archive=storage.name, db_name='homecloud', storage_path='/storage',
                        db_dump_size=pg.stat().st_size, storage_archive_size=storage.stat().st_size,
                        db_dump_sha256=digest(pg), storage_archive_sha256=digest(storage),
                        storage_file_count=1, retention_days=7, app_version='manifest:'+MANIFEST,
                        migration_count=4, postgresql_version='16.11',
                        recovery_scope='legacy-storage-only; pending SSD uploads/finalization and file copies unsupported')
            meta.update(update or {})
            metadata = path / ('homecloud_' + BACKUP + '.meta')
            metadata.write_text(json.dumps(meta))
            marker = path / (metadata.name + '.sha256')
            marker.write_text(digest(metadata) + '  ' + metadata.name + '\n')
            if extra:
                (path / 'unexpected').write_text('reject')
            if tamper:
                pg.write_bytes(pg.read_bytes() + b'modified')
            for item in path.iterdir():
                item.chmod(0o600)
            fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
            before = {item.name: item.read_bytes() for item in path.iterdir()}
            try:
                return MODULE['verify_ordinary_application_stage'](
                    fd, capture_manifest_sha256=expected, revalidate_stage=lambda observed: self.assertEqual(observed, fd))
            finally:
                os.close(fd)
                self.assertEqual(before, {item.name: item.read_bytes() for item in path.iterdir()})

    def test_exact_paired_generation(self):
        self.assertEqual(self.exercise()['storage_file_count'], 1)

    def test_incomplete_or_unbound_stage_is_refused(self):
        for options in (dict(update={'db_name':'other'}), dict(update={'storage_path':'/wrong'}),
                        dict(update={'format_version':'1'}), dict(update={'storage_file_count':2}),
                        dict(update={'unknown':True}), dict(update={'migration_count':True}), dict(name='../escape'),
                        dict(tamper=True), dict(extra=True), dict(expected='b'*64)):
            with self.subTest(options=options), self.assertRaises((ValueError, RuntimeError)):
                self.exercise(**options)

if __name__ == '__main__':
    unittest.main()
