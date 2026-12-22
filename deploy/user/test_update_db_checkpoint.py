import gzip
import shutil
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch


DOCKER = ['docker', '--config', '/etc/homecloud/docker', '--host', 'unix:///var/run/docker.sock']
DIGEST = 'sha256:' + '0' * 64
IMAGE = 'ghcr.io/sv3t0v1k/homecloud-sec02c-postgres@' + DIGEST
HISTORY = [['1746825000000', 'InitialSchema1746825000000']]


class ValidationTest(unittest.TestCase):
    def setUp(self):
        self.module = runpy.run_path(str(Path(__file__).with_name('update-db-checkpoint.py')))
        self.validate = self.module['validate']
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.dump = Path(self.directory.name) / 'checkpoint.sql.gz'
        self.dump.write_bytes(gzip.compress(b'SELECT 1;'))
        self.dump.chmod(0o600)

        self.volume_root = (
            Path(self.directory.name).resolve() / 'volumes'
        )
        self.volume_root.mkdir()
        self.volume_data = self.volume_root / 'fixture' / '_data'
        self.volume_data.mkdir(parents=True)

        self.restore_timeout = None
        self.restore_expires = False
        self.commands = []
        self.restore_fails = False

        def fake_disk_usage(location):
            self.assertIn(
                Path(location),
                (self.volume_root, self.volume_data),
            )
            return SimpleNamespace(free=8 * 1024**3)

        capacity = patch.object(
            shutil, 'disk_usage',
            side_effect=fake_disk_usage,
        )
        capacity.start()
        self.addCleanup(capacity.stop)
        self.volumes = b'{"/var/lib/postgresql/data":{}}'

    def run_docker(self, args, **kwargs):
        self.assertEqual(args[:len(DOCKER)], DOCKER)
        command = args[len(DOCKER):]
        self.commands.append(command)
        if command[0] == 'create' and '--label' in command:
            output = b'7' * 64 + b'\n'
        elif command[:2] == ['image', 'inspect']:
            output = DIGEST.encode() + b'\n' + self.volumes
        elif command[0] == 'info':
            output = self.directory.name.encode() + bytes([10])
        elif command[0] == 'inspect':
            output = __import__('json').dumps([{
                'Type': 'volume',
                'Driver': 'local',
                'Destination': '/var/lib/postgresql/data',
                'Source': str(self.volume_data),
            }]).encode()

        elif command[0] == 'exec' and command[1] == '-i':
            self.restore_timeout = kwargs['timeout']

            if self.restore_expires:
                raise subprocess.TimeoutExpired(
                    args, kwargs['timeout'],
                )

            self.assertEqual(kwargs['stdin'].read(), self.dump.read_bytes())
            if self.restore_fails:
                return subprocess.CompletedProcess(args, 1, b'', b'private dump output')
            output = b''
        elif command[0] == 'exec' and 'SELECT 1' in command:
            output = b'1\n'
        elif command[0] == 'exec' and any('ORDER BY id' in arg for arg in command):
            output = b'1746825000000|InitialSchema1746825000000\n'
        else:
            output = b''
        return subprocess.CompletedProcess(args, 0, output, b'')

    def test_isolated_restore_checks_ordered_history_and_removes_container(self):
        seen = []
        with patch.object(subprocess, 'run', side_effect=self.run_docker):
            self.validate(DOCKER, IMAGE, self.dump, seen.extend, database_bytes=2 * 1024**3)

        self.assertEqual(seen, HISTORY)
        create = next(command for command in self.commands if command[0] == 'create')
        self.assertEqual(create[create.index('--network') + 1], 'none')
        self.assertIn('--read-only', create)
        self.assertIn('--pull=never', create)
        self.assertNotIn('--volume', create)
        self.assertEqual(
            create[create.index('--mount') + 1],
            'type=volume,target=/var/lib/postgresql/data,volume-nocopy',
        )
        self.assertFalse(any(
            item.startswith('/var/lib/postgresql/data:')
            for item in create
        ))
        self.assertNotIn('--publish', create)
        container = create[create.index('--name') + 1]
        self.assertEqual(self.commands[-1], ['rm', '-f', '-v', container])

    def test_insufficient_storage_refused_before_container_creation(self):
        with patch.object(subprocess, 'run', side_effect=self.run_docker), \
                patch.object(shutil, 'disk_usage') as usage:
            usage.return_value.free = 1024
            with self.assertRaisesRegex(
                self.module['ValidationError'],
                'insufficient Docker storage',
            ):
                self.validate(
                    DOCKER, IMAGE, self.dump, print,
                    database_bytes=2 * 1024**3,
                )
        self.assertFalse(any(
            item[0] == 'create' for item in self.commands
        ))

    def test_bad_sql_removes_container_and_redacts_psql_output(self):
        self.restore_fails = True
        with patch.object(subprocess, 'run', side_effect=self.run_docker):
            with self.assertRaisesRegex(self.module['ValidationError'], 'isolated PostgreSQL restore refused'):
                self.validate(DOCKER, IMAGE, self.dump, lambda history: self.fail('unexpected history check'), database_bytes=1048576)
        self.assertEqual(self.commands[-1][0], 'rm')

    def test_unexpected_image_volume_refused_before_container_creation(self):
        self.volumes = b'{"/var/lib/postgresql/data":{},"/unqualified":{}}'
        with patch.object(subprocess, 'run', side_effect=self.run_docker):
            with self.assertRaisesRegex(self.module['ValidationError'], 'unexpected PostgreSQL image volumes'):
                self.validate(DOCKER, IMAGE, self.dump, print, database_bytes=1048576)
        self.assertEqual(len(self.commands), 1)

    def test_restore_budget_is_size_dependent(self):
        budget = self.module['bounded_restore_timeout']

        small = budget(1024**2, 1024**2)
        large = budget(10 * 1024**3, 1024**2)

        self.assertGreater(large, small)
        self.assertGreater(small, 300)

        self.assertEqual(
            budget(1024**2, 1024**2, 3600), 3600,
        )

    def test_restore_timeout_preserves_cleanup(self):
        self.restore_expires = True

        with patch.object(
            subprocess, 'run', side_effect=self.run_docker,
        ):
            with self.assertRaisesRegex(
                self.module['ValidationError'],
                'exceeded time budget',
            ):
                self.validate(
                    DOCKER, IMAGE, self.dump, print,
                    database_bytes=2 * 1024**3,
                    restore_timeout=7200,
                )

        self.assertGreater(self.restore_timeout, 300)
        self.assertEqual(self.commands[-1][0], 'rm')

    def test_unpinned_reference_refused_without_docker(self):
        with patch.object(subprocess, 'run') as command:
            with self.assertRaisesRegex(self.module['ValidationError'], 'unpinned PostgreSQL image'):
                self.validate(DOCKER, 'postgres:latest', self.dump, print, database_bytes=1048576)
        command.assert_not_called()



    def test_ordinary_replay_guard_runs_only_inside_owned_database(self):
        import hashlib
        guard=b'DO $guard$ BEGIN NULL; END $guard$;\n'
        recorded=[]
        def docker(args,**kwargs):
            if 'input' in kwargs:
                recorded.append((args,kwargs['input']))
                return subprocess.CompletedProcess(args,0,b'',b'')
            return self.run_docker(args,**kwargs)
        with patch.object(subprocess,'run',side_effect=docker):
            self.module['validate_ordinary'](
                DOCKER,IMAGE,self.dump,lambda rows:self.assertEqual(rows,HISTORY),
                database_bytes=1048576,guard=guard,guard_sha256=hashlib.sha256(guard).hexdigest(),
                external_profile=True,
            )
        self.assertEqual(len(recorded),1)
        args,body=recorded[0]
        create=next(command for command in self.commands if command[0]=='create')
        self.assertEqual(create[create.index('--network')+1],'none')
        container='7'*64
        self.assertIn('--label',create)
        self.assertEqual(args[:len(DOCKER)+3],DOCKER+['exec','-i',container])
        self.assertIn(b'BEGIN READ ONLY;',body)
        self.assertIn(guard,body)
        self.assertIn(b'external_library_uploads',body)
        self.assertTrue(body.endswith(b'COMMIT;\n'))
        self.assertEqual(self.commands[-1],['rm','-f','-v',container])

    def test_ordinary_guard_refuses_without_docker_and_failure_cleans(self):
        import hashlib
        guard=b'SELECT 1;\n'
        with patch.object(subprocess,'run') as command:
            with self.assertRaisesRegex(self.module['ValidationError'],'ordinary restore validation guard'):
                self.module['validate_ordinary'](
                    DOCKER,IMAGE,self.dump,lambda rows:None,database_bytes=1048576,
                    guard=guard,guard_sha256='0'*64,external_profile=False,
                )
            command.assert_not_called()
        def docker(args,**kwargs):
            if 'input' in kwargs:
                self.assertNotIn(b'external_library_uploads',kwargs['input'])
                return subprocess.CompletedProcess(args,1,b'',b'private validation error')
            return self.run_docker(args,**kwargs)
        with patch.object(subprocess,'run',side_effect=docker):
            with self.assertRaisesRegex(self.module['ValidationError'],'isolated ordinary recovery pending-state guard refused') as error:
                self.module['validate_ordinary'](
                    DOCKER,IMAGE,self.dump,lambda rows:None,database_bytes=1048576,
                    guard=guard,guard_sha256=hashlib.sha256(guard).hexdigest(),external_profile=False,
                )
        self.assertNotIn('private validation error',str(error.exception))
        self.assertEqual(self.commands[-1][0],'rm')



    def test_bad_ordinary_create_receipt_cleans_only_verified_owned_identity(self):
        import hashlib
        guard=b'SELECT 1;\n'
        container='8'*64
        for recognized in (True,False):
            with self.subTest(recognized=recognized):
                self.commands.clear()
                created_name=None
                def docker(args,**kwargs):
                    nonlocal created_name
                    cmd=args[len(DOCKER):]
                    if cmd[0]=='create':
                        created_name=cmd[cmd.index('--name')+1]
                        self.commands.append(cmd)
                        return subprocess.CompletedProcess(args,0,b'malformed result',b'')
                    if cmd[0]=='inspect' and cmd[-1]==created_name:
                        self.commands.append(cmd)
                        mounts=[{'Type':'volume','Driver':'local','Destination':'/var/lib/postgresql/data',
                                 'Source':str(self.volume_data),'RW':True}]
                        label=created_name if recognized else 'foreign-validation'
                        details={'Id':container,'Image':DIGEST,'Config':{'Labels':{'homecloud.restore.validation':label}},
                                 'HostConfig':{'NetworkMode':'none','ReadonlyRootfs':True},'Mounts':mounts}
                        return subprocess.CompletedProcess(args,0,__import__('json').dumps([details]).encode(),b'')
                    return self.run_docker(args,**kwargs)
                with patch.object(subprocess,'run',side_effect=docker):
                    with self.assertRaisesRegex(self.module['ValidationError'],'ordinary recovery database identity unavailable'):
                        self.module['validate_ordinary'](
                            DOCKER,IMAGE,self.dump,lambda rows:None,database_bytes=1048576,
                            guard=guard,guard_sha256=hashlib.sha256(guard).hexdigest(),external_profile=True,
                        )
                removed=[command for command in self.commands if command[0]=='rm']
                self.assertEqual(removed,[['rm','-f','-v',container]] if recognized else [])
                self.assertFalse(any(command[0] in ('start','exec') for command in self.commands))


if __name__ == '__main__':
    unittest.main()
