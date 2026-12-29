#!/usr/bin/env python3
"""Local disposable PostgreSQL guard test. No network listener, no NAS or live DB."""
import importlib.util
import json
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
import os
import uuid

ROOT=Path(__file__).resolve().parents[2]
PG=Path(os.environ.get('HOMECLOUD_APPEND_RECOVERY_TEST_PG_BIN','/usr/lib/postgresql/16/bin'))

@unittest.skipUnless((PG/'initdb').is_file() and (PG/'psql').is_file(),'PostgreSQL 16 binaries required')
class AppendGuardPostgresTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp=tempfile.TemporaryDirectory(prefix='hc-append-recovery-pg-')
        cls.addClassCleanup(temp.cleanup)
        cls.root=Path(temp.name);cls.socket=cls.root/'socket';cls.socket.mkdir(mode=0o700)
        cls.data=cls.root/'db';cls.port='55483'
        def run(*args):
            return subprocess.run([str(PG/args[0]),*args[1:]],check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=60)
        run('initdb','-D',str(cls.data),'-A','trust','-U','fixture','--no-locale')
        run('pg_ctl','-D',str(cls.data),'-l',str(cls.root/'postgres.log'),'-o',
            f"-c listen_addresses='' -p {cls.port} -k {cls.socket}",'-w','start')
        cls.addClassCleanup(lambda:run('pg_ctl','-D',str(cls.data),'-m','fast','-w','stop'))
        spec=importlib.util.spec_from_file_location('checkpoint_append_guard',ROOT/'deploy/user/update-db-checkpoint.py')
        module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
        cls.guard=(ROOT/'scripts/recovery-pending.sql').read_bytes()+module._ORDINARY_APPEND_GUARD
        migration=(ROOT/'backend/src/migrations/1792833400000-CreateNfsAppendOperations.ts').read_text()
        cls.ddl=(b'CREATE TABLE public.migrations(timestamp bigint,name text);\n'
                 b"INSERT INTO public.migrations VALUES (1792833400000,'CreateNfsAppendOperations1792833400000');\n"
                 +re.search(r'queryRunner.query\(`(CREATE TABLE nfs_append_operations .*?)`\)',migration,re.S).group(1).encode()+b';\n')

    def sql(self,body,ok):
        result=subprocess.run([str(PG/'psql'),'-X','-qAt','-v','ON_ERROR_STOP=1','-h',str(self.socket),'-p',self.port,'-U','fixture','-d','postgres'],
            input=b'BEGIN;\n'+body+self.guard+b'ROLLBACK;\n',stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=15)
        self.assertEqual(result.returncode==0,ok,result.stderr.decode())
        if not ok:self.assertIn(b'NFS append',result.stderr)

    def reservation(self,phase,allowed):
        operation=str(uuid.uuid4());owner='7';source='nfs-append-v1:'+'b'*64;stage='hc-'+'a'*32
        reservation=json.dumps({'operationId':operation,'ownerId':owner,'sourceIdentity':source,'stageName':stage})
        return (f"INSERT INTO public.nfs_append_operations(operation_id,owner_id,source_identity,stage_name,reservation,phase,stage_allowed) VALUES ('{operation}',{owner},'{source}','{stage}','{reservation}'::jsonb,'{phase}',{'true' if allowed else 'false'});\n").encode()

    def capture_ddl(self,inventory=True):
        migration=(ROOT/'backend/src/migrations/1792834500000-AddNfsResumableCapture.ts').read_text().split('async down')[0]
        ddl=b';\n'.join(x.encode() for x in re.findall(r'queryRunner.query\(`([^`]+)`\)',migration,re.S))+b';\n'
        if inventory: ddl+=b"INSERT INTO public.migrations VALUES (1792834500000,'AddNfsResumableCapture1792834500000');\n"
        return self.ddl+ddl

    def capture_row(self,phase,cancelled):
        operation=str(uuid.uuid4());owner='7';source='nfs-append-v1:'+'b'*64;stage='hc-'+operation.replace('-','')
        reservation=json.dumps({'operationId':operation,'ownerId':owner,'sourceIdentity':source,'stageName':stage,'size':'3'})
        capture=json.dumps({'stageHandleSha256':None,'allocated':False,'cursor':{'size':'3','offset':'0','last':None},'pendingPart':None,'cancelRequested':cancelled})
        return (f"INSERT INTO public.nfs_append_operations(operation_id,owner_id,source_identity,stage_name,reservation,phase,stage_allowed,protocol,capture) VALUES ('{operation}',{owner},'{source}','{stage}','{reservation}'::jsonb,'{phase}',false,'append-resumable-v1','{capture}'::jsonb);\n").encode()

    def test_capture_schema_without_migration_blocks(self):self.sql(self.capture_ddl(False),False)
    def test_capture_migration_without_schema_blocks(self):self.sql(self.ddl+b"INSERT INTO public.migrations VALUES (1792834500000,'AddNfsResumableCapture1792834500000');\n",False)
    def test_capture_pending_blocks_and_empty_cancel_passes(self):
        self.sql(self.capture_ddl()+self.capture_row('reserved',False),False)
        self.sql(self.capture_ddl()+self.capture_row('cancelled',True),True)

    def test_missing_schema_is_not_zero(self):self.sql(b'',False)
    def test_wrong_migration_identity_blocks(self):self.sql(self.ddl+b"UPDATE public.migrations SET name='wrong';\n",False)
    def test_exact_empty_schema_accepts_zero(self):self.sql(self.ddl,True)
    def test_other_source_reserved_operation_blocks(self):self.sql(self.ddl+self.reservation('reserved',True),False)
    def test_cancelled_terminal_is_safe(self):self.sql(self.ddl+self.reservation('cancelled',False),True)

    def discarded_conflict(self,phase):
        operation=str(uuid.uuid4());owner='7';source='nfs-append-v1:'+'b'*64;stage='hc-'+'a'*32
        reservation={'operationId':operation,'ownerId':owner,'sourceIdentity':source,'stageName':stage}
        prepared={'reservation':reservation,'stageHandleSha256':'a'*64}
        intent={'prepared':prepared}
        return (f"INSERT INTO public.nfs_append_operations(operation_id,owner_id,source_identity,stage_name,reservation,prepared,intent,admission,phase,stage_allowed,conflict_final_handle_sha256,conflict_discard_approved) VALUES ('{operation}',{owner},'{source}','{stage}','{json.dumps(reservation)}'::jsonb,'{json.dumps(prepared)}'::jsonb,'{json.dumps(intent)}'::jsonb,'{{}}'::jsonb,'{phase}',false,'{'c'*64}',true);\n").encode()

    def test_exact_discarded_conflict_tombstone_is_terminal(self):self.sql(self.ddl+self.discarded_conflict('cancelled'),True)
    def test_approved_but_unresolved_discard_conflict_blocks(self):self.sql(self.ddl+self.discarded_conflict('publishing'),False)

if __name__=='__main__':unittest.main()
