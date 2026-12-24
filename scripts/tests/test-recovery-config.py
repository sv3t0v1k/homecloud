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
from unittest.mock import Mock, patch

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
        self.tmp = tempfile.TemporaryDirectory(dir=Path(tempfile.gettempdir()).resolve(strict=True))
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


class UploadRecoveryPlanningTests(unittest.TestCase):
    def setUp(self):
        import hashlib
        import json
        import types
        import recovery_config as config
        import recovery_storage as storage
        from unittest.mock import Mock

        self.config = config
        self.storage = storage
        self.digest = lambda raw: hashlib.sha256(raw).hexdigest()
        self.root = Path('/opt/homecloud/repo')
        self.directory = Path('/etc/homecloud')
        self.runtime = {'SSD_DB_DIR': '/srv/db/postgres',
                        'HDD_STORAGE_DIR': '/srv/hdd/storage',
                        'DB_PASSWORD': 'private-fixture'}
        self.inventory = {'ssd': {'data': self.runtime['SSD_DB_DIR']},
                          'hdd': {'data': self.runtime['HDD_STORAGE_DIR']}}
        self.env = {'HOMECLOUD_RECOVERY_RUNTIME_SHA256': 'c' * 64}
        self.manifest = {'manifest_sha256': 'a' * 64, 'source_files': {}}
        self.files = {name: b'services: {}\n' for name in config.USER_COMPOSE_FILES}
        self.relative = 'deploy/user/update-worker.py'
        self.files[self.relative] = b'from _upload_recovery_fixture import worker\nglobals().update(worker)\n'
        self.manifest['source_files'] = {name: self.digest(raw) for name, raw in self.files.items()}
        self.identity = Mock(return_value=(self.runtime, self.manifest))
        self.locks = Mock()
        self.command = config.user_docker_command('compose', '--project-directory',
                                                  str(self.root), '--env-file', config.USER_RUNTIME_ENV)
        for name in config.USER_COMPOSE_FILES:
            self.command.extend(('-f', str(self.root / name)))
        self.receipt = Mock()
        self.read_inventory = Mock()
        self.worker = {'CONFIG_PATH': self.directory / 'update-worker.json',
                       'Refusal': type('WorkerRefusal', (Exception,), {}),
                       'read_upload_lifecycle_contract': self.receipt,
                       'read_upload_lifecycle_inventory': self.read_inventory}
        self.set_mode(False)
        def read_file(path, mode, gid, limit):
            self.assertEqual(mode, 0o644)
            self.assertEqual(gid, storage.BACKUP_STATE_GID)
            return self.files[str(path.relative_to(self.root))]
        fixture = types.ModuleType('_upload_recovery_fixture')
        fixture.worker = self.worker
        for guard in (
            patch.dict(sys.modules, {'_upload_recovery_fixture': fixture}),
            patch.object(storage, 'verify_user_recovery_identity', self.identity),
            patch.object(storage, 'verify_user_recovery_locks', self.locks),
            patch.object(storage, 'user_recovery_runtime_root', return_value=self.root),
            patch.object(storage, 'read_user_recovery_file', side_effect=read_file),
            patch.object(config, 'user_compose_command', side_effect=lambda root: list(self.command)),
        ):
            guard.start()
            self.addCleanup(guard.stop)

    def set_mode(self, enabled):
        import json
        if enabled:
            self.inventory['upload'] = {'mount': '/srv/upload'}
        else:
            self.inventory.pop('upload', None)
        raw = json.dumps(self.inventory).encode()
        self.read_inventory.return_value = (self.directory, self.inventory, raw)
        self.receipt.return_value = {
            'mode': 'on' if enabled else 'off',
            'inventory_sha256': self.digest(raw),
            'override': str(self.directory / 'upload-ssd.compose.json') if enabled else None,
            'override_sha256': 'd' * 64 if enabled else None,
            'gate_sha256': 'e' * 64 if enabled else None,
        }

    def plan(self):
        return self.config.qualify_user_upload_recovery_config(self.env)

    def test_off_preserves_compose_and_omits_secrets(self):
        plan = self.plan()
        self.assertEqual(plan['compose_argv'], self.command)
        self.assertIsNone(plan['upload_mount'])
        self.assertNotIn('private-fixture', repr(plan))
        self.assertEqual(self.identity.call_count, 2)
        self.identity.assert_called_with(self.env, include_manifest=True)
        self.locks.assert_called_once_with(self.env)

    def test_on_appends_exact_local_override(self):
        self.set_mode(True)
        plan = self.plan()
        self.assertEqual(plan['compose_argv'], self.command + ['-f', '/etc/homecloud/upload-ssd.compose.json'])
        self.assertEqual(plan['upload_mount'], '/srv/upload')
        self.assertEqual(plan['upload_contract'], self.receipt.return_value)
        self.assertEqual(plan['manifest_sha256'], 'a' * 64)
        self.assertEqual(plan['runtime_sha256'], 'c' * 64)
        self.receipt.assert_called_with({'compose_project_dir': str(self.root), 'runtime_env': self.config.USER_RUNTIME_ENV}, self.manifest)

    def test_external_checkpoint_appends_only_current_qualified_override(self):
        self.set_mode(True)
        self.runtime['UPDATE_CHANNEL'] = 'test'
        key = 'HOMECLOUD_RECOVERY_EXTERNAL_COMPOSE_SHA256'
        fixed = str(self.directory / 'external-libraries.compose.json')
        self.env[key] = 'f' * 64
        binding = {
            'path': fixed, 'ssd': self.receipt.return_value, 'sha256': self.env[key],
        }
        qualify = Mock(return_value=binding)
        self.worker['qualified_external_compose'] = qualify
        plan = self.plan()
        self.assertEqual(plan['external_override'], fixed)
        self.assertEqual(plan['compose_argv'][-4:],
                         ['-f', self.receipt.return_value['override'], '-f', fixed])
        self.assertEqual(qualify.call_args.args[0]['channel'], 'test')
        self.assertEqual(qualify.call_count, 2)
        self.env[key] = '1' * 64
        with self.assertRaisesRegex(ConfigError, 'external library checkpoint handoff'):
            self.plan()

    def test_profile_authority_is_bound_beyond_the_overlay_bytes(self):
        self.set_mode(True)
        overlay_key = 'HOMECLOUD_RECOVERY_EXTERNAL_COMPOSE_SHA256'
        authority_key = 'HOMECLOUD_RECOVERY_EXTERNAL_AUTHORITY_SHA256'
        self.env[overlay_key], self.env[authority_key] = 'f' * 64, 'e' * 64
        binding = {
            'path': str(self.directory / 'external-libraries.compose.json'),
            'ssd': self.receipt.return_value, 'sha256': self.env[overlay_key],
            'authority_sha256': self.env[authority_key],
        }
        self.worker['qualified_external_compose'] = Mock(return_value=binding)
        self.assertEqual(self.plan()['external_authority_sha256'], self.env[authority_key])
        binding['authority_sha256'] = '1' * 64
        with self.assertRaisesRegex(ConfigError, 'external library checkpoint handoff'):
            self.plan()

    def test_unsigned_or_changed_source_refused(self):
        for name in (self.relative, self.config.USER_COMPOSE_FILES[1]):
            with self.subTest(name=name):
                original = self.files[name]
                self.files[name] = b'tampered'
                with self.assertRaisesRegex(ConfigError, 'signed recovery source changed'):
                    self.plan()
                self.files[name] = original
        self.manifest['source_files'].pop(self.relative)
        with self.assertRaisesRegex(ConfigError, 'missing signed recovery source'):
            self.plan()

    def test_legacy_worker_without_capability_refused_only_by_new_api(self):
        self.worker.pop('read_upload_lifecycle_contract')
        with self.assertRaisesRegex(ConfigError, 'lacks SSD recovery capability'):
            self.plan()
        self.assertEqual(self.config.user_compose_command(self.root), self.command)

    def test_refused_or_changed_contract(self):
        self.receipt.side_effect = self.worker['Refusal']('fixture secret')
        with self.assertRaisesRegex(ConfigError, '^SSD recovery contract refused$'):
            self.plan()
        self.receipt.side_effect = [self.receipt.return_value,
                                    {**self.receipt.return_value, 'inventory_sha256': 'b' * 64}]
        with self.assertRaisesRegex(ConfigError, 'contract changed'):
            self.plan()

    def test_inventory_must_match_runtime_and_contract(self):
        self.runtime['SSD_DB_DIR'] = '/srv/foreign'
        with self.assertRaisesRegex(ConfigError, 'inventory/runtime mismatch'):
            self.plan()
        self.runtime['SSD_DB_DIR'] = self.inventory['ssd']['data']
        self.receipt.return_value['inventory_sha256'] = 'b' * 64
        with self.assertRaisesRegex(ConfigError, 'inventory/runtime mismatch'):
            self.plan()

    def test_foreign_override_refused(self):
        self.set_mode(True)
        self.receipt.return_value['override'] = '/foreign.yml'
        with self.assertRaisesRegex(ConfigError, 'unexpected SSD recovery override'):
            self.plan()

    def test_changed_handoff_refused(self):
        self.identity.side_effect = [(self.runtime, self.manifest),
                                     ({**self.runtime, 'DB_PASSWORD': 'changed'}, self.manifest)]
        with self.assertRaisesRegex(ConfigError, 'handoff changed'):
            self.plan()


    def physical_plan(self):
        return self.config.qualify_user_upload_recovery_config(self.env, verify_physical=True)

    def install_preflight_fixture(self):
        relative = 'deploy/linux/preflight.py'
        self.files[relative] = (b'class Refusal(Exception): pass\n'
                                b'def check_prepared_upload(inventory): pass\n')
        self.manifest['source_files'][relative] = self.digest(self.files[relative])
        return relative

    def test_physical_off_does_not_probe(self):
        with patch.object(self.storage, 'qualify_upload_physical') as probe:
            self.assertIsNone(self.physical_plan()['upload_physical'])
            probe.assert_not_called()

    def test_physical_on_uses_signed_preflight_and_keeps_plan_readonly(self):
        self.set_mode(True)
        self.install_preflight_fixture()
        with patch.object(self.storage, 'qualify_upload_physical', return_value={'fixture': True}) as probe:
            self.assertEqual(self.physical_plan()['upload_physical'], {'fixture': True})
            inventory, preflight = probe.call_args.args
            self.assertEqual(inventory, self.inventory)
            self.assertIs(preflight['command'], self.storage.upload_host_probe)
            self.assertEqual(self.identity.call_count, 2)
            self.locks.assert_called_once_with(self.env)

    def test_physical_refuses_unsigned_preflight_or_failed_probe(self):
        self.set_mode(True)
        with patch.object(self.storage, 'qualify_upload_physical') as probe:
            with self.assertRaisesRegex(ConfigError, 'missing signed recovery source'):
                self.physical_plan()
            probe.assert_not_called()
            self.install_preflight_fixture()
            probe.side_effect = self.storage.StorageError('secret fixture')
            with self.assertRaisesRegex(ConfigError, '^SSD physical qualification refused$'):
                self.physical_plan()


    def _manual_handoff(self, channel='release', external=True):
        import json
        self.set_mode(True)
        self.runtime.update(UPDATE_CHANNEL=channel, COMPOSE_PROJECT_NAME='hc-recovery')
        self.env.update(HOMECLOUD_CONFIG_MODE='user-recovery-v1',
                        HOMECLOUD_RECOVERY_PROJECT='hc-recovery',
                        HOMECLOUD_RECOVERY_MANIFEST_SHA256=self.manifest['manifest_sha256'])
        binding = {
            'path': str(self.directory/'external-libraries.compose.json'),
            'ssd': self.receipt.return_value, 'sha256': '1' * 64, 'authority_sha256': '2' * 64,
        } if external else None
        self.worker['qualified_external_compose'] = Mock(return_value=binding)
        manual = {
            'format': 'homecloud-manual-ssd-recovery-v1', 'action': 'admission',
            'channel': channel, 'generation': None, 'project': self.runtime['COMPOSE_PROJECT_NAME'],
            'runtime_sha256': self.env['HOMECLOUD_RECOVERY_RUNTIME_SHA256'],
            'manifest_sha256': self.manifest['manifest_sha256'],
            'upload_contract': self.receipt.return_value.copy(),
            'external': {'overlay_sha256':binding['sha256'], 'authority_sha256':binding['authority_sha256']}
                        if external else None,
        }
        def put(value):
            self.env['HOMECLOUD_RECOVERY_MANUAL_SSD_INTENT'] = json.dumps(value,sort_keys=True,separators=(',',':'))
        put(manual)
        return manual, binding, put

    def test_manual_plan_binds_real_signed_channel_ssd_and_external_authority_without_checkpoint(self):
        for channel in ('release','test'):
            with self.subTest(channel=channel):
                manual, binding, _ = self._manual_handoff(channel)
                plan = self.plan()
                self.assertEqual(plan['manual_ssd_intent'],manual)
                self.assertEqual(plan['external_authority_sha256'],binding['authority_sha256'])
                self.assertEqual(plan['compose_argv'][-4:],
                                 ['-f',self.receipt.return_value['override'],'-f',binding['path']])
                self.assertNotIn('HOMECLOUD_UPDATE_CHECKPOINT_DIR',self.env)
        self.install_preflight_fixture()
        with patch.object(self.storage,'qualify_upload_physical',return_value={'identity':'exact'}) as physical:
            self.assertEqual(self.physical_plan()['upload_physical'],{'identity':'exact'})
            physical.assert_called_once()

    def test_manual_plan_refuses_claimed_extra_stale_missing_or_changed_authority(self):
        manual, binding, put = self._manual_handoff()
        for changed in (
            dict(manual, channel='test'),
            dict(manual, upload_contract=dict(manual['upload_contract'],gate_sha256='a'*64)),
            dict(manual, external=dict(manual['external'],authority_sha256='a'*64)),
            dict(manual, external=dict(manual['external'],overlay_sha256='a'*64)),
        ):
            put(changed)
            with self.subTest(changed=changed), self.assertRaises(ConfigError):
                self.plan()
        put(manual)
        self.worker['qualified_external_compose'].return_value=None
        with self.assertRaises(ConfigError):
            self.plan()
        self.worker['qualified_external_compose'].side_effect=[binding,dict(binding,authority_sha256='f'*64)]
        with self.assertRaises(ConfigError):
            self.plan()
        manual, _, put=self._manual_handoff(external=False)
        self.worker['qualified_external_compose'].return_value=binding
        with patch.object(self.config.os.path,'lexists',return_value=True),self.assertRaises(ConfigError):
            self.plan()

    def test_manual_plan_without_external_still_requires_on_and_has_no_legacy_execution_fallback(self):
        manual, _, _=self._manual_handoff(external=False)
        plan=self.plan()
        self.assertEqual(plan['manual_ssd_intent'],manual)
        self.assertNotIn('external_override',plan)
        with patch.dict(os.environ,self.env,clear=True):
            with self.assertRaisesRegex(ConfigError,'manual SSD .* coordinator'):
                self.config.load_config()
            with self.assertRaisesRegex(ConfigError,'manual SSD .* coordinator'):
                self.config.compose_command()
        self.set_mode(False)
        with self.assertRaises(ConfigError):
            self.plan()

    def _checkpoint_handoff(self):
        import json
        self.set_mode(True)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        parent = root / 'checkpoints'
        parent.mkdir(mode=0o700)
        directory = parent / ('a' * 64)
        directory.mkdir(mode=0o700)

        for guard in (
            patch.object(self.storage, 'RELEASE_UPDATER_ROOT', root),
            patch.object(self.storage, 'qualified_state_path'),
        ):
            guard.start()
            self.addCleanup(guard.stop)

        self.runtime.update(
            COMPOSE_PROJECT_NAME='homecloud-user',
            RELEASE_BACKEND_IMAGE='fixture-backend',
            RELEASE_FRONTEND_IMAGE='fixture-frontend',
        )
        self.identity.side_effect = (
            lambda environment, include_manifest=False:
            (self.runtime, self.manifest) if include_manifest else self.runtime
        )
        self.env.update(
            HOMECLOUD_CONFIG_MODE='user-recovery-v1',
            HOMECLOUD_UPDATE_CHECKPOINT_DIR=str(directory),
            BACKUP_DIR=str(directory),
            HOMECLOUD_RECOVERY_UPLOAD_CONTRACT=json.dumps(
                self.receipt.return_value, sort_keys=True, separators=(',', ':')),
        )

    def test_operational_checkpoint_uses_signed_ssd_compose(self):
        self._checkpoint_handoff()
        override = '/etc/homecloud/upload-ssd.compose.json'

        values = self.config.load_user_update_checkpoint_config(self.env)
        self.assertEqual(values['COMPOSE_FILE'].split(':')[-1], override)

        with patch.dict(os.environ, self.env, clear=True):
            self.assertEqual(
                self.config.compose_command(),
                self.command + ['-f', override],
            )

    def test_operational_checkpoint_refuses_changed_handoff(self):
        self._checkpoint_handoff()
        self.env['HOMECLOUD_RECOVERY_UPLOAD_CONTRACT'] = '{}'

        with patch.dict(os.environ, self.env, clear=True):
            with self.assertRaisesRegex(
                ConfigError, 'SSD checkpoint handoff mismatch',
            ):
                self.config.compose_command()



class SsdEmptyWorkspaceInventoryTests(unittest.TestCase):
    def test_bounded_empty_multiuser_slot_directories_preserve_original_inventory(self):
        import recovery_storage as storage
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            marker = root / '.homecloud-storage-identity'
            marker.touch()
            physical = {'workspace_identity': [root.stat().st_dev, root.stat().st_ino],
                        'marker_identity': [marker.stat().st_dev, marker.stat().st_ino]}
            slots = [root / f'18dbe8ff-575a-8c11-b76e-{i:012x}' for i in range(1, 17)]
            for slot in slots: slot.mkdir(mode=0o700)
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            try:
                before = storage.upload_empty_inventory(fd, root, physical)
                self.assertEqual(before, storage.upload_empty_inventory(fd, root, physical))
                (slots[-1] / 'unexpected.data').touch()
                with self.assertRaisesRegex(storage.StorageError, 'nonempty SSD'):
                    storage.upload_empty_inventory(fd, root, physical)
            finally: os.close(fd)

    def test_reserved_multipart_directory_is_bound_and_only_allowed_when_empty(self):
        import json
        import hashlib
        import recovery_storage as storage
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            marker = root / '.homecloud-storage-identity'
            marker.touch()
            ingress = root / 'multipart-ingress'
            ingress.mkdir(mode=0o700)
            stat = root.stat()
            meta = marker.stat()
            physical = {'workspace_identity': [stat.st_dev, stat.st_ino],
                        'marker_identity': [meta.st_dev, meta.st_ino]}
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
            try:
                entry = ingress.stat()
                expected = hashlib.sha256(json.dumps(
                    [[ingress.name, entry.st_dev, entry.st_ino]], separators=(',', ':')).encode()).hexdigest()
                self.assertEqual(storage.upload_empty_inventory(fd, root, physical), expected)
                (ingress / 'incoming.part').touch()
                with self.assertRaisesRegex(storage.StorageError, 'nonempty SSD'):
                    storage.upload_empty_inventory(fd, root, physical)
                (ingress / 'incoming.part').unlink()
                ingress.rmdir()
                ingress.symlink_to(root, target_is_directory=True)
                with self.assertRaisesRegex(storage.StorageError, 'SSD payload'):
                    storage.upload_empty_inventory(fd, root, physical)
            finally:
                os.close(fd)


class UploadPhysicalIdentityTests(unittest.TestCase):
    def setUp(self):
        import stat
        from unittest.mock import Mock
        from types import SimpleNamespace
        import recovery_storage as storage
        self.storage = storage
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.data = self.root / 'homecloud-upload'
        self.data.mkdir(mode=0o700)
        self.marker = self.data / '.homecloud-storage-identity'
        self.payload = b'fixture marker\n'
        self.marker.write_bytes(self.payload)
        self.marker.chmod(0o600)
        self.inventory = {'upload': {'mount': str(self.root), 'data': str(self.data),
                                    'mount_source': '/dev/sdb1', 'uuid': 'abc-def',
                                    'filesystem_type': 'ext4'}}
        self.preflight = {'UPLOAD_MARKER': self.payload, 'check_prepared_upload': Mock()}
        # Preserve real inode/device/mode and descriptor operations, simulate only UID/GID.
        actual_fstat, actual_lstat = os.fstat, Path.lstat
        ids = {self.root.stat().st_ino, self.data.stat().st_ino, self.marker.stat().st_ino}
        root_id = self.root.stat().st_ino
        def owners(info):
            if info.st_ino not in ids:
                return info
            fields = ('st_dev', 'st_ino', 'st_mode', 'st_uid', 'st_gid', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
            result = SimpleNamespace(**{key: getattr(info, key) for key in fields})
            result.st_uid = 0 if info.st_ino == root_id else 1001
            result.st_gid = 0 if info.st_ino == root_id else 65533
            return result
        self.actual_device = storage.upload_mount_device
        self.device = Mock()
        for guard in (patch.object(storage.sys, 'platform', 'linux'),
                      patch.object(os, 'geteuid', return_value=0),
                      patch.object(os, 'fstat', side_effect=lambda fd: owners(actual_fstat(fd))),
                      patch.object(Path, 'lstat', lambda path: owners(actual_lstat(path))),
                      patch.object(storage, 'upload_host_path', side_effect=lambda path: path),
                      patch.object(storage, 'upload_mount_device', self.device)):
            guard.start()
            self.addCleanup(guard.stop)

    def qualify(self):
        return self.storage.qualify_upload_physical(self.inventory, self.preflight)

    def test_exact_identity_and_repeated_device_check(self):
        import hashlib
        evidence = self.qualify()
        self.assertEqual(evidence['workspace_identity'], [self.data.stat().st_dev, self.data.stat().st_ino])
        self.assertEqual(evidence['marker_sha256'], hashlib.sha256(self.payload).hexdigest())
        self.assertEqual(self.device.call_count, 2)
        self.preflight['check_prepared_upload'].assert_called_once_with(self.inventory)

    def test_bad_marker_bytes_and_links_refused(self):
        self.marker.write_bytes(b'x' * len(self.payload))
        with self.assertRaises(self.storage.StorageError): self.qualify()
        self.marker.write_bytes(self.payload)
        alias = self.data / 'alias'
        os.link(self.marker, alias)
        with self.assertRaises(self.storage.StorageError): self.qualify()
        alias.unlink()
        self.marker.unlink()
        self.marker.symlink_to(self.root / 'missing')
        with self.assertRaises(self.storage.StorageError): self.qualify()
        self.preflight['check_prepared_upload'].assert_not_called()

    def test_changed_marker_during_preflight_refused(self):
        def replace(inventory):
            self.marker.rename(self.data / 'old')
            self.marker.write_bytes(self.payload)
        self.preflight['check_prepared_upload'].side_effect = replace
        with self.assertRaisesRegex(self.storage.StorageError, 'changed'):
            self.qualify()

    def test_host_namespace_mismatch_refused(self):
        with patch.object(self.storage, 'upload_host_path', side_effect=lambda path: self.root if path == self.data else path):
            with self.assertRaisesRegex(self.storage.StorageError, 'host namespace'):
                self.qualify()
        self.preflight['check_prepared_upload'].assert_not_called()

    def test_device_disappears_or_signed_probe_refuses(self):
        self.device.side_effect = [None, self.storage.StorageError('device changed')]
        with self.assertRaisesRegex(self.storage.StorageError, 'device changed'):
            self.qualify()
        self.device.side_effect = None
        self.preflight['check_prepared_upload'].side_effect = self.storage.StorageError('mount refused')
        with self.assertRaisesRegex(self.storage.StorageError, 'mount refused'):
            self.qualify()

    def test_wrong_workspace_and_nonlinux_refused(self):
        self.inventory['upload']['data'] = str(self.root / 'wrong')
        with self.assertRaisesRegex(self.storage.StorageError, 'workspace path'):
            self.qualify()
        with patch.object(self.storage.sys, 'platform', 'darwin'):
            with self.assertRaisesRegex(self.storage.StorageError, 'root Linux'):
                self.qualify()
        self.device.assert_not_called()

    def test_block_device_and_uuid_must_identify_same_filesystem(self):
        import stat
        from types import SimpleNamespace
        node = SimpleNamespace(st_mode=stat.S_IFBLK | 0o600, st_rdev=123)
        different = SimpleNamespace(st_mode=stat.S_IFBLK | 0o600, st_rdev=124)
        regular = SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_rdev=123)
        with patch.object(Path, 'lstat', return_value=node) as ls,                 patch.object(Path, 'stat', return_value=node) as st,                 patch.object(Path, 'is_symlink', return_value=True) as link:
            self.actual_device(self.inventory['upload'], 123)
            self.assertEqual(ls.call_count, 2)
            self.assertEqual(st.call_count, 2)
            st.return_value = different
            with self.assertRaisesRegex(self.storage.StorageError, 'UUID device'):
                self.actual_device(self.inventory['upload'], 123)
            st.return_value = node
            link.return_value = False
            with self.assertRaisesRegex(self.storage.StorageError, 'UUID device'):
                self.actual_device(self.inventory['upload'], 123)
            ls.return_value = regular
            with self.assertRaisesRegex(self.storage.StorageError, 'block device'):
                self.actual_device(self.inventory['upload'], 123)

    def test_fixed_probe_authority(self):
        from unittest.mock import Mock
        result = Mock(returncode=0, stdout='fixture\n')
        with patch.object(self.storage.subprocess, 'run', return_value=result) as run:
            self.assertEqual(self.storage.upload_host_probe('findmnt', '--task', '1'), 'fixture')
            self.assertEqual(run.call_args.args[0], ['/usr/bin/findmnt', '--task', '1'])
            with self.assertRaises(self.storage.StorageError):
                self.storage.upload_host_probe('docker', 'run')
            run.assert_called_once()


class ManualSSDIntentTests(unittest.TestCase):
    def setUp(self):
        import json
        import recovery_config as config
        import recovery_storage as storage
        self.dumps = lambda doc: json.dumps(doc, sort_keys=True, separators=(',', ':'))
        self.config = config
        self.key = 'HOMECLOUD_RECOVERY_MANUAL_SSD_INTENT'
        self.env = {
            'HOMECLOUD_CONFIG_MODE': 'user-recovery-v1',
            'HOMECLOUD_RECOVERY_PROJECT': 'hc-ssd-recovery',
            'HOMECLOUD_RECOVERY_RUNTIME_SHA256': 'a' * 64,
            'HOMECLOUD_RECOVERY_MANIFEST_SHA256': 'b' * 64,
        }
        self.intent = {
            'format': 'homecloud-manual-ssd-recovery-v1',
            'action': 'restore',
            'generation': 'hc_20261222T123456Z_' + 'e' * 16,
            'channel': 'release',
            'project': self.env['HOMECLOUD_RECOVERY_PROJECT'],
            'runtime_sha256': self.env['HOMECLOUD_RECOVERY_RUNTIME_SHA256'],
            'manifest_sha256': self.env['HOMECLOUD_RECOVERY_MANIFEST_SHA256'],
            'upload_contract': {
                'mode': 'on', 'inventory_sha256': 'c' * 64,
                'override': '/etc/homecloud/upload-ssd.compose.json',
                'override_sha256': 'd' * 64, 'gate_sha256': 'f' * 64,
            },
            'external': {'overlay_sha256': '1' * 64, 'authority_sha256': '2' * 64},
        }
        lock_patch = patch.object(storage, 'verify_user_recovery_locks', return_value=(11,12))
        self.locks = lock_patch.start()
        self.addCleanup(lock_patch.stop)

    def decode(self, doc=None, *, env=None, action=None, generation=None):
        data = self.env if env is None else env
        doc = self.intent if doc is None else doc
        return self.config.read_manual_ssd_recovery_intent(
            dict(data, **{self.key: self.dumps(doc)}),
            action=action, generation=generation,
        )

    def test_exact_intent_binds_lock_authority_operation_and_generation(self):
        result = self.decode(action='restore', generation=self.intent['generation'])
        self.assertEqual(result, self.intent)
        self.assertEqual(self.locks.call_args.args[0][self.key], self.dumps(self.intent))
        for action, generation in (
            ('validate', self.intent['generation']), ('restore', 'hc_20261222T123456Z_' + 'f' * 16),
            ('restore', None), (None, self.intent['generation']),
        ):
            with self.subTest(action=action, generation=generation), self.assertRaises(ConfigError):
                self.decode(action=action, generation=generation)

    def test_legacy_absence_does_not_create_authority_but_missing_intent_cannot_admit_operation(self):
        self.assertIsNone(self.config.read_manual_ssd_recovery_intent(self.env))
        with self.assertRaises(ConfigError):
            self.config.read_manual_ssd_recovery_intent(self.env, action='backup')
        self.locks.assert_not_called()

    def test_checkpoint_and_manual_do_not_share_any_authority(self):
        for key in ('HOMECLOUD_UPDATE_CHECKPOINT_DIR','HOMECLOUD_UPDATE_CHECKPOINT_HELPER_ROOT',
                    'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT','HOMECLOUD_RECOVERY_EXTERNAL_COMPOSE_SHA256',
                    'HOMECLOUD_RECOVERY_EXTERNAL_AUTHORITY_SHA256','HOMECLOUD_ENV_FILE'):
            with self.subTest(key=key),self.assertRaises(ConfigError):
                self.decode(env=dict(self.env, **{key: ''}))
        self.locks.assert_not_called()

    def test_different_environment_project_runtime_or_manifest_are_refused(self):
        for key in ('HOMECLOUD_RECOVERY_PROJECT','HOMECLOUD_RECOVERY_RUNTIME_SHA256',
                    'HOMECLOUD_RECOVERY_MANIFEST_SHA256','HOMECLOUD_CONFIG_MODE'):
            with self.subTest(key=key), self.assertRaises(ConfigError):
                self.decode(env=dict(self.env, **{key:'wrong'}))

    def test_each_record_shape_is_exact_and_ssd_must_be_on(self):
        bad = (
            dict(self.intent, channel='local'), dict(self.intent, portable=True),
            dict(self.intent, generation='../../foreign'), dict(self.intent, action='backup'),
            dict(self.intent, action='admission'), dict(self.intent, generation=None),
            dict(self.intent, project='Docker'),
            dict(self.intent, external={'authority_sha256':'2' * 64}),
            dict(self.intent, external=dict(self.intent['external'], path='/foreign')),
            *(dict(self.intent, upload_contract=dict(self.intent['upload_contract'], **{key:value}))
              for key,value in (('mode','off'), ('override','/foreign/upload-ssd.compose.json'),
                                ('override_sha256',False), ('gate_sha256','G' * 64), ('unexpected','other'))),
        )
        for doc in bad:
            with self.subTest(fields=tuple(doc)),self.assertRaises(ConfigError):
                self.decode(doc)
        for channel in ('release','test'):
            for action,generation in (('backup',None),('admission',None),
                                      ('validate',self.intent['generation']),('restore',self.intent['generation'])):
                doc=dict(self.intent, channel=channel, action=action, generation=generation, external=None)
                with self.subTest(channel=channel, action=action):
                    self.assertEqual(self.decode(doc,action=action,generation=generation),doc)

    def test_rejects_noncanonical_unicode_duplicate_and_oversized_input(self):
        valid=self.dumps(self.intent)
        for raw in (' '+valid, valid+' ', valid[:-1]+',"action":"restore"}',
                    valid.replace('"mode":"on"','"mode":"on","mode":"on"'),
                    valid[:-1]+',"note":"é"}', ' ' * 4097, True, None, '[{}]'):
            with self.subTest(raw_type=type(raw).__name__),self.assertRaises(ConfigError):
                self.config.read_manual_ssd_recovery_intent(dict(self.env,**{self.key:raw}))

    def test_json_is_never_permission_without_both_exact_inherited_locks(self):
        import recovery_storage as storage
        self.locks.side_effect=storage.StorageError('closed guard')
        with self.assertRaisesRegex(ConfigError,'lock authority'):
            self.decode()
        self.locks.assert_called_once()


class ManualSSDInstalledIdentityTests(unittest.TestCase):
    def contract(self, channel):
        import hashlib
        import json
        import recovery_storage as storage
        def encode(value):
            return json.dumps(value,sort_keys=True,separators=(',',':')).encode('ascii')
        root = Path(__file__).resolve().parents[2]
        runtime = {name:'fixture' for name in storage.USER_RECOVERY_RUNTIME_KEYS}
        runtime.update(COMPOSE_PROJECT_NAME='hc-recovery', UPDATE_CHANNEL=channel)
        lock = {'format':'homecloud-test-bundle-v1' if channel=='test' else 'homecloud-ci-candidate-v1',
                'platform':'linux/amd64','images':{}}
        if channel=='test':lock['channel']='test'
        for role in ('backend','frontend'):
            image={'repository':'ghcr.io/sv3t0v1k/homecloud/'+role, 'digest':'sha256:'+'5'*64,
                   'platform':'linux/amd64'}
            lock['images'][role]=image
            runtime['RELEASE_'+role.upper()+'_IMAGE']=image['repository']+'@'+image['digest']
        source=('\n'.join(f'{key}={value}' for key,value in sorted(runtime.items()))+'\n').encode()
        lock['manifest_sha256']=hashlib.sha256(encode(lock)).hexdigest()
        environment = {'HOMECLOUD_CONFIG_MODE':'user-recovery-v1',
                       'HOMECLOUD_RECOVERY_ROOT':str(root), 'HOMECLOUD_RECOVERY_RUNTIME_ENV':'/etc/homecloud/runtime.env',
                       'HOMECLOUD_RECOVERY_PROJECT':runtime['COMPOSE_PROJECT_NAME'],
                       'HOMECLOUD_RECOVERY_RUNTIME_SHA256':hashlib.sha256(source).hexdigest(),
                       'HOMECLOUD_RECOVERY_MANIFEST_SHA256':lock['manifest_sha256']}
        intent = {'format':'homecloud-manual-ssd-recovery-v1','generation':None,'action':'admission',
                  'channel':channel,'project':runtime['COMPOSE_PROJECT_NAME'],
                  'runtime_sha256':environment['HOMECLOUD_RECOVERY_RUNTIME_SHA256'],
                  'manifest_sha256':lock['manifest_sha256'],'external':None,
                  'upload_contract':{'mode':'on','inventory_sha256':'3'*64,
                                     'override':'/etc/homecloud/upload-ssd.compose.json',
                                     'override_sha256':'4'*64,'gate_sha256':'6'*64}}
        environment['HOMECLOUD_RECOVERY_MANUAL_SSD_INTENT'] = encode(intent).decode('ascii')
        probe=BytesFixture(source,encode(lock))
        return storage,environment,intent,lock,probe

    def test_signed_installed_test_is_admitted_only_by_matching_manual_or_update_authority(self):
        for channel in ('release','test'):
            with self.subTest(channel=channel):
                storage,env,intent,lock,data=self.contract(channel)
                with patch.object(storage,'verify_user_recovery_locks',return_value=(11,12)), \
                     patch.object(storage,'qualified_state_path'), \
                     patch.object(storage,'read_user_recovery_file',side_effect=data) as read:
                    actual,installed=storage.verify_user_recovery_identity(env,include_manifest=True)
                    self.assertEqual((actual['UPDATE_CHANNEL'],installed),(channel,lock))
                    self.assertEqual([x.args[0].name for x in read.call_args_list],['runtime.env','installed-lock.json'])
                    raw=env['HOMECLOUD_RECOVERY_MANUAL_SSD_INTENT']
                    env['HOMECLOUD_RECOVERY_MANUAL_SSD_INTENT']=raw.replace(
                        '"channel":"'+channel+'"', '"channel":"'+('release' if channel=='test' else 'test')+'"')
                    with self.assertRaisesRegex(storage.StorageError,'channel'):
                        storage.verify_user_recovery_identity(env)
                    del env['HOMECLOUD_RECOVERY_MANUAL_SSD_INTENT']
                    if channel=='test':
                        with self.assertRaisesRegex(storage.StorageError,'RELEASE channel'):
                            storage.verify_user_recovery_identity(env)
                    else:
                        self.assertEqual(storage.verify_user_recovery_identity(env)['UPDATE_CHANNEL'],'release')

    def test_ordinary_admission_probe_requires_exact_action_and_physical_evidence(self):
        import recovery_config as config
        spec=importlib.util.spec_from_file_location('backup_production_manual_probe', SOURCE/'backup-production.py')
        coordinator=importlib.util.module_from_spec(spec); spec.loader.exec_module(coordinator)
        storage,env,intent,lock,_=self.contract('test')
        result={'format':'homecloud-manual-ssd-admission-v1','channel':'test',
                'manifest_sha256':lock['manifest_sha256'],'external_profile':False}
        with patch.object(storage,'verify_user_recovery_locks',return_value=(11,12)), \
             patch.object(config,'qualify_user_upload_recovery_config',
                          return_value={'manual_ssd_intent':intent,'upload_physical':{'bound':True}}) as plan:
            self.assertEqual(coordinator.probe_manual_ssd_admission(env),result)
            plan.assert_called_once_with(env,verify_physical=True)
            plan.return_value['upload_physical']=None
            with self.assertRaises(ConfigError):
                coordinator.probe_manual_ssd_admission(env)
            env['HOMECLOUD_RECOVERY_MANUAL_SSD_INTENT']=env['HOMECLOUD_RECOVERY_MANUAL_SSD_INTENT'].replace(
                '"action":"admission"','"action":"backup"')
            with self.assertRaises(ConfigError):
                coordinator.probe_manual_ssd_admission(env)



class OrdinarySSDRecoveryPolicyTests(unittest.TestCase):
    def setUp(self):
        import json
        import recovery_config as config
        import recovery_storage as storage
        self.config, self.storage = config, storage
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name).resolve()
        self.paths = {name:base/name for name in ('release', 'backup', 'offsite', 'keys', 'ssd', 'hdd', 'upload', 'library', 'registry')}
        for path in self.paths.values(): path.mkdir(mode=0o700)
        self.remote = self.paths['offsite'] / 'archives'
        self.remote.mkdir(mode=0o700)
        self.policy = {
            'BACKUP_PRODUCTION_DIR':str(self.paths['backup']),
            'BACKUP_OFFSITE_DIR':str(self.remote),
            'BACKUP_OFFSITE_CONFIRMED':'1',
            'BACKUP_WRITE_BARRIER_CONFIRMED':'1',
            'BACKUP_AGE_RECIPIENTS_FILE':str(self.paths['keys'] / 'recipients'),
            'BACKUP_AGE_IDENTITY_FILE':str(self.paths['keys'] / 'identity'),
            'BACKUP_OFFSITE_MOUNT':str(self.paths['offsite']),
            'BACKUP_OFFSITE_FILESYSTEM_UUID':'49a01dae-55af-4ac4-8135-f35a08ee9a78',
        }
        self.runtime = {
            'UPDATE_CHANNEL':'test', 'COMPOSE_PROJECT_NAME':'hc-ordinary',
            'SSD_DB_DIR':str(self.paths['ssd']), 'HDD_STORAGE_DIR':str(self.paths['hdd']),
            'DB_PASSWORD':'fixture-not-logged', 'RELEASE_BACKEND_IMAGE':'fixture-backend',
            'RELEASE_FRONTEND_IMAGE':'fixture-frontend', 'RELEASE_POSTGRES_IMAGE':'fixture-pg',
            'RELEASE_INGRESS_IMAGE':'fixture-ingress', 'PUBLIC_BASE_URL':'https://test.example.invalid',
        }
        self.manifest = {'manifest_sha256':'b'*64}
        self.env = {
            'HOMECLOUD_CONFIG_MODE':'user-recovery-v1',
            'HOMECLOUD_RECOVERY_PROJECT':'hc-ordinary',
            'HOMECLOUD_RECOVERY_RUNTIME_SHA256':'a'*64,
            'HOMECLOUD_RECOVERY_MANIFEST_SHA256':'b'*64,
            'BACKUP_OFFSITE_DIR':'/untrusted-ambient-destination',
        }
        self.intent = {
            'format':'homecloud-manual-ssd-recovery-v1', 'channel':'test',
            'action':'backup', 'generation':None, 'project':'hc-ordinary',
            'manifest_sha256':'b'*64, 'runtime_sha256':'a'*64,
            'upload_contract':{'mode':'on', 'inventory_sha256':'c'*64,
                               'override':'/etc/homecloud/upload-ssd.compose.json',
                               'override_sha256':'d'*64, 'gate_sha256':'e'*64},
            'external':{'overlay_sha256':'1'*64, 'authority_sha256':'2'*64},
        }
        self.manual = 'HOMECLOUD_RECOVERY_MANUAL_SSD_INTENT'
        self.update_intent = lambda: self.env.update({self.manual:json.dumps(self.intent,sort_keys=True,separators=(',',':'))})
        self.update_intent()
        self.plan = {
            'manual_ssd_intent':self.intent,
            'upload_contract':self.intent['upload_contract'],
            'upload_physical':{'bound':True},
            'manifest_sha256':self.manifest['manifest_sha256'],
            'runtime_sha256':'a'*64,
            'external_override':'/etc/homecloud/external-libraries.compose.json',
            'compose_argv':['fixed-compose','-f','base.yml','-f','prod.yml','-f','signed-update.yml','-f',
                            '/etc/homecloud/upload-ssd.compose.json','-f','/etc/homecloud/external-libraries.compose.json'],
            'manual_data_roots':[str(self.paths[name]) for name in ('ssd','hdd','upload','library','registry')],
        }
        for owner, name, options in [
            (storage, 'verify_user_recovery_locks', {'return_value':(11,12)}),
            (storage, 'verify_user_recovery_identity', {'return_value':(self.runtime,self.manifest)}),
            (storage, 'user_recovery_runtime_root', {'return_value':self.paths['release']}),
            (storage, 'read_user_recovery_file', {'side_effect':lambda *_:self.raw()}),
            (storage, 'qualified_state_path', {}),
            (config, 'qualify_user_upload_recovery_config', {'return_value':self.plan}),
            (config, 'load_signed_recovery_preflight', {'create':True,'return_value':{'verified':True}}),
            (storage, 'qualify_ordinary_offsite', {'create':True,'return_value':{'mount_id':90}}),
        ]:
            guard = patch.object(owner, name, **options)
            setattr(self, name, guard.start())
            self.addCleanup(guard.stop)

    def raw(self):
        return ''.join(f'{key}={value}\n' for key,value in self.policy.items()).encode()

    def load(self, action='backup', generation=None):
        return self.config.load_ordinary_ssd_recovery_config(self.env, action=action, generation=generation)

    def test_signed_operation_uses_fixed_policy_and_exact_compose_not_the_environment(self):
        result = self.load()
        self.assertEqual(result['compose_argv'],self.plan['compose_argv'])
        self.assertEqual(result['configuration']['BACKUP_OFFSITE_DIR'],str(self.remote))
        self.assertEqual(result['configuration']['COMPOSE_FILE'].split(':')[-2:],
                         ['/etc/homecloud/upload-ssd.compose.json','/etc/homecloud/external-libraries.compose.json'])
        self.assertEqual(result['offsite'],{'mount_id':90})
        self.qualify_user_upload_recovery_config.assert_called_once_with(self.env,verify_physical=True)
        args = self.qualify_ordinary_offsite.call_args.args
        self.assertEqual(args[:4],(self.paths['backup'],self.remote,self.paths['offsite'],self.policy['BACKUP_OFFSITE_FILESYSTEM_UUID']))
        self.assertTrue(set(self.paths[name] for name in ('ssd','hdd','upload','library','registry')).issubset(args[4]))
        self.assertEqual(args[5],{'verified':True})
        self.assertTrue(all(call.args[0].name == 'recovery-policy.env' for call in self.read_user_recovery_file.call_args_list))
        self.assertNotIn('HOMECLOUD_UPDATE_CHECKPOINT_DIR',result['configuration'])

    def test_action_and_generation_hard_stop_before_host_reads(self):
        for action,generation in ((None,None),('admission',None),('restore',None),('backup','hc_20261222T123456Z_'+'a'*16)):
            with self.subTest(action=action),self.assertRaises(ConfigError):
                self.load(action,generation)
        self.qualify_user_upload_recovery_config.assert_not_called()
        self.read_user_recovery_file.assert_not_called()

    def test_policy_rejects_missing_witness_key_or_aliased_content(self):
        for field,value in [
            ('BACKUP_OFFSITE_FILESYSTEM_UUID',None),
            ('BACKUP_OFFSITE_FILESYSTEM_UUID','49A01DAE-55AF-4AC4-8135-F35A08EE9A78'),
            ('BACKUP_OFFSITE_MOUNT',str(self.paths['keys'])),
            ('BACKUP_OFFSITE_DIR',str(self.paths['library'])),
            ('BACKUP_PRODUCTION_DIR',str(self.paths['registry'])),
            ('BACKUP_PRODUCTION_DIR',str(self.paths['hdd'])),
            ('BACKUP_AGE_RECIPIENTS_FILE',str(self.remote/'recipients')),
            ('BACKUP_AGE_IDENTITY_FILE',str(self.paths['upload']/'identity')),
            ('BACKUP_AGE_IDENTITY_FILE',None),
        ]:
            with self.subTest(field=field,value=value):
                original=self.policy.copy()
                if value is None: self.policy.pop(field)
                else: self.policy[field]=value
                with self.assertRaises(ConfigError): self.load()
                self.policy=original
        self.qualify_ordinary_offsite.assert_not_called()

    def test_backup_cannot_use_unsafe_offsite_or_changed_policy(self):
        self.qualify_ordinary_offsite.side_effect=self.storage.StorageError('fixture-surprising-path')
        with self.assertRaises(ConfigError) as error: self.load()
        self.assertNotIn('fixture-surprising-path',str(error.exception))
        self.qualify_ordinary_offsite.side_effect=None
        raw=self.raw()
        self.read_user_recovery_file.side_effect=[raw,raw+b'# changed\n']
        with self.assertRaisesRegex(ConfigError,'policy changed'):
            self.load()

    def test_restore_and_validate_require_exact_selected_generation(self):
        for action in ('validate','restore'):
            self.intent.update(action=action,generation='hc_20261222T123456Z_'+'c'*16)
            self.update_intent()
            self.assertEqual(self.load(action,self.intent['generation'])['intent'], self.intent)
            with self.assertRaises(ConfigError): self.load(action,'hc_20261222T123456Z_'+'a'*16)

    def test_existing_backup_policy_intake_still_rejects_new_authority(self):
        with self.assertRaises(ConfigError):
            self.config.parse_user_backup_policy(self.raw())
        with self.assertRaisesRegex(ConfigError,'ordinary coordinator'):
            self.config.load_user_backup_config(self.env)
        with self.assertRaisesRegex(ConfigError,'ordinary coordinator'):
            self.config.load_user_update_checkpoint_config(self.env)



    def test_native_ordinary_commands_are_process_scoped_and_never_legacy_context(self):
        approved=self.load()
        with patch.dict(os.environ,self.env,clear=True):
            with self.assertRaises(ConfigError): self.config.compose_command()
            with self.config.ordinary_recovery_commands(self.env,approved,action='backup',generation=None):
                self.assertEqual(self.config.compose_command(),approved['compose_argv'])
                self.assertEqual(self.config.docker_command('inspect','fixture'),
                                 self.config.user_docker_command('inspect','fixture'))
                with self.assertRaises(ConfigError): self.config.load_config()
                with self.assertRaises(ConfigError),self.config.ordinary_recovery_commands(
                        self.env,approved,action='backup',generation=None):
                    self.fail('unexpected nested recovery command authority')
            with self.assertRaises(ConfigError): self.config.compose_command()

    def test_native_ordinary_commands_reject_scope_drift_after_entry(self):
        approved=self.load()
        with patch.dict(os.environ,self.env,clear=True):
            with self.config.ordinary_recovery_commands(self.env,approved,action='backup',generation=None):
                self.verify_user_recovery_locks.return_value=(12,13)
                with self.assertRaises(ConfigError): self.config.compose_command()
            self.verify_user_recovery_locks.return_value=(11,12)
            wrong={**approved,'policy_sha256':'5'*64}
            with self.assertRaises(ConfigError),self.config.ordinary_recovery_commands(
                    self.env,wrong,action='backup',generation=None):
                self.fail('unexpected drifted ordinary command authority')
            with self.assertRaises(ConfigError),self.config.ordinary_recovery_commands(
                    self.env,approved,action='validate',generation=None):
                self.fail('validation cannot access ordinary writer commands')


class OrdinaryOffsitePhysicalTests(unittest.TestCase):
    def setUp(self):
        import recovery_storage as storage
        self.storage = storage
        self.local = Path('/srv/private-local')
        self.mount = Path('/mnt/archive-mounted')
        self.remote = self.mount / 'archive-private'
        self.uuid = '49a01dae-55af-4ac4-8135-f35a08ee9a78'
        self.data = (Path('/mnt/upload/work'), Path('/mnt/hdd/data'), Path('/mnt/ext/journal'))
        self.roots = (Path('/etc/homecloud'), *self.data)
        self.keys = (Path('/etc/homecloud/keys/recipient'), Path('/etc/homecloud/keys/identity'))
        self.meta = {self.local:(3,11,101),self.mount:(22,2,900),self.remote:(22,314,900)}
        self.device = {**{root:11+i for i,root in enumerate(self.roots)},
                       self.local:3,Path('/'):3,**{path.parent:3 for path in self.keys}}
        self.mount_record = (900,22,'/','ext4','/dev/sdc1',False)
        self.preflight = {
            '_ext_mountinfo':Mock(return_value='synthetic pinned mountinfo'),
            '_ext_mount':Mock(return_value=self.mount_record),
            '_ext_uuid_devices':Mock(return_value={self.uuid:{22}}),
        }
        def paths(path):
            return self.device[path]
        for name,options in (
            ('ordinary_offsite_location',{'create':True,'side_effect':lambda path, **_:self.meta[path]}),
            ('ordinary_path_device',{'create':True,'side_effect':paths}),
            ('ordinary_block_roots',{'create':True,'side_effect':lambda device:{device}}),
            ('qualified_state_path',{}),
        ):
            guard=patch.object(storage,name,**options)
            setattr(self,name,guard.start())
            self.addCleanup(guard.stop)
        for obj,name,opts in (
            (storage.os,'geteuid',{'return_value':0}),
            (storage.sys,'platform',{'new':'linux'}),
        ):
            guard=patch.object(obj,name,**opts); guard.start(); self.addCleanup(guard.stop)

    def qualify(self, writable=True):
        return self.storage.qualify_ordinary_offsite(
            self.local,self.remote,self.mount,self.uuid,self.roots,self.preflight,
            data_paths=self.data,key_paths=self.keys,writable=writable)

    def test_exact_fd_mount_uuid_roots_are_qualified_and_rechecked(self):
        actual=self.qualify()
        self.assertEqual(actual,{'uuid':self.uuid, 'filesystem_type':'ext4',
                                 'offsite_identity':[22,314,900], 'local_identity':[3,11,101],
                                 'mount_identity':[22,2,900]})
        self.assertEqual(self.preflight['_ext_mount'].call_count,2)
        self.assertEqual(self.preflight['_ext_uuid_devices'].call_count,2)

    def test_refuses_unmounted_duplicated_uuid_changed_remount_and_alias(self):
        cases=[
            ('fallback to parent disk', lambda: self.meta.update({self.remote:(3,314,101)})),
            ('root is a bind',lambda: setattr(self.preflight['_ext_mount'],'return_value',
                           (900,22,'/subdirectory','ext4','/dev/sdc1',False))),
            ('duplicate uuid',lambda: setattr(self.preflight['_ext_uuid_devices'],'return_value',{self.uuid:{22,23}})),
            ('same device as live data',lambda: self.device.update({self.data[2]:22})),
            ('uses same physical disk as data',lambda: setattr(self.ordinary_block_roots,'side_effect',
                                        lambda device:{22} if device in (22,self.device[self.data[0]]) else {device})),
            ('shares key filesystem',lambda: self.device.update({self.keys[0].parent:22})),
            ('local plaintext shares a data filesystem',lambda: self.device.update({self.data[0]:3})),
            ('changes between checks',lambda: setattr(self.preflight['_ext_mount'],'side_effect',
                                        [self.mount_record,(901,*self.mount_record[1:])])),
        ]
        for description, mutate in cases:
            with self.subTest(description=description):
                original_meta=self.meta.copy()
                original_devices=self.device.copy()
                mutate()
                with self.assertRaises(self.storage.StorageError): self.qualify()
                self.meta=original_meta
                self.device=original_devices
                self.preflight['_ext_mount'].return_value=self.mount_record
                self.preflight['_ext_mount'].side_effect=None
                self.preflight['_ext_uuid_devices'].return_value={self.uuid:{22}}
                self.ordinary_block_roots.side_effect=lambda device:{device}

    def test_readonly_offsite_may_validate_restore_but_never_publish(self):
        self.preflight['_ext_mount'].return_value=(*self.mount_record[:5],True)
        with self.assertRaises(self.storage.StorageError): self.qualify()
        self.assertEqual(self.qualify(writable=False)['offsite_identity'],[22,314,900])



class OrdinarySSDWriterFenceTests(unittest.TestCase):
    def setUp(self):
        import fcntl
        import recovery_config as config
        import recovery_storage as storage
        self.fcntl, self.storage = fcntl, storage
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.mount=Path(tmp.name).resolve()
        self.root=self.mount/'homecloud-upload'
        self.root.mkdir(mode=0o700)
        marker=self.root/'.homecloud-storage-identity'
        marker.touch()
        ws, mi=self.root.stat(), marker.stat()
        self.intent={'action':'backup','generation':None,'upload_contract':{'mode':'on'}}
        self.plan={'upload_mount':str(self.mount),'upload_physical':
                   {'workspace_identity':[ws.st_dev,ws.st_ino], 'marker_identity':[mi.st_dev,mi.st_ino]}}
        self.approved={'intent':self.intent,'plan':self.plan,'policy_sha256':'5'*64}
        self.environment={'fixture':'not application env'}
        self.generation=None
        self.action='backup'
        for owner,name,opts in (
            (config,'load_ordinary_ssd_recovery_config',{'return_value':self.approved}),
            (storage,'verify_user_recovery_locks',{'return_value':(11,12)}),
        ):
            guard=patch.object(owner,name,**opts)
            setattr(self,name,guard.start())
            self.addCleanup(guard.stop)
        self.verify_writers=Mock()

    def fence(self, action=None):
        return self.storage.ordinary_ssd_writer_fence(
            self.environment, self.approved, 11, action=action or self.action,
            generation=self.generation, verify_writer_inhibition=self.verify_writers)

    def contender(self):
        fd=os.open(self.root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:
            self.fcntl.flock(fd,self.fcntl.LOCK_EX|self.fcntl.LOCK_NB)
        finally:
            os.close(fd)

    def test_pins_real_workspace_inherited_authority_and_writer_check(self):
        with self.fence() as confirm:
            with self.assertRaises(BlockingIOError): self.contender()
            self.assertRegex(confirm(),r'^[a-f0-9]{64}$')
            self.verify_writers.assert_called_with()
            self.assertGreaterEqual(self.verify_writers.call_count,2)
            self.load_ordinary_ssd_recovery_config.assert_called_with(self.environment,action='backup',generation=None)
        self.contender()
        with self.assertRaisesRegex(self.storage.StorageError,'inactive'):
            confirm()

    def test_conflicting_workspace_lock_and_missing_writer_proof_fail_closed(self):
        fd=os.open(self.root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:
            self.fcntl.flock(fd,self.fcntl.LOCK_EX|self.fcntl.LOCK_NB)
            with self.assertRaises(self.storage.StorageError),self.fence():
                self.fail('unexpected data writer admission while lock occupied')
            self.verify_writers.assert_not_called()
        finally:
            os.close(fd)
        self.verify_writers.side_effect=self.storage.StorageError('writer still running')
        with self.assertRaisesRegex(self.storage.StorageError,'writer still running'),self.fence():
            self.fail('unexpected data writer admission without owned inhibition')

    def test_mutation_or_swapped_authority_disallows_successful_exit(self):
        payload=self.root/'unfinished.bin'
        with self.assertRaises(self.storage.StorageError):
            with self.fence():
                payload.write_bytes(b'fixture')
        payload.unlink()
        with self.assertRaisesRegex(self.storage.StorageError,'authority changed'):
            with self.fence():
                self.load_ordinary_ssd_recovery_config.return_value={**self.approved,'policy_sha256':'a'*64}
        self.contender()

    def test_restore_separate_explicit_intent_and_no_validate_or_backup_downgrade(self):
        with self.assertRaises(self.storage.StorageError),self.fence('validate'):
            self.fail('validate may not acquire a mutating fence')
        with self.assertRaises(self.storage.StorageError),self.fence('restore'):
            self.fail('backup input cannot acquire restore fence')
        selected='hc_20261222T123456Z_'+'a'*16
        self.intent.update(action='restore',generation=selected)
        self.action,self.generation='restore',selected
        with self.fence() as confirm:
            self.assertRegex(confirm(),r'^[a-f0-9]{64}$')
        self.load_ordinary_ssd_recovery_config.assert_called_with(self.environment,action='restore',generation=selected)

    def test_does_not_reacquire_lost_own_open_description(self):
        with self.assertRaisesRegex(self.storage.StorageError,'workspace fence lock lost'):
            with self.fence() as confirm:
                for child in Path('/proc/self/fd').iterdir():
                    if child.is_symlink() and child.readlink() == self.root:
                        self.fcntl.flock(int(child.name),self.fcntl.LOCK_UN)
                        break
                else:
                    self.fail('the real workspace lock is missing')
                confirm()


class BytesFixture:
    def __init__(self, runtime, manifest):
        self.runtime,self.manifest=runtime,manifest

    def __call__(self, path, *_):
        return {'runtime.env':self.runtime,'installed-lock.json':self.manifest}[path.name]


if __name__=='__main__': unittest.main()
