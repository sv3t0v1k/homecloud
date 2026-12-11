#!/usr/bin/env python3
"""External recovery contract tests; synthetic inputs, no persistent Docker data."""
import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SOURCE))
from recovery_config import (
    load_config,
    ConfigError,
    docker_command,
    compose_command,
    user_docker_command,
    user_compose_command,
)

class SharePolicyContract(unittest.TestCase):
    def test_explicit_and_legacy_configuration(self):
        from recovery_config import validate_share_policy
        self.assertEqual(validate_share_policy({}), {'SHARE_MIME_POLICY': 'all'})
        self.assertEqual(validate_share_policy({
            'ALLOWED_SHARE_MIME_TYPES': ' Text/Plain,application/octet-stream,TEXT/PLAIN ',
            'MAX_SHARE_SIZE': '001048576',
            'MAX_PUBLIC_ARCHIVE_BYTES': '53687091200',
        }), {
            'SHARE_MIME_POLICY': 'allowlist',
            'ALLOWED_SHARE_MIME_TYPES': 'application/octet-stream,text/plain',
            'MAX_SHARE_SIZE': '1048576',
            'MAX_PUBLIC_ARCHIVE_BYTES': '53687091200',
        })

    def test_legacy_share_policy_migration(self):
        from recovery_config import plan_legacy_share_policy

        original = {}
        self.assertEqual(
            plan_legacy_share_policy(original, 'preserve'),
            {
                'SHARE_MIME_POLICY': 'allowlist',
                'ALLOWED_SHARE_MIME_TYPES':
                    'application/json,application/pdf,application/zip,'
                    'image/gif,image/jpeg,image/png,image/webp,text/plain',
            },
        )
        self.assertEqual(original, {})

        self.assertEqual(
            plan_legacy_share_policy({}, 'all'),
            {'SHARE_MIME_POLICY': 'all'},
        )
        self.assertEqual(
            plan_legacy_share_policy({'MAX_SHARE_SIZE': '104857600'}, 'all'),
            {
                'SHARE_MIME_POLICY': 'all',
                'MAX_SHARE_SIZE': '104857600',
            },
        )
        self.assertEqual(
            plan_legacy_share_policy({
                'ALLOWED_SHARE_MIME_TYPES': 'image/png,text/plain',
                'MAX_SHARE_SIZE': '42',
            }, 'preserve'),
            {
                'SHARE_MIME_POLICY': 'allowlist',
                'ALLOWED_SHARE_MIME_TYPES': 'image/png,text/plain',
                'MAX_SHARE_SIZE': '42',
            },
        )

    def test_legacy_share_policy_migration_refuses_ambiguity(self):
        from recovery_config import plan_legacy_share_policy, ConfigError

        for values, choice in (
            ({}, None),
            ({}, ''),
            ({}, 'unknown'),
            ({'ALLOWED_SHARE_MIME_TYPES': ''}, 'preserve'),
            ({'ALLOWED_SHARE_MIME_TYPES': 'TEXT/PLAIN'}, 'preserve'),
            ({'ALLOWED_SHARE_MIME_TYPES': 'text/plain'}, 'all'),
            ({'MAX_SHARE_SIZE': ''}, 'all'),
            ({'MAX_SHARE_SIZE': '0'}, 'preserve'),
            ({'SHARE_MIME_POLICY': 'all'}, 'preserve'),
            ({'MAX_PUBLIC_ARCHIVE_BYTES': '42'}, 'all'),
        ):
            with self.subTest(values=values, choice=choice):
                with self.assertRaises(ConfigError):
                    plan_legacy_share_policy(values, choice)

    def test_rejects_ambiguous_values(self):
        from recovery_config import validate_share_policy
        for values in (
            {'SHARE_MIME_POLICY': ''}, {'SHARE_MIME_POLICY': 'allowlist'},
            {'SHARE_MIME_POLICY': 'all', 'ALLOWED_SHARE_MIME_TYPES': 'text/plain'},
            {'ALLOWED_SHARE_MIME_TYPES': ''}, {'ALLOWED_SHARE_MIME_TYPES': 'text/plain,'},
            {'ALLOWED_SHARE_MIME_TYPES': 'text/*'}, {'ALLOWED_SHARE_MIME_TYPES': 'text/plain;x=y'},
            {'ALLOWED_SHARE_MIME_TYPES': 'text/plain\t'}, {'MAX_SHARE_SIZE': ''},
            {'MAX_SHARE_SIZE': '-1'}, {'MAX_SHARE_SIZE': '9007199254740992'},
            {'MAX_PUBLIC_ARCHIVE_BYTES': '0'}, {'MAX_PUBLIC_ARCHIVE_BYTES': '1e9'},
            {'MAX_PUBLIC_ARCHIVE_BYTES': '٠١'},
        ):
            with self.subTest(values=values), self.assertRaises(ConfigError):
                validate_share_policy(values)

    def test_restore_checks_capability_and_policy_without_overwriting_target(self):
        from recovery_config import check_share_policy_restore
        restrictive = {'version': 1, 'configuration': {
            'SHARE_MIME_POLICY': 'allowlist', 'ALLOWED_SHARE_MIME_TYPES': 'text/plain',
            'MAX_SHARE_SIZE': '104857600', 'MAX_PUBLIC_ARCHIVE_BYTES': '200000000',
        }}
        backup = {'format_version': '2', 'share_policy': restrictive}
        check_share_policy_restore(backup, restrictive)
        with self.assertRaises(ConfigError):
            check_share_policy_restore(backup, {'version': 1, 'configuration': {}})
        with self.assertRaises(ConfigError):
            check_share_policy_restore(backup, {'version': 0, 'configuration': {}})
        with self.assertRaises(ConfigError):
            check_share_policy_restore({'format_version': '2'}, restrictive)
        with self.assertRaises(ConfigError):
            check_share_policy_restore({'format_version': '1'}, restrictive)
        check_share_policy_restore({'format_version': '1'}, {'version': 0, 'configuration': {}})


class Contract(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir='/private/tmp')
        self.root = Path(self.tmp.name)
        self.compose = self.root/'compose.yml'; self.compose.write_text('services: {}\n')
        self.file = self.root/'recovery.env'
        self.secret = 'private-marker-$(touch /private/tmp/hc-config-injection)'
        self.values = dict(DB_NAME='custom_db', DB_USER='custom_user', DB_PASSWORD=self.secret,
                           COMPOSE_FILE=str(self.compose), COMPOSE_PROJECT_NAME='hc-contract')
        self.write()
        self.env = dict(PATH=os.environ['PATH'], HOMECLOUD_ENV_FILE=str(self.file))
    def tearDown(self): self.tmp.cleanup()
    def write(self):
        self.file.write_text(''.join(k+'='+v+'\n' for k,v in self.values.items())); self.file.chmod(0o600)
    def load(self, **updates):
        with patch.dict(os.environ, dict(self.env, **updates), clear=True): return load_config()
    def rejected(self, **updates):
        with self.assertRaises(ConfigError) as caught: self.load(**updates)
        self.assertNotIn(self.secret, str(caught.exception))
    def test_no_implicit_checkout_env(self):
        checkout=self.root/'checkout'; checkout.mkdir()
        (checkout/'.env').write_text('DB_PASSWORD=decoy-checkout-secret\n')
        import recovery_config
        with patch.object(recovery_config, 'REPO', checkout):
            self.assertEqual(self.load()['DB_PASSWORD'], self.secret)
            self.rejected(HOMECLOUD_ENV_FILE='')

    def test_external_literal_config(self):
        self.assertEqual(self.load()['DB_PASSWORD'], self.secret)
        self.assertFalse(Path('/private/tmp/hc-config-injection').exists())
    def test_precedence_and_empty_override(self):
        self.assertEqual(self.load(DB_USER='override')['DB_USER'], 'override')
        self.rejected(DB_PASSWORD='')
    def test_missing_relative_unreadable_and_world_readable(self):
        self.rejected(HOMECLOUD_ENV_FILE=str(self.root/'missing'))
        self.rejected(HOMECLOUD_ENV_FILE='relative.env')
        for mode in (0,0o644,0o666):
            self.file.chmod(mode); self.rejected()
        self.file.chmod(0o640); self.assertEqual(self.load()['DB_USER'],'custom_user')
    def test_symlink_and_checkout_rejected(self):
        link=self.root/'link'; link.symlink_to(self.file)
        self.rejected(HOMECLOUD_ENV_FILE=str(link))
        self.rejected(HOMECLOUD_ENV_FILE=str(SOURCE.parent/'.env'))
    def test_explicit_environment_mode_and_conflict(self):
        with patch.dict(os.environ, dict(self.values,HOMECLOUD_CONFIG_MODE='environment'),clear=True):
            self.assertEqual(load_config()['DB_USER'],'custom_user')
        self.rejected(HOMECLOUD_CONFIG_MODE='environment')
    def test_format_errors_redacted(self):
        for text in ('DB_PASSWORD='+self.secret+'\nDB_PASSWORD='+self.secret, 'BAD='+self.secret, 'DB_PASSWORD="'+self.secret):
            self.file.write_text(text); self.rejected()
    def test_canonical_compose_keys_in_external_file(self):
        # One external runtime file must resolve the same compose knobs after D1
        # disables dotenv discovery; path/port values remain literal, not sourced.
        self.values.update(HTTP_PORT='8181', MAX_UPLOAD_CHUNKS='4000',
                           JWT_EXPIRES_IN='20m', JWT_REFRESH_EXPIRES_IN='8d',
                           UPLOAD_SESSION_TTL_HOURS='48', HDD_STORAGE_DIR='/srv/hdd/storage',
                           SSD_DB_DIR='/srv/ssd/postgres', PUBLIC_BIND_IP='127.0.0.1',
                           PUBLIC_HTTP_PORT='18080', PUBLIC_HTTPS_PORT='18443',
                           PUBLIC_ORIGIN='https://cloud.example.invalid:18443',
                           BACKEND_PROXY_SUBNET='172.31.0.0/24', FRONTEND_PROXY_IP='172.31.0.10',
                           INGRESS_SUBNET='172.28.0.0/24', INGRESS_PROXY_IP='172.28.0.10')
        self.write()
        config = self.load()
        for key, value in self.values.items(): self.assertEqual(config[key], value)
        self.values['UPLOAD_SSD_ENABLED'] = 'true'
        self.write(); self.rejected()

    def test_share_policy_source_preserves_absence_and_refuses_overrides(self):
        for key in ('SHARE_MIME_POLICY', 'MAX_SHARE_SIZE', 'MAX_PUBLIC_ARCHIVE_BYTES'):
            self.assertNotIn(key, self.load())
        self.rejected(SHARE_MIME_POLICY='all')
        self.values.update(SHARE_MIME_POLICY='allowlist',
                           ALLOWED_SHARE_MIME_TYPES="'application/x-fixture$+json, text/plain '",
                           MAX_PUBLIC_ARCHIVE_BYTES='0053687091200')
        self.write()
        config = self.load()
        self.assertEqual(config['ALLOWED_SHARE_MIME_TYPES'], 'application/x-fixture$+json, text/plain ')
        self.assertEqual(config['MAX_PUBLIC_ARCHIVE_BYTES'], '0053687091200')
        self.rejected(ALLOWED_SHARE_MIME_TYPES='text/plain')
        for field in ('MAX_SHARE_SIZE', 'MAX_PUBLIC_ARCHIVE_BYTES'):
            previous = self.values.get(field)
            self.values[field] = ''
            self.write()
            self.rejected()
            if previous is None:
                del self.values[field]
            else:
                self.values[field] = previous

    def test_identifier_and_absolute_compose_validation(self):
        self.rejected(DB_NAME="db';SELECT")
        self.rejected(COMPOSE_FILE='compose.yml')
        self.rejected(COMPOSE_PROJECT_NAME='Invalid project')
    def test_entrypoints_fail_closed_without_file(self):
        env=dict(PATH=os.environ['PATH'])
        entries=[['bash',str(SOURCE/'backup.sh'),'--yes'],['bash',str(SOURCE/'restore.sh'),'--validate-only'],['bash',str(SOURCE/'backup-production.sh')],['bash',str(SOURCE/'restore-offsite.sh'),'invalid'],[sys.executable,str(SOURCE/'reconcile.py'),'--db-user','custom_user','--db-name','custom_db','--storage-volume','unused','--backend-image','unused']]
        for args in entries:
            p=subprocess.run(args,cwd=self.root,env=env,capture_output=True,text=True)
            self.assertEqual(p.returncode,2, p.stdout+p.stderr)
            self.assertNotIn(self.secret,p.stdout+p.stderr)
    def test_shell_loader_and_compose_from_wrong_cwd(self):
        fake=self.root/'bin'; fake.mkdir()
        docker=fake/'docker'; docker.write_text('#!/bin/sh\nprintf "%s\\n" "$DB_USER" "$COMPOSE_FILE" "$@"\n'); docker.chmod(0o700)
        command='SCRIPT_DIR="$1"; source "$SCRIPT_DIR/recovery-config.sh"; docker compose ps'
        p=subprocess.run(['bash','-c',command,'test',str(SOURCE)],cwd=self.root,env=dict(self.env,PATH=str(fake)+':'+os.environ['PATH']),capture_output=True,text=True)
        self.assertEqual(p.returncode,0,p.stderr)
        self.assertEqual(p.stdout.splitlines(),['custom_user',str(self.compose),'compose','--env-file','/dev/null','ps'])
        self.assertNotIn(self.secret,p.stdout+p.stderr)
    def test_reconcile_same_config_and_cli_mismatch(self):
        p=subprocess.run([sys.executable,str(SOURCE/'reconcile.py'),'--db-user','wrong','--db-name','custom_db','--storage-volume','unused','--backend-image','unused'],env=self.env,cwd=self.root,capture_output=True,text=True)
        self.assertEqual(p.returncode,2); self.assertNotIn(self.secret,p.stderr)


class DockerAuthorityContract(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)

        self.root = Path(scratch.name).resolve()

        self.names = (
            'docker-compose.yml',
            'docker-compose.production.yml',
            'docker-compose.production-updates.yml',
        )

        for name in self.names:
            (self.root / name).write_text('services: {}')

    def test_legacy_commands_unchanged(self):
        self.assertEqual(
            docker_command('inspect', 'container'),
            ['docker', 'inspect', 'container'],
        )

        self.assertEqual(
            compose_command(),
            ['docker', 'compose', '--env-file', '/dev/null'],
        )

    def test_fixed_user_docker_authority(self):
        expected = [
            '/usr/bin/env', '-i',
            'HOME=/root',
            'PATH=/usr/sbin:/usr/bin:/sbin:/bin',
            'docker',
            '--config', '/etc/homecloud/docker',
            '--host', 'unix:///var/run/docker.sock',
            'inspect', 'container',
        ]

        with patch.dict(os.environ, {
            'DOCKER_HOST': 'ssh://foreign',
            'DOCKER_CONTEXT': 'foreign',
            'DOCKER_CONFIG': '/foreign',
            'DOCKER_TLS_VERIFY': '1',
            'HOME': '/foreign',
            'PATH': '/foreign',
        }):
            self.assertEqual(
                user_docker_command('inspect', 'container'),
                expected,
            )

    def test_fixed_user_compose_authority(self):
        expected = user_docker_command(
            'compose',
            '--project-directory', str(self.root),
            '--env-file', '/etc/homecloud/runtime.env',
        )

        for name in self.names:
            expected.extend(('-f', str(self.root / name)))

        with patch.dict(os.environ, {
            'COMPOSE_FILE': '/foreign.yml',
            'COMPOSE_PROJECT_NAME': 'foreign',
            'COMPOSE_ENV_FILES': '/foreign.env',
            'COMPOSE_PROFILES': 'foreign',
            'COMPOSE_PATH_SEPARATOR': ';',
            'DB_PASSWORD': 'foreign-secret',
        }):
            command = user_compose_command(self.root)

        self.assertEqual(command, expected)
        self.assertNotIn('foreign-secret', command)
        self.assertNotIn('/foreign.yml', command)

    def test_missing_manifest_refused(self):
        (self.root / self.names[2]).unlink()

        with self.assertRaisesRegex(
            ConfigError, 'invalid user recovery Compose manifest'
        ):
            user_compose_command(self.root)

    def test_symlink_manifest_refused(self):
        path = self.root / self.names[2]
        path.unlink()
        path.symlink_to(self.root / self.names[0])

        with self.assertRaises(ConfigError):
            user_compose_command(self.root)

    def test_noncanonical_root_refused(self):
        with self.assertRaises(ConfigError):
            user_compose_command('relative/path')

        with self.assertRaises(ConfigError):
            user_compose_command('/')

        target = self.root / 'actual'
        target.mkdir()

        alias = self.root / 'alias'
        alias.symlink_to(target, target_is_directory=True)

        with self.assertRaisesRegex(
            ConfigError, 'noncanonical'
        ):
            user_compose_command(alias)



    def run_shell_docker(self, args, exit_code=0):
        fake = self.root / 'bin'
        fake.mkdir(exist_ok=True)

        executable = fake / 'docker'

        executable.write_text(
            '#!/bin/sh\n'
            'printf "%s\\000" "$@"\n'
            'exit ' + str(exit_code) + '\n'
        )

        executable.chmod(0o700)

        environment = {
            'PATH': str(fake) + ':' + os.environ['PATH'],
            'HOMECLOUD_CONFIG_MODE': 'environment',
            'DB_NAME': 'homecloud',
            'DB_USER': 'homecloud',
            'DB_PASSWORD': 'synthetic-test-secret',
            'COMPOSE_PROJECT_NAME': 'recovery-test',
            'COMPOSE_FILE': str(self.root / self.names[0]),
        }

        result = subprocess.run(
            [
                'bash', '-c',
                'SCRIPT_DIR="$1"; shift; '
                'source "$SCRIPT_DIR/recovery-config.sh"; '
                'docker "$@"',
                'test', str(SOURCE), *args,
            ],
            cwd=self.root,
            env=environment,
            capture_output=True,
            timeout=10,
        )

        self.assertNotIn(
            b'synthetic-test-secret',
            result.stdout + result.stderr,
        )

        return result

    def test_shell_direct_docker_preserves_arguments(self):
        arguments = [
            'inspect',
            'name with spaces',
            '$(not-a-command)',
            'quoted"value',
            '',
        ]

        result = self.run_shell_docker(arguments)

        self.assertEqual(result.returncode, 0)

        self.assertEqual(
            result.stdout,
            b''.join(
                item.encode() + bytes((0,))
                for item in arguments
            ),
        )

    def test_shell_compose_uses_shared_constructor(self):
        arguments = [
            'compose', 'exec', '-T', 'db',
            'psql', '-c', 'SELECT 1;',
        ]

        result = self.run_shell_docker(arguments)

        self.assertEqual(result.returncode, 0)

        expected = [
            'compose', '--env-file', '/dev/null',
            *arguments[1:],
        ]

        self.assertEqual(
            result.stdout,
            b''.join(
                item.encode() + bytes((0,))
                for item in expected
            ),
        )

    def test_shell_docker_preserves_failure_status(self):
        result = self.run_shell_docker(
            ['inspect', 'container'],
            exit_code=37,
        )

        self.assertEqual(result.returncode, 37)


if __name__=='__main__': unittest.main()
