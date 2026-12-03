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
        self.commands = []
        self.restore_fails = False

        def fake_disk_usage(location):
            self.assertEqual(
                Path(location), Path(self.directory.name)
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
        if command[:2] == ['image', 'inspect']:
            output = DIGEST.encode() + b'\n' + self.volumes
        elif command[0] == 'info':
            output = self.directory.name.encode() + bytes([10])
        elif command[0] == 'exec' and command[1] == '-i':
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

    def test_unpinned_reference_refused_without_docker(self):
        with patch.object(subprocess, 'run') as command:
            with self.assertRaisesRegex(self.module['ValidationError'], 'unpinned PostgreSQL image'):
                self.validate(DOCKER, 'postgres:latest', self.dump, print, database_bytes=1048576)
        command.assert_not_called()


if __name__ == '__main__':
    unittest.main()
