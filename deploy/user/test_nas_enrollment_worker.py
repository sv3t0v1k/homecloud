#!/usr/bin/env python3
"""NAS host job boundary tests; no Docker, NFS or live systemd operations."""
import importlib.util
import json
from pathlib import Path
import unittest
from unittest import mock
import tempfile
import os

spec = importlib.util.spec_from_file_location('nas_worker', Path(__file__).with_name('update-worker.py'))
w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)


class NasInboxTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(); self.addCleanup(temp.cleanup)
        self.base = Path(temp.name); (self.base/'inbox').mkdir(); (self.base/'status').mkdir()
        for name, value in {'BASE_DIR': self.base,'BACKEND_UID': os.getuid(),'GID': os.getgid(),
                            'ROOT_UID': os.getuid(),'ROOT_GID': os.getgid()}.items():
            patcher=mock.patch.object(w,name,value); patcher.start();self.addCleanup(patcher.stop)
        self.path=self.base/'inbox'/'request.json'

    def write(self, payload):
        self.path.write_bytes(payload); self.path.chmod(0o600)

    def test_detect_only_exact_typed_request_and_preserve_ordinary_format(self):
        self.write(b'{"format":"homecloud-update-request-v1","channel":"test","manifestSha256":"' + b'a'*64+b'"}')
        self.assertIsNone(w.read_nas_inbox())
        self.assertEqual(w.read_request('test'), 'a'*64)
        self.write(b'{"format":"homecloud-nas-enrollment-v1","action":"probe"}')
        raw, identity = w.read_nas_inbox()
        self.assertEqual(json.loads(raw)['action'], 'probe')
        self.assertEqual(identity[1], self.path.stat().st_ino)
        w.consume_nas_inbox(raw, identity)
        self.assertFalse(self.path.exists())

    def test_unsafe_or_changed_request_not_consumed(self):
        self.write(b'{"format":"homecloud-nas-enrollment-v1","action":"probe"}')
        raw, identity=w.read_nas_inbox()
        self.write(b'{"format":"homecloud-nas-enrollment-v1","action":"cancel"}')
        with self.assertRaises(w.Refusal):w.consume_nas_inbox(raw,identity)
        self.assertTrue(self.path.exists())
        self.path.chmod(0o644)
        with self.assertRaises(w.Refusal):w.read_nas_inbox()
        self.path.unlink(); (self.base/'outside').write_text('{}'); self.path.symlink_to(self.base/'outside')
        with self.assertRaises((OSError,w.Refusal)):w.read_nas_inbox()

    def test_policy_absent_or_strict_root_file(self):
        config=self.base/'config';config.mkdir(mode=0o700)
        parser=mock.Mock(return_value=frozenset({'192.168.20.25'}))
        with mock.patch.object(w,'CONFIG_PATH',config/'update-worker.json'), mock.patch.object(w,'verify_deployment_parents'), mock.patch.object(w,'verify_deployment_directory'):
            self.assertEqual(w.read_nas_policy({'parse_nas_enrollment_policy':parser}),(None,frozenset()))
            policy=config/'nas-enrollment-policy.json';policy.write_bytes(b'{"version":1,"allowedServers":["192.168.20.25"]}');policy.chmod(0o600)
            self.assertEqual(w.read_nas_policy({'parse_nas_enrollment_policy':parser}),(policy.read_bytes(),frozenset({'192.168.20.25'})))
            policy.chmod(0o644)
            with self.assertRaises(w.Refusal):w.read_nas_policy({'parse_nas_enrollment_policy':parser})

    def test_status_is_atomic_typed_and_does_not_expose_host_details(self):
        request={'requestId':'9ced6fe1-852e-4e51-95a0-db4a87c9b337','sourceKey':'nas','server':'192.168.20.25',
                 'exportPath':'/exports/media','mode':'read-only','markerSha256':'a'*64,'unexpected':'private path'}
        w.publish_nas_status('verified', frozenset({'192.168.20.25'}), request, receipt='b'*64)
        path=self.base/'status'/'nas-enrollment.json'; result=json.loads(path.read_bytes())
        self.assertEqual(result['format'],'homecloud-nas-enrollment-status-v1')
        self.assertEqual(result['state'],'verified'); self.assertEqual(result['markerSha256'],'a'*64)
        self.assertIsNone(result['uploadDirectory']); self.assertNotIn('unexpected',result)
        self.assertEqual(path.stat().st_mode & 0o777, 0o640)
        with self.assertRaises(w.Refusal):w.publish_nas_status('verified',frozenset({'192.168.20.25'}), request)

if __name__=='__main__':unittest.main()
