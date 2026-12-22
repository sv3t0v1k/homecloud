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


    def test_native_sql_adapter_uses_reverified_stage_and_signed_images_without_live_writes(self):
        import gzip
        from unittest.mock import patch
        import recovery_config as config
        import recovery_storage as host

        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp).resolve()
            dump=path/'homecloud_db_20261222_010203_1234abcd.sql.gz'
            dump.write_bytes(gzip.compress(b'SELECT 1;'))
            dump.chmod(0o600)
            generation='hc_20261222T123456Z_'+'a'*16
            target='hc-ordinary'
            backend_id='2'*64
            backend_image='ghcr.io/example/homecloud-backend@sha256:'+'5'*64
            db_image='ghcr.io/example/homecloud-db@sha256:'+'6'*64
            staged={'configuration':{'BACKUP_DIR':str(path)},'intent':{'external':None},
                    'compose_argv':['signed-compose'],'plan':{'manual_external_entries':[]}}
            signed_sql=b'SELECT true;\n'
            manifest={'manifest_sha256':MANIFEST,'source_files':{'scripts/recovery-pending.sql':
                                                                hashlib.sha256(signed_sql).hexdigest()}}
            declared={'name':target,'services':{'db':{'image':db_image},'backend':{'image':backend_image}}}
            backend={'Id':backend_id,'Image':'sha256:'+'7'*64,'Config':{'Env':[],'Labels':{
                'com.docker.compose.project':target,'com.docker.compose.service':'backend',
                'com.docker.compose.oneoff':'False'}}}
            image={'Id':backend['Image'],'Config':{'Labels':{'io.homecloud.share-policy':'1'}}}
            source={
                'scripts/recovery-pending.sql':signed_sql,
                'deploy/user/update-compatibility.py':b"def check_applied_migrations(manifest,rows):\n assert rows==[['1','fixture']]\n",
                'deploy/user/update-db-checkpoint.py':("""
def validate_ordinary(docker, db_ref, path, check_history, *, database_bytes, guard, guard_sha256, external_profile):
    assert docker == ['docker','--config','/etc/homecloud/docker','--host','unix:///var/run/docker.sock']
    assert db_ref == %r
    assert path.name == %r
    assert guard == b'SELECT true;\\n' and database_bytes == len(b'SELECT 1;') and not external_profile
    check_history([['1','fixture']])
"""%(db_image,dump.name)).encode(),
            }
            native=MODULE['native_ordinary_sql_stage']
            metadata={'db_dump':dump.name,'format_version':'2','share_policy':{'version':1,'configuration':{}}}
            with patch.object(config,'read_ordinary_validation_stage',return_value=staged) as lease, \
                 patch.object(config,'signed_recovery_source',side_effect=lambda _,__,___,relative:source[relative]), \
                 patch.object(host,'verify_user_recovery_identity',return_value=({'COMPOSE_PROJECT_NAME':target},manifest)), \
                 patch.object(host,'user_recovery_runtime_root',return_value=SCRIPTS.parent), \
                 patch.object(host,'query',side_effect=[declared,backend_id,[backend],[image]]) as query, \
                 patch.dict(native.__globals__,{'ordinary_inspection_authorities':lambda *_:{},
                            'load_ordinary_verification_receipt':lambda *_,**__:{'capture_manifest_sha256':MANIFEST},
                            'verify_ordinary_application_stage':lambda *_,**__:metadata}):
                receipt=native({'fixture':'sealed'},generation)
                self.assertIs(receipt['isolated_sql_replayed'],True)
                self.assertEqual(receipt['generation'],generation)
                self.assertEqual(lease.call_count,2)
                self.assertEqual([x.args[0][-2:] for x in query.call_args_list],
                                 [['--format','json'],['-q','backend'],['inspect',backend_id],['inspect',backend_image]])
                # Exact restore receipt is bound on both sides of isolated replay.
                directory_fd=os.open(path,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
                self.addCleanup(os.close,directory_fd)
                verification={'capture_manifest_sha256':MANIFEST}
                digest=hashlib.sha256(json.dumps(verification,sort_keys=True,separators=(',',':'),
                                                 ensure_ascii=True).encode('ascii')+b'\n').hexdigest()
                query.side_effect=[declared,backend_id,[backend],[image]]
                with patch.dict(native.__globals__,{'load_ordinary_verification_receipt':lambda *_,**kw:
                                verification if kw['action']=='restore' else self.fail('rewrote restore action')}):
                    result=native({'fixture':'sealed'},generation,action='restore',receipt_sha256=digest,stage_directory_fd=directory_fd)
                    self.assertEqual(result['action'],'restore')
                    self.assertEqual(result['purpose'],'isolated-sql-preflight')
                    self.assertEqual(result['receipt_sha256'],digest)
                    self.assertEqual(lease.call_args.kwargs,{'generation':generation,'action':'restore',
                                                             'receipt_sha256':digest,'stage_directory_fd':directory_fd})
                    with self.assertRaisesRegex(ValueError,'receipt differs'):
                        native({'fixture':'sealed'},generation,action='restore',receipt_sha256='0'*64,stage_directory_fd=directory_fd)
                query.side_effect=[declared,backend_id,[backend],[image]]
                from unittest.mock import Mock
                selected=Mock(side_effect=[verification,{'capture_manifest_sha256':'b'*64}])
                with patch.dict(native.__globals__,{'load_ordinary_verification_receipt':selected}):
                    with self.assertRaisesRegex(ValueError,'receipt differs'):
                        native({'fixture':'sealed'},generation,action='restore',receipt_sha256=digest,stage_directory_fd=directory_fd)
                    self.assertEqual(selected.call_count,2)
                lease.side_effect=[staged,{**staged,'plan':{}}]
                query.side_effect=[declared,backend_id,[backend],[image]]
                with self.assertRaisesRegex(ValueError,'stage changed'):
                    native({'fixture':'sealed'},generation)

if __name__ == '__main__':
    unittest.main()
