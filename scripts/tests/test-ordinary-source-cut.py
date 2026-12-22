#!/usr/bin/env python3
"""Verify an ordinary app cut uses actual live source bytes under its own fence."""
import importlib.util
import os
from pathlib import Path
import tempfile
import sys
import unittest
from unittest.mock import Mock, patch

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
spec = importlib.util.spec_from_file_location('backup_production_cut',SCRIPTS/'backup-production.py')
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)
import recovery_config as config
import recovery_storage as host
import restore_storage as storage


class OrdinaryLiveCutTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.source = self.root/'approved'
        self.stage = self.root/'bytes'
        self.source.mkdir()
        self.stage.mkdir(mode=0o700)
        self.file = self.source/'check.txt'
        self.file.write_bytes(b'old')
        def identity(fd):
            self.assertIn(os.fstat(fd).st_ino,(self.source.stat().st_ino,self.stage.stat().st_ino))
        fds = [os.open(p,os.O_RDONLY|os.O_DIRECTORY) for p in (self.source,self.stage)]
        for fd in fds:
            self.addCleanup(os.close,fd)
        self.limits = {'max_entries':4,'max_bytes':1024}
        self.manifest = storage.capture_external_bytes(
            *fds,revalidate_source=identity,revalidate_stage=identity,limits=self.limits)
        inode = self.source.stat()
        self.entries = [{'key':'original','device':str(inode.st_dev),'inode':str(inode.st_ino)}]
        self.paths = {'original':str(self.source)}
        self.confirm = Mock()
        self.pulse = Mock()
        self.capture = {'confirm':self.confirm,'pulse':self.pulse,'snapshot':{'project':'fixture'}}

    def verify(self, manifests=None):
        backup.verify_ordinary_live_source_cut(
            self.entries,self.paths,{'original':self.manifest} if manifests is None else manifests,
            self.capture,limits=self.limits)

    def test_exact_live_signed_descriptor_matches_approved_snapshot(self):
        self.verify()
        self.assertGreaterEqual(self.confirm.call_count,2)
        self.assertGreater(self.pulse.call_count,0)
        self.assertEqual(self.file.read_bytes(),b'old')
        self.file.write_bytes(b'new')
        with self.assertRaises((ValueError,host.StorageError)): self.verify()
        self.assertEqual(self.file.read_bytes(),b'new')

    def test_missing_source_and_swapped_directory_fail_without_publication(self):
        with self.assertRaises(ValueError): self.verify({})
        previous = self.root/'former'
        self.source.rename(previous)
        self.source.mkdir()
        self.file.write_bytes(b'old')
        with self.assertRaises((ValueError,host.StorageError)): self.verify()
        self.assertEqual(self.file.read_bytes(),b'old')
        self.assertEqual((previous/'check.txt').read_bytes(),b'old')

    def test_stale_sidecar_refuses_before_app_or_database_commands(self):
        self.file.write_bytes(b'new')
        with patch.object(host,'query') as query,patch.object(backup.subprocess,'Popen') as spawn:
            with self.assertRaises((ValueError,host.StorageError)):
                backup.capture_ordinary_application_products(
                    -1,self.capture,manifest_sha256='1'*64,revalidate_stage=Mock(),
                    source_entries=self.entries,source_paths=self.paths,
                    source_manifests={'original':self.manifest},limits=self.limits)
        query.assert_not_called()
        spawn.assert_not_called()

    def test_rejects_noncanonical_non_readonly_or_incomplete_source_bind(self):
        entry={'key':'original','root':'/external-libraries/original'}
        bind={'type':'bind','target':entry['root'],'source':str(self.source),
              'read_only':True,'bind':{'create_host_path':False}}
        ext=lambda *volumes:{'backend':{'volumes':list(volumes)}}
        grants={**bind,'target':'/external-deposits/original','read_only':False}
        registry={**bind,'target':'/external-link-registry','read_only':False}
        self.assertEqual(config.ordinary_ssd_live_sources(ext(bind,grants,registry),[entry]),
                         self.paths)
        self.assertEqual(config.ordinary_ssd_live_sources(None,[]),{})
        for profile in (ext(grants),ext(bind,bind),ext({**bind,'read_only':False}),
                        ext({**bind,'source':'/some/../alternate'}),
                        ext({**bind,'bind':{'create_host_path':True}})):
            with self.subTest(profile=profile), self.assertRaises(config.ConfigError):
                config.ordinary_ssd_live_sources(profile,[entry])


if __name__=='__main__': unittest.main()
