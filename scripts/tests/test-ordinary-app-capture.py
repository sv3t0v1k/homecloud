#!/usr/bin/env python3
import gzip
import io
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


def archive(name='file.bin'):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode='w:gz') as tar:
        member = tarfile.TarInfo(name)
        member.size = 3
        tar.addfile(member, io.BytesIO(b'abc'))
    return io.BytesIO(out.getvalue())


class OrdinaryApplicationCaptureTests(unittest.TestCase):
    def exercise(self, *, dump=None, storage=None, lose_fence=False, nonempty=False, valid=True):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            if nonempty:
                (root/'unknown').write_text('must survive')
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            calls = 0

            def confirm():
                nonlocal calls
                calls += 1
                if lose_fence and calls >= 3:
                    raise ValueError('lost fence')

            def capture():
                return MODULE['capture_ordinary_application_stage'](
                    fd, capture_manifest_sha256='a'*64, share_policy={'version':1,'configuration':{}},
                    postgres_version='16.11', migration_count=4,
                    pg_dump_source=io.BytesIO(gzip.compress(b'-- PostgreSQL database dump\nSELECT 1;\n')) if dump is None else dump,
                    storage_tar_source=archive() if storage is None else storage,
                    confirm_fence=confirm, revalidate_stage=lambda observed:self.assertEqual(observed,fd),
                )
            try:
                if valid:
                    result = capture()
                    checked = MODULE['verify_ordinary_application_stage'](
                        fd,capture_manifest_sha256='a'*64,
                        revalidate_stage=lambda observed:self.assertEqual(observed,fd))
                    self.assertEqual(result,checked)
                    self.assertEqual(result['storage_file_count'],1)
                    self.assertEqual(len(os.listdir(fd)),4)
                else:
                    with self.assertRaises((ValueError,RuntimeError,tarfile.TarError,OSError,EOFError)):
                        capture()
                    self.assertFalse(any(p.suffix == '.sha256' for p in root.iterdir()))
                    if nonempty:
                        self.assertEqual((root/'unknown').read_text(),'must survive')
            finally:
                os.close(fd)

    def test_builds_paired_stage_from_complete_streams(self):
        self.exercise()

    def test_refuses_missing_invalid_or_unfenced_capture(self):
        for opts in (dict(dump=io.BytesIO()), dict(dump=io.BytesIO(b'not gzip')),
                     dict(dump=io.BytesIO(gzip.compress(b''))),
                     dict(storage=archive('../escape')), dict(storage=io.BytesIO(archive().getvalue()[:-3])),
                     dict(lose_fence=True),dict(nonempty=True)):
            with self.subTest(opts=tuple(opts)):
                self.exercise(**opts,valid=False)

if __name__ == '__main__':
    unittest.main()
