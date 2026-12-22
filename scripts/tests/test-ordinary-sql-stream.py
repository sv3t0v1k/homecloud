#!/usr/bin/env python3
"""Incomplete or changed gzip can never append COMMIT to live replay input."""
import gzip
import hashlib
import io
import os
from pathlib import Path
import tempfile
import sys
import unittest
from unittest.mock import Mock

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
import recovery_storage as host
import restore_maintenance as restore


class OrdinarySQLStreamTests(unittest.TestCase):
    def setUp(self):
        self.temp=self.enterContext(tempfile.TemporaryDirectory())
        self.path=Path(self.temp)/'fixture.sql.gz'
        self.raw=b'CREATE TABLE public.fixture (id integer);\nINSERT INTO public.fixture VALUES (1);\n'
        self.gz=gzip.compress(self.raw)
        self.sink=io.BytesIO()

    def replay(self,*,data=None,sha=None,limit=1024,confirm=None):
        data=self.gz if data is None else data
        self.path.write_bytes(data)
        self.path.chmod(0o600)
        with self.path.open('rb') as source:
            source.seek(3)
            try:
                restore.stream_ordinary_replay_transaction(
                    source.fileno(),self.sink,expected_sha256=sha or hashlib.sha256(data).hexdigest(),
                    expected_size=len(data),max_sql_bytes=limit,pulse=Mock(),
                    confirm_commit=confirm or Mock(),verify_dump=Mock(),
                )
            finally:
                self.assertEqual(source.tell(),3)

    def test_acknowledged_exact_full_stream_appends_single_commit_after_live_proof(self):
        def confirm():
            sent=self.sink.getvalue()
            self.assertIn(self.raw,sent)
            self.assertNotIn(b'COMMIT;',sent)
        self.replay(confirm=confirm)
        output=self.sink.getvalue()
        self.assertTrue(output.startswith(b'BEGIN;\nDROP SCHEMA public CASCADE;\nCREATE SCHEMA public;\n'))
        self.assertTrue(output.endswith(b'\nCOMMIT;\n'))
        self.assertEqual(output.count(b'COMMIT;'),1)

    def test_wrong_digest_crc_and_too_many_decoded_bytes_never_send_commit(self):
        corrupt=self.gz[:-8]+bytes([self.gz[-8]^1])+self.gz[-7:]
        for options in ({'sha':'0'*64},{'data':corrupt},{'limit':5},{'data':gzip.compress(b'')}):
            self.sink=io.BytesIO()
            with self.subTest(options=tuple(options)),self.assertRaises(
                    (host.StorageError,gzip.BadGzipFile,EOFError)):
                self.replay(**options)
            self.assertNotIn(b'COMMIT;',self.sink.getvalue())

    def test_changed_fence_or_failed_write_stops_before_commit(self):
        def lost(): raise host.StorageError('lost exact fence')
        with self.assertRaisesRegex(host.StorageError,'lost exact fence'): self.replay(confirm=lost)
        self.assertNotIn(b'COMMIT;',self.sink.getvalue())

        class FailedPipe(io.BytesIO):
            def write(self,data):
                if self.tell(): return 0
                return super().write(data)
        self.sink=FailedPipe()
        with self.assertRaises(host.StorageError): self.replay()
        self.assertNotIn(b'COMMIT;',self.sink.getvalue())


if __name__=='__main__': unittest.main()
