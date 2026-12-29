#!/usr/bin/env python3
"""Disposable PostgreSQL gate qualification; no application, NAS, or live database."""
import json
import os
import sys
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
PG = Path(os.environ.get('HOMECLOUD_VERSION_RECOVERY_TEST_PG_BIN', '/usr/lib/postgresql/16/bin'))

@unittest.skipUnless((PG/'initdb').is_file(), 'PostgreSQL binaries required')
class VersionRecoveryGuard(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix='hc-version-recovery-pg-')
        cls.addClassCleanup(temp.cleanup)
        cls.root = Path(temp.name)
        cls.socket = cls.root/'socket'; cls.socket.mkdir(mode=0o700)
        cls.data = cls.root/'data'; cls.port = '55484'
        def run(*args):
            return subprocess.run([str(PG/args[0]),*args[1:]],check=True,capture_output=True,timeout=60)
        run('initdb','-D',str(cls.data),'-A','trust','-U','fixture','--no-locale','--encoding=UTF8')
        run('pg_ctl','-D',str(cls.data),'-l',str(cls.root/'postgres.log'),'-o',f"-c listen_addresses='' -p {cls.port} -k {cls.socket}",'-w','start')
        cls.addClassCleanup(lambda:run('pg_ctl','-D',str(cls.data),'-m','fast','-w','stop'))
        cls.guard=(ROOT/'scripts/recovery-pending.sql').read_bytes()
        cls.inventory=b"CREATE TABLE public.migrations(timestamp bigint,name text);\nINSERT INTO public.migrations VALUES (1792833700000,'CreateFileVersions1792833700000');\n"
        cls.ddl=cls.inventory+b'''CREATE TABLE public.file_versions(id uuid,"storageLocationId" uuid,"relativeObjectKey" text,"storagePath" text);
CREATE TABLE public.file_version_operations(state text,"resultGeneration" uuid,"sessionId" int,"userId" int,kind text);
CREATE TABLE public.file_version_cleanup(id uuid,"storageLocationId" uuid,"relativeObjectKey" text,"storagePath" text);
'''
    def sql(self,body,ok):
        result=subprocess.run([str(PG/'psql'),'-X','-qAt','-v','ON_ERROR_STOP=1','-h',str(self.socket),'-p',self.port,'-U','fixture','-d','postgres'],input=b'BEGIN;\n'+body+self.guard+b'ROLLBACK;\n',capture_output=True,timeout=15)
        self.assertEqual(result.returncode==0,ok,result.stderr.decode())
        if not ok: self.assertTrue(b'file version' in result.stderr.lower() or b'unsupported pending ssd' in result.stderr.lower() or b'owner ssd cancellation' in result.stderr.lower(), result.stderr.decode())
    def test_historical_schema_still_valid(self): self.sql(b'',True)
    def test_migration_without_tables_blocks(self): self.sql(self.inventory,False)
    def test_partial_tables_without_migration_blocks(self): self.sql(b'CREATE TABLE public.file_versions(id uuid,"storageLocationId" uuid,"relativeObjectKey" text,"storagePath" text);\n',False)
    def test_wrong_migration_identity_blocks(self): self.sql(self.ddl+b"UPDATE public.migrations SET name='wrong';\n",False)
    def test_exact_empty_schema_accepts(self): self.sql(self.ddl,True)
    def test_reserved_operation_blocks(self): self.sql(self.ddl+b"INSERT INTO public.file_version_operations(state,\"resultGeneration\") VALUES('reserved',NULL);\n",False)
    def test_pending_cleanup_blocks(self): self.sql(self.ddl+b"INSERT INTO public.file_version_cleanup(id) VALUES(gen_random_uuid());\n",False)
    def test_terminal_operation_accepts(self): self.sql(self.ddl+b"INSERT INTO public.file_version_operations(state,\"resultGeneration\") VALUES('committed',gen_random_uuid()),('cancelled',NULL);\n",True)
    def test_incomplete_receipt_blocks(self): self.sql(self.ddl+b"INSERT INTO public.file_version_operations(state,\"resultGeneration\") VALUES('committed',NULL);\n",False)

    def manifest(self, body):
        query=subprocess.check_output([sys.executable,'-B',str(ROOT/'scripts/restore_storage.py'),'version-manifest-sql'])
        result=subprocess.run([str(PG/'psql'),'-X','-qAt','-v','ON_ERROR_STOP=1','-v','archive_root=/storage','-h',str(self.socket),'-p',self.port,'-U','fixture','-d','postgres'],input=b'BEGIN;\n'+body+query+b'ROLLBACK;\n',capture_output=True,timeout=15)
        self.assertEqual(result.returncode,0,result.stderr.decode())
        return [json.loads(row) for row in result.stdout.splitlines()]

    def test_archive_manifest_historical_and_bound_objects(self):
        self.assertEqual(self.manifest(b''),[])
        ddl=b'''CREATE TABLE public.storage_locations(id uuid,"machineKey" text,"mountKey" text);
CREATE TABLE public.files(id int,"isFolder" bool,"storageLocationId" uuid,"relativeObjectKey" text,"storagePath" text,size bigint,"contentGeneration" uuid,"contentSha256" text,"contentSize" bigint);
CREATE TABLE public.file_versions("fileId" int,"storageLocationId" uuid,"relativeObjectKey" text,"storagePath" text,size bigint,"contentGeneration" uuid,"contentSha256" text,"contentSize" bigint);
INSERT INTO public.storage_locations VALUES('f2f5c4b0-8d57-4c49-9f8c-0d095b344601','legacy-storage','legacy-storage');
INSERT INTO public.files VALUES(1,false,'f2f5c4b0-8d57-4c49-9f8c-0d095b344601','1/current','/storage/1/current',16,gen_random_uuid(),repeat('a',64),16), (2,false,'f2f5c4b0-8d57-4c49-9f8c-0d095b344601','1/unversioned','/storage/1/unversioned',3,NULL,NULL,NULL);
INSERT INTO public.file_versions VALUES(1,'f2f5c4b0-8d57-4c49-9f8c-0d095b344601','1/history','/storage/1/history',7,gen_random_uuid(),repeat('b',64),7);
'''
        self.assertEqual(sorted(self.manifest(ddl),key=lambda row:row['path']),[{'path':'1/current','size':'16','sha256':'a'*64},{'path':'1/history','size':'7','sha256':'b'*64}])
        self.assertTrue(any(row['path'] is None for row in self.manifest(ddl+b"UPDATE public.file_versions SET \"storagePath\"='/other/1/history';\n")))
        self.assertTrue(any(row['sha256'] is None for row in self.manifest(ddl+b'UPDATE public.file_versions SET "contentSize"=0;\n')))

    def cancel_fixture(self, origin='owner', new_schema=True, receipt=True):
        ddl=self.ddl if new_schema else b'CREATE TABLE public.migrations(timestamp bigint,name text);\n'
        ddl+=b"INSERT INTO public.migrations VALUES (1792832300000,'CancelPublicSsdFinalization1792832300000');\n"
        if new_schema:
            ddl+=b"INSERT INTO public.migrations VALUES (1792833710000,'EnableSsdVersionPublication1792833710000');\n"
        ddl+=b'''CREATE TABLE public.ssd_finalization_operations(id uuid,"fileId" int,state text,"cleanupState" text,"cancellationTransaction" xid8,"sessionId" int,"userId" int,"uploadId" text,"expectedSha256" text,binding jsonb);
CREATE TABLE public.upload_sessions(id int,"userId" int,"uploadId" text,origin text,"workspaceId" uuid,"tempPath" text,status text,"expectedSha256" text);
CREATE TABLE public.upload_chunks("sessionId" int);
CREATE TABLE public.files("userId" int,"uploadId" text,"storagePath" text,"relativeObjectKey" text);
INSERT INTO public.ssd_finalization_operations VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',NULL,'cancelled','cleaned','10',7,1,'upload','sha',jsonb_build_object('targetRoot','/storage','targetStorageId','f2f5c4b0-8d57-4c49-9f8c-0d095b344601','relativeObjectKey','1/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.ssd-finalized','storagePath','/storage/1/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.ssd-finalized','temporaryPath','/storage/1/.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.assembling','sourcePath','/ssd/source','sourceWorkspaceId','99ca4521-b94d-4d54-94a8-7c207af52202'));
'''
        ddl+=(f"INSERT INTO public.upload_sessions VALUES (7,1,'upload','{origin}','99ca4521-b94d-4d54-94a8-7c207af52202','/ssd/source','aborted','sha');\n").encode()
        if new_schema and receipt:
            ddl+=b"INSERT INTO public.file_version_operations VALUES ('cancelled',NULL,7,1,'replace');\n"
        return ddl

    def test_old_public_terminal(self): self.sql(self.cancel_fixture('public',False),True)
    def test_old_owner_terminal_rejected(self): self.sql(self.cancel_fixture('owner',False),False)
    def test_new_public_terminal(self): self.sql(self.cancel_fixture('public',True,False),True)
    def test_new_exact_owner_terminal(self): self.sql(self.cancel_fixture(),True)
    def test_new_owner_missing_receipt(self): self.sql(self.cancel_fixture(receipt=False),False)
    def test_new_owner_wrong_user(self): self.sql(self.cancel_fixture()+b'UPDATE public.file_version_operations SET "userId"=2;\n',False)
    def test_new_owner_bad_migration(self): self.sql(self.cancel_fixture()+b"UPDATE public.migrations SET name='wrong' WHERE timestamp=1792833710000;\n",False)
    def test_new_owner_retained_target(self): self.sql(self.cancel_fixture()+b"INSERT INTO public.file_versions VALUES(gen_random_uuid(),'f2f5c4b0-8d57-4c49-9f8c-0d095b344601','1/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.ssd-finalized','/storage/1/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.ssd-finalized');\n",False)
    def test_new_owner_remaining_chunk(self): self.sql(self.cancel_fixture()+b'INSERT INTO public.upload_chunks VALUES(7);\n',False)

    def ordinary_owner_fixture(self, receipt=True):
        ddl=self.cancel_fixture(receipt=False)+b"""INSERT INTO public.migrations VALUES (1792834700000,'EnableOwnerSsdCancellation1792834700000');
CREATE TABLE public.ssd_owner_cancellation_requests("operationId" uuid,"sessionId" int,"userId" int);
"""
        if receipt:
            ddl+=b"""INSERT INTO public.ssd_owner_cancellation_requests VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',7,1);
"""
        return ddl

    def test_exact_ordinary_owner_receipt(self): self.sql(self.ordinary_owner_fixture(),True)
    def test_ordinary_owner_missing_receipt(self): self.sql(self.ordinary_owner_fixture(False),False)
    def test_ordinary_owner_wrong_user(self): self.sql(self.ordinary_owner_fixture()+b'UPDATE public.ssd_owner_cancellation_requests SET "userId"=2;',False)
    def test_ordinary_owner_bad_migration(self): self.sql(self.ordinary_owner_fixture()+b"UPDATE public.migrations SET name='wrong' WHERE timestamp=1792834700000;",False)
    def test_ordinary_owner_remaining_chunk(self): self.sql(self.ordinary_owner_fixture()+b'INSERT INTO public.upload_chunks VALUES(7);',False)
    def test_ordinary_owner_retained_target(self): self.sql(self.ordinary_owner_fixture()+b"INSERT INTO public.file_versions VALUES(gen_random_uuid(),'f2f5c4b0-8d57-4c49-9f8c-0d095b344601','1/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.ssd-finalized','/storage/1/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.ssd-finalized');",False)

if __name__=='__main__': unittest.main()
