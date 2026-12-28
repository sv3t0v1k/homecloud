#!/usr/bin/env python3
"""Optional loopback-only PG integration with freshly owned synthetic databases."""
import gzip
import hashlib
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0,str(SCRIPTS))
import recovery_storage as host
import restore_maintenance as restore


class OrdinaryPostgresReplayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        raw=os.environ.get('HOMECLOUD_ORDINARY_SQL_TEST_BINDIR')
        if not raw:
            raise unittest.SkipTest('set test-only directory containing local PostgreSQL 16 binaries')
        cls.tools=Path(raw).resolve(strict=True)
        for name in ('initdb','pg_ctl','psql','pg_dump'):
            if not (cls.tools/name).is_file():
                raise RuntimeError('missing loopback-only PostgreSQL fixture binary')
        parent=cls.enterClassContext(tempfile.TemporaryDirectory(prefix='hc-ordinary-pg-fixture-'))
        cls.root=Path(parent).resolve()
        cls.data=cls.root/'data'
        cls.env={'PATH':'/usr/bin:/bin','HOME':parent,'LC_ALL':'C'}
        cls.pg_user='hc_safe_restore_fixture'
        with socket.socket() as candidate:
            candidate.bind(('127.0.0.1',0))
            cls.port=candidate.getsockname()[1]
        cls.command('initdb','-D',str(cls.data),'--auth-local=trust','--auth-host=trust',
                    '--username',cls.pg_user,'--encoding=UTF8','--no-locale')
        cls.addClassCleanup(cls.stop_if_owned)
        cls.command('pg_ctl','-D',str(cls.data),'-l',str(cls.root/'postgres.log'),'-o',
                    f"-h 127.0.0.1 -k '' -p {cls.port}",'-w','start')
        cls.query('postgres','CREATE DATABASE fixture_target')
        cls.query('postgres','CREATE DATABASE fixture_snapshot')
        cls.query('fixture_snapshot','CREATE TABLE public.restored_fixture (id integer); '
                                     'INSERT INTO public.restored_fixture VALUES (314)')
        cls.query('fixture_snapshot', """
          CREATE TABLE users(id integer primary key);
          CREATE TABLE files(id integer primary key,"userId" integer REFERENCES users(id));
          CREATE TABLE private_share_grants(id uuid PRIMARY KEY,
            "ownerUserId" integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            "recipientUserId" integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            "targetFileId" integer NOT NULL REFERENCES files(id) ON DELETE CASCADE,
            "createdAt" timestamptz NOT NULL, "revokedAt" timestamptz,
            CHECK ("ownerUserId" <> "recipientUserId"));
          CREATE TABLE share_links(id integer primary key,"isActive" boolean);
          INSERT INTO users VALUES (1),(2);
          INSERT INTO files VALUES (17,1);
          INSERT INTO private_share_grants VALUES
            ('11111111-2222-4333-8444-666666666661',1,2,17,'2026-01-01 00:00:00+00',NULL),
            ('11111111-2222-4333-8444-666666666662',1,2,17,'2026-01-01 00:00:00+00','2026-01-02 00:00:00+00');
          INSERT INTO share_links VALUES (1,true),(2,false);
        """)
        output=cls.command('pg_dump',*cls.connection('fixture_snapshot'),'--clean','--if-exists')
        cls.dump=cls.root/'synthetic.sql.gz'
        cls.dump.write_bytes(gzip.compress(output))
        cls.dump.chmod(0o600)
        cls.digest=hashlib.sha256(cls.dump.read_bytes()).hexdigest()

    @classmethod
    def command(cls,name,*args):
        return subprocess.run([str(cls.tools/name),*args],env=cls.env,timeout=45,check=True,
                              stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE).stdout

    @classmethod
    def stop_if_owned(cls):
        if (cls.data/'postmaster.pid').exists():
            cls.command('pg_ctl','-D',str(cls.data),'-m','immediate','-w','stop')

    @classmethod
    def connection(cls,dbname):
        return ('-h','127.0.0.1','-p',str(cls.port),'-U',cls.pg_user,'-d',dbname)

    @classmethod
    def query(cls,dbname,sql):
        return cls.command('psql','-X','-v','ON_ERROR_STOP=1','-w','-qAt',
                           *cls.connection(dbname),'-c',sql).strip()

    def setUp(self):
        self.query('fixture_target','DROP SCHEMA public CASCADE; CREATE SCHEMA public; '
                                   'CREATE TABLE public.before_fixture (id integer); '
                                   'INSERT INTO public.before_fixture VALUES (271)')

    def attempt(self, *, digest, confirm):
        process=subprocess.Popen(
            [str(self.tools/'psql'),'-X','-v','ON_ERROR_STOP=1','-w','-q',
             *self.connection('fixture_target'),'-f','-'],env=self.env,
            stdin=subprocess.PIPE,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,bufsize=0)
        try:
            with self.dump.open('rb') as binary:
                restore.stream_ordinary_replay_transaction(
                    binary.fileno(),process.stdin,expected_sha256=digest,expected_size=self.dump.stat().st_size,
                    max_sql_bytes=1024**2,verify_dump=lambda _fd:None,pulse=lambda:None,confirm_commit=confirm)
        finally:
            process.stdin.close()
            try:
                status=process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=15)
                raise
        self.assertEqual(status,0)

    def test_hash_failure_after_valid_sql_preserves_the_original_transaction(self):
        with self.assertRaises(host.StorageError): self.attempt(digest='0'*64,confirm=lambda:None)
        self.assertEqual(self.query('fixture_target','TABLE public.before_fixture'),b'271')
        self.assertEqual(self.query('fixture_target',"SELECT to_regclass('public.restored_fixture') IS NULL"),b't')

    def test_fence_failure_after_the_last_byte_never_commits(self):
        def refused(): raise host.StorageError('fixture fence lost')
        with self.assertRaisesRegex(host.StorageError,'fence lost'): self.attempt(digest=self.digest,confirm=refused)
        self.assertEqual(self.query('fixture_target','TABLE public.before_fixture'),b'271')

    def test_real_historical_snapshot_replays_exact_private_and_public_access_rows(self):
        grant_snapshot='SELECT * FROM private_share_grants ORDER BY id'
        link_snapshot='SELECT * FROM share_links ORDER BY id'
        archived_grants=self.query('fixture_snapshot',grant_snapshot)
        archived_links=self.query('fixture_snapshot',link_snapshot)
        # A newer target has revoked the exact previously active grant/link.
        # The operator-approved full restore intentionally overwrites them.
        self.query('fixture_target',"""
          CREATE TABLE private_share_grants(id uuid PRIMARY KEY, "revokedAt" timestamptz);
          INSERT INTO private_share_grants VALUES ('11111111-2222-4333-8444-666666666661','2026-01-03 00:00:00+00');
              CREATE TABLE share_links(id integer primary key,"isActive" boolean);
              INSERT INTO share_links VALUES (1,false)""")
        self.attempt(digest=self.digest,confirm=lambda:None)
        self.assertEqual(self.query('fixture_target',grant_snapshot),archived_grants)
        self.assertEqual(self.query('fixture_target',link_snapshot),archived_links)
        self.assertEqual(self.query('fixture_snapshot',grant_snapshot),archived_grants)
        self.assertEqual(self.query('fixture_snapshot',link_snapshot),archived_links)
        self.assertEqual(hashlib.sha256(self.dump.read_bytes()).hexdigest(),self.digest)

    def test_exact_native_pg_dump_replay_commits_and_is_queryable(self):
        self.attempt(digest=self.digest,confirm=lambda:None)
        self.assertEqual(self.query('fixture_target','TABLE public.restored_fixture'),b'314')
        self.assertEqual(self.query('fixture_target',"SELECT to_regclass('public.before_fixture') IS NULL"),b't')


if __name__=='__main__': unittest.main()
