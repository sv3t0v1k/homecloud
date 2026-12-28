#!/usr/bin/env python3
"""Ordinary restore scoped reconciliation and delivery quarantine."""
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import reconcile
import restore_maintenance as maintenance
import recovery_config as config
import recovery_storage as host


class OrdinaryReconcile(unittest.TestCase):
    def setUp(self):
        self.db='d'*64
        self.snapshot={'project':'fixture','target':'/storage','image_id':'sha256:'+'1'*64}
        self.binding={'project':'fixture','generation':'hc_20261222T123456Z_'+'a'*16,
                      'manifest_sha256':'5'*64,'runtime_sha256':'6'*64,'policy_sha256':'7'*64,
                      'external':None,'archive_sha256':'8'*64,
                      'format':'homecloud-ordinary-restore-binding-v1','channel':'release'}
        self.approved={'intent':{**{k:self.binding[k] for k in ('project','generation','manifest_sha256','runtime_sha256','external','channel')},'action':'restore'},
                       'policy_sha256':'7'*64,'compose_argv':['signed-compose'],
                       'configuration':{'DB_NAME':'homecloud','DB_USER':'homecloud'}}
        self.receipt={'ordinary':self.binding,'snapshot':self.snapshot,'phase':'SCHEMA_VERIFIED',
                      'services':{'db':{'Id':self.db,'Image':'sha256:'+'2'*64}}}
        self.check=self.enterContext(patch.object(maintenance,'checked_ordinary_restore_binding',return_value=self.binding))
        self.enterContext(patch.object(config,'checked_ordinary_command_scope',return_value=('signed-compose',)))
        self.enterContext(patch.object(host,'checked_storage',return_value=self.snapshot))
        self.inhibition=self.enterContext(patch.object(self,'verified',return_value=self.receipt))
        self.run=self.enterContext(patch.object(reconcile.subprocess,'run'))

    def verified(self):
        raise AssertionError('fixture must bind callback')

    def args(self):
        return dict(approved=self.approved,ordinary_restore_binding=self.binding,
                    verify_inhibition=self.verified,db_container=self.db)

    def test_quarantine_exact_db_and_fence(self):
        self.run.return_value=subprocess.CompletedProcess([],0,'','')
        reconcile.quarantine_ordinary_restore(self.snapshot,**self.args())
        command=self.run.call_args.args[0]
        self.assertIn(self.db,command)
        self.assertIn('--single-transaction',command)
        self.assertIn('ON_ERROR_STOP=1',command)
        self.assertIn('RAISE EXCEPTION',command[-1])
        self.assertIn("interval '24 hours'",command[-1])
        self.assertGreaterEqual(self.inhibition.call_count,2)

    def test_mismatch_and_invalid_fence_prevent_sql(self):
        for changed in ({'db_container':'f'*64},{'ordinary_restore_binding':{**self.binding,'archive_sha256':'9'*64}}):
            with self.subTest(changed=changed), self.assertRaises((host.StorageError,config.ConfigError)):
                reconcile.quarantine_ordinary_restore(self.snapshot,**{**self.args(),**changed})
        self.assertEqual(self.run.call_count,0)
        self.check.return_value=None
        with self.assertRaises((host.StorageError,config.ConfigError)):
            reconcile.quarantine_ordinary_restore(self.snapshot,**self.args())
        self.run.assert_not_called()

    def test_successful_ordinary_reconciliation_leaves_stdout_for_one_receipt(self):
        self.run.side_effect=[subprocess.CompletedProcess([],0,x,'') for x in
                              ('legacy','synthetic-object|12|99','','0','0','27','1','1')]
        receipt={'format':'homecloud-ordinary-archive-restore-v1','restored':True}
        with (
            patch.object(reconcile,'list_storage_files',return_value={'synthetic-object':12}),
            contextlib.redirect_stdout(io.StringIO()) as output,
            contextlib.redirect_stderr(io.StringIO()) as report,
        ):
            reconcile.reconcile_ordinary_restore(self.snapshot,**self.args())
            # The signed writer prints the receipt in the same process, and the
            # parent requires its entire stdout to be a single JSON document.
            print(json.dumps(receipt,sort_keys=True))
        self.assertEqual(json.loads(output.getvalue()),receipt)
        self.assertIn('RECONCILE_STATUS: OK',report.getvalue())
        self.assertNotIn('synthetic-object',report.getvalue())

    def test_reconciliation_redacts_and_detects_critical(self):
        self.run.side_effect=[subprocess.CompletedProcess([],0,x,'') for x in
                              ('legacy','private-name|12|99','','0','0','27','1','1')]
        with (
            patch.object(reconcile,'list_storage_files',return_value={}),
            contextlib.redirect_stdout(io.StringIO()) as output,
            contextlib.redirect_stderr(io.StringIO()) as report,
        ):
            with self.assertRaises(host.StorageError):
                reconcile.reconcile_ordinary_restore(self.snapshot,**self.args())
        self.assertEqual(output.getvalue(),'')
        self.assertIn('RECONCILE_STATUS: CRITICAL',report.getvalue())
        self.assertNotIn('private-name',report.getvalue())
        self.assertNotIn('user 99',report.getvalue())
        self.assertGreaterEqual(self.inhibition.call_count,2)

    def test_legacy_reconciliation_keeps_detailed_stdout_and_critical_status(self):
        rows=iter(('legacy','synthetic-object|12|99','','0','0','27','1','1'))
        with (
            contextlib.redirect_stdout(io.StringIO()) as output,
            contextlib.redirect_stderr(io.StringIO()) as report,
        ):
            self.assertEqual(reconcile.reconcile_snapshot(
                self.snapshot,'fixture','fixture',self.snapshot['image_id'],
                query=lambda *_:next(rows),enumerate_files=lambda *_:{},
            ),1)
        self.assertIn('DANGLING',output.getvalue())
        self.assertIn('RECONCILE_STATUS: CRITICAL',output.getvalue())
        self.assertEqual(report.getvalue(),'')

    def test_version_reconciliation_requires_retained_objects_and_counts_trash(self):
        def query(sql,*_):
            if 'to_regclass' in sql: return 'versions'
            if 'timestamp=1792833700000' in sql: return '1'
            if 'SELECT CASE WHEN location' in sql:
                self.assertIn('file_versions',sql)
                self.assertNotIn('"isDeleted" = false',sql)
                return '1/current|12|99\n1/older|5|99\n1/trashed|7|99'
            if 'actual_usage' in sql:
                self.assertIn('file_versions',sql)
                self.assertIn('file_version_cleanup',sql)
                return '99|24|24'
            return '0'
        with contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(reconcile.reconcile_snapshot(self.snapshot,'fixture','fixture',self.snapshot['image_id'],query=query,enumerate_files=lambda *_:{'1/current':12,'1/older':5,'1/trashed':7}),0)
        self.assertNotIn('ORPHAN:',output.getvalue())
        self.assertNotIn('USAGE_DRIFT:',output.getvalue())
        with contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(reconcile.reconcile_snapshot(self.snapshot,'fixture','fixture',self.snapshot['image_id'],query=query,enumerate_files=lambda *_:{'1/current':12,'1/trashed':7}),1)
        self.assertIn('DANGLING:',output.getvalue())




@unittest.skipUnless(os.environ.get('HOMECLOUD_RECONCILE_PG16_BIN'),'requires isolated PG16 toolchain')
class NativeQuarantine(unittest.TestCase):
    def setUp(self):
        self.bins=Path(os.environ['HOMECLOUD_RECONCILE_PG16_BIN'])
        self.temp=Path(self.enterContext(tempfile.TemporaryDirectory(prefix='hc-quarantine-')))
        self.data=self.temp/'data'
        self.command('initdb','-D',str(self.data),'-A','trust','--no-locale','-U','fixture')
        self.sql("""
          CREATE TABLE refresh_tokens (id integer primary key,"authFamilyId" text);
          CREATE TABLE external_libraries(id integer primary key, generation uuid, revision bigint,
            source_identity text);
          CREATE TABLE external_library_nodes(id integer primary key, generation uuid, identity text);
          CREATE TABLE external_library_acl(id integer primary key, upload_users integer[], publish_users integer[],
            read_users integer[]);
          CREATE TABLE external_library_links(id integer primary key, can_deposit boolean, revoked_at timestamptz,
            expires_at timestamptz, deposit_resume_at timestamptz NOT NULL);
          CREATE TABLE users(id integer primary key);
          CREATE TABLE files(id integer primary key,"userId" integer REFERENCES users(id));
          CREATE TABLE private_share_grants(id uuid PRIMARY KEY,
            "ownerUserId" integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            "recipientUserId" integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            "targetFileId" integer NOT NULL REFERENCES files(id) ON DELETE CASCADE,
            "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(), "revokedAt" timestamptz,
            CHECK ("ownerUserId" <> "recipientUserId"),
            CHECK ("revokedAt" IS NULL OR "revokedAt" >= "createdAt"));
          CREATE UNIQUE INDEX private_share_grants_active_unique ON private_share_grants
            ("ownerUserId","recipientUserId","targetFileId") WHERE "revokedAt" IS NULL;
          CREATE TABLE share_links(id integer primary key,"isActive" boolean);
          INSERT INTO users VALUES (1),(2);
          INSERT INTO files VALUES (17,1);
          INSERT INTO private_share_grants VALUES
            ('11111111-2222-4333-8444-666666666661',1,2,17,'2026-01-01 00:00:00+00',NULL),
            ('11111111-2222-4333-8444-666666666662',1,2,17,'2026-01-01 00:00:00+00','2026-01-02 00:00:00+00');
          INSERT INTO share_links VALUES (1,true),(2,false);
          CREATE TABLE guest_registry_fixture(id integer primary key, journal text);
          INSERT INTO refresh_tokens VALUES (1,'old-family'),(2,NULL);
          INSERT INTO external_libraries VALUES
            (1,'12345678-1234-1234-1234-123456789012',5,'source-1'),(2,NULL,7,'source-2');
          INSERT INTO external_library_nodes VALUES (1,'12345678-1234-1234-1234-123456789012','node-1');
          INSERT INTO external_library_acl VALUES (1,ARRAY[8],ARRAY[9],ARRAY[10]),
            (2,NULL,ARRAY[9],NULL),(3,ARRAY[8],NULL,ARRAY[11]);
          INSERT INTO external_library_links VALUES
             (1,true,NULL,now()+interval '3 days','-infinity'),
             (2,true,NULL,now()+interval '3 days',now()+interval '4 days'),
             (3,true,now(),now()+interval '3 days','-infinity'),
             (4,false,NULL,now()+interval '3 days','-infinity');
          INSERT INTO guest_registry_fixture VALUES (1,'untouched');
        """)

    def command(self,name,*args, check=True):
        return subprocess.run([str(self.bins/name),*args],capture_output=True,text=True,
                              check=check,timeout=60)

    def sql(self,sql, *, check=True):
        # PostgreSQL standalone backend, no socket or network. A single
        # multi-statement query is terminated by double newline in -j mode.
        result=subprocess.run([str(self.bins/'postgres'),'--single','-j','-D',str(self.data),'postgres'],
                              input='BEGIN; '+sql.strip().rstrip(';')+'; COMMIT;\n\n',
                              capture_output=True,text=True,timeout=60)
        failed=result.returncode != 0 or 'ERROR:' in result.stderr or 'ERROR:' in result.stdout
        if check:
            self.assertFalse(failed,result.stderr[-2000:] + result.stdout[-2000:])
        else:
            self.assertTrue(failed,result.stderr[-2000:] + result.stdout[-2000:])
        return result

    def proves(self, expression):
        self.sql("DO $$ BEGIN IF NOT ("+expression+") THEN RAISE EXCEPTION 'fixture mismatch'; END IF; END $$")

    def test_manual_restore_safety_quarantine_preserves_archived_private_grants_and_public_links(self):
        # The operator explicitly accepts the full historical access state.
        # Existing external delivery/auth-family quarantine is a separate policy.
        for _ in range(2):
            self.sql(reconcile.ORDINARY_RESTORE_QUARANTINE_SQL)
            self.proves("""(SELECT count(*) FROM private_share_grants)=2
              AND EXISTS(SELECT 1 FROM private_share_grants WHERE id='11111111-2222-4333-8444-666666666661'
                AND "ownerUserId"=1 AND "recipientUserId"=2 AND "targetFileId"=17
                AND "createdAt"='2026-01-01 00:00:00+00' AND "revokedAt" IS NULL)
              AND EXISTS(SELECT 1 FROM private_share_grants WHERE id='11111111-2222-4333-8444-666666666662'
                AND "ownerUserId"=1 AND "recipientUserId"=2 AND "targetFileId"=17
                AND "createdAt"='2026-01-01 00:00:00+00' AND "revokedAt"='2026-01-02 00:00:00+00')
              AND (SELECT count(*) FROM share_links)=2
              AND EXISTS(SELECT 1 FROM share_links WHERE id=1 AND "isActive")
              AND EXISTS(SELECT 1 FROM share_links WHERE id=2 AND NOT "isActive")
              AND EXISTS(SELECT 1 FROM files WHERE id=17 AND "userId"=1)""")
        self.proves('NOT EXISTS (SELECT 1 FROM refresh_tokens WHERE "authFamilyId" IS NOT NULL)')
        self.proves("EXISTS (SELECT 1 FROM external_libraries WHERE id=1 AND generation IS NULL AND revision=6)")

    def test_native_quarantine_and_atomic_guard_rollback(self):
        # A trigger silently suppressing one row must roll back *all* changes.
        self.sql("""CREATE FUNCTION block_acl() RETURNS trigger LANGUAGE plpgsql
             AS $$ BEGIN RETURN OLD; END $$;
             CREATE TRIGGER block_acl BEFORE UPDATE ON external_library_acl
             FOR EACH ROW EXECUTE FUNCTION block_acl();""")
        self.sql(reconcile.ORDINARY_RESTORE_QUARANTINE_SQL,check=False)
        self.proves('EXISTS (SELECT 1 FROM refresh_tokens WHERE id=1 AND "authFamilyId"=\'old-family\')')
        self.proves("EXISTS (SELECT 1 FROM external_library_links WHERE id=1 AND deposit_resume_at='-infinity')")
        self.proves("EXISTS (SELECT 1 FROM external_libraries WHERE id=1 AND generation IS NOT NULL AND revision=5)")
        self.sql('DROP TRIGGER block_acl ON external_library_acl')
        self.sql("""CREATE TRIGGER block_generation BEFORE UPDATE ON external_libraries
                     FOR EACH ROW EXECUTE FUNCTION block_acl()""")
        self.sql(reconcile.ORDINARY_RESTORE_QUARANTINE_SQL,check=False)
        self.proves("EXISTS (SELECT 1 FROM external_libraries WHERE id=1 AND generation IS NOT NULL AND revision=5)")
        self.proves('EXISTS (SELECT 1 FROM refresh_tokens WHERE id=1 AND "authFamilyId"=\'old-family\')')
        self.proves("EXISTS (SELECT 1 FROM external_library_links WHERE id=1 AND deposit_resume_at='-infinity')")
        self.proves("EXISTS (SELECT 1 FROM external_library_acl WHERE id=1 AND publish_users=ARRAY[9])")
        self.sql('DROP TRIGGER block_generation ON external_libraries')
        self.sql(reconcile.ORDINARY_RESTORE_QUARANTINE_SQL)
        self.proves("NOT EXISTS (SELECT 1 FROM external_libraries WHERE generation IS NOT NULL)")
        self.proves("EXISTS (SELECT 1 FROM external_libraries WHERE id=1 AND revision=6 AND source_identity='source-1')")
        self.proves("EXISTS (SELECT 1 FROM external_libraries WHERE id=2 AND revision=7 AND source_identity='source-2')")
        self.proves("EXISTS (SELECT 1 FROM external_library_nodes WHERE id=1 AND generation='12345678-1234-1234-1234-123456789012' AND identity='node-1')")
        self.proves("EXISTS (SELECT 1 FROM external_library_acl WHERE id=1 AND read_users=ARRAY[10])")
        self.proves('NOT EXISTS (SELECT 1 FROM refresh_tokens WHERE "authFamilyId" IS NOT NULL)')
        self.proves("EXISTS (SELECT 1 FROM external_library_acl WHERE id=1 AND upload_users='{}' AND publish_users='{}')")
        self.proves("EXISTS (SELECT 1 FROM external_library_acl WHERE id=2 AND upload_users IS NULL AND publish_users='{}')")
        self.proves("EXISTS (SELECT 1 FROM external_library_acl WHERE id=3 AND upload_users='{}' AND publish_users IS NULL)")
        self.proves("NOT EXISTS (SELECT 1 FROM external_library_links WHERE id IN (1,2) AND deposit_resume_at<clock_timestamp()+interval '23 hours 59 minutes')")
        self.proves("NOT EXISTS (SELECT 1 FROM external_library_links WHERE id IN (3,4) AND deposit_resume_at<>'-infinity')")
        self.proves("EXISTS (SELECT 1 FROM guest_registry_fixture WHERE journal='untouched')")



if __name__=='__main__': unittest.main()
