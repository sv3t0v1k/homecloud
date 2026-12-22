#!/usr/bin/env python3
"""Exercise the selected external-library quarantine against private PostgreSQL."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts'))
import reconcile


OP = 'a' * 32
OLD = {
    'filesystemUuid': '00000000-0000-0000-0000-000000000001',
    'filesystemRoot': '/sub"scope',
    'filesystemType': 'ext4',
    'inode': '-2',
    'birthtimeNs': '1767225601123456789',
}
# Independently computed with the TypeScript service's JSON.stringify formula.
OLD_ID = 'bc9e77cc2b5d70b238c558a142226148c617ead86138a9f40af16f93f3cbfdb5'
NEW_ID = '3e74caef95ef562dbf6776fcc6fbe6ed1bc2b4f15e1889358dbcf6f0871e8f39'
OTHER_ID = '7bb855943b600cd2c3327c8092a665bc7dbe159b34c1f9d38ff5dbd50b2bae61'


def quarantine(key='archive', operation=OP, old_source=OLD):
    return reconcile.ordinary_replacement_quarantine_sql(key, operation, old_source=old_source)


class Inputs(unittest.TestCase):
    def test_exact_identity_and_validation(self):
        self.assertIn(OLD_ID, quarantine())
        for key, op, source in (
            ('Archive', OP, OLD), ('archive\n', OP, OLD), ('a' * 64, OP, OLD),
            ('archive', OP.upper(), OLD), ('archive', OP + '\n', OLD),
            ('archive', OP, {**OLD, 'extra': 'not in signed profile'}),
            ('archive', OP, {**OLD, 'inode': '-02'}),
            ('archive', OP, {**OLD, 'filesystemRoot': '/a/../b'}),
        ):
            with self.subTest(key=key, op=op, fields=set(source)):
                with self.assertRaises((reconcile.ConfigError, reconcile.StorageError, ValueError)):
                    quarantine(key, op, source)


@unittest.skipUnless(os.environ.get('HC_TEST_REPLACEMENT_PG_BIN'), 'explicit PostgreSQL tools required')
class PostgreSQL(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.tools = Path(os.environ['HC_TEST_REPLACEMENT_PG_BIN']).resolve(strict=True)
        cls.workdir = tempfile.TemporaryDirectory(prefix='hc-replacement-pg-', dir='/tmp')
        cls.addClassCleanup(cls.workdir.cleanup)
        cls.root = Path(cls.workdir.name)
        cls.data = cls.root / 'db'
        cls.env = {'PATH': str(cls.tools) + ':/usr/bin:/bin', 'LC_ALL': 'C'}
        cls.tool('initdb', '-D', str(cls.data), '--auth=trust', '--locale=C', '-U', 'test_owner')

    @classmethod
    def tool(cls, name, *args, check=True, data=None):
        return subprocess.run([str(cls.tools / name), *args], input=data, text=True,
                              capture_output=True, check=check, timeout=30, env=cls.env)

    @classmethod
    def sql(cls, command, *, check=True):
        # Exact native PostgreSQL, no socket or listener. A single-user backend
        # logs statement failures even when it exits zero after shutting down.
        # In single-user -j mode, blank lines can terminate even a DO block.
        command = re.sub(r'\n[ \t]*\n', '\n', command).strip()
        result = cls.tool('postgres', '--single', '-j', '-D', str(cls.data), 'postgres',
                          check=False, data='BEGIN;\n' + command + '\nCOMMIT;\n\n')
        if re.search(r' (?:ERROR|FATAL|PANIC):', result.stderr):
            result.returncode = 1
        if check and result.returncode:
            raise AssertionError(result.stderr)
        return result

    def setUp(self):
        # Use the product's exact PostgreSQL schemas rather than test lookalikes.
        schema = ROOT / 'backend/src/external-libraries'
        statements = [re.search(r'db\.query\(\x60([\s\S]*?)\x60\);',
                         (schema / name).read_text()).group(1)
                      for name in ('library-schema-v1.ts', 'library-delivery-schema-v1.ts')]
        seed = '''
            DROP SCHEMA public CASCADE;
            CREATE SCHEMA public;
            CREATE TABLE users(id integer PRIMARY KEY);
            INSERT INTO users VALUES (7);
        ''' + '\n'.join(statements)
        for i, identity in enumerate((OLD_ID, NEW_ID, OTHER_ID), 1):
            lid = f'00000000-0000-0000-0000-00000000000{i}'
            seed += f"""
                INSERT INTO external_libraries VALUES ('{lid}', 'Library {i}', '{identity}', 10,
                    '00000000-0000-0000-0000-0000000000aa');
                INSERT INTO external_library_nodes VALUES ('{lid}', '00000000-0000-0000-0000-0000000000aa',
                    decode(repeat('aa',32),'hex'), decode(repeat('bb',32),'hex'), ARRAY['directory'],
                    'folder', 'fixture-folder', NULL);
                INSERT INTO external_library_acl VALUES ('{lid}', decode(repeat('aa',32),'hex'),
                    'fixture-folder', 'users', ARRAY[7], ARRAY[7], ARRAY[7]);
                INSERT INTO external_library_links
                    (id,library_id,folder_key,folder_identity,source_identity,created_by,token_hash,
                     can_read,can_deposit,expires_at)
                VALUES ('{lid}','{lid}',decode(repeat('aa',32),'hex'),'fixture-folder','{identity}',7,
                    decode(repeat('0{i}',32),'hex'),true,true,'2099-01-01');
                INSERT INTO external_library_uploads
                    (library_id,request_id,principal,folder_key,folder_identity,original_name,output_name,bytes,state)
                VALUES ('{lid}','{lid}','fixture',decode(repeat('aa',32),'hex'),
                    'fixture-folder','input','output',5,'done');
            """
        self.sql(seed)

    def state(self):
        statements = (
            'SELECT * FROM external_libraries ORDER BY id',
            'SELECT * FROM external_library_acl ORDER BY library_id',
            'SELECT * FROM external_library_links ORDER BY id',
            'SELECT * FROM external_library_uploads ORDER BY library_id',
            'SELECT * FROM external_library_nodes ORDER BY library_id',
        )
        states = []
        for statement in statements:
            output = self.sql(
                f"SELECT encode(convert_to(coalesce(json_agg(t), '[]')::text, 'UTF8'), 'hex') "
                f"AS fixture_result FROM ({statement}) AS t;"
            ).stdout
            match = re.search(r'fixture_result = "([0-9a-f]+)"', output)
            self.assertIsNotNone(match)
            states.append(json.loads(bytes.fromhex(match.group(1))))
        return states

    def test_selected_identity_only_retry_is_inert_and_history_preserved(self):
        before = self.state()
        self.sql(quarantine())
        after = self.state()
        self.assertEqual(after[0][0], {**before[0][0], 'generation': None, 'revision': 11})
        self.assertEqual(after[0][1:], before[0][1:])
        self.assertEqual(after[1], before[1][1:])
        self.assertIsNotNone(after[2][0]['revoked_at'])
        self.assertEqual({**after[2][0], 'revoked_at': None}, before[2][0])
        self.assertEqual(after[2][1:], before[2][1:])
        self.assertEqual(after[3:], before[3:])
        self.sql(quarantine())
        self.assertEqual(self.state(), after)

    def test_retired_catalogue_with_remaining_acl_revises_exactly_once(self):
        self.sql(f"UPDATE external_libraries SET generation=NULL WHERE source_identity='{OLD_ID}';")
        self.sql(quarantine())
        self.assertEqual(self.state()[0][0]['revision'], 11)
        self.sql(quarantine())
        self.assertEqual(self.state()[0][0]['revision'], 11)

    def test_selected_active_or_uncertain_upload_fails_atomically(self):
        for state in ('capturing', 'prepared', 'uncertain'):
            with self.subTest(state=state):
                self.sql("UPDATE external_library_uploads SET state='" + state
                         + "' WHERE library_id='00000000-0000-0000-0000-000000000001';")
                before = self.state()
                result = self.sql(quarantine(), check=False)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('Replacement source has unresolved external uploads', result.stderr)
                self.assertEqual(self.state(), before)

    def test_unrelated_active_upload_or_unenrolled_source(self):
        self.sql("UPDATE external_library_uploads SET state='prepared' "
                 "WHERE library_id='00000000-0000-0000-0000-000000000003';")
        before = self.state()
        self.sql(quarantine(key='never-enrolled'))
        self.assertEqual(self.state(), before)
        self.sql(quarantine())
        self.assertEqual(self.state()[3][2]['state'], 'prepared')


if __name__ == '__main__':
    unittest.main()
