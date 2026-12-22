#!/usr/bin/env python3
"""Read the actual retained archive object, not a path reselected in restore."""
import os
from pathlib import Path
import tempfile
import sys
import unittest

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
import recovery_storage as host
import restore_storage as restore


class OrdinaryArchiveInputTests(unittest.TestCase):
    def test_exact_pinned_readonly_fd_and_offset_preserved(self):
        with tempfile.TemporaryDirectory() as work:
            path=Path(work)/'fixture'
            path.write_bytes(b'verified archive fixture')
            path.chmod(0o600)
            with path.open('rb', buffering=0) as descriptor:
                descriptor.seek(4)
                path.rename(Path(work)/'pinned')
                path.write_bytes(b'substituted untrusted bytes')
                with restore.open_restore_archive_input(None,descriptor.fileno()) as source:
                    self.assertEqual(source.read(),b'verified archive fixture')
                self.assertEqual(descriptor.tell(),4)

    def test_refuses_write_descriptor_mixed_authorities_and_missing_file(self):
        with tempfile.TemporaryDirectory() as work:
            path=Path(work)/'fixture'
            path.write_bytes(b'fixture')
            path.chmod(0o600)
            with path.open('r+b') as writable,path.open('rb') as readable:
                for args in ((None,writable.fileno()),(path,readable.fileno()),(None,None)):
                    with self.subTest(args=args),self.assertRaises((host.StorageError,TypeError)):
                        with restore.open_restore_archive_input(*args):
                            self.fail('unexpected restore archive admission')


if __name__=='__main__': unittest.main()
