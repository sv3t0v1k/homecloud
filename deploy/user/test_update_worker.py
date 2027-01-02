#!/usr/bin/env python3
"""Тесты update-worker.py: контракт заявки и статуса, доверие по подписи Ed25519,
откат после точки невозврата, протокол архивации с маркером.

Подпись в happy path создаётся настоящим scripts/ci/release.py (байтовая
совместимость с CI); чужая подпись — сырым openssl. Docker compose и HTTP
подменяются через Deps; chown/geteuid подменяются, проверки владельца
перенастраиваются на текущего пользователя через константы модуля.
"""
import base64
import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from datetime import datetime, timezone, timedelta

SPEC = importlib.util.spec_from_file_location(
    'update_worker', Path(__file__).with_name('update-worker.py'))
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)

class ExternalLibraryLifecycleTest(unittest.TestCase):
    def config(self):
        return {
            'channel': 'test', 'compose_project_dir': '/opt/homecloud',
            'runtime_env': '/etc/homecloud/runtime.env',
            'docker_config': '/etc/homecloud/docker',
        }

    def test_fixed_qualified_overlay_is_used_after_ssd(self):
        receipt = {'mode': 'on', 'override': '/etc/homecloud/upload-ssd.compose.json'}
        external = {'path': '/etc/homecloud/external-libraries.compose.json',
                    'sha256': '1' * 64, 'backend': {}, 'ssd': receipt}
        with mock.patch.object(worker, 'qualified_external_compose', create=True, return_value=external):
            command = worker.compose_command(self.config(), 'up', upload_receipt=receipt)
        self.assertEqual(command[-5:], [
            '-f', receipt['override'], '-f', external['path'], 'up'])

    def test_unqualified_profile_never_falls_back_to_empty_mounted_directory(self):
        with mock.patch.object(worker, 'qualified_external_compose', create=True,
                               side_effect=worker.Refusal('external library mount changed')):
            with self.assertRaises(worker.Refusal):
                worker.compose_command(self.config(), 'up')

    def test_enrolled_overlay_must_match_current_signed_planner_bytes(self):
        plan = {'services': {'backend': {'environment': {}, 'volumes': []}}}
        inventory = {'ssd': {'mount': '/srv/db'}, 'hdd': {'mount': '/srv/files'},
                     'upload': {'mount': '/srv/buffer'}}
        raw = (worker.canonical(plan) + "\n").encode()
        signed = mock.Mock(return_value=plan)
        capability = {'SSD_RELEASE_BASELINE_PROTOCOL': worker.SSD_RELEASE_BASELINE_PROTOCOL}

        def load(_config, _lock, name, **_kwargs):
            if name == 'preflight.py':
                return {'qualify_external_profile': signed}
            self.assertEqual(name, 'update-compatibility.py')
            return capability

        with (mock.patch.object(worker.os.path, 'lexists', return_value=True),
              mock.patch.object(worker, 'verify_deployment_parents'),
              mock.patch.object(worker, 'verify_deployment_directory'),
              mock.patch.object(worker, 'load_signed_module', side_effect=load),
              mock.patch.object(worker, 'read_upload_lifecycle_inventory', return_value=(Path('/etc/homecloud'), inventory, b'inventory')),
              mock.patch.object(worker, 'read_upload_lifecycle_contract', return_value={'mode': 'on'}),
              mock.patch.object(worker, 'read_upload_config_bytes', return_value=raw) as saved):
            for channel in ('release', 'test'):
                with self.subTest(channel=channel):
                    config = dict(self.config(), channel=channel)
                    saved.return_value = raw
                    binding = worker.qualified_external_compose(config, {})
                    self.assertEqual(binding['sha256'], hashlib.sha256(raw).hexdigest())
                    self.assertIn(Path('/srv/files'), signed.call_args.kwargs['protected_paths'])
                    saved.return_value = b'{}'
                    with self.assertRaisesRegex(worker.Refusal, 'current approved mount'):
                        worker.qualified_external_compose(config, {})
                    with self.assertRaisesRegex(worker.Refusal, 'runtime authority'):
                        worker.qualified_external_compose(dict(config, runtime_env='/staged/runtime.env'), {})
            capability.clear()
            for channel in ('release', 'test'):
                with self.subTest(missing_capability_in=channel):
                    with self.assertRaisesRegex(worker.Refusal, 'clean RELEASE SSD baseline'):
                        worker.qualified_external_compose(dict(self.config(), channel=channel), {})

    def test_enrollment_cli_supports_regular_channel_without_changing_test_alias(self):
        for command, options in (('activate-external-libraries', {}),
                                 ('activate-external-libraries-test', {'channel': 'test'})):
            with self.subTest(command=command), mock.patch.object(worker, 'activate_external_libraries', create=True) as activate:
                deps = mock.Mock()
                worker.main([command], deps)
                activate.assert_called_once_with(deps, **options)

    def test_enrollment_rejects_signed_helper_without_durable_profile_support(self):
        manifest = {'manifest_sha256': 'c' * 64}
        deps = mock.Mock()
        with (mock.patch.object(worker.os, 'geteuid', return_value=0),
              mock.patch.object(worker.sys, 'platform', 'linux'),
              mock.patch.object(worker, '__homecloud_ssd_launcher_protocol__',
                                worker.SSD_LAUNCHER_PROTOCOL, create=True),
              mock.patch.object(worker, 'load_config', return_value=dict(self.config(), channel='release')),
              mock.patch.object(worker, 'check_ssd_setup'),
              mock.patch.object(worker, 'acquire_operation_locks', return_value=(10, 11)),
              mock.patch.object(worker, 'release_operation_locks'),
              mock.patch.object(worker, 'verify_ssd_rollback_locks'),
              mock.patch.object(worker, 'assert_no_foreign_operation'),
              mock.patch.object(worker, 'journal_exists', return_value=False),
              mock.patch.object(worker.os.path, 'lexists', return_value=False),
              mock.patch.object(worker, 'load_public_key', return_value=b'fixture'),
              mock.patch.object(worker, 'read_installed_lock', return_value=(manifest, b'fixture')),
              mock.patch.object(worker, 'verify_local_deployment', return_value=(manifest, b'fixture')),
              mock.patch.object(worker, 'verify_ssd_update_source_protocol'),
              mock.patch.object(worker, 'require_bound_runtime_launcher'),
              mock.patch.object(worker, 'load_signed_module', return_value={}),
              mock.patch.object(worker, 'verify_recovery_runtime',
                                side_effect=AssertionError('capture helper must be qualified first')) as runtime,
              mock.patch.object(worker, 'write_private_file') as write):
            with self.assertRaisesRegex(worker.Refusal, 'external library checkpoint authority'):
                worker.activate_external_libraries(deps)
            runtime.assert_not_called()
            write.assert_not_called()

    def test_leftover_overlay_cannot_fall_back_to_no_profile(self):
        with mock.patch.object(worker.os.path, 'lexists', side_effect=[False, True]):
            with self.assertRaisesRegex(worker.Refusal, 'profile missing'):
                worker.qualified_external_compose(self.config(), {})

    def test_candidate_cannot_downgrade_external_profile_verifier(self):
        with self.assertRaisesRegex(worker.Refusal, 'cannot preserve'):
            worker.normalize_external_compose({}, {'services': {}}, {'backend': {}})
        self.assertEqual(worker.normalize_external_compose({}, {'services': {}}, None),
                         {'services': {}})

    def test_resume_offline_enrollment_never_overwrites_approval(self):
        for running in (False, True):
            with self.subTest(running=running), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                config = self.config()
                ssd = {'mode': 'on', 'override': str(root / 'upload-ssd.compose.json')}
                backend = 'backend@sha256:' + '0' * 64
                frontend = 'frontend@sha256:' + '1' * 64
                model = {'name': 'homecloud-user', 'services': {
                    'db': {}, 'ingress': {}, 'backend': {'image': backend},
                    'frontend': {'image': frontend}}}
                binding = {'path': str(root / worker.EXTERNAL_OVERLAY_NAME),
                           'payload': b'overlay', 'ssd': ssd}
                approval = root / worker.EXTERNAL_PROFILE_NAME
                approval.write_bytes(b'approval')  # process stopped after publishing first file
                def read(path, mode, limit):
                    return b'{}' if path == Path(ssd['override']) else b'approval'
                def issue(_config, _deps, argv, **_):
                    if 'ps' in argv:
                        return 'live' if running else ''
                    if 'config' in argv:
                        return json.dumps(model)
                    return ''
                mocks = {
                    'load_config': dict(return_value=config), 'check_ssd_setup': {},
                    'acquire_operation_locks': {}, 'verify_ssd_rollback_locks': {},
                    'release_operation_locks': {}, 'assert_no_foreign_operation': {},
                    'journal_exists': dict(return_value=False), 'load_public_key': {},
                    'read_installed_lock': dict(return_value=({}, b'manifest')),
                    'verify_local_deployment': dict(return_value=({}, b'manifest')),
                    'verify_ssd_update_source_protocol': {}, 'require_bound_runtime_launcher': {},
                    'verify_recovery_runtime': dict(return_value=('homecloud-user', 'f' * 64)),
                    'read_upload_lifecycle_contract': dict(return_value=ssd),
                    'read_upload_config_bytes': dict(side_effect=read),
                    'qualified_external_compose': dict(return_value=binding),
                    'check_output': dict(side_effect=issue),
                    'write_private_file': {}, 'render_release': dict(return_value=model),
                    'load_signed_module': dict(return_value={
                        'without_qualified_upload': mock.Mock(),
                        'EXTERNAL_AUTHORITY_HANDOFF': worker.EXTERNAL_AUTHORITY_HANDOFF,
                    }),
                    'normalize_external_compose': dict(return_value=model),
                    'lock_image_refs': dict(return_value=(backend, frontend)),
                    'compose_command': dict(return_value=['docker', 'compose', 'up']),
                    'qualify_upload_runtime': {},
                }
                from contextlib import ExitStack
                with ExitStack() as stack:
                    stack.enter_context(mock.patch.object(worker.os, 'geteuid', return_value=0))
                    stack.enter_context(mock.patch.object(worker, '__homecloud_ssd_launcher_protocol__',
                                                          worker.SSD_LAUNCHER_PROTOCOL, create=True))
                    stack.enter_context(mock.patch.object(worker, 'CONFIG_PATH', root / 'update-worker.json'))
                    stack.enter_context(mock.patch.object(worker, 'BASE_DIR', root / 'updates'))
                    patched = {key: stack.enter_context(mock.patch.object(worker, key, **options))
                               for key, options in mocks.items()}
                    if running:
                        with self.assertRaisesRegex(worker.Refusal, 'stop the verified stack'):
                            worker.activate_external_libraries(mock.Mock(), channel='test')
                        patched['write_private_file'].assert_not_called()
                        self.assertEqual(patched['check_output'].call_count, 1)
                    else:
                        # Provide the exact SSD backend override when rendered.
                        patched['read_upload_config_bytes'].side_effect = lambda path, *args: (
                            b'{"services":{"backend":{}}}' if path == Path(ssd['override'])
                            else b'approval')
                        worker.activate_external_libraries(mock.Mock(), channel='test')
                        patched['write_private_file'].assert_called_once_with(
                            Path(binding['path']), binding['payload'], gid=worker.ROOT_GID)
                        patched['qualify_upload_runtime'].assert_called_once()

    def test_drain_includes_external_writes_only_for_enrolled_profile(self):
        session = object.__new__(worker.SSDDrainPostgresSession)
        session.acquired = True
        session._query = mock.Mock(return_value=b'busy')
        session.external = False
        self.assertEqual(session.writer_state(0), 'busy')
        self.assertNotIn('external_library_uploads', session._query.call_args.args[0])
        session.external = True
        self.assertEqual(session.writer_state(0), 'busy')
        self.assertIn("state IN ('capturing','prepared','uncertain')", session._query.call_args.args[0])
        self.assertIn('public.external_library_uploads', session._query.call_args.args[0])


OPENSSL = os.environ.get('HOMECLOUD_OPENSSL', 'openssl')
RELEASE_PY = Path(__file__).resolve().parents[2] / 'scripts' / 'ci' / 'release.py'

# RFC 8032 Test 2 — релизный ключ тестов (как в scripts/ci/test-release-sign.py).
RFC_SEED = '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb'
RFC_PUBLIC = '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c'
# RFC 8032 Test 1 — чужой ключ.
FOREIGN_SEED = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'
PKCS8_PREFIX = bytes.fromhex('302e020100300506032b657004220420')
SPKI_PREFIX = bytes.fromhex('302a300506032b6570032100')
PRIVATE_DER = PKCS8_PREFIX + bytes.fromhex(RFC_SEED)
PUBLIC_B64 = base64.b64encode(SPKI_PREFIX + bytes.fromhex(RFC_PUBLIC)).decode()
FOREIGN_PRIVATE_DER = PKCS8_PREFIX + bytes.fromhex(FOREIGN_SEED)

REPO = 'acme/homecloud'
NOW = datetime(2026, 11, 25, 12, 0, 0, tzinfo=timezone.utc)
OLD_BACKEND = (
    'ghcr.io/' + REPO + '/backend@sha256:'
    + hashlib.sha256(b'v1.1.0:backend').hexdigest()
)
OLD_FRONTEND = (
    'ghcr.io/' + REPO + '/frontend@sha256:'
    + hashlib.sha256(b'v1.1.0:frontend').hexdigest()
)


def openssl_sign(payload, private_der=PRIVATE_DER):
    with tempfile.TemporaryDirectory() as directory:
        key = Path(directory) / 'private.der'
        msg = Path(directory) / 'payload.bin'
        sig = Path(directory) / 'signature.bin'
        key.write_bytes(private_der)
        msg.write_bytes(payload)
        result = subprocess.run([OPENSSL, 'pkeyutl', '-sign', '-inkey', str(key),
                                 '-keyform', 'DER', '-rawin', '-in', str(msg),
                                 '-out', str(sig)], capture_output=True)
        if result.returncode != 0:
            raise AssertionError('openssl sign failed: ' + result.stderr.decode())
        return base64.b64encode(sig.read_bytes()).decode()


def release_py_sign(payload, directory):
    """Подпись настоящим CI-подписантом: байтовая совместимость контракта."""
    lock_path = Path(directory) / 'release-lock.json'
    sig_path = Path(directory) / 'release-lock.json.sig'
    public_path = Path(directory) / 'public.b64'
    lock_path.write_bytes(payload)
    public_path.write_text(PUBLIC_B64 + '\n')
    env = dict(os.environ)
    env['RELEASE_SIGNING_PRIVATE_KEY_B64'] = base64.b64encode(PRIVATE_DER).decode()
    result = subprocess.run(
        [sys.executable, str(RELEASE_PY), 'sign-lock', '--lock', str(lock_path),
         '--signature', str(sig_path), '--public-key', str(public_path)],
        capture_output=True, text=True, env=env)
    if result.returncode != 0:
        raise AssertionError('release.py sign-lock failed: ' + result.stderr)
    return sig_path.read_text().strip()


def fixture_deployment_hashes():
    return {
        name: hashlib.sha256(('fixture:' + name).encode()).hexdigest()
        for name in worker.USER_DEPLOYMENT_PATHS
    }


def make_lock(tag='v1.2.0', migrations=('20260101000000Init',),
              commit=None, source_files=None, v3=False):
    commit = commit or hashlib.sha256(('commit:' + tag).encode()).hexdigest()[:40]
    hashes = dict(
        fixture_deployment_hashes()
        if source_files is None else source_files
    )

    for migration in migrations:
        hashes.setdefault(
            'backend/src/migrations/' + migration + '.ts',
            hashlib.sha256(migration.encode()).hexdigest(),
        )

    lock = {
        'format': 'homecloud-ci-candidate-v1',
        'repository': REPO,
        'tag_object': 'c' * 40,
        'deployment_status': 'NOT_DEPLOYED',
        'ci': {
            'status': 'success',
            'run_id': '1',
            'attempt': '1',
            'url': 'https://github.com/' + REPO + '/actions/runs/1',
        },
        'production_qualification': {
            'format': 'homecloud-production-qualification-v2',
            'status': 'PASS',
            'coverage': 'COVERED',
            'qualification_profile': 'release',
            'source_commit': commit,
            'ci': {'run_id': '1', 'attempt': '1'},
        },
        'tag': tag,
        'commit': commit,
        'schema_migrations': list(migrations),
        'source_files': hashes,
        'images': {
            role: {
                'repository': 'ghcr.io/' + REPO + '/' + role,
                'digest': 'sha256:' + hashlib.sha256((tag + ':' + role).encode()).hexdigest(),
                'revision': commit,
                'version': tag,
                'platform': 'linux/amd64',
                'provenance_verification': {
                    'index_digest': 'sha256:' + hashlib.sha256(
                        (tag + ':' + role).encode()).hexdigest(),
                    'verified':
                        'DIGEST_SUBJECT_VCS_DOCKERFILE_ARGS_BASE_MATERIALS',
                },
            } for role in ('backend', 'frontend')
        },
    }
    if v3:
        digest = 'sha256:' + 'b' * 64

        def artifact(role):
            return dict(
                format='homecloud-qualified-artifact-v1',
                role=role,
                source_commit=commit,
                platform='linux/amd64',
                production='NO_GO',
                binding='ARCHIVE_MANIFEST_CONFIG_SCAN_VERIFIED',
                gate='PASS',
                findings={'LOW': 2},
                **{key: digest for key in (
                    'archive_sha256', 'platform_digest',
                    'config_digest', 'scan_sha256',
                )},
            )

        lock['production_qualification'].update(
            format=worker.QUALIFICATION_V3_FORMAT,
            policy=worker.QUALIFICATION_V3_POLICY,
            production='NO_GO',
            errors=[],
            runtime={
                role: artifact(role)
                for role in ('backend', 'frontend', 'postgres', 'ingress')
            },
            build={'buildkit': artifact('buildkit')},
        )

        for role, image in lock['images'].items():
            image['provenance_verification'].update(
                platform_digest=digest,
                statement_digest=digest,
                commit=commit,
                version=tag,
                repository=image['repository'],
                signature='UNSIGNED',
            )

    lock['manifest_sha256'] = hashlib.sha256(
        worker.canonical(dict(lock)).encode()).hexdigest()
    payload = (json.dumps(lock, indent=2, ensure_ascii=False) + '\n').encode()
    return lock, payload


def github_routes(payload, signature_b64, extra_releases=()):
    releases = list(extra_releases) + [{
        'draft': False,
        'tag_name': json.loads(payload)['tag'],
        'assets': [
            {'name': 'release-lock.json',
             'url': 'https://api.github.com/repos/' + REPO + '/releases/assets/111'},
            {'name': 'release-lock.json.sig',
             'url': 'https://api.github.com/repos/' + REPO + '/releases/assets/222'},
        ],
    }]
    return {
        'https://api.github.com/repos/' + REPO + '/releases?per_page=20':
            (200, {}, json.dumps(releases).encode()),
        'https://api.github.com/repos/' + REPO + '/releases/assets/111': (200, {}, payload),
        'https://api.github.com/repos/' + REPO + '/releases/assets/222':
            (200, {}, signature_b64.encode()),
    }


class FakeDeps:
    """Подменённые побочные эффекты: openssl выполняется по-настоящему,
    docker compose и HTTP — записью и сценарными ответами."""

    def __init__(self, routes=None, compose_failures=None, smoke_statuses=(200,),
                 moment=NOW, registry_digests=None):
        self.routes = routes or {}
        self.compose_failures = compose_failures or {}
        self.smoke_statuses = list(smoke_statuses)
        self.moment = moment
        self.registry_digests = registry_digests or {}
        self.compose_calls = []
        self.smoke_calls = []
        self.http_calls = []
        self.readonly_calls = []
        self.actual_migrations = ['20260101000000Init']
        self.inspected_image_override = None
        self.runtime_path = None

    def run(self, args, **kwargs):
        args = list(args)
        if 'pkeyutl' in args:
            return subprocess.run(args, capture_output=True, timeout=60)
        # docker compose --project-directory .. --env-file .. -f .. -f .. -f .. <sub> ...
        if 'inspect' in args:
            self.readonly_calls.append(['inspect', args[-1]])

            role = 'backend' if args[-1] == 'a' * 64 else 'frontend'

            values = dict(
                line.split('=', 1)
                for line in self.runtime_path.read_text().splitlines()
                if '=' in line
            )

            ref = (
                self.inspected_image_override
                or values['RELEASE_' + role.upper() + '_IMAGE']
            )

            return subprocess.CompletedProcess(
                args, 0,
                stdout=(ref + ' running healthy').encode(),
            )

        index = max(i for i, item in enumerate(args) if item == '-f') + 2
        sub = args[index:]

        if sub == ['config', '--format', 'json']:
            return subprocess.CompletedProcess(args, 0, stdout=json.dumps({
                'services': {role: {} for role in ('db', 'backend', 'frontend', 'ingress')}
            }).encode())

        if sub[0] == 'ps':
            self.readonly_calls.append(sub)
            self.runtime_path = Path(
                args[args.index('--env-file') + 1])

            container = 'a' if sub[-1] == 'backend' else 'b'

            return subprocess.CompletedProcess(
                args, 0, stdout=(container * 64).encode())

        if sub[0] == 'exec':
            self.readonly_calls.append(sub)

            return subprocess.CompletedProcess(
                args, 0,
                stdout='\n'.join(self.actual_migrations).encode(),
            )

        self.compose_calls.append(sub)
        queue = self.compose_failures.get(sub[0], [])
        code = queue.pop(0) if queue else 0
        return subprocess.CompletedProcess(args, code)

    def http_get(self, url, headers=None):
        self.http_calls.append(url)
        if url.startswith('https://ghcr.io/token?'):
            return 200, {}, json.dumps({'token': 'registry-token'}).encode()
        if url.startswith('https://ghcr.io/v2/'):
            digest = url.rsplit('/', 1)[1]
            return 200, {'Docker-Content-Digest': self.registry_digests.get(digest, digest)}, b''
        if url in self.routes:
            return self.routes[url]
        raise AssertionError('unexpected URL: ' + url)

    def now(self):
        return self.moment

    def smoke_get(self, url, host_header):
        self.smoke_calls.append((url, host_header))
        if len(self.smoke_statuses) > 1:
            return self.smoke_statuses.pop(0)
        return self.smoke_statuses[0]


class DockerAuthorityTests(unittest.TestCase):
    def test_local_docker_authority_and_clean_environment(self):
        config = {
            'docker_config': '/etc/homecloud/docker',
            'compose_project_dir': '/opt/homecloud/repo',
            'runtime_env': '/etc/homecloud/runtime.env',
        }

        with mock.patch.dict(os.environ, {
            'DOCKER_HOST': 'ssh://untrusted',
            'DOCKER_CONTEXT': 'untrusted',
            'DOCKER_CONFIG': '/untrusted/docker',
            'COMPOSE_PROJECT_NAME': 'untrusted',
        }):
            deps = mock.Mock()
            deps.run.return_value.returncode = 0

            worker.compose(config, deps, 'pull')

        args, kwargs = deps.run.call_args

        self.assertEqual(
            args[0][:6],
            ['docker', '--config', '/etc/homecloud/docker',
             '--host', 'unix:///var/run/docker.sock', 'compose'],
        )
        self.assertEqual(
            kwargs['env'],
            {'HOME': '/root', 'PATH': '/usr/sbin:/usr/bin:/sbin:/bin'},
        )
        self.assertEqual(args[0][-1], 'pull')


class WorkerCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            version = subprocess.check_output([OPENSSL, 'version'], text=True,
                                              stderr=subprocess.PIPE).strip()
        except OSError:
            raise unittest.SkipTest('OpenSSL недоступен: ' + OPENSSL)
        if not version.startswith('OpenSSL 3.'):
            raise unittest.SkipTest('требуется OpenSSL 3.x, получен: ' + version)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name).resolve()
        self.base = root / 'update'
        (self.base / 'inbox').mkdir(parents=True)
        (self.base / 'status').mkdir(parents=True)
        self.project = (root / 'project').resolve()
        self.project.mkdir()

        for name in worker.USER_DEPLOYMENT_PATHS:
            target = self.project / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(('fixture:' + name).encode())
            target.chmod(0o755 if name.endswith('.sh') else 0o644)

        evidence = self.project / worker.RELEASE_EVIDENCE_DIR
        evidence.mkdir(mode=0o700)
        evidence.chmod(0o700)

        _, payload = make_lock(tag='v1.1.0')

        self.proof_lock = evidence / 'release-lock.json'
        self.proof_sig = evidence / 'release-lock.json.sig'

        self.proof_lock.write_bytes(payload)
        self.proof_sig.write_text(openssl_sign(payload))

        self.proof_lock.chmod(0o600)
        self.proof_sig.chmod(0o600)
        etc = root / 'etc'
        etc.mkdir(mode=0o700)
        etc.chmod(0o700)
        (etc / 'docker').mkdir()
        self.maintenance = etc / 'maintenance'
        self.maintenance.mkdir(mode=0o711)
        self.maintenance.chmod(0o711)
        inventory = etc / 'host-disks.json'
        inventory.write_text(json.dumps({'ssd': {'data': '/fixture/db'},
                                         'hdd': {'data': '/fixture/storage'}}))
        inventory.chmod(0o600)
        self.env_path = etc / 'runtime.env'
        self.config_path = etc / 'update-worker.json'
        self.key_path = etc / 'release-public.b64'
        self.token_path = etc / 'github-token'
        self.key_path.write_text(PUBLIC_B64 + '\n')
        self.key_path.chmod(0o644)
        self.config_path.write_text(json.dumps({
            'format': 'homecloud-user-update-worker-v1',
            'compose_project_dir': str(self.project),
            'runtime_env': str(self.env_path),
            'docker_config': str(etc / 'docker'),
            'public_host': 'cloud.example.com',
            'https_port': 443,
            'repositories': [REPO],
        }))
        os.chmod(self.config_path, 0o600)
        patches = [
            mock.patch.object(worker, 'BASE_DIR', self.base),
            # External macOS fixture ancestors are not Linux root paths.
            # All deployment files and internal directories remain real.
            mock.patch.object(worker, 'verify_deployment_parents'),
            mock.patch.object(worker, 'CONFIG_PATH', self.config_path),
            mock.patch.object(worker, 'PUBLIC_KEY_PATH', self.key_path),
            mock.patch.object(worker, 'TOKEN_PATH', self.token_path),
            mock.patch.object(worker, 'ROOT_UID', os.getuid()),
            mock.patch.object(worker, 'ROOT_GID', os.getgid()),
            mock.patch.object(worker, 'BACKEND_UID', os.getuid()),
            mock.patch.object(worker, 'GID', os.getgid()),
            mock.patch('os.geteuid', return_value=0),
            mock.patch('os.fchown', lambda *args: None),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def write_env(self, backend_ref=OLD_BACKEND, frontend_ref=OLD_FRONTEND):
        self.env_path.write_text('RELEASE_BACKEND_IMAGE=' + backend_ref + '\n'
                                 'RELEASE_FRONTEND_IMAGE=' + frontend_ref + '\n'
                                 'PUBLIC_BIND_IP=192.168.1.10\n'
                                 'OTHER_KEY=keep\n')
        os.chmod(self.env_path, 0o600)
        return self.env_path

    def read_env(self):
        return self.env_path.read_text()

    def write_installed_lock(self, tag='v1.1.0', migrations=('20260101000000Init',)):
        _, payload = make_lock(tag=tag, migrations=migrations)
        path = self.base / 'status' / 'installed-lock.json'
        path.write_bytes(payload)
        os.chmod(path, 0o640)

    def write_request(self, identity):
        path = self.base / 'inbox' / 'request.json'
        path.write_text(json.dumps({'format': 'homecloud-update-request-v1',
                                    'channel': 'release',
                                    'manifestSha256': identity}) + '\n')
        os.chmod(path, 0o600)

    def write_receipt(self, status='INSTALLED', phase='COMPLETE', identity='a' * 64,
                      updated='2026-11-25T11:00:00+00:00'):
        receipt = {'format': 'homecloud-update-status-v1', 'status': status,
                   'manifestSha256': identity, 'phase': phase, 'updatedAt': updated}
        path = self.base / 'status' / 'current.json'
        path.write_text(json.dumps(receipt) + '\n')
        os.chmod(path, 0o640)
        return receipt

    def read_status(self):
        return json.loads((self.base / 'status' / 'current.json').read_text())

    def candidate_deps(self, tag='v1.2.0', signer=None, **kwargs):
        """Заявка + маршруты GitHub для кандидата; возвращает (lock, payload, deps)."""
        lock, payload = make_lock(tag=tag, migrations=kwargs.pop(
            'migrations', ('20260101000000Init',)))
        signature = signer(payload) if signer else openssl_sign(payload)
        self.write_request(lock['manifest_sha256'])
        deps = FakeDeps(github_routes(payload, signature), **kwargs)
        return lock, payload, deps



class OperationLockTests(WorkerCase):
    def shared_path(self):
        return self.maintenance / 'release-operation.lock'

    def local_path(self):
        return self.base / 'status' / 'install.lock'

    def assert_locked(self, path):
        descriptor = os.open(path, os.O_RDWR)
        try:
            with self.assertRaises(BlockingIOError):
                worker.fcntl.flock(
                    descriptor,
                    worker.fcntl.LOCK_EX
                    | worker.fcntl.LOCK_NB,
                )
        finally:
            os.close(descriptor)

    def test_both_locks_are_held_and_released(self):
        descriptors = worker.acquire_operation_locks()
        try:
            self.assert_locked(self.shared_path())
            self.assert_locked(self.local_path())
        finally:
            worker.release_operation_locks(descriptors)

        again = worker.acquire_operation_locks()
        worker.release_operation_locks(again)

    def test_all_worker_modes_refuse_busy_shared_lock(self):
        self.write_env()
        self.write_request('a' * 64)

        request = self.base / 'inbox' / 'request.json'
        before_request = request.read_bytes()
        before_env = self.read_env()

        held = worker.acquire_release_operation_lock()
        try:
            for mode in (
                worker.install,
                worker.bootstrap,
                worker.archive,
            ):
                with self.subTest(mode=mode.__name__):
                    deps = FakeDeps()

                    with self.assertRaises(BlockingIOError):
                        mode(deps)

                    self.assertEqual(deps.compose_calls, [])
                    self.assertEqual(
                        request.read_bytes(), before_request
                    )
                    self.assertEqual(self.read_env(), before_env)
                    self.assertFalse(
                        (self.base / 'status' / 'current.json').exists()
                    )
                    self.assertFalse(worker.journal_exists())
        finally:
            os.close(held)

        self.assertFalse(self.local_path().exists())

    def test_busy_local_lock_releases_shared_lock(self):
        held = worker.acquire_lock()
        try:
            with self.assertRaises(BlockingIOError):
                worker.acquire_operation_locks()

            shared = worker.acquire_release_operation_lock()
            os.close(shared)
        finally:
            os.close(held)

    def test_shared_lock_symlink_refused(self):
        target = self.maintenance / 'target'
        target.write_bytes(b'unchanged')
        target.chmod(0o600)

        self.shared_path().symlink_to(target)

        with self.assertRaises((worker.Refusal, OSError)):
            worker.acquire_release_operation_lock()

        self.assertEqual(target.read_bytes(), b'unchanged')

    def test_shared_lock_dangling_symlink_refused(self):
        self.shared_path().symlink_to(
            self.maintenance / 'missing'
        )

        with self.assertRaises((worker.Refusal, OSError)):
            worker.acquire_release_operation_lock()

        self.assertTrue(self.shared_path().is_symlink())

    def test_shared_lock_hardlink_refused(self):
        target = self.maintenance / 'target'
        target.write_bytes(b'unchanged')
        target.chmod(0o600)

        os.link(target, self.shared_path())

        with self.assertRaises(worker.Refusal):
            worker.acquire_release_operation_lock()

        self.assertEqual(target.read_bytes(), b'unchanged')

    def test_shared_lock_fifo_refused(self):
        os.mkfifo(self.shared_path(), 0o600)

        with self.assertRaises((worker.Refusal, OSError)):
            worker.acquire_release_operation_lock()

    def test_shared_lock_wrong_mode_refused(self):
        self.shared_path().touch(mode=0o644)
        self.shared_path().chmod(0o644)

        with self.assertRaises(worker.Refusal):
            worker.acquire_release_operation_lock()

    def test_shared_lock_wrong_gid_refused(self):
        with mock.patch.object(
            worker, 'ROOT_GID', os.getgid() + 1
        ):
            with self.assertRaises(worker.Refusal):
                worker.acquire_release_operation_lock()

    def test_unsafe_maintenance_mode_refused(self):
        self.maintenance.chmod(0o777)

        with self.assertRaises(worker.Refusal):
            worker.acquire_release_operation_lock()

        self.assertFalse(self.shared_path().exists())

    def test_unsafe_local_lock_releases_shared_lock(self):
        self.local_path().touch(mode=0o644)
        self.local_path().chmod(0o644)

        with self.assertRaises(worker.Refusal):
            worker.acquire_operation_locks()

        shared = worker.acquire_release_operation_lock()
        os.close(shared)

    def test_base_exception_releases_shared_lock(self):
        with mock.patch.object(
            worker, 'acquire_lock',
            side_effect=KeyboardInterrupt,
        ):
            with self.assertRaises(KeyboardInterrupt):
                worker.acquire_operation_locks()

        shared = worker.acquire_release_operation_lock()
        os.close(shared)





class QueueContentionTests(WorkerCase):
    def busy_error(self):
        return BlockingIOError(errno.EAGAIN, 'lock busy')

    def test_wait_for_real_shared_and_local_locks(self):
        for acquire_held in (
            worker.acquire_release_operation_lock,
            worker.acquire_lock,
        ):
            with self.subTest(lock=acquire_held.__name__):
                held = acquire_held()
                released = False

                def release_after_wait(seconds):
                    nonlocal released
                    self.assertGreater(seconds, 0)
                    self.assertLessEqual(
                        seconds, worker.INSTALL_LOCK_RETRY_SECONDS
                    )
                    self.assertFalse(released)

                    os.close(held)
                    released = True

                try:
                    with mock.patch.object(
                        worker.time, 'sleep',
                        side_effect=release_after_wait,
                    ) as sleep:
                        descriptors = worker.wait_for_install_locks(
                            worker.acquire_operation_locks
                        )

                    try:
                        self.assertTrue(released)
                        self.assertEqual(sleep.call_count, 1)
                    finally:
                        worker.release_operation_locks(descriptors)
                finally:
                    if not released:
                        os.close(held)

    def test_wait_budget_preserves_pending_request(self):
        self.write_env()
        self.write_request('a' * 64)

        request = self.base / 'inbox/request.json'
        original_request = request.read_bytes()
        original_env = self.read_env()

        held = worker.acquire_release_operation_lock()
        clock = [0.0]
        sleeps = []

        def advance(seconds):
            self.assertGreater(seconds, 0)
            sleeps.append(seconds)
            clock[0] += seconds

        try:
            with mock.patch.object(
                worker.time, 'monotonic',
                side_effect=lambda: clock[0],
            ), mock.patch.object(
                worker.time, 'sleep',
                side_effect=advance,
            ):
                with self.assertRaises(BlockingIOError):
                    worker.wait_for_install_locks(
                        worker.acquire_operation_locks
                    )

            self.assertEqual(
                clock[0], worker.INSTALL_LOCK_WAIT_SECONDS
            )
            self.assertGreater(clock[0], 60)
            self.assertTrue(sleeps)

            self.assertEqual(request.read_bytes(), original_request)
            self.assertEqual(self.read_env(), original_env)

            self.assertFalse(
                (self.base / 'status/current.json').exists()
            )
            self.assertFalse(worker.journal_exists())

        finally:
            os.close(held)

        descriptors = worker.acquire_operation_locks()
        worker.release_operation_locks(descriptors)

    def test_wait_does_not_retry_noncontention_failure(self):
        for failure in (
            worker.Refusal('unsafe lock'),
            PermissionError(errno.EACCES, 'denied'),
            BlockingIOError(errno.EINPROGRESS, 'other failure'),
        ):
            with self.subTest(failure=type(failure).__name__):
                acquire = mock.Mock(side_effect=failure)

                with mock.patch.object(
                    worker.time, 'sleep'
                ) as sleep:
                    with self.assertRaises(type(failure)) as caught:
                        worker.wait_for_install_locks(acquire)

                self.assertIs(caught.exception, failure)
                acquire.assert_called_once_with()
                sleep.assert_not_called()

    def test_partial_local_contention_does_not_hold_shared_lock(self):
        held = worker.acquire_lock()
        released = False

        def release_after_wait(seconds):
            nonlocal released

            shared = worker.acquire_release_operation_lock()
            os.close(shared)

            os.close(held)
            released = True

        try:
            with mock.patch.object(
                worker.time, 'sleep',
                side_effect=release_after_wait,
            ):
                descriptors = worker.wait_for_install_locks(
                    worker.acquire_operation_locks
                )

            worker.release_operation_locks(descriptors)
            self.assertTrue(released)
        finally:
            if not released:
                os.close(held)

    def test_dispatch_waits_at_both_install_lock_boundaries(self):
        generation = ('a' * 64, 'b' * 64)
        operations = []

        def main(argv):
            descriptors = worker.acquire_operation_locks()
            try:
                operations.append(tuple(argv))
            finally:
                worker.release_operation_locks(descriptors)

        with mock.patch.object(
            worker, '__file__', str(worker.WORKER_PATH)
        ), mock.patch.object(
            worker, 'select_signed_worker',
            return_value=(generation, None, None),
        ) as select, mock.patch.object(
            worker, 'acquire_operation_locks',
            side_effect=[
                self.busy_error(), (11, 12),
                self.busy_error(), (21, 22),
            ],
        ) as acquire, mock.patch.object(
            worker, 'release_operation_locks',
        ) as release, mock.patch.object(
            worker, 'main', side_effect=main,
        ), mock.patch.object(
            worker.time, 'sleep'
        ) as sleep:
            self.assertTrue(
                worker.dispatch_signed_worker(['install'])
            )

        self.assertEqual(operations, [('install',)])
        self.assertEqual(acquire.call_count, 4)
        self.assertEqual(select.call_count, 2)
        self.assertEqual(sleep.call_count, 2)

        self.assertEqual(
            release.call_args_list,
            [mock.call((11, 12)), mock.call((21, 22))],
        )

    def test_generation_change_after_wait_refuses_mutation(self):
        old = ('a' * 64, 'b' * 64)
        new = ('c' * 64, 'd' * 64)

        operations = []

        def main(argv):
            descriptors = worker.acquire_operation_locks()
            try:
                operations.append('mutation')
            finally:
                worker.release_operation_locks(descriptors)

        with mock.patch.object(
            worker, '__file__', str(worker.WORKER_PATH)
        ), mock.patch.object(
            worker, 'select_signed_worker',
            side_effect=[
                (old, None, None),
                (new, None, None),
            ],
        ), mock.patch.object(
            worker, 'acquire_operation_locks',
            side_effect=[
                (11, 12),
                self.busy_error(),
                (21, 22),
            ],
        ), mock.patch.object(
            worker, 'release_operation_locks',
        ) as release, mock.patch.object(
            worker, 'main', side_effect=main,
        ), mock.patch.object(
            worker.time, 'sleep'
        ):
            with self.assertRaisesRegex(
                worker.Refusal, 'worker generation changed'
            ):
                worker.dispatch_signed_worker(['install'])

        self.assertEqual(operations, [])

        self.assertEqual(
            release.call_args_list,
            [mock.call((11, 12)), mock.call((21, 22))],
        )

    def test_noninstall_dispatch_remains_nonblocking(self):
        with mock.patch.object(
            worker, '__file__', str(worker.WORKER_PATH)
        ), mock.patch.object(
            worker, 'acquire_operation_locks',
            side_effect=self.busy_error(),
        ) as acquire, mock.patch.object(
            worker.time, 'sleep'
        ) as sleep:
            with self.assertRaises(BlockingIOError):
                worker.dispatch_signed_worker(['archive'])

        acquire.assert_called_once_with()
        sleep.assert_not_called()

    def test_install_body_failure_is_never_replayed(self):
        generation = ('a' * 64, 'b' * 64)

        with mock.patch.object(
            worker, '__file__', str(worker.WORKER_PATH)
        ), mock.patch.object(
            worker, 'select_signed_worker',
            return_value=(generation, None, None),
        ), mock.patch.object(
            worker, 'acquire_operation_locks',
            return_value=(11, 12),
        ), mock.patch.object(
            worker, 'release_operation_locks'
        ), mock.patch.object(
            worker, 'main',
            side_effect=self.busy_error(),
        ) as main, mock.patch.object(
            worker.time, 'sleep'
        ) as sleep:
            with self.assertRaises(BlockingIOError):
                worker.dispatch_signed_worker(['install'])

        main.assert_called_once_with(['install'])
        sleep.assert_not_called()


class DurableAdmissionTests(WorkerCase):
    def prepare_pending_update(self):
        self.write_env()
        self.write_installed_lock()
        self.write_request('a' * 64)

        _, previous = make_lock(tag='v1.1.0')

        worker.create_journal('a' * 64, previous)

    def state_bytes(self):
        paths = (
            self.env_path,
            self.base / 'inbox' / 'request.json',
            self.base / 'status' / 'installed-lock.json',
            self.base / 'status' / 'transaction.json',
            self.base / 'status' / 'current.json',
            self.base / 'status' / 'archiving.json',
        )

        return {
            str(path): (
                path.read_bytes() if path.exists() else None
            )
            for path in paths
        }

    def assert_foreign_operation_blocks_all_modes(self):
        before = self.state_bytes()

        for mode in (
            worker.install,
            worker.bootstrap,
            worker.archive,
        ):
            with self.subTest(mode=mode.__name__):
                deps = FakeDeps()

                with self.assertRaisesRegex(
                    worker.Refusal,
                    'unfinished maintenance',
                ):
                    mode(deps)

                self.assertEqual(deps.compose_calls, [])
                self.assertEqual(self.state_bytes(), before)

        # Rejection must not retain either kernel lock.
        descriptors = worker.acquire_operation_locks()
        worker.release_operation_locks(descriptors)

    def test_foreign_receipts_block_all_worker_modes(self):
        self.prepare_pending_update()

        names = (
            'maintenance.inhibit',
            'nfs-capture.pending.json',
            'restore.pending.json',
            'restore-migration.' + 'a' * 32,
            'postgres-transition.pending.json',
        )

        for name in names:
            with self.subTest(receipt=name):
                marker = self.maintenance / name
                marker.write_bytes(b'preserve')
                marker.chmod(0o600)

                try:
                    self.assert_foreign_operation_blocks_all_modes()
                    self.assertEqual(
                        marker.read_bytes(), b'preserve'
                    )
                finally:
                    marker.unlink()

    def test_invalid_foreign_receipts_fail_closed(self):
        self.prepare_pending_update()

        marker = self.maintenance / 'restore.pending.json'

        marker.symlink_to(self.maintenance / 'absent')

        try:
            self.assert_foreign_operation_blocks_all_modes()
            self.assertTrue(marker.is_symlink())
        finally:
            marker.unlink()

        marker.mkdir()

        try:
            self.assert_foreign_operation_blocks_all_modes()
            self.assertTrue(marker.is_dir())
        finally:
            marker.rmdir()

        os.mkfifo(marker, 0o600)

        try:
            self.assert_foreign_operation_blocks_all_modes()
        finally:
            marker.unlink()

    def test_pending_update_prevents_bootstrap(self):
        self.write_env()

        _, previous = make_lock(tag='v1.1.0')
        worker.create_journal('a' * 64, previous)

        before = self.state_bytes()
        deps = FakeDeps()

        with self.assertRaisesRegex(
            worker.Refusal,
            'unfinished updater transaction',
        ):
            worker.bootstrap(deps)

        self.assertEqual(deps.compose_calls, [])
        self.assertEqual(self.state_bytes(), before)

    def test_fifo_update_journal_refused_without_blocking(self):
        self.write_env()

        journal = worker.journal_path()
        os.mkfifo(journal, 0o600)

        self.assertTrue(worker.journal_exists())

        for mode in (
            worker.install,
            worker.archive,
        ):
            with self.subTest(mode=mode.__name__):
                deps = FakeDeps()

                with self.assertRaises(
                    (worker.Refusal, OSError)
                ):
                    mode(deps)

                self.assertEqual(deps.compose_calls, [])
                self.assertTrue(worker.journal_exists())

        descriptors = worker.acquire_operation_locks()
        worker.release_operation_locks(descriptors)

    def test_dangling_update_journal_is_not_absent(self):
        self.write_env()

        journal = worker.journal_path()
        journal.symlink_to(
            self.base / 'status' / 'missing'
        )

        self.assertTrue(worker.journal_exists())

        for mode in (
            worker.install,
            worker.bootstrap,
            worker.archive,
        ):
            with self.subTest(mode=mode.__name__):
                deps = FakeDeps()

                with self.assertRaises(
                    (worker.Refusal, OSError)
                ):
                    mode(deps)

                self.assertEqual(deps.compose_calls, [])
                self.assertTrue(journal.is_symlink())



class RecoveryDeps(FakeDeps):
    def __init__(self, case):
        super().__init__()

        self.case = case
        self.hash_queries = []

        self.roles = ('db', 'backend', 'frontend', 'ingress')

        self.ids = {
            role: str(index) * 64
            for index, role in enumerate(self.roles, 1)
        }

        self.images = {
            'db': 'ghcr.io/acme/postgres@sha256:' + 'c' * 64,
            'backend': case.values['RELEASE_BACKEND_IMAGE'],
            'frontend': case.values['RELEASE_FRONTEND_IMAGE'],
            'ingress': 'docker.io/library/nginx@sha256:' + 'd' * 64,
        }

        self.local_ids = {
            role: 'sha256:' + self.ids[role]
            for role in self.roles
        }

        gate = str(
            case.project / 'deploy/linux/startup-gate.sh'
        )

        def bind(source, target, readonly=False):
            return {
                'type': 'bind',
                'source': source,
                'target': target,
                'read_only': readonly,
            }

        self.mounts = {
            'db': [
                bind(
                    case.values['SSD_DB_DIR'],
                    '/var/lib/postgresql/data',
                ),
                bind(
                    gate, '/run/homecloud/startup-gate.sh',
                    True,
                ),
                bind(
                    '/etc/homecloud/startup-db.gate',
                    '/run/homecloud/startup.gate',
                    True,
                ),
                bind(
                    '/proc/1/mountinfo',
                    '/run/homecloud/host-mountinfo',
                    True,
                ),
                bind('/dev', '/run/homecloud/dev', True),
                bind(
                    '/srv/db/.homecloud-db',
                    '/run/homecloud/volume-marker',
                    True,
                ),
            ],
            'backend': [
                bind(
                    case.values['HDD_STORAGE_DIR'],
                    '/storage',
                ),
                bind(
                    gate, '/run/homecloud/startup-gate.sh',
                    True,
                ),
                bind(
                    '/etc/homecloud/startup-backend.gate',
                    '/run/homecloud/startup.gate',
                    True,
                ),
                bind(
                    '/etc/homecloud/maintenance',
                    '/run/homecloud/maintenance',
                    True,
                ),
                bind(
                    '/proc/1/mountinfo',
                    '/run/homecloud/host-mountinfo',
                    True,
                ),
                bind('/dev', '/run/homecloud/dev', True),
                bind(
                    '/srv/data/.homecloud-backend',
                    '/run/homecloud/volume-marker',
                    True,
                ),
                bind(
                    '/var/lib/homecloud-update/inbox',
                    '/run/homecloud-update/inbox',
                ),
                bind(
                    '/var/lib/homecloud-update/status',
                    '/run/homecloud-update/status',
                    True,
                ),
            ],
            'frontend': [],
            'ingress': [
                bind(
                    str(case.project / 'deploy/ingress/default.conf.template'),
                    '/etc/nginx/templates/default.conf.template',
                    True,
                ),
                bind(
                    '/srv/tls',
                    '/etc/nginx/tls',
                    True,
                ),
            ],
        }

        self.verified_mount_roles = set()
        self.overrides = {}
        self.verified_roles = set()

    def response(self, args, output):
        self.readonly_calls.append(args)
        return subprocess.CompletedProcess(
            args, 0, stdout=output.encode()
        )

    def run(self, args, **kwargs):
        args = list(args)

        if 'pkeyutl' in args:
            return super().run(args, **kwargs)

        if 'compose' in args:
            index = max(
                i for i, value in enumerate(args)
                if value == '-f'
            ) + 2

            sub = args[index:]

            if sub == ['config', '--format', 'json']:
                result = {
                    'name': self.overrides.get(
                        'project',
                        self.case.values['COMPOSE_PROJECT_NAME'],
                    ),
                    'services': {
                        role: {
                            'image': self.images[role],
                            'platform': 'linux/amd64',
                            'volumes': self.overrides.get(
                                ('declared_mounts', role),
                                self.mounts[role],
                            ),
                        }
                        for role in self.roles
                    },
                }

                return self.response(
                    args, json.dumps(result)
                )

            if sub[:3] == ['ps', '--all', '-q']:
                role = sub[3]

                return self.response(
                    args,
                    self.overrides.get(
                        ('ps', role), self.ids[role]
                    ),
                )

            if sub[:2] == ['config', '--hash']:
                role = sub[2]
                self.hash_queries.append(role)
                if role == '*':
                    snapshot = len(self.hash_queries)
                    return self.response(args, self.overrides.get(
                        ('hash_batch', snapshot),
                        '\n'.join(name + ' ' + self.ids[name] for name in self.roles)))

                return self.response(
                    args, role + ' ' + self.ids[role]
                )

        if 'container' in args and 'inspect' in args:
            role = next(
                role for role in self.roles
                if self.ids[role] == args[-1]
            )

            if args[-2] == '{{json .Mounts}}':
                self.verified_mount_roles.add(role)

                mounts = [
                    {
                        'Type': item['type'],
                        'Source': item['source'],
                        'Destination': item['target'],
                        'RW': not item['read_only'],
                    }
                    for item in self.mounts[role]
                ]

                return self.response(
                    args,
                    json.dumps(self.overrides.get(
                        ('actual_mounts', role), mounts
                    )),
                )

            labels = {
                'com.docker.compose.project':
                    self.case.values['COMPOSE_PROJECT_NAME'],
                'com.docker.compose.service': role,
                'com.docker.compose.oneoff': 'False',
                'com.docker.compose.project.working_dir':
                    str(self.case.project),
                'com.docker.compose.project.config_files':
                    ','.join(
                        str(self.case.project / name)
                        for name in worker.RELEASE_COMPOSE_FILES
                    ),
                'com.docker.compose.config-hash':
                    self.ids[role],
            }

            labels.update(
                self.overrides.get(('labels', role), {})
            )

            fields = [
                self.ids[role],
                json.dumps(labels),
                self.overrides.get(
                    ('reference', role), self.images[role]
                ),
                self.local_ids[role],
                self.overrides.get(
                    ('state', role),
                    'running healthy false false',
                ),
            ]

            return self.response(args, '\n'.join(fields))

        if 'image' in args and 'inspect' in args:
            role = next(
                role for role in self.roles
                if self.images[role] == args[-1]
            )

            self.verified_roles.add(role)

            return self.response(
                args,
                self.overrides.get(
                    ('local', role),
                    self.local_ids[role] + ' linux/amd64',
                ),
            )

        return super().run(args, **kwargs)


class RecoveryIdentityTests(WorkerCase):
    def prepare_identity(self):
        self.write_installed_lock(tag='v1.1.0')

        self.values = {
            key: 'fixture'
            for key in worker.RECOVERY_RUNTIME_KEYS
        }

        self.values.update({
            'COMPOSE_PROJECT_NAME': 'homecloud-user',
            'SSD_DB_DIR': '/srv/db/postgres',
            'HDD_STORAGE_DIR': '/srv/data/storage',
            'UPDATE_CHANNEL': 'release',
            'PUBLIC_HOST': 'cloud.example.com',
            'PUBLIC_HTTPS_PORT': '443',
            'UPDATE_ADMIN_USER_ID': '1',
            'UPDATE_INSTALL_BRIDGE_ENABLED': 'false',
            'UPDATE_RELEASE_PUBLIC_KEY': PUBLIC_B64,
            'RELEASE_BACKEND_IMAGE': OLD_BACKEND,
            'RELEASE_FRONTEND_IMAGE': OLD_FRONTEND,
        })

        self.write_values()

    def write_values(self):
        self.env_path.write_text(
            ''.join(
                key + '=' + value + chr(10)
                for key, value in self.values.items()
            )
        )
        self.env_path.chmod(0o600)

    def assert_refused(self, reason):
        deps = RecoveryDeps(self)
        before = self.env_path.read_bytes()

        with self.assertRaisesRegex(
            worker.Refusal, reason
        ):
            worker.recovery_admission(deps)

        self.assertEqual(deps.compose_calls, [])
        self.assertEqual(
            self.env_path.read_bytes(), before
        )

    def test_valid_release_identity(self):
        self.prepare_identity()

        raw = self.env_path.read_bytes()

        self.assertTrue(raw.endswith(bytes((10,))))
        self.assertEqual(
            self.env_path.stat().st_gid,
            worker.ROOT_GID,
        )

        deps = RecoveryDeps(self)

        result = worker.recovery_admission(deps)

        self.assertEqual(result['channel'], 'release')
        self.assertEqual(result['project'], 'homecloud-user')
        self.assertEqual(
            result['deployment_commit'],
            result['installed_commit'],
        )

        self.assertEqual(
            set(result),
            {
                'channel', 'project',
                'deployment_commit', 'installed_commit',
                'manifest_sha256',
            },
        )

        self.assertEqual(deps.compose_calls, [])
        self.assertEqual(deps.http_calls, [])
        self.assertTrue(deps.readonly_calls)

    def test_test_channel_refused(self):
        self.prepare_identity()
        self.values['UPDATE_CHANNEL'] = 'test'
        self.write_values()
        self.assert_refused('Recovery requires RELEASE channel')

    def test_share_policy_runtime_contract(self):
        self.prepare_identity()
        self.values.update({
            'SHARE_MIME_POLICY': 'allowlist',
            'ALLOWED_SHARE_MIME_TYPES': "'application/x-test$+json,text/plain'",
            'MAX_SHARE_SIZE': '104857600',
            'MAX_PUBLIC_ARCHIVE_BYTES': '53687091200',
        })
        self.write_values()

        worker.recovery_admission(RecoveryDeps(self))

        values = worker.read_runtime_values(worker.load_config())
        self.assertEqual(
            values['ALLOWED_SHARE_MIME_TYPES'],
            'application/x-test$+json,text/plain',
        )
        self.assertEqual(values['MAX_SHARE_SIZE'], '104857600')

    def test_invalid_share_policy_runtime_refused(self):
        for invalid in (
            {'SHARE_MIME_POLICY': ''},
            {'SHARE_MIME_POLICY': 'allowlist'},
            {'SHARE_MIME_POLICY': 'all',
             'ALLOWED_SHARE_MIME_TYPES': 'text/plain'},
            {'ALLOWED_SHARE_MIME_TYPES': 'text/*'},
            {'ALLOWED_SHARE_MIME_TYPES': 'application/x-$VALUE'},
            {'MAX_SHARE_SIZE': '0'},
            {'MAX_SHARE_SIZE': '9007199254740992'},
            {'MAX_PUBLIC_ARCHIVE_BYTES': '1e10'},
        ):
            with self.subTest(invalid=invalid):
                self.prepare_identity()
                self.values.update(invalid)
                self.write_values()
                self.assert_refused('invalid recovery runtime environment')

    def test_share_policy_migration_approval_binding(self):
        self.prepare_identity()

        raw = self.env_path.read_bytes()
        previous = 'a' * 64
        candidate = 'b' * 64

        path = self.config_path.parent / 'share-policy-migration.json'

        with self.assertRaisesRegex(
            worker.Refusal, 'explicit share policy migration approval required',
        ):
            worker.read_share_policy_migration_choice(
                previous, candidate, raw,
            )

        approval = {
            'format': 'homecloud-share-policy-migration-v1',
            'previous': previous,
            'candidate': candidate,
            'runtime_sha256': hashlib.sha256(raw).hexdigest(),
            'choice': 'preserve',
        }

        def write_approval(value):
            path.write_text(json.dumps(value))
            path.chmod(0o600)

        write_approval(approval)

        self.assertEqual(
            worker.read_share_policy_migration_choice(
                previous, candidate, raw,
            ),
            'preserve',
        )

        for old, new, runtime in (
            ('c' * 64, candidate, raw),
            (previous, 'c' * 64, raw),
            (previous, candidate, raw + b'# changed\n'),
        ):
            with self.assertRaises(worker.Refusal):
                worker.read_share_policy_migration_choice(
                    old, new, runtime,
                )

        for invalid in (
            {**approval, 'choice': 'unknown'},
            {**approval, 'extra': True},
        ):
            write_approval(invalid)
            with self.assertRaises(worker.Refusal):
                worker.read_share_policy_migration_choice(
                    previous, candidate, raw,
                )

        write_approval(approval)
        path.chmod(0o644)

        with self.assertRaises(worker.Refusal):
            worker.read_share_policy_migration_choice(
                previous, candidate, raw,
            )

    def test_share_policy_runtime_preserves_unrelated_bytes(self):
        raw = (
            b'# original runtime\n'
            b'OTHER_KEY=keep\n'
            b'JWT_SECRET=fixture-secret\n'
            b"ALLOWED_SHARE_MIME_TYPES='application/x-test$+json,text/plain'\n"
            b'MAX_SHARE_SIZE=00042\n'
        )

        expected = worker.share_policy_values(
            worker.parse_runtime_values(raw)
        )

        target = {
            'SHARE_MIME_POLICY': 'allowlist',
            'ALLOWED_SHARE_MIME_TYPES':
                'application/x-test$+json,text/plain',
            'MAX_SHARE_SIZE': '42',
        }

        result = worker.build_share_policy_runtime(
            raw, expected, target,
        )

        self.assertTrue(result.startswith(
            b'# original runtime\n'
            b'OTHER_KEY=keep\n'
            b'JWT_SECRET=fixture-secret\n'
        ))

        self.assertEqual(
            worker.share_policy_values(
                worker.parse_runtime_values(result)
            ),
            target,
        )

        self.assertIn(
            b"ALLOWED_SHARE_MIME_TYPES='application/x-test$+json,text/plain'\n",
            result,
        )

        with self.assertRaises(worker.Refusal):
            worker.build_share_policy_runtime(
                raw, {}, target,
            )

        with self.assertRaises(worker.Refusal):
            worker.build_share_policy_runtime(
                raw, expected, {'SHARE_MIME_POLICY': 'allowlist'},
            )

    def test_legacy_share_policy_requires_bound_approval(self):
        self.prepare_identity()

        config = worker.load_config()
        staged_path = self.env_path.with_name('staged.env')
        staged_path.write_bytes(self.env_path.read_bytes())
        staged_path.chmod(0o600)

        staged = dict(config, runtime_env=str(staged_path))
        previous = 'a' * 64
        candidate = {'manifest_sha256': 'b' * 64}

        rendered = {'services': {'backend': {
            'image': 'legacy-fixture', 'environment': {},
        }}}

        planner = mock.Mock()

        with (
            mock.patch.object(
                worker, 'live_share_policy', return_value={},
            ),
            mock.patch.object(
                worker, 'image_supports_share_policy', return_value=False,
            ),
            mock.patch.object(
                worker, 'load_signed_module',
                return_value={'plan_legacy_share_policy': planner},
            ),
        ):
            with self.assertRaisesRegex(
                worker.Refusal,
                'explicit share policy migration approval required',
            ):
                worker.verify_staged_share_policy(
                    config, object(), staged, candidate,
                    rendered, rendered, previous=previous,
                )

        planner.assert_not_called()
        self.assertEqual(
            staged_path.read_bytes(), self.env_path.read_bytes(),
        )

    def test_approved_legacy_policy_staging_and_preflight(self):
        self.prepare_identity()

        config = worker.load_config()
        raw = self.env_path.read_bytes()

        staged_path = self.env_path.with_name('staged.env')
        staged_path.write_bytes(raw)
        staged_path.chmod(0o600)

        staged = dict(config, runtime_env=str(staged_path))
        previous = 'a' * 64
        candidate = {'manifest_sha256': 'b' * 64}

        approval = self.config_path.parent / 'share-policy-migration.json'

        approval.write_text(json.dumps({
            'format': 'homecloud-share-policy-migration-v1',
            'previous': previous,
            'candidate': candidate['manifest_sha256'],
            'runtime_sha256': hashlib.sha256(raw).hexdigest(),
            'choice': 'preserve',
        }))
        approval.chmod(0o600)

        target = {
            'SHARE_MIME_POLICY': 'allowlist',
            'ALLOWED_SHARE_MIME_TYPES': 'text/plain',
        }

        old_render = {'services': {'backend': {
            'image': 'legacy-fixture', 'environment': {},
        }}}

        new_render = {
            'name': 'homecloud-user',
            'networks': {'app_network': {
                'name': 'homecloud-user_app_network',
            }},
            'services': {'backend': {
                'image': 'candidate-fixture',
                'environment': {
                    **target,
                    'DATABASE_URL': 'postgres://fixture:fixture@db:5432/homecloud',
                },
            }},
        }

        planner = mock.Mock(return_value=target)
        deps = mock.Mock()

        with (
            mock.patch.object(
                worker, 'live_share_policy', return_value={},
            ),
            mock.patch.object(
                worker, 'image_supports_share_policy', return_value=False,
            ),
            mock.patch.object(
                worker, 'load_signed_module',
                return_value={'plan_legacy_share_policy': planner},
            ),
            mock.patch.object(
                worker, 'render_release', return_value=new_render,
            ),
        ):
            result = worker.verify_staged_share_policy(
                config, deps, staged, candidate,
                old_render, old_render, previous=previous,
            )

        self.assertEqual(result, new_render)
        planner.assert_called_once_with({}, 'preserve')
        self.assertEqual(self.env_path.read_bytes(), raw)
        self.assertEqual(staged['share_policy_source'], {})
        self.assertEqual(staged['share_policy_target'], target)

        deps.run.return_value = mock.Mock(
            returncode=0,
            stdout=b'{"status":"compatible","checked":1,"affectedShareIds":[]}',
        )

        refs = {'backend': 'candidate-fixture'}

        with (
            mock.patch.object(
                worker, 'image_supports_share_policy', return_value=True,
            ),
            mock.patch.object(
                worker, 'render_release', return_value=new_render,
            ),
        ):
            worker.qualify_public_share_links(
                config, deps, staged, refs,
            )

            deps.run.assert_called_once()
            self.assertEqual(
                deps.run.call_args.kwargs['env']['SHARE_MIME_POLICY'],
                'allowlist',
            )

            deps.run.reset_mock()
            self.env_path.write_bytes(raw + b'# unexpected drift\n')

            with self.assertRaisesRegex(
                worker.Refusal,
                'public share runtime changed after staging',
            ):
                worker.qualify_public_share_links(
                    config, deps, staged, refs,
                )

            deps.run.assert_not_called()

    def test_unknown_runtime_key_refused(self):
        self.prepare_identity()
        self.values['COMPOSE_FILE'] = '/foreign.yml'
        self.write_values()
        self.assert_refused('invalid recovery runtime environment')

    def test_duplicate_runtime_key_refused(self):
        self.prepare_identity()
        with self.env_path.open('a') as stream:
            stream.write('UPDATE_CHANNEL=release\n')
        self.assert_refused('invalid recovery runtime environment')

    def test_missing_runtime_key_refused(self):
        self.prepare_identity()
        del self.values['UPDATE_ADMIN_USER_ID']
        self.write_values()
        self.assert_refused('incomplete recovery runtime environment')

    def test_foreign_runtime_path_refused(self):
        self.prepare_identity()

        config = json.loads(
            self.config_path.read_text()
        )
        config['runtime_env'] = str(
            self.env_path.with_name('foreign.env')
        )
        self.config_path.write_text(json.dumps(config))
        self.assert_refused('unexpected recovery runtime path')

    def test_tampered_recovery_script_refused(self):
        self.prepare_identity()

        target = self.project / 'scripts/restore.sh'
        target.write_bytes(b'tampered')

        self.assert_refused('local deployment hash mismatch: scripts/restore.sh')

    def test_foreign_release_signature_refused(self):
        self.prepare_identity()

        self.proof_sig.write_text(
            openssl_sign(
                self.proof_lock.read_bytes(),
                FOREIGN_PRIVATE_DER,
            )
        )

        self.assert_refused('release signature does not verify')

    def test_foreign_runtime_key_refused(self):
        self.prepare_identity()

        self.values['UPDATE_RELEASE_PUBLIC_KEY'] = (
            base64.b64encode(b'foreign').decode()
        )

        self.write_values()
        self.assert_refused('recovery release key mismatch')

    def test_image_mismatch_refused(self):
        self.prepare_identity()

        self.values['RELEASE_BACKEND_IMAGE'] = (
            'ghcr.io/' + REPO
            + '/backend@sha256:' + 'f' * 64
        )

        self.write_values()
        self.assert_refused('runtime image references differ from installed lock')

    def test_database_migration_mismatch_refused(self):
        self.prepare_identity()

        deps = RecoveryDeps(self)
        deps.actual_migrations.append('UnexpectedMigration')

        with self.assertRaisesRegex(
            worker.Refusal,
            'actual database migrations differ from release lock',
        ):
            worker.recovery_admission(deps)

        self.assertEqual(deps.compose_calls, [])

    def test_pending_transaction_refused(self):
        self.prepare_identity()

        _, previous = make_lock(tag='v1.1.0')
        worker.create_journal('a' * 64, previous)

        self.assert_refused('unfinished updater transaction prevents recovery')
        self.assertTrue(worker.journal_exists())

    def test_maintenance_inhibitor_refused(self):
        self.prepare_identity()

        marker = self.maintenance / 'maintenance.inhibit'
        marker.write_bytes(b'preserve')

        self.assert_refused('unfinished maintenance')
        self.assertEqual(marker.read_bytes(), b'preserve')

    def test_literal_backslash_newline_refused(self):
        self.prepare_identity()

        raw = self.env_path.read_bytes()

        self.assertTrue(raw.endswith(bytes((10,))))

        self.env_path.write_bytes(
            raw[:-1] + bytes((92, 110))
        )

        self.assert_refused(
            'unsafe recovery runtime environment'
        )

    def test_all_four_services_verified(self):
        self.prepare_identity()

        deps = RecoveryDeps(self)

        worker.recovery_admission(deps)

        self.assertEqual(
            deps.verified_roles,
            {'db', 'backend', 'frontend', 'ingress'},
        )

        self.assertEqual(deps.compose_calls, [])

    def assert_service_refused(self, overrides, reason):
        deps = RecoveryDeps(self)
        deps.overrides.update(overrides)

        before = self.env_path.read_bytes()

        with self.assertRaisesRegex(worker.Refusal, reason):
            worker.recovery_admission(deps)

        self.assertEqual(deps.compose_calls, [])
        self.assertEqual(self.env_path.read_bytes(), before)

        # No migration SQL may run against a foreign deployment.
        self.assertFalse(any(
            call and call[0] == 'exec'
            for call in deps.readonly_calls
        ))

        descriptors = worker.acquire_operation_locks()
        worker.release_operation_locks(descriptors)

    def test_rendered_compose_project_mismatch(self):
        self.prepare_identity()

        self.assert_service_refused(
            {'project': 'foreign-project'},
            'recovery Compose project mismatch',
        )

    def test_foreign_container_labels_refused(self):
        self.prepare_identity()

        cases = {
            'com.docker.compose.project': 'foreign-project',
            'com.docker.compose.service': 'foreign-service',
            'com.docker.compose.oneoff': 'True',
            'com.docker.compose.project.working_dir': '/foreign',
            'com.docker.compose.project.config_files': '/foreign.yml',
        }

        for role in ('db', 'backend', 'frontend', 'ingress'):
            for key, value in cases.items():
                with self.subTest(role=role, key=key):
                    self.assert_service_refused(
                        {('labels', role): {key: value}},
                        'recovery Compose label mismatch',
                    )

    def test_foreign_config_hash_refused(self):
        self.prepare_identity()

        for role in ('db', 'backend', 'frontend', 'ingress'):
            with self.subTest(role=role):
                self.assert_service_refused(
                    {('labels', role): {
                        'com.docker.compose.config-hash': 'f' * 64,
                    }},
                    'recovery Compose hash mismatch',
                )

    def test_missing_duplicate_or_shared_container_refused(self):
        self.prepare_identity()

        for output in (
            '',
            '1' * 64 + '\n' + '2' * 64,
            '1' * 64,
        ):
            with self.subTest(output=output):
                self.assert_service_refused(
                    {('ps', 'backend'): output},
                    'expected exactly one recovery container',
                )

    def test_foreign_db_or_ingress_reference_refused(self):
        self.prepare_identity()

        for role in ('db', 'ingress'):
            with self.subTest(role=role):
                self.assert_service_refused(
                    {('reference', role): 'foreign:latest'},
                    'recovery container image reference mismatch',
                )

    def test_wrong_local_image_or_architecture_refused(self):
        self.prepare_identity()

        for role in ('db', 'backend', 'frontend', 'ingress'):
            for output in (
                'sha256:' + 'f' * 64 + ' linux/amd64',
                'sha256:' + RecoveryDeps(self).ids[role] + ' linux/arm64',
            ):
                with self.subTest(role=role, output=output):
                    self.assert_service_refused(
                        {('local', role): output},
                        'recovery local image identity mismatch',
                    )

    def test_unhealthy_or_paused_service_refused(self):
        self.prepare_identity()

        for role in ('db', 'backend', 'frontend', 'ingress'):
            for state in (
                'running unhealthy false false',
                'running healthy false true',
                'restarting unhealthy true false',
            ):
                with self.subTest(role=role, state=state):
                    self.assert_service_refused(
                        {('state', role): state},
                        'recovery container is not healthy',
                    )


    def actual_mounts(self, role):
        deps = RecoveryDeps(self)

        return [
            {
                'Type': item['type'],
                'Source': item['source'],
                'Destination': item['target'],
                'RW': not item['read_only'],
            }
            for item in deps.mounts[role]
        ]

    def test_all_four_mount_contracts_verified(self):
        self.prepare_identity()

        deps = RecoveryDeps(self)

        worker.recovery_admission(deps)

        self.assertEqual(
            deps.verified_mount_roles,
            {'db', 'backend', 'frontend', 'ingress'},
        )

        self.assertEqual(deps.compose_calls, [])

    def test_foreign_data_bind_refused(self):
        self.prepare_identity()

        for role in ('db', 'backend'):
            with self.subTest(role=role):
                mounts = self.actual_mounts(role)
                mounts[0]['Source'] = '/foreign/data'

                self.assert_service_refused(
                    {('actual_mounts', role): mounts},
                    'actual recovery mount mismatch',
                )

    def test_missing_and_extra_mounts_refused(self):
        self.prepare_identity()

        for role in ('db', 'backend', 'ingress'):
            with self.subTest(role=role):
                mounts = self.actual_mounts(role)

                self.assert_service_refused(
                    {('actual_mounts', role): mounts[:-1]},
                    'actual recovery mount mismatch',
                )

        for role in ('db', 'backend', 'frontend', 'ingress'):
            with self.subTest(role=role):
                mounts = self.actual_mounts(role)

                mounts.append({
                    'Type': 'bind',
                    'Source': '/foreign',
                    'Destination': '/unexpected',
                    'RW': True,
                })

                self.assert_service_refused(
                    {('actual_mounts', role): mounts},
                    'actual recovery mount mismatch',
                )

    def test_writable_startup_gate_refused(self):
        self.prepare_identity()

        for role in ('db', 'backend'):
            with self.subTest(role=role):
                mounts = self.actual_mounts(role)

                gate = next(
                    item for item in mounts
                    if item['Destination']
                    == '/run/homecloud/startup-gate.sh'
                )

                gate['RW'] = True

                self.assert_service_refused(
                    {('actual_mounts', role): mounts},
                    'actual recovery mount mismatch',
                )

    def test_writable_maintenance_bind_refused(self):
        self.prepare_identity()

        mounts = self.actual_mounts('backend')

        marker = next(
            item for item in mounts
            if item['Destination']
            == '/run/homecloud/maintenance'
        )

        marker['RW'] = True

        self.assert_service_refused(
            {('actual_mounts', 'backend'): mounts},
            'actual recovery mount mismatch',
        )

    def test_critical_declared_bind_mismatch_refused(self):
        self.prepare_identity()

        for role in ('db', 'backend'):
            with self.subTest(role=role):
                declared = RecoveryDeps(self).mounts[role]
                declared[0]['source'] = '/foreign/data'

                actual = self.actual_mounts(role)
                actual[0]['Source'] = '/foreign/data'

                self.assert_service_refused(
                    {
                        ('declared_mounts', role): declared,
                        ('actual_mounts', role): actual,
                    },
                    'critical recovery mount mismatch',
                )

    def test_named_volume_refused(self):
        self.prepare_identity()

        mounts = self.actual_mounts('db')
        mounts[0]['Type'] = 'volume'

        self.assert_service_refused(
            {('actual_mounts', 'db'): mounts},
            'unsupported actual recovery mount',
        )

    def test_duplicate_mount_target_refused(self):
        self.prepare_identity()

        mounts = self.actual_mounts('backend')
        mounts.append(dict(mounts[0]))

        self.assert_service_refused(
            {('actual_mounts', 'backend'): mounts},
            'duplicate actual recovery mount',
        )

    def test_overlapping_data_directories_refused(self):
        self.prepare_identity()

        self.values['HDD_STORAGE_DIR'] = (
            self.values['SSD_DB_DIR'] + '/storage'
        )
        self.write_values()

        self.assert_refused(
            'overlapping recovery data directories'
        )



class RecoveryWindowTests(WorkerCase):
    prepare_identity = RecoveryIdentityTests.prepare_identity
    write_values = RecoveryIdentityTests.write_values
    def test_window_preserves_both_locks_across_child(self):
        self.prepare_identity()

        child = """
import fcntl
import os
import sys

for number, path in zip(sys.argv[1::2], sys.argv[2::2]):
    fd = int(number)
    opened = os.fstat(fd)
    visible = os.stat(path)

    assert (opened.st_dev, opened.st_ino) == (
        visible.st_dev, visible.st_ino
    )

    contender = os.open(path, os.O_RDWR)
    try:
        try:
            fcntl.flock(
                contender, fcntl.LOCK_EX | fcntl.LOCK_NB
            )
        except BlockingIOError:
            pass
        else:
            raise AssertionError("Operation lock not held")
    finally:
        os.close(contender)

    # Must own the inherited OFD, not merely a busy path.
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)

print("RECOVERY_CHILD_LOCKS_PASS")
"""

        paths = (
            self.maintenance / 'release-operation.lock',
            self.base / 'status' / 'install.lock',
        )

        deps = RecoveryDeps(self)

        with worker.recovery_operation_window(deps) as admitted:
            identity, descriptors, environment = admitted

            self.assertEqual(identity['channel'], 'release')
            self.assertEqual(len(descriptors), 2)

            for fd in descriptors:
                self.assertFalse(os.get_inheritable(fd))

            arguments = [
                sys.executable, '-B', '-c', child,
            ]

            for fd, path in zip(descriptors, paths):
                arguments.extend((str(fd), str(path)))

            result = subprocess.run(
                arguments,
                pass_fds=tuple(descriptors),
                capture_output=True,
                text=True,
                timeout=10,
            )

            self.assertEqual(
                result.returncode, 0, result.stderr
            )

            self.assertEqual(
                result.stdout.strip(),
                'RECOVERY_CHILD_LOCKS_PASS',
            )

            # The parent must still own the window after
            # its child exits.
            with self.assertRaises(BlockingIOError):
                worker.acquire_release_operation_lock()

            with self.assertRaises(BlockingIOError):
                worker.acquire_lock()

        # Both locks must be released after context exit.
        descriptors = worker.acquire_operation_locks()
        worker.release_operation_locks(descriptors)

        self.assertEqual(deps.compose_calls, [])

    def test_window_releases_locks_after_body_failure(self):
        self.prepare_identity()

        with self.assertRaisesRegex(
            RuntimeError, 'synthetic operation failure'
        ):
            with worker.recovery_operation_window(
                RecoveryDeps(self)
            ):
                raise RuntimeError(
                    'synthetic operation failure'
                )

        descriptors = worker.acquire_operation_locks()
        worker.release_operation_locks(descriptors)

    def test_failed_admission_never_enters_window(self):
        self.prepare_identity()

        self.values['UPDATE_CHANNEL'] = 'test'
        self.write_values()

        with self.assertRaisesRegex(
            worker.Refusal,
            'Recovery requires RELEASE channel',
        ):
            with worker.recovery_operation_window(
                RecoveryDeps(self)
            ):
                self.fail("Unqualified window entered")

        descriptors = worker.acquire_operation_locks()
        worker.release_operation_locks(descriptors)



    def test_child_environment_is_exact_and_contains_no_secrets(self):
        self.prepare_identity()

        pollution = {
            'DOCKER_HOST': 'ssh://foreign',
            'DOCKER_CONTEXT': 'foreign',
            'DOCKER_CONFIG': '/foreign',
            'COMPOSE_FILE': '/foreign.yml',
            'COMPOSE_PROJECT_NAME': 'foreign',
            'COMPOSE_ENV_FILES': '/foreign.env',
            'PYTHONPATH': '/foreign/python',
            'BASH_ENV': '/foreign/bash',
            'HOMECLOUD_ENV_FILE': '/foreign/recovery.env',
            'BACKUP_DIR': '/foreign/backup',
            'SKIP_RECONCILE': '1',
            'DB_PASSWORD': 'ambient-secret',
            'JWT_SECRET': 'ambient-jwt',
        }

        self.values['DB_PASSWORD'] = 'synthetic-db-secret'
        self.values['JWT_SECRET'] = 'synthetic-jwt-secret'
        self.write_values()

        deps = RecoveryDeps(self)

        with mock.patch.dict(os.environ, pollution):
            with worker.recovery_operation_window(deps) as admitted:
                identity, descriptors, environment = admitted

                expected = {
                    'PATH': '/usr/sbin:/usr/bin:/sbin:/bin',
                    'HOME': '/root',
                    'LC_ALL': 'C',
                    'PYTHONDONTWRITEBYTECODE': '1',
                    'HOMECLOUD_CONFIG_MODE': 'user-recovery-v1',
                    'HOMECLOUD_RECOVERY_ROOT': str(self.project),
                    'HOMECLOUD_RECOVERY_RUNTIME_ENV':
                        str(self.env_path),
                    'HOMECLOUD_RECOVERY_RUNTIME_SHA256':
                        hashlib.sha256(
                            self.env_path.read_bytes()
                        ).hexdigest(),
                    'HOMECLOUD_RECOVERY_PROJECT':
                        'homecloud-user',
                    'HOMECLOUD_RECOVERY_MANIFEST_SHA256':
                        identity['manifest_sha256'],
                    'HOMECLOUD_RECOVERY_OPERATION_FD':
                        str(descriptors[0]),
                    'HOMECLOUD_RECOVERY_INSTALL_FD':
                        str(descriptors[1]),
                }

                self.assertEqual(environment, expected)

                for key in pollution:
                    self.assertNotIn(key, environment)

                for secret in (
                    'ambient-secret',
                    'ambient-jwt',
                    'synthetic-db-secret',
                    'synthetic-jwt-secret',
                ):
                    self.assertNotIn(secret, repr(environment))

        self.assertEqual(deps.compose_calls, [])

    def test_real_child_receives_only_verified_environment(self):
        self.prepare_identity()

        probe = """
import hashlib
import json
import os
from pathlib import Path

env = dict(os.environ)

path = Path(env['HOMECLOUD_RECOVERY_RUNTIME_ENV'])

assert hashlib.sha256(path.read_bytes()).hexdigest() == (
    env['HOMECLOUD_RECOVERY_RUNTIME_SHA256']
)

for key in (
    'HOMECLOUD_RECOVERY_OPERATION_FD',
    'HOMECLOUD_RECOVERY_INSTALL_FD',
):
    os.fstat(int(env[key]))

print(json.dumps(env, sort_keys=True))
"""

        with worker.recovery_operation_window(
            RecoveryDeps(self)
        ) as admitted:
            identity, descriptors, environment = admitted

            result = subprocess.run(
                [sys.executable, '-I', '-B', '-S', '-c', probe],
                env=environment,
                cwd=self.project,
                pass_fds=descriptors,
                capture_output=True,
                text=True,
                timeout=10,
            )

            self.assertEqual(
                result.returncode, 0, result.stderr
            )

            actual = json.loads(result.stdout)

            # macOS can add CoreFoundation encoding metadata
            # during interpreter startup. No other additions
            # are permitted, including on macOS.
            if sys.platform == 'darwin':
                if '__CF_USER_TEXT_ENCODING' in actual:
                    self.assertNotIn(
                        '__CF_USER_TEXT_ENCODING', environment
                    )

                    metadata = actual.pop(
                        '__CF_USER_TEXT_ENCODING'
                    )

                    self.assertRegex(
                        metadata,
                        r'\A0x[0-9a-fA-F]+:0x[0-9a-fA-F]+:0x[0-9a-fA-F]+\Z',
                    )

            self.assertEqual(
                set(actual) - set(environment),
                set(),
                'Unexpected child environment keys',
            )

            self.assertEqual(
                set(environment) - set(actual),
                set(),
                'Missing child environment keys',
            )

            self.assertEqual(actual, environment)

            with self.assertRaises(BlockingIOError):
                worker.acquire_release_operation_lock()

            with self.assertRaises(BlockingIOError):
                worker.acquire_lock()

    def test_runtime_change_during_admission_is_refused(self):
        self.prepare_identity()

        original = worker.verify_database_migrations

        def changed_runtime(config, deps, installed):
            original(config, deps, installed)

            self.values['JWT_SECRET'] = 'changed-secret'
            self.write_values()

        deps = RecoveryDeps(self)

        with mock.patch.object(
            worker,
            'verify_database_migrations',
            side_effect=changed_runtime,
        ):
            with self.assertRaisesRegex(
                worker.Refusal,
                'recovery runtime changed during admission',
            ):
                with worker.recovery_operation_window(deps):
                    self.fail("Changed runtime was admitted")

        self.assertEqual(deps.compose_calls, [])

        descriptors = worker.acquire_operation_locks()
        worker.release_operation_locks(descriptors)

    def test_public_admission_does_not_expose_environment(self):
        self.prepare_identity()

        result = worker.recovery_admission(
            RecoveryDeps(self)
        )

        self.assertEqual(
            set(result),
            {
                'channel',
                'project',
                'deployment_commit',
                'installed_commit',
                'manifest_sha256',
            },
        )



    def test_handoff_reserves_shell_descriptors(self):
        self.prepare_identity()

        probe = """
import fcntl
import os

for key in (
    'HOMECLOUD_RECOVERY_OPERATION_FD',
    'HOMECLOUD_RECOVERY_INSTALL_FD',
):
    fd = int(os.environ[key])
    assert fd >= 10
    os.fstat(fd)
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)

print('RESERVED_DESCRIPTOR_PASS')
"""

        with worker.recovery_operation_window(
            RecoveryDeps(self)
        ) as admitted:
            _, descriptors, environment = admitted

            self.assertEqual(len(descriptors), 2)

            self.assertTrue(
                all(fd >= 10 for fd in descriptors)
            )

            result = subprocess.run(
                [
                    '/bin/bash', '-c',
                    'exec 8</dev/null; exec 9</dev/null; '
                    'exec "$1" -I -B -S -c "$2"',
                    'recovery-test', sys.executable, probe,
                ],
                env=environment,
                pass_fds=descriptors,
                capture_output=True,
                text=True,
                timeout=10,
            )

            self.assertEqual(
                result.returncode, 0, result.stderr
            )

            self.assertEqual(
                result.stdout.strip(),
                'RESERVED_DESCRIPTOR_PASS',
            )

        for fd in descriptors:
            with self.assertRaises(OSError):
                os.fstat(fd)

        locks = worker.acquire_operation_locks()
        worker.release_operation_locks(locks)

    def test_partial_handoff_failure_releases_descriptors(self):
        self.prepare_identity()

        real_fcntl = worker.fcntl.fcntl
        duplicates = []

        def fail_second(fd, operation, *arguments):
            if operation != worker.fcntl.F_DUPFD_CLOEXEC:
                return real_fcntl(
                    fd, operation, *arguments
                )

            if duplicates:
                raise OSError('synthetic duplication failure')

            duplicated = real_fcntl(
                fd, operation, *arguments
            )

            duplicates.append(duplicated)
            return duplicated

        with mock.patch.object(
            worker.fcntl,
            'fcntl',
            side_effect=fail_second,
        ):
            with self.assertRaisesRegex(
                OSError, 'synthetic duplication failure'
            ):
                with worker.recovery_operation_window(
                    RecoveryDeps(self)
                ):
                    self.fail('Unexpected admitted window')

        self.assertEqual(len(duplicates), 1)

        with self.assertRaises(OSError):
            os.fstat(duplicates[0])

        locks = worker.acquire_operation_locks()
        worker.release_operation_locks(locks)



    def test_backup_probe_launch_contract(self):
        self.prepare_identity()

        with worker.recovery_operation_window(
            RecoveryDeps(self)
        ) as admitted:
            identity, descriptors, environment = admitted

            response = {
                'format': 'homecloud-user-backup-probe-v1',
                'manifest_sha256':
                    identity['manifest_sha256'],
            }

            def launch(args, **kwargs):
                self.assertEqual(args, [
                    '/usr/bin/python3',
                    '-B', '-E', '-s', '-S',
                    str(
                        self.project
                        / 'scripts/backup-production.py'
                    ),
                    'probe-user-backup',
                ])

                self.assertEqual(
                    kwargs['env'], environment
                )

                self.assertEqual(
                    kwargs['cwd'], str(self.project)
                )

                self.assertEqual(
                    kwargs['pass_fds'], descriptors
                )

                self.assertEqual(
                    kwargs['stdin'], subprocess.DEVNULL
                )

                self.assertTrue(
                    all(fd >= 10 for fd in descriptors)
                )

                for fd in descriptors:
                    os.fstat(fd)

                with self.assertRaises(BlockingIOError):
                    worker.acquire_release_operation_lock()

                with self.assertRaises(BlockingIOError):
                    worker.acquire_lock()

                return subprocess.CompletedProcess(
                    args, 0,
                    json.dumps(response).encode(),
                    b'',
                )

            with mock.patch.object(
                worker.subprocess, 'run',
                side_effect=launch,
            ) as runner:
                self.assertEqual(
                    worker.run_backup_admission_probe(
                        environment, descriptors
                    ),
                    response,
                )

                runner.assert_called_once()

    def test_backup_probe_rejects_invalid_responses(self):
        self.prepare_identity()

        with worker.recovery_operation_window(
            RecoveryDeps(self)
        ) as admitted:
            _, descriptors, environment = admitted

            cases = (
                (
                    1, b'',
                    'backup coordinator admission refused',
                ),
                (
                    0, b'not-json',
                    'invalid backup coordinator admission response',
                ),
                (
                    0, b'{}',
                    'backup coordinator identity mismatch',
                ),
                (
                    0, json.dumps({
                        'format':
                            'homecloud-user-backup-probe-v1',
                        'manifest_sha256': '0' * 64,
                    }).encode(),
                    'backup coordinator identity mismatch',
                ),
            )

            for code, output, reason in cases:
                with self.subTest(code=code, reason=reason):
                    with mock.patch.object(
                        worker.subprocess, 'run',
                        return_value=subprocess.CompletedProcess(
                            [], code, output, b'synthetic-secret'
                        ),
                    ):
                        with self.assertRaisesRegex(
                            worker.Refusal, reason
                        ) as caught:
                            worker.run_backup_admission_probe(
                                environment, descriptors
                            )

                        self.assertNotIn(
                            'synthetic-secret',
                            str(caught.exception),
                        )

    def test_backup_probe_never_runs_after_failed_admission(self):
        self.prepare_identity()

        self.values['UPDATE_CHANNEL'] = 'test'
        self.write_values()

        with mock.patch.object(
            worker, 'run_backup_admission_probe'
        ) as probe:
            with self.assertRaisesRegex(
                worker.Refusal,
                'Recovery requires RELEASE channel',
            ):
                worker.recovery_backup_probe(
                    RecoveryDeps(self)
                )

            probe.assert_not_called()

        locks = worker.acquire_operation_locks()
        worker.release_operation_locks(locks)


class InstallTests(WorkerCase):
    def test_tampered_local_deployment_blocks_update(self):
        self.write_env()
        self.write_installed_lock()
        before = self.read_env()

        (self.project / 'deploy/linux/startup-gate.sh').write_bytes(
            b'tampered')

        _, _, deps = self.candidate_deps()

        with self.assertRaisesRegex(
            worker.Refusal, 'local deployment hash mismatch'
        ):
            worker.install(deps)

        self.assertEqual(self.read_env(), before)
        self.assertEqual(deps.compose_calls, [])
        self.assertEqual(self.read_status()['status'], 'STOP')
        self.assertEqual(self.read_status()['reasonCode'], 'DEPLOYMENT_INTEGRITY')

    def test_extra_deployment_file_blocks_update(self):
        self.write_env()
        self.write_installed_lock()
        (self.project / '.env').write_text('unexpected=value')

        _, _, deps = self.candidate_deps()

        with self.assertRaisesRegex(
            worker.Refusal, 'unexpected deployment path'
        ):
            worker.install(deps)

        self.assertEqual(deps.compose_calls, [])
        self.assertEqual(self.read_status()['status'], 'STOP')

    def test_changed_signed_deployment_blocks_image_update(self):
        self.write_env()
        self.write_installed_lock()
        before = self.read_env()

        sources = fixture_deployment_hashes()
        sources['deploy/linux/startup-gate.sh'] = 'f' * 64

        lock, payload = make_lock(source_files=sources)

        self.write_request(lock['manifest_sha256'])

        deps = FakeDeps(github_routes(
            payload, openssl_sign(payload)))

        with self.assertRaisesRegex(
            worker.Refusal, 'manual deployment update required'
        ):
            worker.install(deps)

        self.assertEqual(self.read_env(), before)
        self.assertEqual(deps.compose_calls, [])
        self.assertEqual(self.read_status()['status'], 'STOP')
        self.assertEqual(self.read_status()['reasonCode'], 'INCOMPATIBLE_DEPLOYMENT')

    def test_installer_only_changes_allow_image_update(self):
        self.write_env()
        self.write_installed_lock()

        sources = fixture_deployment_hashes()
        sources['deploy/user/install.sh'] = 'f' * 64

        lock, payload = make_lock(source_files=sources)

        self.write_request(lock['manifest_sha256'])

        deps = FakeDeps(github_routes(
            payload, openssl_sign(payload)))

        worker.install(deps)

        self.assertEqual(self.read_status()['status'], 'INSTALLED')
        self.assertEqual(
            [call[0] for call in deps.compose_calls],
            ['pull', 'up'],
        )

    def test_stable_version_is_newer_than_beta(self):
        self.assertGreater(
            worker.version_key('v1.2.0'),
            worker.version_key('v1.2.0-beta.99'),
        )
        self.assertGreater(
            worker.version_key('v1.2.0-beta.10'),
            worker.version_key('v1.2.0-beta.9'),
        )

    def test_changed_migration_contents_refused(self):
        self.write_env()
        self.write_installed_lock()

        sources = fixture_deployment_hashes()
        sources[
            'backend/src/migrations/20260101000000Init.ts'
        ] = 'f' * 64

        lock, payload = make_lock(source_files=sources)
        self.write_request(lock['manifest_sha256'])

        deps = FakeDeps(github_routes(
            payload, openssl_sign(payload)))

        with self.assertRaisesRegex(
            worker.Refusal, 'migration contents differ'
        ):
            worker.install(deps)

        self.assertEqual(deps.compose_calls, [])
        self.assertFalse(worker.journal_exists())

    def test_actual_database_schema_mismatch_refused(self):
        self.write_env()
        self.write_installed_lock()

        _, _, deps = self.candidate_deps()
        deps.actual_migrations.append('UnexpectedMigration')

        with self.assertRaisesRegex(
            worker.Refusal, 'actual database migrations differ'
        ):
            worker.install(deps)

        self.assertEqual(deps.compose_calls, [])
        self.assertFalse(worker.journal_exists())

    def test_runtime_digest_mismatch_refused(self):
        self.write_env(
            backend_ref='ghcr.io/' + REPO +
            '/backend@sha256:' + 'f' * 64
        )
        self.write_installed_lock()

        _, _, deps = self.candidate_deps()

        with self.assertRaisesRegex(
            worker.Refusal, 'runtime image references differ'
        ):
            worker.install(deps)

        self.assertEqual(deps.compose_calls, [])

    def test_running_container_identity_mismatch_refused(self):
        self.write_env()
        self.write_installed_lock()

        _, _, deps = self.candidate_deps()
        deps.inspected_image_override = 'foreign/image:latest'

        with self.assertRaisesRegex(
            worker.Refusal, 'unexpected running image'
        ):
            worker.install(deps)

        self.assertEqual(deps.compose_calls, [])

    def test_duplicate_environment_key_refused(self):
        self.write_env()
        self.write_installed_lock()

        with self.env_path.open('a') as stream:
            stream.write(
                'RELEASE_BACKEND_IMAGE=' + OLD_BACKEND + '\n')

        _, _, deps = self.candidate_deps()

        with self.assertRaisesRegex(
            worker.Refusal, 'duplicate runtime environment key'
        ):
            worker.install(deps)

        self.assertEqual(deps.compose_calls, [])

    def test_http_404_causes_rollback(self):
        self.write_env()
        self.write_installed_lock()

        _, _, deps = self.candidate_deps(
            smoke_statuses=[404, 200])

        with self.assertRaises(worker.RecoveryRequired):
            worker.install(deps)

        self.assertEqual(self.read_status()['status'], 'STOP')
        self.assertIn(OLD_BACKEND + '\n', self.read_env())
        self.assertFalse(worker.journal_exists())

    def test_crash_after_reference_switch_recovers_from_timer(self):
        self.write_env()
        self.write_installed_lock()

        path = worker.installed_lock_path()
        previous = path.read_bytes()

        _, _, deps = self.candidate_deps()
        switch = worker.switch_images

        def crash(config, lock):
            self.assertTrue(worker.journal_exists())
            switch(config, lock)
            raise KeyboardInterrupt('simulated process crash')

        with mock.patch.object(
            worker, 'switch_images', side_effect=crash
        ):
            with self.assertRaises(KeyboardInterrupt):
                worker.install(deps)

        self.assertTrue(worker.journal_exists())
        self.assertNotIn(OLD_BACKEND + '\n', self.read_env())

        recovery = FakeDeps()
        worker.archive(recovery)

        self.assertEqual(path.read_bytes(), previous)
        self.assertIn(OLD_BACKEND + '\n', self.read_env())
        self.assertEqual(self.read_status()['status'], 'STOP')
        self.assertEqual(recovery.compose_calls[0][0], 'up')
        self.assertFalse(worker.journal_exists())

    def test_crash_after_installed_lock_write_restores_old_release(self):
        self.write_env()
        self.write_installed_lock()

        path = worker.installed_lock_path()
        previous = path.read_bytes()

        _, _, deps = self.candidate_deps()
        write = worker.write_installed_lock

        def crash(payload):
            write(payload)
            raise KeyboardInterrupt('crash after installed lock write')

        with mock.patch.object(
            worker, 'write_installed_lock', side_effect=crash
        ):
            with self.assertRaises(KeyboardInterrupt):
                worker.install(deps)

        self.assertTrue(worker.journal_exists())
        self.assertNotEqual(path.read_bytes(), previous)

        worker.archive(FakeDeps())

        self.assertEqual(path.read_bytes(), previous)
        self.assertIn(OLD_BACKEND + '\n', self.read_env())
        self.assertFalse(worker.journal_exists())

    def test_crash_after_terminal_receipt_does_not_rollback(self):
        self.write_env()
        self.write_installed_lock()

        _, payload, deps = self.candidate_deps()

        with mock.patch.object(
            worker, 'clear_journal',
            side_effect=KeyboardInterrupt('crash before journal cleanup'),
        ):
            with self.assertRaises(KeyboardInterrupt):
                worker.install(deps)

        self.assertTrue(worker.journal_exists())
        self.assertEqual(
            self.read_status()['status'], 'INSTALLED')

        recovery = FakeDeps()
        worker.archive(recovery)

        self.assertEqual(recovery.compose_calls, [])
        self.assertEqual(
            worker.installed_lock_path().read_bytes(), payload)
        self.assertFalse(worker.journal_exists())

    def test_failed_recovery_retains_transaction(self):
        self.write_env()
        self.write_installed_lock()

        _, _, deps = self.candidate_deps(
            compose_failures={'up': [1, 1]})

        with self.assertRaises(worker.RecoveryRequired):
            worker.install(deps)

        self.assertTrue(worker.journal_exists())
        self.assertEqual(
            self.read_status()['status'],
            'MANUAL_RECOVERY_REQUIRED',
        )

        recovery = FakeDeps()
        worker.archive(recovery)

        self.assertTrue(worker.journal_exists())
        self.assertEqual(recovery.compose_calls, [])

    def test_timer_reconciles_stale_receipt_without_request(self):
        old = (NOW - timedelta(minutes=45)).isoformat()

        self.write_receipt(
            status='RUNNING', phase='VERIFY_TRUST', updated=old)

        worker.archive(FakeDeps())

        self.assertEqual(
            self.read_status()['status'],
            'MANUAL_RECOVERY_REQUIRED',
        )

    def test_unqualified_release_is_rejected(self):
        self.write_env()
        self.write_installed_lock()

        lock, _ = make_lock()
        lock['production_qualification']['status'] = 'BLOCKED'
        lock.pop('manifest_sha256')

        lock['manifest_sha256'] = hashlib.sha256(
            worker.canonical(lock).encode()).hexdigest()

        payload = json.dumps(lock).encode()
        self.write_request(lock['manifest_sha256'])

        deps = FakeDeps(github_routes(
            payload, openssl_sign(payload)))

        with self.assertRaisesRegex(
            worker.Refusal, 'release qualification required'
        ):
            worker.install(deps)

        self.assertEqual(deps.compose_calls, [])

    def test_happy_path_installs_signed_release(self):
        self.check_signed_release_install(v3=False)

    def test_happy_path_installs_signed_v3_release(self):
        self.check_signed_release_install(v3=True)

    def check_signed_release_install(self, v3):
        self.write_env()
        self.write_installed_lock(tag='v1.1.0')
        with tempfile.TemporaryDirectory() as directory:
            lock, payload = make_lock(tag='v1.2.0', v3=v3)
            signature = release_py_sign(payload, directory)  # подпись настоящим CI
            self.write_request(lock['manifest_sha256'])
            deps = FakeDeps(github_routes(payload, signature))
            worker.install(deps)
        status = self.read_status()
        self.assertEqual(status['status'], 'INSTALLED')
        self.assertEqual(status['phase'], 'COMPLETE')
        self.assertEqual(status['manifestSha256'], lock['manifest_sha256'])
        env = self.read_env()
        for role in ('backend', 'frontend'):
            image = lock['images'][role]
            self.assertIn('RELEASE_' + role.upper() + '_IMAGE=' +
                          image['repository'] + '@' + image['digest'] + '\n', env)
        self.assertIn('OTHER_KEY=keep\n', env)
        self.assertEqual((self.base / 'status' / 'installed-lock.json').read_bytes(), payload)
        self.assertFalse((self.base / 'inbox' / 'request.json').exists())
        self.assertEqual([call[0] for call in deps.compose_calls], ['pull', 'up'])
        for call in deps.compose_calls:
            if call[0] == 'up':
                self.assertIn('--no-build', call)
        self.assertEqual(deps.smoke_calls, [('https://192.168.1.10:443/', 'cloud.example.com')])

    def test_fifo_request_is_rejected_without_blocking(self):
        self.write_env()
        self.write_installed_lock()

        request = self.base / 'inbox' / 'request.json'
        os.mkfifo(request, 0o600)

        real_open = os.open

        def guarded_open(path, flags, *args, **kwargs):
            if Path(path) == request:
                self.assertTrue(flags & os.O_NONBLOCK)

            return real_open(path, flags, *args, **kwargs)

        deps = FakeDeps()

        with mock.patch.object(
            worker.os, 'open', side_effect=guarded_open
        ):
            with self.assertRaises(worker.Refusal):
                worker.install(deps)

        self.assertEqual(deps.compose_calls, [])
        self.assertFalse(worker.journal_exists())

    def test_no_request_is_noop(self):
        worker.install(FakeDeps())
        self.assertFalse((self.base / 'status' / 'current.json').exists())

    def test_foreign_signature_rejected(self):
        self.write_env()
        self.write_installed_lock(tag='v1.1.0')
        lock, payload, deps = self.candidate_deps(
            signer=lambda data: openssl_sign(data, FOREIGN_PRIVATE_DER))
        with self.assertRaises(worker.Refusal):
            worker.install(deps)
        status = self.read_status()
        self.assertEqual((status['status'], status['phase']), ('STOP', 'PREPARATION'))
        self.assertIn(OLD_BACKEND + '\n', self.read_env())
        self.assertEqual(deps.compose_calls, [])

    def test_missing_signature_asset_rejected(self):
        self.write_env()
        self.write_installed_lock(tag='v1.1.0')
        _, payload, deps = self.candidate_deps()
        url = 'https://api.github.com/repos/' + REPO + '/releases?per_page=20'
        releases = json.loads(deps.routes[url][2])
        releases[0]['assets'] = releases[0]['assets'][:1]
        deps.routes[url] = (200, {}, json.dumps(releases).encode())
        with self.assertRaises(worker.Refusal):
            worker.install(deps)
        self.assertEqual(self.read_status()['status'], 'STOP')
        self.assertEqual(deps.compose_calls, [])

    def test_unknown_identity_rejected(self):
        self.write_env()
        self.write_installed_lock(tag='v1.1.0')
        _, payload = make_lock(tag='v1.2.0')
        self.write_request('f' * 64)  # релиз с такой идентичностью не публиковался
        deps = FakeDeps(github_routes(payload, openssl_sign(payload)))
        with self.assertRaises(worker.Refusal):
            worker.install(deps)
        status = self.read_status()
        self.assertEqual((status['status'], status['phase']), ('STOP', 'PREPARATION'))
        self.assertEqual(deps.compose_calls, [])

    def test_missing_installed_lock_rejected(self):
        self.write_env()
        _, _, deps = self.candidate_deps()
        with self.assertRaises(worker.Refusal) as caught:
            worker.install(deps)
        self.assertIn('not bootstrapped', str(caught.exception))
        self.assertEqual(self.read_status()['status'], 'STOP')

    def test_different_migrations_rejected(self):
        self.write_env()
        self.write_installed_lock(tag='v1.1.0', migrations=('20260101000000Init',))
        _, _, deps = self.candidate_deps(
            migrations=('20260101000000Init', '20260202000000Second'))
        with self.assertRaises(worker.Refusal):
            worker.install(deps)
        self.assertEqual(self.read_status()['status'], 'STOP')
        self.assertEqual(deps.compose_calls, [])

    def test_older_candidate_rejected(self):
        self.write_env()
        self.write_installed_lock(tag='v1.2.0')
        _, _, deps = self.candidate_deps(tag='v1.1.0')
        with self.assertRaises(worker.Refusal):
            worker.install(deps)
        self.assertEqual(self.read_status()['status'], 'STOP')
        self.assertEqual(deps.compose_calls, [])

    def test_registry_digest_mismatch_rejected(self):
        self.write_env()
        self.write_installed_lock(tag='v1.1.0')
        lock, payload = make_lock(tag='v1.2.0')
        self.write_request(lock['manifest_sha256'])
        # Реестр отвечает другим дайджестом для backend-манифеста.
        fake = 'sha256:' + '0' * 64
        deps = FakeDeps(github_routes(payload, openssl_sign(payload)),
                        registry_digests={lock['images']['backend']['digest']: fake})
        with self.assertRaises(worker.Refusal):
            worker.install(deps)
        self.assertEqual(self.read_status()['status'], 'STOP')
        self.assertEqual(deps.compose_calls, [])

    def test_compose_up_failure_rolls_back(self):
        self.write_env()
        self.write_installed_lock(tag='v1.1.0')
        _, _, deps = self.candidate_deps(compose_failures={'up': [1]})
        with self.assertRaises(worker.RecoveryRequired):
            worker.install(deps)
        status = self.read_status()
        self.assertEqual((status['status'], status['phase']), ('STOP', 'ROLLBACK'))
        self.assertIn(OLD_BACKEND + '\n', self.read_env())
        self.assertIn(OLD_FRONTEND + '\n', self.read_env())
        self.assertEqual([call[0] for call in deps.compose_calls], ['pull', 'up', 'up'])
        for call in deps.compose_calls:
            if call[0] == 'up':
                self.assertIn('--no-build', call)

    def test_pull_failure_rolls_back(self):
        self.write_env()
        self.write_installed_lock(tag='v1.1.0')
        _, _, deps = self.candidate_deps(compose_failures={'pull': [1]})
        with self.assertRaises(worker.RecoveryRequired):
            worker.install(deps)
        status = self.read_status()
        self.assertEqual((status['status'], status['phase']), ('STOP', 'ROLLBACK'))
        self.assertIn(OLD_BACKEND + '\n', self.read_env())
        self.assertEqual([call[0] for call in deps.compose_calls], ['pull', 'up'])
        for call in deps.compose_calls:
            if call[0] == 'up':
                self.assertIn('--no-build', call)

    def test_rollback_failure_requires_manual_review(self):
        self.write_env()
        self.write_installed_lock(tag='v1.1.0')
        _, _, deps = self.candidate_deps(compose_failures={'up': [1, 1]})
        with self.assertRaises(worker.RecoveryRequired):
            worker.install(deps)
        status = self.read_status()
        self.assertEqual((status['status'], status['phase']),
                         ('MANUAL_RECOVERY_REQUIRED', 'ROLLBACK'))

    def test_smoke_failure_rolls_back(self):
        self.write_env()
        self.write_installed_lock(tag='v1.1.0')
        _, _, deps = self.candidate_deps(smoke_statuses=[503, 200])
        with self.assertRaises(worker.RecoveryRequired):
            worker.install(deps)
        status = self.read_status()
        self.assertEqual((status['status'], status['phase']), ('STOP', 'ROLLBACK'))
        self.assertIn(OLD_BACKEND + '\n', self.read_env())
        self.assertEqual(len(deps.smoke_calls), 2)

    def test_stale_running_receipt_escalates(self):
        old = (NOW - timedelta(minutes=45)).isoformat()
        self.write_receipt(status='RUNNING', phase='SMOKE', updated=old)
        self.write_request('b' * 64)
        deps = FakeDeps()
        worker.install(deps)
        status = self.read_status()
        self.assertEqual((status['status'], status['phase']),
                         ('MANUAL_RECOVERY_REQUIRED', 'STALE_RUN'))
        self.assertTrue((self.base / 'inbox' / 'request.json').exists())
        self.assertEqual(deps.compose_calls, [])

    def test_active_receipt_blocks_install(self):
        recent = (NOW - timedelta(minutes=5)).isoformat()
        self.write_receipt(status='RUNNING', phase='SMOKE', updated=recent)
        self.write_request('b' * 64)
        worker.install(FakeDeps())
        status = self.read_status()
        self.assertEqual((status['status'], status['phase']), ('RUNNING', 'SMOKE'))
        self.assertTrue((self.base / 'inbox' / 'request.json').exists())

    def test_terminal_receipt_waits_for_archive(self):
        self.write_receipt(status='INSTALLED', phase='COMPLETE')
        self.write_request('b' * 64)
        worker.install(FakeDeps())
        self.assertEqual(self.read_status()['status'], 'INSTALLED')
        self.assertTrue((self.base / 'inbox' / 'request.json').exists())

    def test_invalid_config_rejected(self):
        self.config_path.write_text(json.dumps({'format': 'other'}) + '\n')
        os.chmod(self.config_path, 0o600)
        with self.assertRaises(worker.Refusal):
            worker.install(FakeDeps())
        self.assertFalse((self.base / 'status' / 'current.json').exists())


class ImageQualificationTests(unittest.TestCase):
    def setUp(self):
        self.artifact = {'config_digest': 'sha256:' + 'c' * 64,
                         'platform_digest': 'sha256:' + 'd' * 64}
        self.image = {'Id': self.artifact['config_digest'], 'Os': 'linux', 'Architecture': 'amd64'}

    def test_classic_store_uses_config_digest(self):
        worker.check_image_qualification(self.image, self.artifact)

    def test_containerd_store_uses_exact_signed_platform_manifest(self):
        self.image['Id'] = self.artifact['platform_digest']
        self.image['Descriptor'] = {'digest': self.image['Id'], 'mediaType': 'application/vnd.oci.image.manifest.v1+json'}
        worker.check_image_qualification(self.image, self.artifact)

        self.image['Descriptor']['digest'] = 'sha256:' + 'e' * 64
        with self.assertRaises(worker.Refusal):
            worker.check_image_qualification(self.image, self.artifact)

    def test_rejects_other_platform_even_with_qualified_digest(self):
        self.image['Architecture'] = 'arm64'
        with self.assertRaises(worker.Refusal):
            worker.check_image_qualification(self.image, self.artifact)


class BundleActivationTests(WorkerCase):
    def setUp(self):
        super().setUp()
        self.write_env()
        with self.env_path.open('a') as stream:
            stream.write('COMPOSE_PROJECT_NAME=homecloud-user\n')
        self.write_installed_lock()
        self.config = worker.load_config()
        self.old, _ = worker.read_installed_lock()
        self.candidate, self.payload = make_lock(tag='v1.2.0')
        identity = self.candidate['manifest_sha256']
        self.stage = worker.update_work_dir(self.config) / identity
        self.stage.mkdir(mode=0o700)
        self.pending = self.stage / 'repo'
        shutil.copytree(self.project, self.pending)
        evidence = self.pending / worker.RELEASE_EVIDENCE_DIR
        (evidence / 'release-lock.json').write_bytes(self.payload)
        (evidence / 'release-lock.json.sig').write_text(openssl_sign(self.payload))
        self.journal = {
            'format': 'homecloud-update-bundle-v1',
            'candidate': identity,
            'previous': self.old['manifest_sha256'],
            'backup_id': '20261203_102000_01234567',
        }
        worker.advance_bundle(self.journal, 'DEPLOY')
        self.checkpoint = worker.checkpoint_directory(identity)
        (self.checkpoint / 'checkpoint.json').write_text('{}')
        self.deps = FakeDeps()

    def test_interruption_after_moving_previous_bundle_resumes_signed_candidate(self):
        actual_rename = os.rename

        def stop_after_previous_is_retained(source, target):
            actual_rename(source, target)
            raise SystemExit('simulated interruption after rename')

        with mock.patch.object(worker, 'compose'), mock.patch('os.rename', stop_after_previous_is_retained):
            with self.assertRaises(SystemExit):
                worker.recover_bundle(self.config, self.deps)

        self.assertFalse(self.project.exists())
        self.assertTrue((self.stage / 'previous').is_dir())
        self.assertTrue(self.pending.is_dir())

        with mock.patch.object(worker, 'compose') as compose, \
                mock.patch.object(worker, 'verify_recovery_services'), \
                mock.patch.object(worker, 'load_signed_module'), \
                mock.patch.object(worker, 'check_applied_history'), \
                mock.patch.object(worker, 'smoke'):
            self.assertTrue(worker.recover_bundle(self.config, self.deps))

        self.assertEqual([call.args[-1] for call in compose.call_args_list], ['db', 'frontend', 'ingress'])
        self.assertEqual(worker.read_installed_lock()[1], self.payload)
        self.assertEqual(self.read_status()['status'], 'INSTALLED')
        self.assertFalse(worker.journal_exists())
        self.assertIn('OTHER_KEY=keep', self.read_env())

    def test_core_verification_failure_never_starts_ingress_or_commits_lock(self):
        def verify(config, deps, installed, project, roles=()):
            if roles == ('db', 'backend', 'frontend'):
                raise worker.Refusal('test failure while checking core services')

        with mock.patch.object(worker, 'compose') as compose, \
                mock.patch.object(worker, 'verify_recovery_services', side_effect=verify), \
                mock.patch.object(worker, 'load_signed_module'), \
                mock.patch.object(worker, 'check_applied_history'):
            with self.assertRaises(worker.RecoveryRequired):
                worker.recover_bundle(self.config, self.deps)

        self.assertFalse(any(call.args[2] == 'up' and call.args[-1] == 'ingress'
                             for call in compose.call_args_list))
        self.assertEqual(worker.read_installed_lock()[0]['manifest_sha256'], self.old['manifest_sha256'])
        self.assertEqual(self.read_status()['status'], 'MANUAL_RECOVERY_REQUIRED')
        self.assertEqual(worker.read_bundle_journal()['step'], 'INGRESS')


    def test_final_health_failure_preserves_previous_installed_lock(self):
        with mock.patch.object(worker, 'compose'), \
                mock.patch.object(worker, 'verify_recovery_services'), \
                mock.patch.object(worker, 'load_signed_module'), \
                mock.patch.object(worker, 'check_applied_history'), \
                mock.patch.object(
                    worker, 'smoke',
                    side_effect=worker.Refusal('final health failure')
                ):
            with self.assertRaises(worker.RecoveryRequired):
                worker.recover_bundle(self.config, self.deps)

        installed, _ = worker.read_installed_lock()
        self.assertEqual(
            installed['manifest_sha256'],
            self.old['manifest_sha256']
        )
        self.assertEqual(
            self.read_status()['status'],
            'MANUAL_RECOVERY_REQUIRED'
        )
        self.assertTrue(worker.journal_exists())



    def test_pre_database_failure_restores_previous_deployment(self):
        actual_switch = worker.switch_images

        def fail_candidate_switch(config, lock):
            result = actual_switch(config, lock)
            if lock['manifest_sha256'] == self.candidate['manifest_sha256']:
                raise worker.Refusal('failure before candidate database')
            return result

        with mock.patch.object(
                worker, 'switch_images',
                side_effect=fail_candidate_switch,
        ), mock.patch.object(worker, 'compose') as compose, \
                mock.patch.object(worker, 'verify_recovery_services'), \
                mock.patch.object(worker, 'smoke'):

            self.assertTrue(
                worker.recover_bundle(self.config, self.deps)
            )

        self.assertTrue(self.project.is_dir())
        self.assertFalse((self.stage / 'previous').exists())

        installed, _ = worker.read_installed_lock()
        self.assertEqual(
            installed['manifest_sha256'],
            self.old['manifest_sha256'],
        )

        worker.assert_runtime_identity(self.config, self.old)

        self.assertEqual(self.read_status()['status'], 'STOP')
        self.assertEqual(self.read_status()['phase'], 'ROLLBACK')
        self.assertFalse(worker.journal_exists())

        self.assertFalse(any(
            call.args[2] == 'up' and call.args[-1] == 'db'
            for call in compose.call_args_list
        ))

    def test_rollback_retains_checkpoint_and_allows_new_capture(self):
        actual_switch = worker.switch_images

        def fail_candidate(config, lock):
            result = actual_switch(config, lock)

            if lock['manifest_sha256'] == self.candidate['manifest_sha256']:
                raise worker.Refusal('candidate activation failed')

            return result

        with mock.patch.object(
                worker, 'switch_images', side_effect=fail_candidate,
        ), mock.patch.object(worker, 'compose'), \
                mock.patch.object(worker, 'verify_recovery_services'), \
                mock.patch.object(worker, 'smoke'):

            self.assertTrue(
                worker.recover_bundle(self.config, self.deps)
            )

        self.assertFalse(self.checkpoint.exists())

        retained = self.checkpoint.with_name(
            '.retained-' + self.journal['candidate']
            + '-' + self.journal['backup_id']
        )

        self.assertTrue((retained / 'checkpoint.json').is_file())

        fresh = worker.checkpoint_directory(
            self.journal['candidate']
        )

        self.assertEqual(list(fresh.iterdir()), [])
        self.assertTrue((retained / 'checkpoint.json').is_file())

    def test_terminal_rollback_is_not_executed_twice(self):
        worker.advance_bundle(self.journal, 'ROLLBACK_DEPLOY')

        with mock.patch.object(worker, 'compose'), \
                mock.patch.object(worker, 'verify_recovery_services'), \
                mock.patch.object(worker, 'smoke'), \
                mock.patch.object(
                    worker, 'clear_journal',
                    side_effect=SystemExit('interrupted after receipt'),
                ):

            with self.assertRaises(SystemExit):
                worker.recover_bundle(self.config, self.deps)

        self.assertTrue(worker.journal_exists())
        self.assertEqual(self.read_status()['status'], 'STOP')

        with mock.patch.object(worker, 'compose') as compose:
            self.assertTrue(
                worker.recover_bundle(self.config, self.deps)
            )

        compose.assert_not_called()
        self.assertFalse(worker.journal_exists())

    def test_pre_database_rollback_failure_retains_journal(self):
        with mock.patch.object(
                worker, 'switch_images',
                side_effect=worker.Refusal('runtime write failed'),
        ), mock.patch.object(worker, 'compose'), \
                mock.patch.object(worker, 'verify_recovery_services'), \
                mock.patch.object(worker, 'smoke'):

            with self.assertRaises(worker.RecoveryRequired):
                worker.recover_bundle(self.config, self.deps)

        self.assertEqual(
            self.read_status()['status'],
            'MANUAL_RECOVERY_REQUIRED',
        )

        self.assertEqual(
            worker.read_bundle_journal()['step'],
            'ROLLBACK_DEPLOY',
        )

        self.assertTrue(worker.journal_exists())

    def test_database_boundary_never_automatically_restores_old_bundle(self):
        worker.advance_bundle(self.journal, 'DATABASE')

        with mock.patch.object(
                worker, 'activate_bundle',
                side_effect=worker.Refusal('database startup failed'),
        ), mock.patch.object(
                worker, 'rollback_unstarted_bundle',
        ) as rollback:

            with self.assertRaises(worker.RecoveryRequired):
                worker.recover_bundle(self.config, self.deps)

        rollback.assert_not_called()
        self.assertTrue(worker.journal_exists())
        self.assertEqual(
            self.read_status()['status'],
            'MANUAL_RECOVERY_REQUIRED',
        )




class DatabaseOnlyUpdateTests(unittest.TestCase):
    def test_signed_same_schema_database_only_profile_and_no_silent_fallback(self):
        support = {'DB_ONLY_FORMAT': 'update-db-only-v1',
                   'DB_ONLY_RECEIPT_FORMAT': 'homecloud-update-ssd-db-only-checkpoint-v1',
                   'DB_ONLY_HANDOFF': 'HOMECLOUD_UPDATE_CHECKPOINT_PROFILE'}
        installed = {'schema_migrations': ['CreateExample1']}
        candidate = {'schema_migrations': ['CreateExample1']}
        self.assertTrue(worker.choose_db_only_checkpoint(installed, candidate, support, support))
        self.assertFalse(worker.choose_db_only_checkpoint(installed, candidate, {}, support))
        with self.assertRaises(worker.Refusal):
            worker.choose_db_only_checkpoint(installed, candidate, support, {})
        with self.assertRaises(worker.Refusal):
            worker.choose_db_only_checkpoint(installed, {'schema_migrations': []}, support, support)

    def test_resource_plan_does_not_count_or_size_payload_tree(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            for name in ('storage', 'database', 'deployment', 'stage', 'checkpoint', 'docker/volumes'):
                (root / name).mkdir(parents=True, exist_ok=True)
            sizes = {'HDD_STORAGE_DIR': str(root / 'storage'),
                     'SSD_DB_DIR': str(root / 'database')}
            def directory_size(_config, _deps, path, *, inodes=False):
                self.assertEqual(path, root / 'database')
                self.assertTrue(inodes)
                return 16
            with (mock.patch.object(worker, 'read_runtime_values', return_value=sizes),
                  mock.patch.object(worker, 'check_output', return_value=str(root / 'docker')),
                  mock.patch.object(worker, 'docker_prefix', return_value=['docker']),
                  mock.patch.object(worker, 'checkpoint_directory', return_value=root / 'checkpoint'),
                  mock.patch.object(worker, 'database_size', return_value=worker.MIB),
                  mock.patch.object(worker, 'directory_size', side_effect=directory_size),
                  mock.patch.object(worker, 'check_capacity', return_value={}),
                  mock.patch.object(worker, 'read_resource_history', return_value=None)):
                plan = worker.plan_update_resources(
                    {'compose_project_dir': str(root / 'deployment')}, None, 'a' * 64,
                    {'compose_project_dir': str(root / 'stage/repo')}, db_only=True)
            self.assertEqual(plan['backup_bytes'], worker.MIB)

    def test_database_only_historical_metadata_verification(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            bid = '20270102_120000_12345678'
            previous = 'b' * 64
            names = {'db_dump': f'homecloud_db_{bid}.sql.gz',
                     'meta': f'homecloud_{bid}.meta',
                     'meta_sha256': f'homecloud_{bid}.meta.sha256'}
            data = b'database only'
            meta = {'format_version': 'update-db-only-v1', 'backup_id': bid,
                    'app_version': 'manifest:' + previous,
                    'share_policy': {'version': 1, 'configuration': {}},
                    'db_dump': names['db_dump'], 'db_dump_size': len(data),
                    'db_dump_sha256': hashlib.sha256(data).hexdigest()}
            raw = json.dumps(meta).encode()
            digest = hashlib.sha256(raw).hexdigest()
            for key, value in (('db_dump', data), ('meta', raw),
                               ('meta_sha256', (digest + '  ' + names['meta'] + '\n').encode())):
                path = directory / names[key]
                path.write_bytes(value)
                path.chmod(0o600)
            with mock.patch.object(worker, 'ROOT_UID', os.geteuid()):
                self.assertEqual(worker.verify_rollback_metadata(
                    directory, previous, bid, db_only=True, verify_bytes=True), digest)
                with self.assertRaises(worker.Refusal):
                    worker.verify_rollback_metadata(directory, previous, bid)


class ResourcePlanTests(WorkerCase):
    def test_common_filesystem_combines_requirements(self):
        gib = worker.GIB

        with mock.patch.object(
            worker, 'disk_sample',
            return_value=(7, 10 * gib, 100000),
        ):
            groups = worker.check_capacity([
                ('backup', '/backup', 3 * gib, 100),
                ('probe', '/probe', 4 * gib, 100),
            ])

            self.assertEqual(len(groups), 1)
            self.assertEqual(
                groups[7]['required_bytes'], 8 * gib,
            )

            with self.assertRaises(worker.ResourceRefusal):
                worker.check_capacity([
                    ('backup', '/backup', 5 * gib, 100),
                    ('probe', '/probe', 5 * gib, 100),
                ])

    def test_distinct_filesystems_are_independent(self):
        gib = worker.GIB

        with mock.patch.object(
            worker, 'disk_sample',
            side_effect=[
                (1, 6 * gib, 100000),
                (2, 6 * gib, 100000),
            ],
        ):
            groups = worker.check_capacity([
                ('backup', '/backup', 4 * gib, 100),
                ('probe', '/probe', 4 * gib, 100),
            ])

        self.assertEqual(len(groups), 2)

    def test_inode_capacity_is_checked(self):
        with mock.patch.object(
            worker, 'disk_sample',
            return_value=(1, 20 * worker.GIB, 1025),
        ):
            with self.assertRaises(worker.ResourceRefusal):
                worker.check_capacity([
                    ('probe', '/probe', worker.MIB, 100),
                ])

    def test_real_filesystem_identity(self):
        left = self.base / 'left'
        right = self.base / 'right'

        left.mkdir()
        right.mkdir()

        self.assertEqual(
            worker.disk_sample(left)[0],
            worker.disk_sample(right)[0],
        )

    def test_duration_uses_size_and_measured_history(self):
        mib = worker.MIB

        first = worker.resource_duration(100 * mib, mib)

        larger = worker.resource_duration(1000 * mib, mib)

        slow = worker.resource_duration(
            100 * mib, mib, (100 * mib, 1000000),
        )

        self.assertGreater(larger, first)
        self.assertGreater(slow, first)

    def test_unbounded_duration_refused(self):
        with self.assertRaises(worker.ResourceRefusal) as error:
            worker.resource_duration(
                10**18, 1024,
            )

        self.assertEqual(
            error.exception.code,
            'RESOURCE_TIME_BUDGET_EXCEEDED',
        )

    def test_insufficient_capacity_refused_before_checkpoint(self):
        self.write_env()
        self.write_installed_lock()

        config = worker.load_config()
        previous, _ = worker.read_installed_lock()
        candidate, _ = make_lock(tag='v1.2.0')

        def validate(docker, ref, dump, history, *,
                     database_bytes, restore_timeout=None):
            raise AssertionError('restore must not start')

        with mock.patch.object(
            worker, 'load_signed_module',
            return_value={
                'validate': validate,
                'check_applied_migrations': mock.Mock(),
            },
        ), mock.patch.object(
            worker, 'plan_update_resources',
            side_effect=worker.ResourceRefusal(
                'INSUFFICIENT_DISK_SPACE',
                'fixture capacity refused',
            ),
        ), mock.patch.object(
            worker, 'checkpoint_call',
        ) as capture, mock.patch.object(
            worker, 'compose',
        ) as compose:
            with self.assertRaises(worker.Refusal):
                worker.capture_and_activate(
                    config, FakeDeps(), (),
                    previous, previous, b'fixture',
                    candidate, config, {},
                )

        capture.assert_not_called()
        compose.assert_not_called()

        self.assertFalse(worker.checkpoint_intent().exists())

        self.assertEqual(
            self.read_status()['reasonCode'],
            'INSUFFICIENT_DISK_SPACE',
        )


    def test_existing_checkpoint_intent_never_replaced_by_capture(self):
        self.write_env()
        self.write_installed_lock()
        config = worker.load_config()
        previous, _ = worker.read_installed_lock()
        candidate, _ = make_lock(tag='v1.2.0')
        raw = worker.canonical({
            'candidate': candidate['manifest_sha256'],
            'previous': previous['manifest_sha256'],
        }).encode()
        worker.write_private_file(worker.checkpoint_intent(), raw)

        with mock.patch.object(worker, 'plan_update_resources') as plan, \
                mock.patch.object(worker, 'checkpoint_call') as capture:
            with self.assertRaisesRegex(worker.Refusal, 'unfinished checkpoint'):
                worker.capture_and_activate(
                    config, FakeDeps(), (), previous, previous,
                    b'fixture', candidate, config, {},
                )
            plan.assert_not_called()
            capture.assert_not_called()
        self.assertEqual(worker.checkpoint_intent().read_bytes(), raw)




class RollbackRetentionTests(WorkerCase):
    def setUp(self):
        super().setUp()

        self.write_env()
        self.write_installed_lock()

        self.config = worker.load_config()
        self.deps = FakeDeps()
        self.key = worker.load_public_key()

    def completed_bundle(
        self, previous_tag, candidate_tag, *,
        share_policy=None, bind_runtime=False,
    ):
        if share_policy is not None:
            with self.env_path.open('a') as stream:
                for key, value in share_policy['configuration'].items():
                    stream.write(key + '=' + value + chr(10))

        previous, previous_payload = make_lock(tag=previous_tag)
        candidate, candidate_payload = make_lock(tag=candidate_tag)

        identity = candidate['manifest_sha256']
        before = previous['manifest_sha256']
        backup_id = '20261203_102000_01234567'

        stage = worker.update_work_dir(self.config) / identity
        stage.mkdir(mode=0o700)

        previous_root = stage / 'previous'

        shutil.copytree(self.project, previous_root)

        evidence = previous_root / worker.RELEASE_EVIDENCE_DIR

        (evidence / 'release-lock.json').write_bytes(
            previous_payload,
        )

        (evidence / 'release-lock.json.sig').write_text(
            openssl_sign(previous_payload),
        )

        worker.write_private_file(
            stage / 'runtime.env',
            self.env_path.read_bytes(),
        )

        directory = worker.checkpoint_directory(identity)
        names = worker.rollback_names(backup_id)

        metadata = {
            'format_version': '2' if share_policy is not None else '1',
            **({'share_policy': share_policy} if share_policy is not None else {}),
            'backup_id': backup_id,
            'app_version': 'manifest:' + before,
        }

        for role in ('db_dump', 'storage_archive'):
            data = (role + ':' + identity).encode()

            worker.write_private_file(
                directory / names[role], data,
            )

            metadata.update({
                role: names[role],
                role + '_size': len(data),
                role + '_sha256': hashlib.sha256(data).hexdigest(),
            })

        payload = json.dumps(metadata).encode()

        worker.write_private_file(
            directory / names['meta'], payload,
        )

        worker.write_private_file(
            directory / names['meta_sha256'],
            (
                hashlib.sha256(payload).hexdigest()
                + '  ' + names['meta'] + '\n'
            ).encode(),
        )

        worker.write_private_file(
            directory / 'checkpoint.json',
            json.dumps({
                'format': 'homecloud-update-checkpoint-v1',
                'installed_manifest_sha256': before,
                'backup_id': backup_id,
                'marker_identity': [1, 2],
            }).encode(),
        )

        runtime_options = {}

        if bind_runtime:
            staged_config = dict(
                self.config,
                runtime_env=str(stage / 'runtime.env'),
            )

            worker.switch_images(staged_config, candidate)

            runtime_options = {
                'candidate_runtime': (stage / 'runtime.env').read_bytes(),
                'expected_runtime': self.env_path.read_bytes(),
            }

        worker.record_verified_rollback(
            self.config, identity, before, backup_id,
            **runtime_options,
        )

        worker.write_installed_lock(candidate_payload)

        active_evidence = (
            self.project / worker.RELEASE_EVIDENCE_DIR
        )

        (active_evidence / 'release-lock.json').write_bytes(
            candidate_payload,
        )

        (active_evidence / 'release-lock.json.sig').write_text(
            openssl_sign(candidate_payload),
        )

        entry = {
            'format': 'homecloud-update-bundle-v1',
            'candidate': identity,
            'previous': before,
            'step': 'COMPLETE',
            'backup_id': backup_id,
        }

        worker.advance_bundle(entry, 'COMPLETE')

        worker.publish_status(
            identity, 'INSTALLED', 'COMPLETE', self.deps,
        )

        return entry, directory, stage

    def finish(self, entry):
        worker.finish_completed_bundle(
            self.config, self.deps, self.key, entry,
        )

    def cleanup(self):
        worker.cleanup_retention(
            self.config, self.deps, self.key,
        )


    def prepare_h01(self):
        with self.env_path.open('a') as stream:
            stream.write('COMPOSE_PROJECT_NAME=homecloud-user\n')

        entry, directory, stage = self.completed_bundle(
            'v1.1.0', 'v1.2.0',
            bind_runtime=True,
        )

        proof = json.loads(
            (directory / worker.ROLLBACK_PROOF).read_text()
        )

        for key in ('runtime_sha256', 'candidate_runtime_sha256'):
            entry[key] = proof[key]

        os.rename(self.project, stage / 'repo')
        os.rename(stage / 'previous', self.project)

        worker.write_installed_lock(
            (self.project / worker.RELEASE_EVIDENCE_DIR
             / 'release-lock.json').read_bytes()
        )

        worker.write_private_file(
            self.env_path,
            (stage / worker.ROLLBACK_RUNTIME).read_bytes(),
        )

        worker.advance_bundle(entry, 'DEPLOY')
        worker.publish_status(
            entry['candidate'], 'RUNNING', 'BACKUP', self.deps,
        )

        return entry, directory, stage

    def corrupt_h01_proof(self, directory):
        path = directory / worker.ROLLBACK_PROOF
        proof = json.loads(path.read_text())
        proof['metadata_sha256'] = '0' * 64
        worker.write_private_file(path, json.dumps(proof).encode())

    def assert_h01_refusal(self):
        with mock.patch.object(worker, 'compose') as compose:
            with self.assertRaises(worker.RecoveryRequired):
                worker.recover_bundle(self.config, self.deps)

        self.assertFalse(any(
            call.args[2] == 'up'
            for call in compose.call_args_list
        ))
        self.assertTrue(worker.journal_exists())
        self.assertEqual(
            self.read_status()['status'],
            'MANUAL_RECOVERY_REQUIRED',
        )

    def test_h01_corrupted_proof_before_activation(self):
        entry, directory, stage = self.prepare_h01()
        self.corrupt_h01_proof(directory)

        self.assert_h01_refusal()

        self.assertTrue(self.project.is_dir())
        self.assertFalse((stage / 'previous').exists())

    def test_h01_missing_proof_before_activation(self):
        entry, directory, stage = self.prepare_h01()
        (directory / worker.ROLLBACK_PROOF).unlink()

        self.assert_h01_refusal()
        self.assertTrue(self.project.is_dir())

    def interrupt_h01_cutover(self):
        actual_rename = os.rename

        def interrupted(source, target):
            actual_rename(source, target)
            raise SystemExit('interrupted after previous rename')

        with mock.patch.object(worker, 'compose'), mock.patch(
            'os.rename', side_effect=interrupted,
        ):
            with self.assertRaises(SystemExit):
                worker.recover_bundle(self.config, self.deps)

    def test_h01_resume_refuses_corrupted_backup_bytes(self):
        entry, directory, stage = self.prepare_h01()
        self.interrupt_h01_cutover()

        names = worker.rollback_names(entry['backup_id'])
        artifact = directory / names['storage_archive']
        original = artifact.read_bytes()

        worker.write_private_file(
            artifact, bytes([original[0] ^ 1]) + original[1:],
        )

        self.assert_h01_refusal()
        self.assertTrue((stage / 'previous').is_dir())

    def test_h01_valid_interrupted_cutover(self):
        entry, directory, stage = self.prepare_h01()
        self.interrupt_h01_cutover()

        with mock.patch.multiple(
            worker,
            compose=mock.Mock(),
            verify_recovery_services=mock.Mock(),
            load_signed_module=mock.Mock(),
            check_applied_history=mock.Mock(),
            smoke=mock.Mock(),
        ):
            self.assertTrue(
                worker.recover_bundle(self.config, self.deps)
            )

        self.assertEqual(self.read_status()['status'], 'INSTALLED')
        self.assertFalse(worker.journal_exists())

    def test_h01_retention_failure_never_reports_success(self):
        entry, directory, stage = self.prepare_h01()

        with mock.patch.multiple(
            worker,
            compose=mock.Mock(),
            verify_recovery_services=mock.Mock(),
            load_signed_module=mock.Mock(),
            check_applied_history=mock.Mock(),
            smoke=mock.Mock(),
            write_retention_registry=mock.Mock(
                side_effect=worker.Refusal('retention refused'),
            ),
        ), mock.patch.object(
            worker, 'publish_status', wraps=worker.publish_status,
        ) as publish:

            with self.assertRaises(worker.RecoveryRequired):
                worker.recover_bundle(self.config, self.deps)

            self.assertFalse(any(
                call.args[1] == 'INSTALLED'
                for call in publish.call_args_list
            ))

            self.assertTrue(any(
                call.args[2] == 'stop'
                and call.args[-1] == 'ingress'
                for call in worker.compose.call_args_list
            ))

        self.assertTrue(worker.journal_exists())
        self.assertEqual(
            self.read_status()['status'],
            'MANUAL_RECOVERY_REQUIRED',
        )

    def test_h01_late_proof_corruption_never_reports_success(self):
        entry, directory, stage = self.prepare_h01()

        with mock.patch.multiple(
            worker,
            compose=mock.Mock(),
            verify_recovery_services=mock.Mock(),
            load_signed_module=mock.Mock(),
            check_applied_history=mock.Mock(),
            smoke=mock.Mock(
                side_effect=lambda *args: self.corrupt_h01_proof(directory),
            ),
        ):
            with self.assertRaises(worker.RecoveryRequired):
                worker.recover_bundle(self.config, self.deps)

            self.assertTrue(any(
                call.args[2] == 'stop'
                and call.args[-1] == 'ingress'
                for call in worker.compose.call_args_list
            ))

        self.assertTrue(worker.journal_exists())
        self.assertEqual(
            self.read_status()['status'],
            'MANUAL_RECOVERY_REQUIRED',
        )

    def test_v2_rollback_kit(self):
        entry, directory, stage = self.completed_bundle(
            'v1.1.0', 'v1.2.0',
            share_policy={'version': 1, 'configuration': {
                'SHARE_MIME_POLICY': 'allowlist',
                'ALLOWED_SHARE_MIME_TYPES': 'text/plain',
            }},
        )
        worker.rollback_metadata(
            directory, entry['previous'], entry['backup_id'],
            verify_bytes=True,
        )
        self.finish(entry)

    def test_v2_rollback_refuses_runtime_policy_mismatch(self):
        entry, directory, stage = self.completed_bundle(
            'v1.1.0', 'v1.2.0',
            share_policy={'version': 1, 'configuration': {
                'SHARE_MIME_POLICY': 'allowlist',
                'ALLOWED_SHARE_MIME_TYPES': 'text/plain',
            }},
        )

        runtime_path = stage / worker.ROLLBACK_RUNTIME
        original = runtime_path.read_bytes()
        proof_path = directory / worker.ROLLBACK_PROOF
        proof = proof_path.read_bytes()

        self.write_env()
        with self.env_path.open('a') as stream:
            stream.write('SHARE_MIME_POLICY=all' + chr(10))

        with self.assertRaisesRegex(
            worker.Refusal, 'rollback runtime share policy mismatch',
        ):
            worker.record_verified_rollback(
                self.config,
                entry['candidate'],
                entry['previous'],
                entry['backup_id'],
            )

        self.assertEqual(runtime_path.read_bytes(), original)
        self.assertEqual(proof_path.read_bytes(), proof)

    def test_bound_cutover_runtime_is_restartable(self):
        entry, directory, stage = self.completed_bundle(
            'v1.1.0', 'v1.2.0',
            bind_runtime=True,
        )

        original = (stage / worker.ROLLBACK_RUNTIME).read_bytes()
        candidate = (stage / 'runtime.env').read_bytes()

        self.assertNotEqual(original, candidate)

        for _ in range(2):
            self.assertTrue(
                worker.apply_bound_cutover_runtime(
                    self.config, entry,
                )
            )
            self.assertEqual(self.env_path.read_bytes(), candidate)

        worker.apply_bound_cutover_runtime(
            self.config, entry, verify_only=True,
        )

        for _ in range(2):
            self.assertTrue(
                worker.apply_bound_cutover_runtime(
                    self.config, entry, rollback=True,
                )
            )
            self.assertEqual(self.env_path.read_bytes(), original)

        worker.apply_bound_cutover_runtime(self.config, entry)

        self.finish(entry)

    def test_bound_cutover_runtime_refuses_drift(self):
        entry, directory, stage = self.completed_bundle(
            'v1.1.0', 'v1.2.0',
            bind_runtime=True,
        )

        original = (stage / worker.ROLLBACK_RUNTIME).read_bytes()
        candidate = (stage / 'runtime.env').read_bytes()

        foreign = original + b'# unexpected change' + bytes((10,))
        self.env_path.write_bytes(foreign)

        with self.assertRaisesRegex(
            worker.Refusal, 'active runtime changed outside cutover',
        ):
            worker.apply_bound_cutover_runtime(self.config, entry)

        self.assertEqual(self.env_path.read_bytes(), foreign)

        self.env_path.write_bytes(original)

        (stage / 'runtime.env').write_bytes(
            candidate + b'# modified' + bytes((10,))
        )

        with self.assertRaisesRegex(
            worker.Refusal, 'qualified candidate runtime changed',
        ):
            worker.apply_bound_cutover_runtime(self.config, entry)

        self.assertEqual(self.env_path.read_bytes(), original)

        self.assertTrue(
            worker.apply_bound_cutover_runtime(
                self.config, entry, rollback=True,
            )
        )

        self.assertEqual(self.env_path.read_bytes(), original)

    def test_three_updates_keep_last_complete_rollback_kit(self):
        ordinary = self.base / 'ordinary-backups'
        ordinary.mkdir()
        (ordinary / 'personal-backup').write_bytes(b'keep')

        first, first_backup, first_stage = self.completed_bundle(
            'v1.1.0', 'v1.2.0',
        )
        self.finish(first)

        self.assertTrue(first_backup.exists())
        self.assertTrue((first_stage / 'previous').exists())

        second, second_backup, second_stage = self.completed_bundle(
            'v1.2.0', 'v1.3.0',
        )

        self.assertTrue(first_backup.exists())
        self.finish(second)

        self.assertFalse(first_backup.exists())
        self.assertFalse(first_stage.exists())

        third, third_backup, third_stage = self.completed_bundle(
            'v1.3.0', 'v1.4.0',
        )
        self.finish(third)

        self.assertFalse(second_backup.exists())
        self.assertFalse(second_stage.exists())

        self.assertTrue(third_backup.exists())
        self.assertTrue((third_stage / 'previous').exists())
        self.assertTrue((third_stage / worker.ROLLBACK_RUNTIME).exists())

        registry = worker.read_retention_registry()

        self.assertEqual(
            registry['current']['candidate'],
            third['candidate'],
        )

        self.assertEqual(registry['obsolete'], [])

        self.assertEqual(
            (ordinary / 'personal-backup').read_bytes(),
            b'keep',
        )

    def test_interrupted_cleanup_resumes_without_losing_latest_kit(self):
        first, first_backup, first_stage = self.completed_bundle(
            'v1.1.0', 'v1.2.0',
        )
        self.finish(first)

        second, second_backup, second_stage = self.completed_bundle(
            'v1.2.0', 'v1.3.0',
        )

        actual_rmtree = shutil.rmtree

        target = first_backup.with_name(
            '.prune-' + first_backup.name
        )

        def interrupted(path, *args, **kwargs):
            path = Path(path)

            # Do not intercept temporary directories used by
            # OpenSSL or other unrelated filesystem operations.
            if path != target:
                return actual_rmtree(path, *args, **kwargs)

            # Interrupt only the registered obsolete checkpoint.
            victim = path / 'checkpoint.json'
            victim.unlink()

            raise SystemExit('interrupted during cleanup')

        interrupted.avoids_symlink_attacks = True

        with mock.patch.object(
            shutil, 'rmtree', interrupted,
        ):
            with self.assertRaises(SystemExit):
                self.finish(second)

        registry = worker.read_retention_registry()

        self.assertEqual(
            registry['current']['candidate'],
            second['candidate'],
        )

        self.assertEqual(
            registry['obsolete'][0]['candidate'],
            first['candidate'],
        )

        self.assertFalse(worker.journal_exists())

        self.assertTrue(second_backup.exists())
        self.assertTrue((second_stage / 'previous').exists())

        self.assertTrue(first_backup.with_name(
            '.prune-' + first_backup.name
        ).exists())

        self.cleanup()
        self.cleanup()

        self.assertFalse(first_backup.exists())
        self.assertFalse(first_stage.exists())
        self.assertTrue(second_backup.exists())
        self.assertEqual(
            worker.read_retention_registry()['obsolete'], [],
        )

    def test_crash_after_registry_commit_is_idempotent(self):
        entry, directory, stage = self.completed_bundle(
            'v1.1.0', 'v1.2.0',
        )

        with mock.patch.object(
            worker, 'clear_journal',
            side_effect=SystemExit('after registry commit'),
        ):
            with self.assertRaises(SystemExit):
                self.finish(entry)

        self.assertTrue(worker.journal_exists())

        self.finish(entry)

        self.assertFalse(worker.journal_exists())
        self.assertTrue(directory.exists())
        self.assertTrue((stage / 'previous').exists())
        self.assertEqual(
            worker.read_retention_registry()['obsolete'], [],
        )

    def test_foreign_file_blocks_cleanup(self):
        first, old_backup, old_stage = self.completed_bundle(
            'v1.1.0', 'v1.2.0',
        )
        self.finish(first)

        second, new_backup, new_stage = self.completed_bundle(
            'v1.2.0', 'v1.3.0',
        )

        with mock.patch.object(
            worker, 'retry_retention_cleanup',
        ):
            self.finish(second)

        foreign = old_backup / 'unknown-backup'
        foreign.write_bytes(b'foreign')

        with self.assertRaises(worker.Refusal):
            self.cleanup()

        self.assertEqual(foreign.read_bytes(), b'foreign')
        self.assertTrue(new_backup.exists())
        self.assertTrue((new_stage / 'previous').exists())

    def test_same_size_corruption_preserves_old_rollback_kit(self):
        for role in ('db_dump', 'storage_archive'):
            with self.subTest(role=role):
                first, old_backup, old_stage = self.completed_bundle(
                    'v1.1.0', 'v1.2.0',
                )
                self.finish(first)

                second, new_backup, new_stage = self.completed_bundle(
                    'v1.2.0', 'v1.3.0',
                )

                with mock.patch.object(
                    worker, 'retry_retention_cleanup',
                ):
                    self.finish(second)

                artifact = new_backup / worker.rollback_names(
                    second['backup_id']
                )[role]

                original = artifact.read_bytes()

                corrupted = bytes([original[0] ^ 1]) + original[1:]

                artifact.write_bytes(corrupted)

                self.assertEqual(
                    artifact.stat().st_size, len(original),
                )

                with self.assertRaisesRegex(
                    worker.Refusal,
                    'content integrity mismatch',
                ):
                    self.cleanup()

                self.assertTrue(old_backup.exists())
                self.assertTrue(old_stage.exists())
                self.assertTrue(new_backup.exists())
                self.assertTrue(new_stage.exists())

                registry = worker.read_retention_registry()

                self.assertEqual(
                    registry['current']['candidate'],
                    second['candidate'],
                )

                self.assertEqual(
                    registry['obsolete'][0]['candidate'],
                    first['candidate'],
                )

                # Restore fixture contents and remove only the
                # fixture-owned registry and trees before next case.
                artifact.write_bytes(original)

                self.cleanup()

                worker.retention_registry_path().unlink()

                shutil.rmtree(new_backup)
                shutil.rmtree(new_stage)

    def test_missing_latest_backup_prevents_old_cleanup(self):
        first, old_backup, old_stage = self.completed_bundle(
            'v1.1.0', 'v1.2.0',
        )
        self.finish(first)

        second, new_backup, new_stage = self.completed_bundle(
            'v1.2.0', 'v1.3.0',
        )

        with mock.patch.object(
            worker, 'retry_retention_cleanup',
        ):
            self.finish(second)

        (new_backup / 'checkpoint.json').unlink()

        with self.assertRaises((worker.Refusal, OSError)):
            self.cleanup()

        self.assertTrue(old_backup.exists())
        self.assertTrue((old_stage / 'previous').exists())

    def test_active_transaction_prevents_cleanup(self):
        first, old_backup, old_stage = self.completed_bundle(
            'v1.1.0', 'v1.2.0',
        )
        self.finish(first)

        second, new_backup, new_stage = self.completed_bundle(
            'v1.2.0', 'v1.3.0',
        )

        with mock.patch.object(
            worker, 'retry_retention_cleanup',
        ):
            self.finish(second)

        worker.advance_bundle(second, 'DEPLOY')

        with self.assertRaises(worker.Refusal):
            self.cleanup()

        self.assertTrue(old_backup.exists())
        self.assertTrue(new_backup.exists())

    def test_unknown_legacy_checkpoints_are_not_adopted(self):
        legacy = worker.checkpoint_directory('f' * 64)

        (legacy / 'legacy-backup').write_bytes(b'keep')

        first, _, _ = self.completed_bundle(
            'v1.1.0', 'v1.2.0',
        )
        self.finish(first)

        second, _, _ = self.completed_bundle(
            'v1.2.0', 'v1.3.0',
        )
        self.finish(second)

        self.assertEqual(
            (legacy / 'legacy-backup').read_bytes(), b'keep',
        )





class H042StorageTests(WorkerCase):
    def setUp(self):
        super().setUp()

        self.content = self.base / 'content'
        self.snapshot = self.base / 'relocated-overlayfs'

        for path in (self.content, self.snapshot):
            path.mkdir(mode=0o700)

        self.output = (
            'Type: io.containerd.content.v1\n'
            'ID: content\n'
            'Exports:\n'
            '    root    ' + str(self.content) + '\n'
            'Type: io.containerd.snapshotter.v1\n'
            'ID: overlayfs\n'
            'Platforms: linux/amd64\n'
            'Exports:\n'
            '    root    ' + str(self.snapshot) + '\n'
            'Capabilities: remap-ids\n'
        )

    def test_live_plugin_roots_without_snapshot_db_fd(self):
        roots = worker.containerd_plugin_roots(self.output)

        self.assertEqual(roots['content'], self.content)
        self.assertEqual(roots['snapshot'], self.snapshot)

    def test_missing_live_root_refused(self):
        output = self.output.replace(
            '    root    ' + str(self.snapshot) + '\n', '',
        )

        with self.assertRaises(worker.Refusal):
            worker.containerd_plugin_roots(output)

    def test_duplicate_root_refused(self):
        output = self.output + (
            'Type: io.containerd.snapshotter.v1\n'
            'ID: overlayfs\n'
            'Exports:\n'
            '    root    ' + str(self.snapshot) + '\n'
        )

        with self.assertRaises(worker.Refusal):
            worker.containerd_plugin_roots(output)

    def test_failed_plugin_refused(self):
        output = self.output + (
            'Error:\n'
            '    Code: Unknown\n'
            '    Message: unavailable\n'
        )

        with self.assertRaises(worker.Refusal):
            worker.containerd_plugin_roots(output)

    def test_unsafe_exported_root_refused(self):
        self.snapshot.chmod(0o777)

        with self.assertRaises(worker.Refusal):
            worker.containerd_plugin_roots(self.output)




class FinalReviewGenerationTests(WorkerCase):
    def write_generation(self, root, tag, body):
        for name in worker.UPGRADE_PATHS:
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'fixture')
            path.chmod(0o644)

        path = root / 'deploy/user/update-worker.py'
        path.write_bytes(body)
        path.chmod(0o644)

        hashes = {
            name: hashlib.sha256(
                (root / name).read_bytes()
            ).hexdigest()
            for name in (
                worker.USER_DEPLOYMENT_PATHS
                + worker.UPGRADE_PATHS
            )
        }

        lock, payload = make_lock(
            tag=tag, source_files=hashes,
        )

        evidence = root / worker.RELEASE_EVIDENCE_DIR
        (evidence / 'release-lock.json').write_bytes(payload)
        (evidence / 'release-lock.json.sig').write_text(
            openssl_sign(payload)
        )

        return lock, payload

    def exercise_dispatch(self, switch_after, expected_operations):
        import types

        body = b"""
from homecloud_dispatch_fixture import (
    acquire_operation_locks,
    release_operation_locks,
    operations,
)

def main(argv):
    assert __homecloud_launcher_protocol__ == 'homecloud-bound-worker-v1'
    assert __homecloud_ssd_launcher_protocol__ == 'homecloud-ssd-bound-worker-v2'
    for operation in argv:
        descriptors = acquire_operation_locks()
        try:
            operations.append(operation)
        finally:
            release_operation_locks(descriptors)
"""

        old, payload = self.write_generation(
            self.project, 'v1.1.0', body,
        )

        installed = self.base / 'status/installed-lock.json'
        installed.write_bytes(payload)
        installed.chmod(0o640)

        incoming = self.project.parent / 'incoming'
        previous = self.project.parent / 'previous'

        shutil.copytree(self.project, incoming)

        new, _ = self.write_generation(
            incoming, 'v1.2.0',
            body + b'\n# next worker generation\n',
        )

        actual_release = worker.release_operation_locks
        releases = 0

        def release_and_switch(descriptors):
            nonlocal releases

            actual_release(descriptors)
            releases += 1

            if releases != switch_after:
                return

            subprocess.run([
                sys.executable, '-c', """
import fcntl
import os
import sys
from pathlib import Path

shared, local, project, incoming, previous, installed, evidence = sys.argv[1:]

fds = []

try:
    for name in (shared, local):
        fd = os.open(name, os.O_RDWR)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fds.append(fd)

    os.rename(project, previous)
    os.rename(incoming, project)

    Path(installed).write_bytes(
        (Path(project) / evidence / 'release-lock.json').read_bytes()
    )

finally:
    for fd in reversed(fds):
        os.close(fd)
""",
                str(self.maintenance / 'release-operation.lock'),
                str(self.base / 'status/install.lock'),
                str(self.project),
                str(incoming),
                str(previous),
                str(installed),
                worker.RELEASE_EVIDENCE_DIR,
            ], check=True)

        bridge = types.ModuleType('homecloud_dispatch_fixture')
        bridge.acquire_operation_locks = worker.acquire_operation_locks
        bridge.release_operation_locks = release_and_switch
        bridge.operations = []

        with mock.patch.dict(
            sys.modules,
            {'homecloud_dispatch_fixture': bridge},
        ), mock.patch.object(
            worker, '__file__', str(worker.WORKER_PATH),
        ), mock.patch.object(
            worker,
            'release_operation_locks',
            side_effect=release_and_switch,
        ):
            if switch_after is None:
                self.assertTrue(
                    worker.dispatch_signed_worker(
                        ['archive', 'refresh']
                    )
                )
            else:
                with self.assertRaisesRegex(
                    worker.Refusal,
                    'worker generation changed',
                ):
                    worker.dispatch_signed_worker(
                        ['archive', 'refresh']
                    )

        self.assertEqual(
            bridge.operations, expected_operations,
        )

        # A stale worker must not leave either lock held.
        descriptors = worker.acquire_operation_locks()

        try:
            current, _, _ = worker.select_signed_worker()

            self.assertEqual(
                current[0],
                (
                    old if switch_after is None else new
                )['manifest_sha256'],
            )
        finally:
            worker.release_operation_locks(descriptors)

    def test_switch_after_dispatch_release_before_exec(self):
        self.exercise_dispatch(1, [])

    def test_switch_between_archive_and_refresh(self):
        self.exercise_dispatch(2, ['archive'])

    def test_unchanged_generation_executes_normally(self):
        self.exercise_dispatch(None, ['archive', 'refresh'])


    def _ssd_launcher_fixture(self, layout='PREVIOUS_ACTIVE', step='DEPLOY'):
        body = b'# Original signed worker\n'
        previous, payload = self.write_generation(self.project, 'v1.1.0', body)
        worker.write_private_file(worker.installed_lock_path(), payload,
                                  mode=0o640, gid=worker.GID)
        incoming = self.project.parent / 'incoming'
        shutil.copytree(self.project, incoming)
        candidate, _ = self.write_generation(incoming, 'v1.2.0', b'# Candidate worker\n')
        stage = self.project.parent / '.homecloud-updater' / candidate['manifest_sha256']
        stage.mkdir(parents=True, mode=0o700)
        incoming.rename(stage / 'repo')
        intent = {'candidate': candidate['manifest_sha256'],
                  'previous': previous['manifest_sha256'],
                  'upload_contract': {'mode': 'on', 'inventory_sha256': '1' * 64,
                      'override': '/etc/homecloud/upload-ssd.compose.json',
                      'override_sha256': '2' * 64, 'gate_sha256': '3' * 64}}
        worker.write_private_file(worker.checkpoint_intent(), worker.canonical(intent).encode(),
                                  gid=worker.ROOT_GID)
        if step is not None:
            entry = {'format': 'homecloud-update-bundle-v1',
                     'candidate': intent['candidate'], 'previous': intent['previous'],
                     'step': step, 'backup_id': '20261214_120000_12345678',
                     'runtime_sha256': '4' * 64, 'candidate_runtime_sha256': '5' * 64,
                     'ssd_operation_id': '6' * 64, 'ssd_checkpoint_sha256': '7' * 64,
                     'ssd_rollback_sha256': '8' * 64}
            worker.advance_bundle(entry, step)
        if layout != 'PREVIOUS_ACTIVE':
            self.project.rename(stage / 'previous')
        if layout == 'CANDIDATE_ACTIVE':
            (stage / 'repo').rename(self.project)
        old_root = self.project if layout == 'PREVIOUS_ACTIVE' else stage / 'previous'
        return previous, body, old_root, stage

    def _assert_ssd_launcher_original(self, fixture):
        previous, body, root, _ = fixture
        intent = worker.checkpoint_intent().read_bytes()
        journal = worker.journal_path().read_bytes() if worker.journal_exists() else None
        descriptors = worker.acquire_operation_locks()
        try:
            generation, path, payload = worker.select_signed_worker()
        finally:
            worker.release_operation_locks(descriptors)
        self.assertEqual(generation, (previous['manifest_sha256'], hashlib.sha256(body).hexdigest()))
        self.assertEqual(path, root / 'deploy/user/update-worker.py')
        self.assertEqual(payload, body)
        self.assertEqual(worker.checkpoint_intent().read_bytes(), intent)
        self.assertEqual(worker.journal_path().read_bytes() if worker.journal_exists() else None,
                         journal)

    def test_ssd_launcher_before_journal_selects_signed_original(self):
        self._assert_ssd_launcher_original(self._ssd_launcher_fixture(step=None))

    def test_ssd_launcher_before_cutover_selects_signed_original(self):
        self._assert_ssd_launcher_original(self._ssd_launcher_fixture())

    def test_ssd_launcher_after_previous_move_selects_signed_original(self):
        self._assert_ssd_launcher_original(self._ssd_launcher_fixture('PREVIOUS_MOVED'))

    def test_ssd_launcher_after_candidate_move_selects_signed_original(self):
        self._assert_ssd_launcher_original(self._ssd_launcher_fixture('CANDIDATE_ACTIVE'))

    def test_ssd_launcher_database_boundary_dispatch_is_not_rollback_admission(self):
        self._assert_ssd_launcher_original(self._ssd_launcher_fixture('CANDIDATE_ACTIVE', 'DATABASE'))
        with self.assertRaisesRegex(worker.Refusal, 'invalid SSD rollback transaction'):
            worker.read_bundle_journal(ssd_recovery=True)

    def test_ssd_launcher_keeps_signed_previous_worker_through_terminal_retirement(self):
        fixture = self._ssd_launcher_fixture('CANDIDATE_ACTIVE', 'COMPLETE')
        entry = worker.read_bundle_journal(ssd_recovery=True, dispatch_only=True)
        candidate, payload = worker.verify_local_deployment(
            worker.load_config(), worker.Deps(), worker.load_public_key())
        terminal = worker.ssd_terminal_receipt_path(entry)
        worker.write_private_file(terminal, worker.canonical({
            'format': 'homecloud-ssd-terminal-v1', 'entry': entry,
            'upload_contract': worker.read_checkpoint_intent()[0]['upload_contract'],
            'candidate_payload_sha256': hashlib.sha256(payload).hexdigest(),
        }).encode(), gid=worker.ROOT_GID)
        worker.write_private_file(worker.installed_lock_path(), payload, mode=0o640,
                                  gid=worker.GID)
        self._assert_ssd_launcher_original(fixture)
        worker.journal_path().rename(worker.ssd_retired_journal_path(entry))
        self._assert_ssd_launcher_original(fixture)
        worker.write_private_file(terminal, worker.canonical({
            'format': 'homecloud-ssd-terminal-v1', 'entry': entry,
            'upload_contract': worker.read_checkpoint_intent()[0]['upload_contract'],
            'candidate_payload_sha256': '0' * 64,
        }).encode(), gid=worker.ROOT_GID)
        with self.assertRaisesRegex(worker.Refusal, 'terminal candidate'):
            worker.select_signed_worker()

    def test_unchanged_v106_launcher_dispatches_previous_qualified_worker_after_move(self):
        previous, _, root, _ = self._ssd_launcher_fixture('CANDIDATE_ACTIVE', 'DATABASE')
        installed_source = subprocess.check_output([
            'git', 'show', '9f76b4b71fed2af1cb4ba562511b145e604424cf:deploy/user/update-worker.py',
        ], cwd=Path(worker.__file__).resolve().parents[2])
        launcher = {'__name__': 'homecloud_v106_launcher_fixture', '__file__': str(worker.WORKER_PATH)}
        exec(compile(installed_source, launcher['__file__'], 'exec'), launcher)
        for key in ('BASE_DIR', 'CONFIG_PATH', 'PUBLIC_KEY_PATH', 'ROOT_UID',
                    'ROOT_GID', 'GID', 'verify_deployment_parents'):
            launcher[key] = getattr(worker, key)

        # The permanent launcher still reads the original transaction schemas,
        # while the original signed generation (not active candidate) owns recovery.
        descriptors = worker.acquire_operation_locks()
        try:
            selected, path, payload = launcher['select_signed_worker']()
        finally:
            worker.release_operation_locks(descriptors)
        self.assertEqual(selected[0], previous['manifest_sha256'])
        self.assertEqual(path, root / 'deploy/user/update-worker.py')
        self.assertEqual(selected[1], hashlib.sha256(payload).hexdigest())

    def test_ssd_launcher_foreign_intent_refused(self):
        self._ssd_launcher_fixture()
        entry, _ = worker.read_checkpoint_intent()
        entry['previous'] = 'f' * 64
        worker.write_private_file(worker.checkpoint_intent(), worker.canonical(entry).encode(),
                                  gid=worker.ROOT_GID)
        descriptors = worker.acquire_operation_locks()
        try:
            with self.assertRaisesRegex(worker.Refusal, 'journal differs from checkpoint intent'):
                worker.select_signed_worker()
        finally:
            worker.release_operation_locks(descriptors)

    def test_ssd_launcher_rejects_modified_original_signed_worker(self):
        _, _, original, _ = self._ssd_launcher_fixture('CANDIDATE_ACTIVE')
        (original / 'deploy/user/update-worker.py').write_bytes(b'# Modified worker\n')
        descriptors = worker.acquire_operation_locks()
        try:
            with self.assertRaisesRegex(worker.Refusal, 'local deployment hash mismatch'):
                worker.select_signed_worker()
        finally:
            worker.release_operation_locks(descriptors)

    def test_ssd_launcher_legacy_journal_refused(self):
        self._ssd_launcher_fixture()
        entry = worker.read_bundle_journal(ssd_recovery=True)
        for name in ('ssd_operation_id', 'ssd_checkpoint_sha256', 'ssd_rollback_sha256'):
            del entry[name]
        worker.advance_bundle(entry, 'DEPLOY')
        descriptors = worker.acquire_operation_locks()
        try:
            with self.assertRaisesRegex(worker.Refusal, 'invalid SSD rollback transaction'):
                worker.select_signed_worker()
        finally:
            worker.release_operation_locks(descriptors)



class FinalReviewMetadataTests(H042StorageTests):
    def prepare_topology(self):
        metadata = self.base / 'io.containerd.metadata.v1.bolt'
        metadata.mkdir(mode=0o700)

        for root, children in (
            (self.content, ('blobs', 'blobs/sha256', 'ingest')),
            (self.snapshot, ('snapshots',)),
        ):
            for child in children:
                (root / child).mkdir(mode=0o700)

        bolt = metadata / 'meta.db'
        overlay = self.snapshot / 'metadata.db'

        for path in (bolt, overlay):
            path.write_bytes(b'metadata')
            path.chmod(0o600)

        process = self.base / 'proc'
        process.mkdir()
        (process / 'fd').mkdir()

        (process / 'root').symlink_to(
            '/', target_is_directory=True,
        )

        (process / 'fd/7').symlink_to(bolt)

        return process, metadata, bolt, overlay

    def test_metadata_files_on_qualified_filesystem(self):
        process, metadata, _, _ = self.prepare_topology()

        with mock.patch.multiple(
            worker,
            containerd_endpoint=mock.Mock(
                return_value=Path('/run/containerd/containerd.sock'),
            ),
            containerd_peer=mock.Mock(return_value=process),
            check_output=mock.Mock(return_value=self.output),
        ):
            result = worker.containerd_storage_paths(
                {}, FakeDeps(), process,
            )

        self.assertEqual(
            result,
            (self.content, self.snapshot, metadata),
        )

    def assert_metadata_refusal(self, target_kind):
        process, _, bolt, overlay = self.prepare_topology()

        target = bolt if target_kind == 'bolt' else overlay
        visible = process / 'root' / str(target).lstrip('/')

        actual_lstat = Path.lstat

        def separate_filesystem(path):
            result = actual_lstat(path)

            if path in (target, visible):
                values = list(result)
                values[2] = result.st_dev + 1
                return os.stat_result(values)

            return result

        candidate, _ = make_lock()
        artifact = {
            'platform_digest': 'sha256:' + 'a' * 64,
            'config_digest': 'sha256:' + 'b' * 64,
        }

        config = worker.load_config()
        deps = FakeDeps()

        with mock.patch.object(
            Path, 'lstat', separate_filesystem,
        ), mock.patch.multiple(
            worker,
            containerd_endpoint=mock.Mock(
                return_value=Path('/run/containerd/containerd.sock'),
            ),
            containerd_peer=mock.Mock(return_value=process),
            check_output=mock.Mock(return_value=self.output),
            docker_pull_storage=mock.Mock(
                side_effect=lambda config, deps:
                    worker.containerd_storage_paths(
                        config, deps, process,
                    ),
            ),
            runtime_qualification=mock.Mock(
                return_value={'backend': artifact},
            ),
            inspect_candidate_image=mock.Mock(
                side_effect=worker.Refusal('not present'),
            ),
            registry_image_bytes=mock.Mock(
                return_value=worker.MIB,
            ),
            compose=mock.Mock(),
        ):
            with self.assertRaises(worker.ResourceRefusal) as error:
                worker.qualify_staged_images(
                    config, deps, candidate, config,
                    {'backend': OLD_BACKEND},
                )

            self.assertEqual(
                error.exception.code, 'RESOURCE_CHECK_FAILED',
            )

            worker.compose.assert_not_called()

    def test_bolt_metadata_separate_filesystem_refused_before_pull(self):
        self.assert_metadata_refusal('bolt')

    def test_overlay_metadata_separate_filesystem_refused_before_pull(self):
        self.assert_metadata_refusal('overlay')



class SSDRetentionTests(WorkerCase):
    """Оригинальные подписи, полные маленькие архивы и durable records; Docker — fixture."""

    def setUp(self):
        super().setUp()
        self.config = worker.load_config()
        self.deps = FakeDeps()
        self.key = worker.load_public_key()
        self.contract = {'mode': 'on', 'inventory_sha256': '1' * 64,
                         'override': '/etc/homecloud/upload-ssd.compose.json',
                         'override_sha256': '2' * 64, 'gate_sha256': '3' * 64}
        self.authority = {'upload_contract': self.contract, 'startup_gate_sha256': '4' * 64,
                          'upload_device': {'uuid': 'fixture-uuid', 'mount_source': '/dev/fixture',
                                            'filesystem_type': 'ext4'}}
        self.physical = {**self.authority['upload_device'], 'mount_identity': [5, 6],
                         'workspace_identity': [5, 7], 'marker_identity': [5, 8],
                         'marker_sha256': '5' * 64}
        helper = self.project / 'deploy/user/update-backup.py'
        for name in worker.UPGRADE_PATHS:
            path = self.project / name
            path.write_bytes(Path(__file__).with_name(path.name).read_bytes() if path == helper
                             else ('fixture:' + name).encode())
            path.chmod(0o644)
        self.sources = {name: hashlib.sha256((self.project / name).read_bytes()).hexdigest()
                        for name in worker.USER_DEPLOYMENT_PATHS + worker.UPGRADE_PATHS}
        self.generations = [make_lock(tag=f'v1.2.{i}', source_files=self.sources) for i in range(5)]
        self.archive_dir = self.base / 'status' / 'archive'
        self.archive_dir.mkdir(mode=0o700)
        self.kits = []
        for index in range(1, 4):
            self.kits.append(self.completed(index))
        self.install(3)
        self.manual = self.base.parent / 'manual-backups'
        self.manual.mkdir(mode=0o700)
        (self.manual / 'keep').write_bytes(b'manual bytes')
        self.unknown = worker.checkpoint_directory('f' * 64)
        (self.unknown / 'unclaimed').write_bytes(b'unknown bytes')
        for guard in (
                mock.patch.object(worker, 'check_ssd_setup'),
                mock.patch.object(worker, 'verify_recovery_runtime',
                                  side_effect=lambda *a, **k: ('fixture-project', hashlib.sha256(self.env_path.read_bytes()).hexdigest())),
                mock.patch.object(worker, 'require_qualified_ssd_update_source', return_value=self.contract),
                mock.patch.object(worker, 'read_ssd_startup_binding', return_value=self.authority),
                mock.patch.object(worker, 'qualified_external_compose', return_value=None),
                mock.patch.object(worker, 'smoke_https'),
        ):
            guard.start()
            self.addCleanup(guard.stop)

    def sign_generation(self, root, index):
        lock, payload = self.generations[index]
        evidence = root / worker.RELEASE_EVIDENCE_DIR
        (evidence / 'release-lock.json').write_bytes(payload)
        (evidence / 'release-lock.json.sig').write_text(openssl_sign(payload))
        return lock, payload

    def runtime(self, index):
        lock, _ = self.generations[index]
        backend, frontend = worker.lock_image_refs(lock)
        return (f'COMPOSE_PROJECT_NAME=fixture-project\nRELEASE_BACKEND_IMAGE={backend}\n'
                f'RELEASE_FRONTEND_IMAGE={frontend}\nSHARE_MIME_POLICY=all\n').encode()

    def install(self, index):
        _, payload = self.sign_generation(self.project, index)
        worker.write_private_file(self.env_path, self.runtime(index), gid=worker.ROOT_GID)
        worker.write_installed_lock(payload)

    def completed(self, index):
        previous, _ = self.generations[index - 1]
        candidate, candidate_payload = self.generations[index]
        identity = candidate['manifest_sha256']
        old = previous['manifest_sha256']
        directory = worker.checkpoint_directory(identity)
        stage = worker.update_work_dir(self.config) / identity
        stage.mkdir(mode=0o700)
        shutil.copytree(self.project, stage / 'previous')
        self.sign_generation(stage / 'previous', index - 1)
        original, desired = self.runtime(index - 1), self.runtime(index)
        digest = lambda raw: hashlib.sha256(raw).hexdigest()
        worker.write_private_file(stage / worker.ROLLBACK_RUNTIME, original, gid=worker.ROOT_GID)
        worker.write_private_file(stage / 'runtime.env', desired, gid=worker.ROOT_GID)
        config = dict(self.config, compose_project_dir=str(stage / 'previous'))
        helper = worker.load_signed_module(config, previous, 'update-backup.py')
        # The signed helper checks real private files using euid (patched by WorkerCase).
        with mock.patch('os.geteuid', return_value=os.getuid()):
            op = digest(('operation:' + identity).encode())
            capture = {'format': helper['CAPTURE_FORMAT'], 'operation_id': op,
                       'installed_manifest_sha256': old, 'runtime_sha256': digest(original),
                       'marker_identity': [1, 2], 'storage_identity': [3, 4],
                       'service_identities': {role: ['1' * 64, 'sha256:' + '2' * 64]
                                              for role in ('db', 'backend', 'frontend', 'ingress')}}
            raw_capture = helper['ssd_record_bytes'](capture)
            worker.write_private_file(directory / 'capture.json', raw_capture, gid=worker.ROOT_GID)
            evidence = {'format': 'homecloud-ssd-quiescence-v1', 'manifest_sha256': old,
                        'runtime_sha256': digest(original), 'upload_contract': self.contract,
                        'upload_physical': self.physical, 'workspace_inventory_sha256': '6' * 64,
                        'marker_identity': [1, 2], 'container_id': '1' * 64,
                        'storage_identity': [3, 4], 'pending_guard_sha256': '7' * 64}
            env = {'HOMECLOUD_RECOVERY_MANIFEST_SHA256': old,
                   'HOMECLOUD_RECOVERY_RUNTIME_SHA256': digest(original)}
            intent = helper['ssd_capture_intent'](directory, env, evidence)
        raw_intent = helper['ssd_record_bytes'](intent)
        worker.write_private_file(directory / worker.SSD_CHECKPOINT_FILES[0], raw_intent, gid=worker.ROOT_GID)
        backup_id = f'20261214_12000{index}_12345678'
        names = worker.rollback_names(backup_id)
        metadata = {'format_version': '2', 'backup_id': backup_id, 'app_version': 'manifest:' + old,
                    'share_policy': {'version': 1, 'configuration': {'SHARE_MIME_POLICY': 'all'}}}
        for role in ('db_dump', 'storage_archive'):
            raw = (role + identity).encode()
            worker.write_private_file(directory / names[role], raw, gid=worker.ROOT_GID)
            metadata.update({role: names[role], role + '_size': len(raw), role + '_sha256': digest(raw)})
        raw_meta = json.dumps(metadata).encode()
        worker.write_private_file(directory / names['meta'], raw_meta, gid=worker.ROOT_GID)
        worker.write_private_file(directory / names['meta_sha256'],
                                  (digest(raw_meta) + '  ' + names['meta'] + '\n').encode(), gid=worker.ROOT_GID)
        receipt = {'format': helper['SSD_RECEIPT_FORMAT'], 'operation_id': op,
                   'intent_sha256': digest(raw_intent), 'backup_id': backup_id, 'metadata_sha256': digest(raw_meta)}
        raw_receipt = helper['ssd_record_bytes'](receipt)
        worker.write_private_file(directory / worker.SSD_CHECKPOINT_FILES[1], raw_receipt, gid=worker.ROOT_GID)
        entry = {'format': 'homecloud-update-bundle-v1', 'candidate': identity, 'previous': old, 'step': 'COMPLETE',
                 'backup_id': backup_id, 'runtime_sha256': digest(original), 'candidate_runtime_sha256': digest(desired),
                 'ssd_operation_id': op, 'ssd_checkpoint_sha256': digest(raw_receipt)}
        bound_intent = {'candidate': identity, 'previous': old, 'upload_contract': self.contract}
        proof = {'format': 'homecloud-ssd-rollback-v1',
                 **{k: v for k, v in entry.items() if k not in ('format', 'step')},
                 'capture_sha256': digest(raw_capture), 'intent_sha256': digest(raw_intent),
                 'checkpoint_intent_sha256': digest(worker.canonical(bound_intent).encode()),
                 'metadata_sha256': digest(raw_meta), **self.authority, 'upload_physical': self.physical,
                 'workspace_inventory_sha256': '6' * 64, 'pending_guard_sha256': '7' * 64}
        raw_proof = (worker.canonical(proof) + '\n').encode()
        worker.write_private_file(directory / worker.SSD_ROLLBACK_PROOF, raw_proof, gid=worker.ROOT_GID)
        entry['ssd_rollback_sha256'] = digest(raw_proof)
        services = {role: {'container_id': letter * 64, 'image_id': 'sha256:' + 'b' * 64,
                           'config_hash': 'c' * 64}
                    for role, letter in [('db', 'a'), ('backend', 'b'), ('frontend', 'c'), ('ingress', 'd')]}
        terminal = {'format': 'homecloud-ssd-terminal-v1', 'entry': entry, 'project': 'fixture-project',
                    'services': services, 'marker': capture['marker_identity'], 'upload_contract': self.contract,
                    'candidate_payload_sha256': digest(candidate_payload), 'proof_sha256': digest(worker.canonical(proof).encode())}
        worker.write_private_file(worker.ssd_terminal_receipt_path(entry),
                                  (worker.canonical(terminal) + '\n').encode(), gid=worker.ROOT_GID)
        worker.write_private_file(worker.ssd_retired_journal_path(entry), worker.canonical(entry).encode(), gid=worker.ROOT_GID)
        worker.write_private_file(worker.ssd_forward_db_binding_path(entry), worker.ssd_forward_db_binding_bytes(
            entry, 'fixture-project', [9, 10, *capture['service_identities']['db']], services['db']), gid=worker.ROOT_GID)
        for role in ('backend', 'frontend', 'ingress'):
            worker.write_private_file(worker.ssd_forward_role_path(entry, role), worker.ssd_forward_role_bytes(
                entry, role, 'fixture-project', services[role]), gid=worker.ROOT_GID)
        if index != 3:
            status = self.write_receipt(identity=identity, updated=f'2026-12-24T11:00:0{index}+00:00')
            (self.base / 'status' / 'current.json').rename(self.archive_dir / worker.receipt_archive_name(status))
        else:
            self.write_receipt(identity=identity)
        return entry, directory, stage

    def archive(self):
        # The Linux production helper uses root euid+file uid together. Fake UID on Mac only;
        # archived signed bytes and real flock/remove operations stay real.
        original = worker.load_signed_module
        with mock.patch.object(worker, 'load_signed_module', wraps=original) as load:
            def fixture_uid(*a, **k):
                helper = original(*a, **k)
                if 'read_ssd_record' in helper:
                    for name in ('read_ssd_record', 'ssd_capture_intent', 'parse_capture'):
                        fn = helper[name]
                        def call(*args, _fn=fn, **kwargs):
                            with mock.patch('os.geteuid', return_value=os.getuid()):
                                return _fn(*args, **kwargs)
                        helper[name] = call
                return helper
            load.side_effect = fixture_uid
            worker.archive(self.deps, ssd_channel='release')

    def assert_kept(self, kit):
        self.assertTrue(kit[1].is_dir())
        self.assertTrue((kit[2] / 'previous').is_dir())

    def test_ssd_archive_prunes_two_historical_kits_and_keeps_latest(self):
        self.archive()
        for kit in self.kits[:2]:
            self.assertFalse(kit[1].exists())
            self.assertFalse(kit[2].exists())
            self.assertTrue(worker.ssd_terminal_receipt_path(kit[0]).exists())
            self.assertTrue(worker.ssd_retired_journal_path(kit[0]).exists())
        self.assert_kept(self.kits[2])
        self.assertEqual((self.manual / 'keep').read_bytes(), b'manual bytes')
        self.assertEqual((self.unknown / 'unclaimed').read_bytes(), b'unknown bytes')
        # Repeated archive must not rehash the current kit when there is no predecessor.
        with mock.patch.object(worker, 'verify_rollback_artifact', wraps=worker.verify_rollback_artifact) as verify:
            self.archive()
        verify.assert_not_called()
        self.assert_kept(self.kits[2])

    def test_ssd_idle_archive_does_not_repeat_unneeded_runtime_qualification(self):
        # First pass does real retention/receipt work; the next timer tick
        # has no obsolete pair or registry and keeps all retained data intact.
        self.archive()
        self.base.chmod(0o750)
        (self.base / 'status').chmod(0o750)
        (self.base / 'inbox').chmod(0o770)
        with mock.patch.object(worker, 'require_qualified_ssd_update_source',
                               wraps=worker.require_qualified_ssd_update_source) as qualify, \
                mock.patch.object(worker, 'maybe_reconcile_site_edge_after_archive',
                                  wraps=worker.maybe_reconcile_site_edge_after_archive) as edge:
            self.archive()
        qualify.assert_not_called()
        edge.assert_called_once()
        self.assert_kept(self.kits[2])

    def test_idle_optimization_refuses_pending_or_uncertain_state(self):
        self.archive()
        self.base.chmod(0o750)
        (self.base / 'status').chmod(0o750)
        (self.base / 'inbox').chmod(0o770)
        identity = self.kits[-1][0]['candidate']
        descriptors = worker.acquire_operation_locks()
        self.addCleanup(worker.release_operation_locks, descriptors)
        def idle():
            return worker.ssd_archive_no_work(self.config, descriptors, identity)
        self.assertTrue(idle())
        for path in (worker.journal_path(), worker.checkpoint_intent(),
                     self.base / 'status/current.json', self.base / 'status/archiving.json',
                     worker.ssd_retention_path(), worker.failed_retention_path(),
                     worker.retention_registry_path(), self.base / 'inbox/request.json',
                     worker.site_edge_pending_path(), worker.nas_pending_state(),
                     self.maintenance / 'maintenance.inhibit'):
            with self.subTest(path=path.name):
                # Even a dangling symlink is an observation of pending or
                # ambiguous authority, never a positive absence proof.
                path.parent.mkdir(parents=True, exist_ok=True)
                path.symlink_to(path.with_name('absent-fixture'))
                try:
                    self.assertFalse(idle())
                finally:
                    path.unlink()
        (self.base / 'inbox').chmod(0o777)
        self.assertFalse(idle())
        (self.base / 'inbox').chmod(0o770)
        target = self.base / 'status' / 'archiving.json'
        original = Path.lstat
        def unreadable(path, *args, **kwargs):
            if path == target:
                raise PermissionError('synthetic inaccessible state')
            return original(path, *args, **kwargs)
        with mock.patch.object(Path, 'lstat', unreadable):
            self.assertFalse(idle())

    def test_idle_optimization_does_not_infer_absence_from_untrusted_retention_path(self):
        self.archive()
        self.base.chmod(0o750)
        (self.base / 'status').chmod(0o750)
        (self.base / 'inbox').chmod(0o770)
        identity = self.kits[-1][0]['candidate']
        predecessor = self.kits[-2][0]['candidate']
        roots = worker.ssd_retention_roots(self.config, predecessor)
        # Another pair member is absent. A dangling symlink is nevertheless
        # ambiguous retention evidence, not a fully trustworthy idle state.
        roots['checkpoint'].symlink_to(roots['checkpoint'].with_name('missing-fixture'))
        descriptors = worker.acquire_operation_locks()
        self.addCleanup(worker.release_operation_locks, descriptors)
        self.assertFalse(worker.ssd_archive_no_work(self.config, descriptors, identity))

    def test_ssd_archive_keeps_old_kits_if_latest_corrupted(self):
        entry, directory, _ = self.kits[-1]
        archive = directory / worker.rollback_names(entry['backup_id'])['storage_archive']
        raw = archive.read_bytes()
        archive.write_bytes(bytes([raw[0] ^ 1]) + raw[1:])
        self.archive()
        for kit in self.kits:
            self.assert_kept(kit)
        self.assertFalse((self.base / 'status' / 'current.json').exists())

    def test_ssd_archive_never_prunes_unproven_predecessor_or_beyond_gap(self):
        entry, directory, _ = self.kits[1]
        (directory / 'other-backup').write_bytes(b'unregistered')
        self.archive()
        for kit in self.kits:
            self.assert_kept(kit)
        self.assertEqual((directory / 'other-backup').read_bytes(), b'unregistered')

    def interrupt_cleanup(self):
        first = self.kits[0][1]
        quarantine = first.with_name('.prune-' + first.name)
        rmtree = shutil.rmtree
        def interrupted(path, *args, **kwargs):
            if Path(path) == quarantine:
                (Path(path) / 'capture.json').unlink()
                raise SystemExit('simulated crash')
            return rmtree(path, *args, **kwargs)
        interrupted.avoids_symlink_attacks = True
        with mock.patch.object(shutil, 'rmtree', interrupted):
            with self.assertRaises(SystemExit):
                self.archive()
        self.assertTrue(quarantine.is_dir())
        self.assert_kept(self.kits[-1])
        return quarantine

    def test_ssd_archive_resumes_registered_partial_removal(self):
        quarantine = self.interrupt_cleanup()
        self.archive()
        self.assertFalse(quarantine.exists())
        for kit in self.kits[:2]:
            self.assertFalse(kit[1].exists())
            self.assertFalse(kit[2].exists())
        self.assert_kept(self.kits[-1])


    def test_ssd_archive_refuses_dangling_symlink_in_predecessor(self):
        _, _, stage = self.kits[1]
        (stage / 'unknown-backup').symlink_to(self.manual / 'keep')
        self.archive()
        for kit in self.kits:
            self.assert_kept(kit)
        self.assertEqual((self.manual / 'keep').read_bytes(), b'manual bytes')

    def test_ssd_archive_pending_registry_refuses_modified_file_and_rollback(self):
        quarantine = self.interrupt_cleanup()
        entry, _, stage = self.kits[0]
        artifact = quarantine / worker.rollback_names(entry['backup_id'])['db_dump']
        raw = artifact.read_bytes()
        artifact.write_bytes(bytes([raw[0] ^ 1]) + raw[1:])  # Same inode and size.
        self.archive()
        self.assertTrue(artifact.exists())
        self.assertTrue(stage.is_dir())
        self.assert_kept(self.kits[1])
        self.install(2)  # Simulate restored installed lock + signed generation.
        self.archive()
        self.assertTrue(quarantine.is_dir())
        self.assert_kept(self.kits[1])
        self.assert_kept(self.kits[2])

    def test_ssd_archive_pending_registry_refuses_foreign_object_in_other_half(self):
        quarantine = self.interrupt_cleanup()
        _, _, stage = self.kits[0]
        (stage / 'manual-backup').write_bytes(b'keep')
        self.archive()
        self.assertTrue(quarantine.is_dir())
        self.assertEqual((stage / 'manual-backup').read_bytes(), b'keep')
        self.assert_kept(self.kits[1])
        self.assert_kept(self.kits[2])

    def test_ssd_archive_pending_registry_refuses_request_and_invalid_registry(self):
        quarantine = self.interrupt_cleanup()
        self.write_request(self.kits[2][0]['candidate'])
        self.archive()
        self.assertTrue(quarantine.is_dir())
        (self.base / 'inbox' / 'request.json').unlink()
        worker.write_private_file(worker.ssd_retention_path(), b'{}', gid=worker.ROOT_GID)
        self.archive()
        self.assertTrue(quarantine.is_dir())
        self.assert_kept(self.kits[1])
        self.assert_kept(self.kits[2])


class H041ImageTests(WorkerCase):
    def setUp(self):
        super().setUp()

        self.write_env()
        self.write_installed_lock()

        self.config = worker.load_config()
        self.deps = FakeDeps()
        self.candidate, _ = make_lock(tag='v1.2.0')

        self.artifact = {
            'platform_digest': 'sha256:' + 'a' * 64,
            'config_digest': 'sha256:' + 'b' * 64,
        }

        self.refs = {
            'backend': OLD_BACKEND,
            'frontend': OLD_FRONTEND,
        }

    def test_background_refresh_never_qualifies_or_pulls_images(self):
        previous, _ = worker.read_installed_lock()

        previous = {
            **previous,
            'source_files': {
                path: 'a' * 64
                for path in worker.UPGRADE_PATHS
            },
        }

        entry = {
            'tag': self.candidate['tag'],
            'manifestSha256': self.candidate['manifest_sha256'],
        }

        with mock.patch.multiple(
            worker,
            read_installed_lock=mock.Mock(
                return_value=(previous, b'fixture'),
            ),
            verify_local_deployment=mock.Mock(
                return_value=(previous, b'fixture'),
            ),
            active_channel=mock.Mock(return_value='release'),
            verify_recovery_runtime=mock.Mock(
                return_value=('fixture', 'a' * 64),
            ),
            verify_recovery_services=mock.Mock(),
            check_deployment_compatibility=mock.Mock(),
            load_signed_module=mock.Mock(return_value={}),
            check_applied_history=mock.Mock(),
            load_release_catalog=mock.Mock(return_value={
                'expiresAt': int(NOW.timestamp()) + 300,
            }),
            highest_release=mock.Mock(return_value=entry),
            stage_release=mock.Mock(return_value=(
                self.candidate, b'fixture', self.project,
                self.config, self.refs, [],
            )),
            qualify_staged_images=mock.Mock(),
            check_staged_postgres=mock.Mock(),
            compose=mock.Mock(),
        ):
            worker.refresh_release_candidate(self.deps)

            worker.qualify_staged_images.assert_not_called()
            worker.check_staged_postgres.assert_not_called()
            worker.compose.assert_not_called()

        receipt = json.loads(
            (self.base / 'status' / 'release-candidate.json')
            .read_bytes()
        )

        self.assertEqual(receipt['status'], 'available')

    def test_ssd_test_discovery_qualifies_and_stages_without_oci_pull(self):
        previous, payload = worker.read_installed_lock()
        previous = {**previous, 'source_files': {p: 'a' * 64 for p in worker.UPGRADE_PATHS}}
        entry = {'tag': self.candidate['tag'], 'manifestSha256': self.candidate['manifest_sha256']}
        upload = {'mode': 'on', 'inventory_sha256': 'd' * 64}
        with mock.patch.multiple(
                worker,
                read_upload_lifecycle_inventory=mock.Mock(return_value=(None, {'upload': {}}, b'')),
                read_installed_lock=mock.Mock(return_value=(previous, payload)),
                verify_local_deployment=mock.Mock(return_value=(previous, payload)),
                active_channel=mock.Mock(return_value='test'),
                verify_recovery_runtime=mock.Mock(return_value=('fixture', 'a' * 64)),
                verify_recovery_services=mock.Mock(),
                check_deployment_compatibility=mock.Mock(),
                require_qualified_ssd_update_source=mock.Mock(return_value=upload),
                load_signed_module=mock.Mock(return_value={}),
                check_applied_history=mock.Mock(),
                load_release_catalog=mock.Mock(return_value={'expiresAt': int(NOW.timestamp()) + 300}),
                highest_release=mock.Mock(return_value=entry),
                stage_release=mock.Mock(return_value=(self.candidate, b'fixture', self.project,
                                                      self.config, self.refs, [])),
                qualify_staged_images=mock.Mock(),
                compose=mock.Mock()):
            worker.refresh_release_candidate(self.deps, ssd_channel='test')
            worker.require_qualified_ssd_update_source.assert_called_once()
            worker.verify_recovery_services.assert_not_called()
            self.assertEqual(worker.stage_release.call_args.kwargs,
                             {'discovery': True, 'qualified_ssd_source': upload})
            self.assertEqual(worker.check_applied_history.call_args.kwargs, {'upload_receipt': upload})
            worker.qualify_staged_images.assert_not_called()
            worker.compose.assert_not_called()
        receipt = json.loads((self.base / 'status' / 'release-candidate.json').read_bytes())
        self.assertEqual(receipt['status'], 'available')

    def test_capacity_refusal_precedes_first_pull(self):
        for code in (
            'INSUFFICIENT_DISK_SPACE',
            'RESOURCE_CHECK_FAILED',
        ):
            with self.subTest(code=code):
                with mock.patch.multiple(
                    worker,
                    runtime_qualification=mock.Mock(
                        return_value={
                            role: self.artifact
                            for role in self.refs
                        },
                    ),
                    inspect_candidate_image=mock.Mock(
                        side_effect=worker.Refusal('not present'),
                    ),
                    registry_image_bytes=mock.Mock(
                        return_value=worker.MIB,
                    ),
                    check_pull_capacity=mock.Mock(
                        side_effect=worker.ResourceRefusal(
                            code, 'fixture refusal',
                        ),
                    ),
                    compose=mock.Mock(),
                ):
                    with self.assertRaises(worker.ResourceRefusal):
                        worker.qualify_staged_images(
                            self.config, self.deps,
                            self.candidate, self.config,
                            self.refs,
                        )

                    worker.compose.assert_not_called()

                    worker.check_pull_capacity.assert_called_once_with(
                        self.config, self.deps,
                        [worker.MIB, worker.MIB],
                    )

    def test_shared_backend_preview_image_is_pulled_once_and_counted_once(self):
        observed = {'Os': 'linux', 'Architecture': 'amd64', 'Id': self.artifact['config_digest']}
        def inspect(*_):
            if not worker.compose.call_count:
                raise worker.Refusal('missing')
            return observed
        with mock.patch.multiple(worker,
                runtime_qualification=mock.Mock(return_value={'backend': self.artifact}),
                inspect_candidate_image=mock.Mock(side_effect=inspect),
                registry_image_bytes=mock.Mock(return_value=worker.MIB),
                check_pull_capacity=mock.Mock(), compose=mock.Mock()):
            worker.qualify_staged_images(self.config, self.deps, self.candidate, self.config,
                                         {'backend': OLD_BACKEND, 'preview-worker': OLD_BACKEND})
            self.assertEqual(worker.inspect_candidate_image.call_count, 2)
            worker.registry_image_bytes.assert_called_once_with(self.deps, OLD_BACKEND, self.artifact)
            worker.check_pull_capacity.assert_called_once_with(self.config, self.deps, [worker.MIB])
            worker.compose.assert_called_once_with(self.config, self.deps, 'pull', 'backend')

    def test_shared_cached_image_is_inspected_once_without_pull(self):
        observed = {'Os': 'linux', 'Architecture': 'amd64', 'Id': self.artifact['config_digest']}
        with mock.patch.multiple(worker,
                runtime_qualification=mock.Mock(return_value={'backend': self.artifact}),
                inspect_candidate_image=mock.Mock(return_value=observed),
                registry_image_bytes=mock.Mock(), check_pull_capacity=mock.Mock(), compose=mock.Mock()):
            worker.qualify_staged_images(self.config, self.deps, self.candidate, self.config,
                                         {'backend': OLD_BACKEND, 'preview-worker': OLD_BACKEND})
            worker.inspect_candidate_image.assert_called_once_with(self.config, self.deps, OLD_BACKEND)
            worker.registry_image_bytes.assert_not_called()
            worker.compose.assert_not_called()
            worker.check_pull_capacity.assert_called_once_with(self.config, self.deps, [])

    def test_shared_reference_with_conflicting_signed_identity_refuses_before_pull(self):
        other = {**self.artifact, 'config_digest': 'sha256:' + 'f' * 64}
        with mock.patch.multiple(worker,
                runtime_qualification=mock.Mock(return_value={'backend': self.artifact, 'frontend': other}),
                inspect_candidate_image=mock.Mock(side_effect=worker.Refusal('missing')),
                registry_image_bytes=mock.Mock(return_value=worker.MIB),
                check_pull_capacity=mock.Mock(), compose=mock.Mock()):
            with self.assertRaisesRegex(worker.Refusal, 'conflicting signed image qualification'):
                worker.qualify_staged_images(self.config, self.deps, self.candidate, self.config,
                                             {'backend': OLD_BACKEND, 'frontend': OLD_BACKEND})
            worker.compose.assert_not_called()

    def test_timing_has_fixed_labels_monotonic_duration_and_verified_bytes(self):
        import io
        from contextlib import redirect_stderr
        output = io.StringIO()
        with redirect_stderr(output), mock.patch.object(worker.time, 'monotonic_ns', side_effect=[10_000_000_000, 10_125_000_000]):
            with worker.timed_update_stage('CHECKPOINT_HASH', bytes_count=321):
                pass
        self.assertEqual(output.getvalue(), 'UPDATE_TIMING stage=CHECKPOINT_HASH result=ok elapsed_ms=125 bytes=321\n')

    def test_timing_failure_preserves_error_without_leaking_details_or_bytes(self):
        import io
        from contextlib import redirect_stderr
        output = io.StringIO()
        error = OSError('/private/backup/file')
        with redirect_stderr(output), mock.patch.object(worker.time, 'monotonic_ns', side_effect=[1_000_000_000, 2_000_000_000]):
            with self.assertRaises(OSError) as raised:
                with worker.timed_update_stage('CHECKPOINT_HASH', bytes_count=321):
                    raise error
        self.assertIs(raised.exception, error)
        self.assertEqual(output.getvalue(), 'UPDATE_TIMING stage=CHECKPOINT_HASH result=failed elapsed_ms=1000\n')

    def test_reporting_never_overwrites_foreign_manual_or_terminal_receipt(self):
        identity = 'a' * 64
        path = self.base / 'status' / 'current.json'
        self.assertFalse(worker.report_update_phase(identity, self.deps, 'START_DATABASE'))
        self.assertFalse(path.exists())
        for existing, state, phase in ((identity, 'MANUAL_RECOVERY_REQUIRED', 'RECOVER'),
                                       (identity, 'INSTALLED', 'COMPLETE'),
                                       ('b' * 64, 'RUNNING', 'BACKUP')):
            worker.publish_status(existing, state, phase, self.deps)
            before = path.read_bytes()
            self.assertFalse(worker.report_update_phase(identity, self.deps, 'START_DATABASE'))
            self.assertEqual(path.read_bytes(), before)
        worker.publish_status(identity, 'RUNNING', 'BACKUP', self.deps)
        self.assertTrue(worker.report_update_phase(identity, self.deps, 'START_DATABASE'))
        self.assertEqual(json.loads(path.read_bytes())['phase'], 'START_DATABASE')

    def test_progress_does_not_repair_a_malformed_running_receipt(self):
        identity = 'a' * 64
        path = self.base / 'status' / 'current.json'
        worker.publish_status(identity, 'RUNNING', 'BACKUP', self.deps)
        state = json.loads(path.read_bytes())
        state.pop('updatedAt')
        raw = json.dumps(state).encode()
        path.write_bytes(raw)
        self.assertFalse(worker.report_update_phase(identity, self.deps, 'START_DATABASE'))
        self.assertEqual(path.read_bytes(), raw)

    def test_full_archive_hash_is_measured_and_rejects_equal_size_tampering(self):
        import io
        from contextlib import redirect_stderr
        archive = self.base / 'synthetic.bin'
        content = b'A' * (2 * worker.MIB + 13)
        archive.write_bytes(content)
        archive.chmod(0o600)
        expected = hashlib.sha256(content).hexdigest()
        output = io.StringIO()
        with redirect_stderr(output):
            worker.verify_rollback_artifact(archive, len(content), expected)
            archive.write_bytes(b'B' + content[1:])
            with self.assertRaisesRegex(worker.Refusal, 'content integrity mismatch'):
                worker.verify_rollback_artifact(archive, len(content), expected)
        lines = output.getvalue().splitlines()
        self.assertRegex(lines[0], rf'^UPDATE_TIMING stage=CHECKPOINT_HASH result=ok elapsed_ms=\d+ bytes={len(content)}$')
        self.assertRegex(lines[1], r'^UPDATE_TIMING stage=CHECKPOINT_HASH result=failed elapsed_ms=\d+$')

    def test_installation_qualifies_images_before_capture_and_reports_actual_phase(self):
        identity = self.candidate['manifest_sha256']
        installed, _ = worker.read_installed_lock()
        entry = {'manifestSha256': identity, 'tag': self.candidate['tag']}
        path = self.base / 'status' / 'current.json'
        events = []
        def phase(expected):
            value = json.loads(path.read_bytes())
            self.assertEqual(value['status'], 'RUNNING')
            self.assertEqual(value['manifestSha256'], identity)
            self.assertEqual(value['phase'], expected)
            events.append(expected)
        def stage(*args, **kwargs):
            phase('STAGE_DEPLOYMENT')
            return self.candidate, b'', self.project, self.config, self.refs, []
        def capture(*args, **kwargs):
            phase('CHECK_COMPATIBILITY')
        for refused in (False, True):
            with self.subTest(refused=refused):
                events.clear()
                def images(*_):
                    phase('VERIFY_IMAGES')
                    if refused:
                        raise worker.Refusal('fixture signed image mismatch')
                with mock.patch.multiple(worker,
                        load_public_key=mock.Mock(return_value=b'key'),
                        verify_local_deployment=mock.Mock(return_value=(installed, b'')),
                        check_deployment_compatibility=mock.Mock(),
                        verify_recovery_runtime=mock.Mock(return_value=('fixture', 'a' * 64)),
                        load_signed_module=mock.Mock(return_value={}),
                        verify_recovery_services=mock.Mock(), check_applied_history=mock.Mock(),
                        load_release_catalog=mock.Mock(return_value={}),
                        highest_release=mock.Mock(return_value=entry), stage_release=mock.Mock(side_effect=stage),
                        cleanup_failed_retention=mock.Mock(), qualify_staged_images=mock.Mock(side_effect=images),
                        check_staged_postgres=mock.Mock(side_effect=lambda *a, **k: phase('CHECK_COMPATIBILITY')),
                        capture_and_activate=mock.Mock(side_effect=capture)):
                    if refused:
                        with self.assertRaises(worker.Refusal):
                            worker.install_signed_bundle(self.config, self.deps, (), identity, installed)
                        self.assertEqual(events, ['STAGE_DEPLOYMENT', 'VERIFY_IMAGES'])
                        self.assertEqual(json.loads(path.read_bytes())['phase'], 'PREPARATION')
                        worker.capture_and_activate.assert_not_called()
                    else:
                        worker.install_signed_bundle(self.config, self.deps, (), identity, installed)
                        self.assertEqual(events, ['STAGE_DEPLOYMENT', 'VERIFY_IMAGES', 'CHECK_COMPATIBILITY', 'CHECK_COMPATIBILITY'])
                        worker.capture_and_activate.assert_called_once()

    def test_pull_preserves_signed_image_identity_check(self):
        observed = {
            'Os': 'linux',
            'Architecture': 'amd64',
            'Id': 'sha256:' + 'f' * 64,
        }

        with mock.patch.multiple(
            worker,
            runtime_qualification=mock.Mock(
                return_value={'backend': self.artifact},
            ),
            inspect_candidate_image=mock.Mock(
                side_effect=[
                    worker.Refusal('not present'), observed,
                ],
            ),
            registry_image_bytes=mock.Mock(
                return_value=worker.MIB,
            ),
            check_pull_capacity=mock.Mock(),
            compose=mock.Mock(),
        ):
            with self.assertRaisesRegex(
                worker.Refusal,
                'image identity differs',
            ):
                worker.qualify_staged_images(
                    self.config, self.deps,
                    self.candidate, self.config,
                    {'backend': OLD_BACKEND},
                )

            worker.compose.assert_called_once_with(
                self.config, self.deps, 'pull', 'backend',
            )

    def test_unknown_storage_topology_fails_closed(self):
        with mock.patch.object(
            worker, 'docker_pull_storage',
            side_effect=worker.Refusal('ambiguous storage'),
        ):
            with self.assertRaises(worker.ResourceRefusal) as error:
                worker.check_pull_capacity(
                    self.config, self.deps, [worker.MIB],
                )

        self.assertEqual(
            error.exception.code, 'RESOURCE_CHECK_FAILED',
        )

    def test_containerd_and_download_space_combined(self):
        with mock.patch.object(
            worker, 'docker_pull_storage',
            return_value={
                'temporary': '/docker/tmp',
                'content': '/containerd/content',
                'unpacked': '/containerd/snapshots',
                'metadata': '/containerd/metadata',
                'docker': '/docker',
            },
        ), mock.patch.object(
            worker, 'disk_sample',
            return_value=(1, 10 * worker.GIB, 1000000),
        ):
            with self.assertRaises(worker.ResourceRefusal) as error:
                worker.check_pull_capacity(
                    self.config, self.deps, [worker.GIB],
                )

        self.assertEqual(
            error.exception.code, 'INSUFFICIENT_DISK_SPACE',
        )


class H041FailedRetentionTests(WorkerCase):
    def setUp(self):
        super().setUp()
        self.write_env()
        self.write_installed_lock()

        self.entry = {
            'candidate': 'a' * 64,
            'previous': 'b' * 64,
        }

    def attempt(self, payload):
        directory = worker.checkpoint_directory(
            self.entry['candidate'],
        )

        worker.write_private_file(
            directory / 'capture.json', payload,
        )

        worker.write_private_file(
            worker.checkpoint_intent(),
            worker.canonical(self.entry).encode(),
        )

        worker.retain_failed_checkpoint(
            self.entry, None, 'capture',
        )

        registry = worker.read_failed_retention()

        retained = (
            directory.parent / registry['pending']['name']
        )

        worker.clear_checkpoint_intent()

        return retained

    def test_repeated_failures_are_bounded(self):
        unknown = worker.checkpoint_directory(
            'f' * 64,
        ).with_name('.retained-unknown')

        unknown.mkdir(mode=0o700)

        (unknown / 'unrelated').write_bytes(b'keep')

        ordinary = self.base / 'backups'
        ordinary.mkdir()

        (ordinary / 'personal').write_bytes(b'keep')

        protected = worker.checkpoint_directory('c' * 64)

        (protected / 'successful-backup').write_bytes(b'keep')

        previous = None

        for index in range(5):
            current = self.attempt(str(index).encode())

            worker.cleanup_failed_retention()

            if previous is not None:
                self.assertFalse(previous.exists())

            self.assertTrue(current.exists())
            previous = current

        registry = worker.read_failed_retention()

        self.assertEqual(len(registry['kept']), 1)
        self.assertEqual(registry['obsolete'], [])

        self.assertTrue(protected.exists())
        self.assertEqual(
            (unknown / 'unrelated').read_bytes(), b'keep',
        )
        self.assertEqual(
            (ordinary / 'personal').read_bytes(), b'keep',
        )

    def test_active_intent_blocks_cleanup(self):
        retained = self.attempt(b'fixture')

        worker.write_private_file(
            worker.checkpoint_intent(),
            worker.canonical(self.entry).encode(),
        )

        with self.assertRaises(worker.Refusal):
            worker.cleanup_failed_retention()

        self.assertTrue(retained.exists())

    def test_interrupted_cleanup_resumes(self):
        first = self.attempt(b'first')

        worker.cleanup_failed_retention()

        second = self.attempt(b'second')

        quarantine = first.with_name(
            '.prune-' + first.name,
        )

        original_rmtree = shutil.rmtree

        def interrupted(path, *args, **kwargs):
            if Path(path) != quarantine:
                return original_rmtree(path, *args, **kwargs)

            (quarantine / 'capture.json').unlink()

            raise SystemExit('interrupted failed cleanup')

        interrupted.avoids_symlink_attacks = True

        with mock.patch.object(
            shutil, 'rmtree', interrupted,
        ):
            with self.assertRaises(SystemExit):
                worker.cleanup_failed_retention()

        self.assertTrue(second.exists())
        self.assertTrue(quarantine.exists())

        worker.cleanup_failed_retention()
        worker.cleanup_failed_retention()

        self.assertFalse(quarantine.exists())
        self.assertTrue(second.exists())

        self.assertEqual(
            worker.read_failed_retention()['obsolete'], [],
        )

    def test_registered_rename_resumes_idempotently(self):
        directory = worker.checkpoint_directory(
            self.entry['candidate'],
        )

        worker.write_private_file(
            directory / 'capture.json', b'fixture',
        )

        worker.write_private_file(
            worker.checkpoint_intent(),
            worker.canonical(self.entry).encode(),
        )

        with mock.patch.object(
            os, 'rename',
            side_effect=SystemExit('before rename'),
        ):
            with self.assertRaises(SystemExit):
                worker.retain_failed_checkpoint(
                    self.entry, None, 'capture',
                )

        registered = worker.read_failed_retention()['pending']

        self.assertTrue(directory.exists())

        worker.retain_failed_checkpoint(
            self.entry, None, 'capture',
        )

        worker.retain_failed_checkpoint(
            self.entry, None, 'capture',
        )

        self.assertEqual(
            worker.read_failed_retention()['pending'],
            registered,
        )

        worker.clear_checkpoint_intent()
        worker.cleanup_failed_retention()

        self.assertEqual(
            len(worker.read_failed_retention()['kept']), 1,
        )



class CheckpointResumeTests(WorkerCase):
    def setUp(self):
        super().setUp()
        self.write_env()
        self.write_installed_lock()
        self.config = worker.load_config()
        self.previous, _ = worker.read_installed_lock()
        self.candidate, _ = make_lock(tag='v1.2.0')
        self.identity = self.candidate['manifest_sha256']
        self.deps = FakeDeps()

        worker.write_private_file(
            worker.checkpoint_intent(),
            worker.canonical({
                'candidate': self.identity,
                'previous': self.previous['manifest_sha256'],
            }).encode(),
        )

        self.directory = worker.checkpoint_directory(
            self.identity
        )

        (self.directory / 'capture.json').write_text('{}')

        self.write_receipt(
            status='MANUAL_RECOVERY_REQUIRED',
            phase='RECOVER',
            identity=self.identity,
        )

    def test_timer_does_not_repeat_failed_checkpoint_recovery(self):
        with mock.patch.object(
                worker, 'checkpoint_call',
        ) as recover:

            self.assertTrue(
                worker.recover_checkpoint(
                    self.config, self.deps, (),
                )
            )

        recover.assert_not_called()
        self.assertTrue(worker.checkpoint_intent().exists())

    def test_resume_recovers_checkpoint_without_bundle_journal(self):
        self.assertFalse(worker.journal_exists())

        with mock.patch.object(
                worker, 'checkpoint_call',
                return_value={
                    'backup_id': '20261203_102000_01234567',
                },
        ) as recover:

            worker.main(['resume'], deps=self.deps)

        recover.assert_called_once()
        self.assertEqual(recover.call_args.args[-1], 'recover')

        self.assertFalse(worker.checkpoint_intent().exists())
        self.assertFalse(worker.journal_exists())

        self.assertEqual(self.read_status()['status'], 'STOP')
        self.assertEqual(self.read_status()['phase'], 'ROLLBACK')

        self.assertEqual(
            worker.read_installed_lock()[0]['manifest_sha256'],
            self.previous['manifest_sha256'],
        )

    def test_repeat_resume_after_success_is_noop(self):
        with mock.patch.object(
                worker, 'checkpoint_call',
                return_value={
                    'backup_id': '20261203_102000_01234567',
                },
        ) as recover:
            worker.main(['resume'], deps=self.deps)

            status = self.read_status()
            installed = worker.read_installed_lock()[1]

            worker.main(['resume'], deps=self.deps)

        recover.assert_called_once()
        self.assertEqual(self.read_status(), status)
        self.assertEqual(worker.read_installed_lock()[1], installed)
        self.assertFalse(worker.checkpoint_intent().exists())
        self.assertFalse(worker.journal_exists())

    def test_foreign_receipt_cannot_resume_checkpoint(self):
        self.write_receipt(
            status='MANUAL_RECOVERY_REQUIRED',
            phase='RECOVER',
            identity='f' * 64,
        )

        with mock.patch.object(
                worker, 'checkpoint_call',
        ) as recover:

            with self.assertRaises(worker.Refusal):
                worker.main(['resume'], deps=self.deps)

        recover.assert_not_called()
        self.assertTrue(worker.checkpoint_intent().exists())

    def test_interruption_after_terminal_receipt_preserves_intent(self):
        with mock.patch.object(
                worker, 'checkpoint_call',
                return_value={
                    'backup_id': '20261203_102000_01234567',
                },
        ), mock.patch.object(
                worker, 'clear_checkpoint_intent',
                side_effect=SystemExit('simulated interruption'),
        ):

            with self.assertRaises(SystemExit):
                worker.main(['resume'], deps=self.deps)

        self.assertEqual(self.read_status()['status'], 'STOP')
        self.assertTrue(worker.checkpoint_intent().exists())

        with mock.patch.object(worker, 'smoke'), \
                mock.patch.object(worker, 'checkpoint_call') as recover:

            self.assertTrue(
                worker.recover_checkpoint(
                    self.config, self.deps, (),
                )
            )

        recover.assert_not_called()
        self.assertFalse(worker.checkpoint_intent().exists())



class BootstrapTests(WorkerCase):
    def install_lock(self):
        return self.base / 'status' / 'installed-lock.json'

    def test_bootstrap_binds_installed_release(self):
        lock, payload = make_lock(tag='v1.1.0')
        backend_ref = lock['images']['backend']['repository'] + '@' + lock['images']['backend']['digest']
        frontend_ref = lock['images']['frontend']['repository'] + '@' + lock['images']['frontend']['digest']
        self.write_env(backend_ref, frontend_ref)
        deps = FakeDeps(github_routes(payload, openssl_sign(payload)))
        worker.bootstrap(deps)
        self.assertEqual(deps.http_calls, [])

        self.assertTrue(deps.readonly_calls)
        self.assertIn(
            ('https://192.168.1.10:443/', 'cloud.example.com'),
            deps.smoke_calls,
        )

        self.assertEqual(self.install_lock().read_bytes(), payload)
        self.assertEqual(deps.compose_calls, [])
        self.assertFalse((self.base / 'status' / 'current.json').exists())

    def test_bootstrap_requires_actual_healthy_runtime(self):
        self.write_env()

        for failure in ('image', 'database', 'https'):
            with self.subTest(failure=failure):
                deps = FakeDeps()

                if failure == 'image':
                    deps.inspected_image_override = 'foreign/image:latest'
                elif failure == 'database':
                    deps.actual_migrations.append('UnexpectedMigration')
                else:
                    deps.smoke_statuses = [404]

                with self.assertRaises(worker.Refusal):
                    worker.bootstrap(deps)

                self.assertFalse(self.install_lock().exists())
                self.assertEqual(deps.compose_calls, [])

    def test_bootstrap_ssd_test_binds_only_after_runtime_history_and_https(self):
        lock, payload = make_lock(tag='test-' + 'e' * 40)
        self.write_env(*worker.lock_image_refs(lock))
        phases = []
        deps = FakeDeps()
        receipt = {'mode': 'on'}

        with mock.patch.object(worker, 'read_upload_lifecycle_inventory',
                               return_value=(None, {'upload': {}}, b'')), \
                mock.patch.object(worker, 'active_channel', return_value='test'), \
                mock.patch.object(worker, 'verify_local_deployment', return_value=(lock, payload)), \
                mock.patch.object(worker, 'verify_recovery_runtime', return_value=('fixture', 'id')), \
                mock.patch.object(worker, 'require_qualified_ssd_update_source',
                                  side_effect=lambda *a: phases.append('qualified') or receipt), \
                mock.patch.object(worker, 'read_upload_lifecycle_contract', return_value=receipt), \
                mock.patch.object(worker, 'load_signed_module', return_value={}), \
                mock.patch.object(worker, 'check_applied_history',
                                  side_effect=lambda *a, **k: phases.append('history')) as history, \
                mock.patch.object(worker, 'smoke_https', side_effect=lambda *a: phases.append('https')), \
                mock.patch.object(worker, 'smoke') as legacy:
            worker.bootstrap(deps, ssd_channel='test')
            self.assertEqual(history.call_args.kwargs, {'upload_receipt': receipt})
            legacy.assert_not_called()
        self.assertEqual(phases, ['qualified', 'history', 'https'])
        self.assertEqual(self.install_lock().read_bytes(), payload)

    def test_bootstrap_ssd_test_refuses_release_or_missing_runtime_proof(self):
        lock, payload = make_lock(tag="test-" + "e" * 40)
        self.write_env(*worker.lock_image_refs(lock))
        for channel in ('release', 'test'):
            with self.subTest(channel=channel), \
                    mock.patch.object(worker, 'read_upload_lifecycle_inventory',
                                      return_value=(None, {'upload': {}}, b'')), \
                    mock.patch.object(worker, 'active_channel', return_value=channel), \
                    mock.patch.object(worker, 'verify_recovery_runtime', return_value=('fixture', 'id')), \
                    mock.patch.object(worker, 'verify_local_deployment', return_value=(lock, payload)), \
                    mock.patch.object(worker, 'require_qualified_ssd_update_source',
                                      side_effect=worker.Refusal('missing signed protocol')) as qualified:
                with self.assertRaises(worker.Refusal):
                    worker.bootstrap(FakeDeps(), ssd_channel='test')
                if channel == 'release':
                    qualified.assert_not_called()
                else:
                    qualified.assert_called_once()
                self.assertFalse(self.install_lock().exists())

    def test_bootstrap_refuses_existing_lock(self):
        self.write_env()
        self.write_installed_lock(tag='v1.1.0')
        with self.assertRaises(worker.Refusal):
            worker.bootstrap(FakeDeps())

    def test_bootstrap_refuses_when_runtime_images_differ_from_signed_deployment(self):
        for role in ('backend', 'frontend'):
            with self.subTest(role=role):
                foreign_ref = (
                    'ghcr.io/' + REPO + '/' + role
                    + '@sha256:' + 'f' * 64
                )

                self.write_env(**{
                    role + '_ref': foreign_ref,
                })

                deps = FakeDeps()

                with self.assertRaisesRegex(
                    worker.Refusal,
                    'installed images differ from signed deployment',
                ):
                    worker.bootstrap(deps)

                self.assertFalse(self.install_lock().exists())
                self.assertEqual(deps.http_calls, [])
                self.assertEqual(deps.compose_calls, [])

    def test_bootstrap_refuses_foreign_signature(self):
        lock, payload = make_lock(tag='v1.1.0')
        backend_ref = lock['images']['backend']['repository'] + '@' + lock['images']['backend']['digest']
        frontend_ref = lock['images']['frontend']['repository'] + '@' + lock['images']['frontend']['digest']
        self.write_env(backend_ref, frontend_ref)
        foreign = openssl_sign(payload, FOREIGN_PRIVATE_DER)
        self.proof_sig.write_text(foreign)

        with self.assertRaises(worker.Refusal):
            worker.bootstrap(FakeDeps())
        self.assertFalse(self.install_lock().exists())

    def test_bootstrap_refuses_unpinned_refs(self):
        self.write_env('ghcr.io/' + REPO + '/backend:latest',
                       'ghcr.io/' + REPO + '/frontend:latest')
        with self.assertRaises(worker.Refusal):
            worker.bootstrap(FakeDeps())


class ArchiveTests(WorkerCase):
    def archive_dir(self):
        return self.base / 'status' / 'archive'

    def test_archive_rotates_installed_receipt(self):
        self.write_receipt()
        worker.archive(FakeDeps())
        self.assertFalse((self.base / 'status' / 'current.json').exists())
        self.assertFalse((self.base / 'status' / 'archiving.json').exists())
        archived = list(self.archive_dir().iterdir())
        self.assertEqual(len(archived), 1)
        value = json.loads(archived[0].read_text())
        self.assertEqual(value['status'], 'INSTALLED')

    def test_archive_without_receipt_is_noop(self):
        worker.archive(FakeDeps())
        self.assertFalse(self.archive_dir().exists())

    def test_interrupted_marker_write_does_not_block_next_archive(self):
        self.write_receipt()
        original_replace = worker.os.replace

        def interrupted(source, destination):
            if str(destination).endswith('/archiving.json'):
                raise OSError('simulated crash before durable marker')
            return original_replace(source, destination)

        with mock.patch.object(worker.os, 'replace', side_effect=interrupted):
            with self.assertRaises(OSError):
                worker.archive(FakeDeps())
        self.assertFalse((self.base / 'status' / 'archiving.json').exists())
        worker.archive(FakeDeps())
        self.assertFalse((self.base / 'status' / 'current.json').exists())
        self.assertEqual(len(list(self.archive_dir().iterdir())), 1)

    def test_short_marker_writes_publish_complete_json(self):
        receipt = self.write_receipt()
        name = worker.receipt_archive_name(receipt)
        original_write = worker.os.write

        def short_write(descriptor, data):
            return original_write(descriptor, bytes(data)[:3])

        with mock.patch.object(worker.os, 'write', side_effect=short_write):
            worker.create_marker(receipt['manifestSha256'], name)

        marker = json.loads((self.base / 'status' / 'archiving.json').read_text())
        self.assertEqual(marker['archiveName'], name)
        worker.archive(FakeDeps())
        self.assertFalse((self.base / 'status' / 'archiving.json').exists())

    def test_archive_manual_recovery_refused(self):
        self.write_receipt(status='MANUAL_RECOVERY_REQUIRED', phase='ROLLBACK')
        with self.assertRaises(worker.Refusal):
            worker.archive(FakeDeps())
        self.assertTrue((self.base / 'status' / 'current.json').exists())

    def test_archive_blocked_by_pending_request(self):
        self.write_receipt()
        self.write_request('b' * 64)
        with self.assertRaises(worker.Refusal):
            worker.archive(FakeDeps())
        self.assertTrue((self.base / 'status' / 'current.json').exists())

    def test_archive_resumes_after_crash_post_link(self):
        # Крах после hardlink, до удаления current.json: marker + обе копии.
        receipt = self.write_receipt()
        name = worker.receipt_archive_name(receipt)
        worker.create_marker(receipt['manifestSha256'], name)
        self.archive_dir().mkdir()
        os.link(self.base / 'status' / 'current.json', self.archive_dir() / name)
        worker.archive(FakeDeps())
        self.assertFalse((self.base / 'status' / 'current.json').exists())
        self.assertFalse((self.base / 'status' / 'archiving.json').exists())
        self.assertTrue((self.archive_dir() / name).exists())

    def test_archive_resumes_marker_only(self):
        # Крах после удаления current.json, до удаления marker.
        receipt = self.write_receipt()
        name = worker.receipt_archive_name(receipt)
        worker.create_marker(receipt['manifestSha256'], name)
        self.archive_dir().mkdir()
        os.link(self.base / 'status' / 'current.json', self.archive_dir() / name)
        os.unlink(self.base / 'status' / 'current.json')
        worker.archive(FakeDeps())
        self.assertFalse((self.base / 'status' / 'archiving.json').exists())

    def test_conflicting_marker_refused(self):
        receipt = self.write_receipt()
        worker.create_marker('c' * 64, 'c' * 64 + '-' + '0' * 16 + '.json')
        with self.assertRaises(worker.Refusal):
            worker.archive(FakeDeps())
        self.assertTrue((self.base / 'status' / 'current.json').exists())


class QualificationCompatibilityTests(unittest.TestCase):
    def rehash(self, lock):
        lock.pop('manifest_sha256', None)
        lock['manifest_sha256'] = hashlib.sha256(
            worker.canonical(lock).encode()
        ).hexdigest()

    def test_accepts_v2_and_v3(self):
        for v3 in (False, True):
            with self.subTest(v3=v3):
                lock, _ = make_lock(v3=v3)
                worker.validate_lock(lock)

    def test_v3_refuses_invalid_evidence(self):
        mutations = (
            lambda q: q.update(format='unknown'),
            lambda q: q.update(status='BLOCKED'),
            lambda q: q.update(policy='unknown'),
            lambda q: q.update(errors=['missing']),
            lambda q: q['ci'].update(attempt='2'),
            lambda q: q['runtime'].pop('postgres'),
            lambda q: q['build'].pop('buildkit'),
            lambda q: q['runtime']['backend'].update(
                findings={'HIGH': 1}),
            lambda q: q['runtime']['ingress'].update(
                findings={'CRITICAL': 1}),
            lambda q: q['runtime']['backend'].update(
                findings={'HIGH': -1}),
            lambda q: q['runtime']['backend'].update(
                findings={'HIGH': False}),
            lambda q: q['runtime']['backend'].update(
                binding='UNVERIFIED'),
            lambda q: q['runtime']['frontend'].update(
                platform_digest='sha256:' + 'f' * 64),
        )

        for index, mutate in enumerate(mutations):
            with self.subTest(case=index):
                lock, _ = make_lock(v3=True)
                mutate(lock['production_qualification'])
                self.rehash(lock)

                with self.assertRaises(worker.Refusal):
                    worker.validate_lock(lock)

    def test_v3_refuses_provenance_mismatch(self):
        for key, value in (
            ('platform_digest', 'sha256:' + 'f' * 64),
            ('statement_digest', 'bad'),
            ('commit', 'f' * 40),
            ('version', 'v9.9.9'),
            ('signature', 'SIGNED'),
        ):
            with self.subTest(key=key):
                lock, _ = make_lock(v3=True)
                lock['images']['backend']['provenance_verification'][key] = value
                self.rehash(lock)

                with self.assertRaises(worker.Refusal):
                    worker.validate_lock(lock)




class SharePolicyDiscoveryTests(unittest.TestCase):

    def exercise_discovery(self, discovery):
        source_raw = b'COMPOSE_PROJECT_NAME=fixture\n'
        target = {
            'SHARE_MIME_POLICY': 'allowlist',
            'ALLOWED_SHARE_MIME_TYPES': 'text/plain',
        }

        migrated = (
            source_raw
            + b'SHARE_MIME_POLICY=allowlist\n'
            + b'ALLOWED_SHARE_MIME_TYPES=text/plain\n'
        )

        config = {'runtime_env': '/source'}
        staged = {'runtime_env': '/staged'}

        files = {
            '/source': source_raw,
            '/staged': source_raw,
        }

        old = {
            'services': {
                'backend': {'image': 'legacy', 'environment': {}},
            },
        }

        candidate_render = {
            'services': {
                'backend': {'image': 'candidate', 'environment': {}},
            },
        }

        migrated_render = {
            'services': {
                'backend': {
                    'image': 'candidate',
                    'environment': target,
                },
            },
        }

        def read(path, mode):
            return files[str(path)]

        def write(path, data, *args):
            files[str(path)] = data

        def policy(render):
            return render['services']['backend']['environment']

        planner = mock.Mock(return_value=target)
        approval = mock.Mock(
            side_effect=worker.Refusal('approval required'),
        )

        with mock.patch.multiple(
            worker,
            env_path=mock.Mock(
                side_effect=lambda c: c['runtime_env'],
            ),
            read_deployment_file=mock.Mock(side_effect=read),
            write_private_file=mock.Mock(side_effect=write),
            rendered_share_policy=mock.Mock(side_effect=policy),
            live_share_policy=mock.Mock(return_value={}),
            image_supports_share_policy=mock.Mock(
                return_value=False,
            ),
            load_signed_module=mock.Mock(
                return_value={'plan_legacy_share_policy': planner},
            ),
            read_share_policy_migration_choice=approval,
            build_share_policy_runtime=mock.Mock(
                return_value=migrated,
            ),
            render_release=mock.Mock(
                return_value=migrated_render,
            ),
        ):
            if discovery:
                result = worker.verify_staged_share_policy(
                    config, None, staged,
                    {'manifest_sha256': 'b' * 64},
                    old, candidate_render,
                    previous='a' * 64,
                    discovery=True,
                )

                self.assertEqual(result, migrated_render)
                self.assertTrue(staged['share_policy_discovery_only'])
                self.assertTrue(staged['share_policy_transition_required'])
                self.assertNotIn('share_policy_approval', staged)
                approval.assert_not_called()
                planner.assert_called_once_with({}, 'preserve')

                with self.assertRaisesRegex(
                    worker.Refusal, 'discovery-only',
                ):
                    worker.qualify_public_share_links(
                        config, None, staged, {},
                    )
            else:
                with self.assertRaisesRegex(
                    worker.Refusal, 'approval required',
                ):
                    worker.verify_staged_share_policy(
                        config, None, staged,
                        {'manifest_sha256': 'b' * 64},
                        old, candidate_render,
                        previous='a' * 64,
                    )

                approval.assert_called_once()
                planner.assert_not_called()

    def test_discovery_does_not_require_migration_approval(self):
        self.exercise_discovery(True)

    def test_installation_still_requires_migration_approval(self):
        self.exercise_discovery(False)

    def test_invalid_approval_choice_refused(self):
        with mock.patch.object(worker.os, 'geteuid', return_value=0):
            with self.assertRaisesRegex(
                worker.Refusal, 'invalid share policy migration choice',
            ):
                worker.approve_share_policy_migration(None, 'invalid')





class ExplicitBridgeSourceTests(unittest.TestCase):

    def qualified_release(self):
        return {
            'tag': 'v0.9.0-beta.11',
            'commit': '621f0b249c259fd599e90f92883fb33b8eaedddd',
            'source_files': {
                path: 'a' * 64
                for path in worker.UPGRADE_PATHS
            },
        }

    def test_explicit_bridge_from_qualified_beta11(self):
        self.assertTrue(
            worker.explicit_bridge_source(
                self.qualified_release(),
            )
        )

    def test_explicit_bridge_refuses_other_bundled_releases(self):
        for key, value in (
            ('tag', 'v0.9.0-beta.10'),
            ('commit', 'b' * 40),
        ):
            installed = self.qualified_release()
            installed[key] = value

            with self.assertRaises(worker.Refusal):
                worker.explicit_bridge_source(installed)

    def test_partial_bundle_refused(self):
        installed = self.qualified_release()
        installed['source_files'].pop(worker.UPGRADE_PATHS[0])

        with self.assertRaises(worker.Refusal):
            worker.explicit_bridge_source(installed)

    def test_original_legacy_migration_preserved(self):
        self.assertFalse(
            worker.explicit_bridge_source(
                {'source_files': {}},
            )
        )





class BoundRuntimeFailClosedTests(unittest.TestCase):

    def entry(self):
        return {
            'candidate': 'a' * 64,
            'previous': 'b' * 64,
            'runtime_sha256': hashlib.sha256(b'old').hexdigest(),
            'candidate_runtime_sha256':
                hashlib.sha256(b'new').hexdigest(),
        }

    def test_missing_proof_cannot_fallback(self):
        with mock.patch.object(
            worker, 'checkpoint_directory',
            return_value=Path('/fixture'),
        ), mock.patch.object(
            worker, 'read_json_root',
            side_effect=FileNotFoundError,
        ):
            with self.assertRaisesRegex(
                worker.Refusal, 'required cutover runtime proof',
            ):
                worker.apply_bound_cutover_runtime(
                    {}, self.entry(),
                )

    def test_missing_binding_cannot_fallback(self):
        with mock.patch.object(
            worker, 'checkpoint_directory',
            return_value=Path('/fixture'),
        ), mock.patch.object(
            worker, 'read_json_root',
            return_value={},
        ):
            with self.assertRaisesRegex(
                worker.Refusal, 'required cutover runtime binding',
            ):
                worker.apply_bound_cutover_runtime(
                    {}, self.entry(),
                )

    def test_changed_proof_refused(self):
        with mock.patch.object(
            worker, 'checkpoint_directory',
            return_value=Path('/fixture'),
        ), mock.patch.object(
            worker, 'read_json_root',
            return_value={'candidate_runtime_sha256': 'c' * 64},
        ):
            with self.assertRaisesRegex(
                worker.Refusal, 'differs from durable journal',
            ):
                worker.apply_bound_cutover_runtime(
                    {}, self.entry(),
                )

    def test_terminal_runtime_binding(self):
        for rollback, expected in ((False, b'new'), (True, b'old')):
            with mock.patch.object(
                worker, 'env_path', return_value=Path('/fixture/env'),
            ), mock.patch.object(
                worker, 'read_deployment_file',
                return_value=expected,
            ) as read:
                worker.verify_bound_runtime_receipt(
                    {}, self.entry(), rollback=rollback,
                )

                read.return_value = b'changed'

                with self.assertRaisesRegex(
                    worker.Refusal, 'terminal runtime differs',
                ):
                    worker.verify_bound_runtime_receipt(
                        {}, self.entry(), rollback=rollback,
                    )

    def test_historical_transaction_still_supported(self):
        with mock.patch.object(
            worker, 'checkpoint_directory',
            return_value=Path('/fixture'),
        ), mock.patch.object(
            worker, 'read_json_root',
            side_effect=FileNotFoundError,
        ):
            self.assertFalse(
                worker.apply_bound_cutover_runtime(
                    {}, {'candidate': 'a' * 64},
                )
            )





class BoundRuntimeLauncherTests(unittest.TestCase):

    def exercise(self, current, protocol=None,
                 valid=True, accepted=True):
        active = Path('/fixture/repo/deploy/user/update-worker.py')
        launcher = Path('/fixture/sbin/homecloud-user-update')
        payload = b'qualified signed worker'
        legacy = b'qualified legacy launcher'

        deployment = {
            'source_files': {
                'deploy/user/update-worker.py':
                    hashlib.sha256(payload).hexdigest()
                    if valid else 'a' * 64,
            },
        }

        files = {
            active: payload,
            launcher: current,
        }

        with mock.patch.multiple(
            worker,
            __file__=str(active),
            WORKER_PATH=launcher,
            BOUND_LAUNCHER_LEGACY_SHA256=
                hashlib.sha256(legacy).hexdigest(),
            read_deployment_file=mock.Mock(
                side_effect=lambda path, mode: files[path],
            ),
            write_private_file=mock.Mock(
                side_effect=OSError('read-only filesystem'),
            ),
            verify_deployment_parents=mock.Mock(),
            verify_deployment_directory=mock.Mock(),
        ), mock.patch.dict(
            worker.__dict__,
            {'__homecloud_launcher_protocol__': protocol},
        ):
            config = {'compose_project_dir': '/fixture/repo'}

            if accepted:
                worker.require_bound_runtime_launcher(
                    config, deployment,
                )
            else:
                with self.assertRaises(worker.Refusal):
                    worker.require_bound_runtime_launcher(
                        config, deployment,
                    )

            worker.write_private_file.assert_not_called()
            self.assertEqual(files[launcher], current)

    def test_legacy_launcher_remains_unchanged(self):
        self.exercise(b'qualified legacy launcher')

    def test_current_protocol_accepts_new_generation(self):
        self.exercise(
            b'new permanent launcher',
            protocol=worker.BOUND_LAUNCHER_PROTOCOL,
        )

    def test_unknown_launcher_refused(self):
        self.exercise(b'unknown', accepted=False)

    def test_unknown_protocol_refused(self):
        self.exercise(
            b'unknown',
            protocol='unsupported',
            accepted=False,
        )

    def test_unverified_worker_refused(self):
        self.exercise(
            b'qualified legacy launcher',
            valid=False,
            accepted=False,
        )




class LauncherRepairTests(unittest.TestCase):

    def exercise(self, scenario):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            base = root / 'state'
            base.mkdir()
            (base / 'status').mkdir()
            (base / 'inbox').mkdir()

            active = root / 'repo/deploy/user/update-worker.py'
            active.parent.mkdir(parents=True)

            launcher = root / 'homecloud-user-update'
            checkpoint = base / 'status/checkpoint.json'

            payload = b'authenticated active worker'
            original = b'previous launcher'

            active.write_bytes(payload)
            active.chmod(0o644)

            if scenario != 'missing':
                launcher.write_bytes(
                    payload if scenario == 'idempotent' else original,
                )
                launcher.chmod(0o700)

            digest = hashlib.sha256(payload).hexdigest()
            identity = 'a' * 64

            deployment = {
                'manifest_sha256': identity,
                'source_files': {
                    name: 'b' * 64
                    for name in worker.UPGRADE_PATHS
                },
            }

            deployment['source_files']['deploy/user/update-worker.py'] = (
                digest if scenario != 'hash' else 'c' * 64
            )

            installed = dict(deployment)
            signed = b'signed lock bytes'
            receipt = signed

            if scenario == 'receipt':
                receipt = b'different receipt'

            if scenario == 'pending':
                (base / 'inbox/request.json').write_text('{}')

            if scenario == 'journal':
                (base / 'status/transaction.json').write_text('{}')

            if scenario == 'checkpoint':
                checkpoint.write_text('{}')

            if scenario == 'symlink':
                launcher.unlink()
                launcher.symlink_to(active)

            descriptors = (101, 102)

            with mock.patch.multiple(
                worker,
                BASE_DIR=base,
                WORKER_PATH=launcher,
                ROOT_UID=os.getuid(),
                ROOT_GID=os.getgid(),
                load_config=mock.Mock(return_value={
                    'compose_project_dir': str(root / 'repo'),
                }),
                acquire_operation_locks=mock.Mock(
                    return_value=descriptors,
                ),
                release_operation_locks=mock.Mock(),
                assert_no_foreign_operation=mock.Mock(),
                checkpoint_intent=mock.Mock(return_value=checkpoint),
                load_public_key=mock.Mock(return_value=b'key'),
                read_installed_lock=mock.Mock(
                    return_value=(installed, receipt),
                ),
                verify_local_deployment=mock.Mock(
                    return_value=(deployment, signed),
                ),
                check_deployment_compatibility=mock.Mock(),
                verify_recovery_runtime=mock.Mock(
                    return_value=('fixture-project', 'd' * 64),
                ),
                verify_recovery_services=mock.Mock(),
                verify_deployment_parents=mock.Mock(),
            ), mock.patch.object(
                worker.os, 'geteuid', return_value=0,
            ), mock.patch.object(
                worker.sys, 'platform', 'linux',
            ), mock.patch.object(
                worker, 'write_private_file',
                wraps=worker.write_private_file,
            ) as write:

                if scenario == 'signature':
                    worker.verify_local_deployment.side_effect = (
                        worker.Refusal('invalid signature')
                    )

                expected = (
                    'e' * 64 if scenario == 'wrong_identity'
                    else identity
                )

                if scenario in ('replace', 'missing', 'idempotent'):
                    worker.repair_bound_runtime_launcher(
                        worker.Deps(), expected,
                    )

                    self.assertEqual(launcher.read_bytes(), payload)
                    self.assertEqual(
                        launcher.stat().st_mode & 0o777,
                        0o700,
                    )

                    if scenario == 'idempotent':
                        write.assert_not_called()
                    else:
                        write.assert_called_once_with(
                            launcher, payload, 0o700, os.getgid(),
                        )
                else:
                    with self.assertRaises((worker.Refusal, OSError)):
                        worker.repair_bound_runtime_launcher(
                            worker.Deps(), expected,
                        )

                    write.assert_not_called()

                    if scenario == 'symlink':
                        self.assertTrue(launcher.is_symlink())
                        self.assertEqual(active.read_bytes(), payload)
                    else:
                        self.assertEqual(
                            launcher.read_bytes(), original,
                        )

                worker.release_operation_locks.assert_called_once_with(
                    descriptors,
                )

    def test_replace_incompatible_launcher(self):
        self.exercise('replace')

    def test_repair_missing_launcher(self):
        self.exercise('missing')

    def test_idempotent_repair(self):
        self.exercise('idempotent')

    def test_refuse_wrong_manifest(self):
        self.exercise('wrong_identity')

    def test_refuse_mismatched_receipt(self):
        self.exercise('receipt')

    def test_refuse_invalid_signature(self):
        self.exercise('signature')

    def test_refuse_changed_signed_worker(self):
        self.exercise('hash')

    def test_refuse_pending_request(self):
        self.exercise('pending')

    def test_refuse_pending_journal(self):
        self.exercise('journal')

    def test_refuse_pending_checkpoint(self):
        self.exercise('checkpoint')

    def test_refuse_launcher_symlink(self):
        self.exercise('symlink')





class LauncherGenerationMatrixTests(WorkerCase):

    def setUp(self):
        super().setUp()

        self.launcher = self.project.parent / 'homecloud-user-update'
        self.active = self.project / 'deploy/user/update-worker.py'

        self.modern = Path(worker.__file__).read_bytes()

        self.historical = subprocess.check_output([
            'git', 'show',
            'ed0fad40fe8a23d1d0898cf866aab76ce46f7667:deploy/user/update-worker.py',
        ], cwd=Path(worker.__file__).resolve().parents[2])

        self.assertEqual(
            hashlib.sha256(self.historical).hexdigest(),
            worker.BOUND_LAUNCHER_LEGACY_SHA256,
        )

        patches = [
            mock.patch.object(
                worker, 'WORKER_PATH', self.launcher,
            ),
            mock.patch.object(
                worker.sys, 'platform', 'linux',
            ),
            mock.patch.object(
                worker, 'verify_recovery_runtime',
                return_value=('fixture-project', 'd' * 64),
            ),
            mock.patch.object(
                worker, 'verify_recovery_services',
            ),
        ]

        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def activate(self, tag, body):
        lock, payload = FinalReviewGenerationTests.write_generation(
            self, self.project, tag, body,
        )

        installed = self.base / 'status/installed-lock.json'
        installed.write_bytes(payload)
        installed.chmod(0o640)

        self.lock = lock

    def install_launcher(self, body):
        self.launcher.write_bytes(body)
        self.launcher.chmod(0o700)

    def repair(self):
        worker.repair_bound_runtime_launcher(
            worker.Deps(),
            self.lock['manifest_sha256'],
        )

    def qualify_generation(self, body, protocol=None):
        namespace = {
            '__file__': str(self.active),
            '__name__': 'homecloud_matrix_worker',
        }

        exec(
            compile(body, str(self.active), 'exec'),
            namespace,
        )

        namespace.update({
            'WORKER_PATH': self.launcher,
            'ROOT_UID': worker.ROOT_UID,
            'ROOT_GID': worker.ROOT_GID,
            'read_deployment_file': worker.read_deployment_file,
            'verify_deployment_parents':
                worker.verify_deployment_parents,
            'verify_deployment_directory':
                worker.verify_deployment_directory,
            'write_private_file': mock.Mock(
                side_effect=OSError('read-only filesystem'),
            ),
        })

        if protocol is not None:
            namespace['__homecloud_launcher_protocol__'] = protocol

        check = (
            namespace.get('require_bound_runtime_launcher')
            or namespace['refresh_bound_runtime_launcher']
        )

        check(
            {'compose_project_dir': str(self.project)},
            self.lock,
        )

        namespace['write_private_file'].assert_not_called()

    def test_s1_bridge_next_and_rollback(self):
        self.activate('v1.1.0', self.historical)
        self.install_launcher(b'incompatible historical launcher')

        self.repair()
        self.assertEqual(self.launcher.read_bytes(), self.historical)

        self.qualify_generation(self.historical)

        self.activate('v1.2.0', self.modern)
        self.qualify_generation(self.modern)

        following = self.modern + b'\n# next signed fixture generation\n'

        self.activate('v1.3.0', following)
        self.qualify_generation(following)

        self.activate('v1.2.0', self.modern)
        self.qualify_generation(self.modern)

        self.activate('v1.1.0', self.historical)
        self.qualify_generation(self.historical)

        self.assertEqual(
            self.launcher.read_bytes(), self.historical,
        )

    def test_modern_launcher_historical_repair(self):
        self.activate('v1.2.0', self.modern)
        self.install_launcher(self.modern)

        following = self.modern + b'\n# next signed fixture generation\n'
        self.activate('v1.3.0', following)

        self.qualify_generation(
            following, worker.BOUND_LAUNCHER_PROTOCOL,
        )

        self.activate('v1.1.0', self.historical)

        # Negative control: старый worker не понимает новый launcher.
        with self.assertRaisesRegex(OSError, 'read-only filesystem'):
            self.qualify_generation(self.historical)

        self.repair()

        self.assertEqual(
            self.launcher.read_bytes(), self.historical,
        )

        self.qualify_generation(self.historical)

        self.activate('v1.2.0', self.modern)
        self.qualify_generation(self.modern)

    def test_real_foreign_signature_refused(self):
        self.activate('v1.1.0', self.historical)
        self.install_launcher(self.modern)

        self.proof_sig.write_text(
            openssl_sign(
                self.proof_lock.read_bytes(),
                FOREIGN_PRIVATE_DER,
            )
        )

        with self.assertRaises(worker.Refusal):
            self.repair()

        self.assertEqual(
            self.launcher.read_bytes(), self.modern,
        )

    def test_real_busy_operation_lock_refused(self):
        self.activate('v1.1.0', self.historical)
        self.install_launcher(self.modern)

        descriptors = worker.acquire_operation_locks()

        try:
            with self.assertRaises((worker.Refusal, OSError)):
                self.repair()

            self.assertEqual(
                self.launcher.read_bytes(), self.modern,
            )
        finally:
            worker.release_operation_locks(descriptors)

        self.repair()

    def test_failure_before_atomic_replace(self):
        self.activate('v1.1.0', self.historical)
        self.install_launcher(self.modern)

        with mock.patch.object(
            worker.os, 'replace',
            side_effect=OSError('interrupted before replace'),
        ):
            with self.assertRaises(OSError):
                self.repair()

        self.assertEqual(
            self.launcher.read_bytes(), self.modern,
        )

        self.repair()

        self.assertEqual(
            self.launcher.read_bytes(), self.historical,
        )

    def test_failure_after_atomic_replace(self):
        self.activate('v1.1.0', self.historical)
        self.install_launcher(self.modern)

        original_fsync = worker.fsync_dir

        def interrupted(path):
            if path == self.launcher.parent:
                raise OSError('interrupted after replace')
            original_fsync(path)

        with mock.patch.object(
            worker, 'fsync_dir',
            side_effect=interrupted,
        ):
            with self.assertRaises(OSError):
                self.repair()

        self.assertEqual(
            self.launcher.read_bytes(), self.historical,
        )

        self.repair()
        self.qualify_generation(self.historical)




class LiveSharePolicyEnvironmentTests(unittest.TestCase):

    def observe(self, environment):
        with (
            mock.patch.object(
                worker,
                'compose_command',
                return_value=[
                    'docker', 'compose', 'ps', '-q', 'backend',
                ],
            ),
            mock.patch.object(
                worker,
                'docker_prefix',
                return_value=['docker'],
            ),
            mock.patch.object(
                worker,
                'check_output',
                side_effect=[
                    'a' * 64,
                    json.dumps(environment),
                ],
            ),
        ):
            return worker.live_share_policy({}, object())

    def test_real_docker_unset_optional_keys(self):
        actual = self.observe([
            'ALLOWED_SHARE_MIME_TYPES',
            'MAX_SHARE_SIZE',
            'MAX_PUBLIC_ARCHIVE_BYTES',
            'SHARE_MIME_POLICY=all',
        ])

        self.assertEqual(
            actual,
            {'SHARE_MIME_POLICY': 'all'},
        )

    def test_unset_matches_runtime_and_compose(self):
        actual = self.observe([
            'ALLOWED_SHARE_MIME_TYPES',
            'MAX_SHARE_SIZE',
            'MAX_PUBLIC_ARCHIVE_BYTES',
            'SHARE_MIME_POLICY=all',
        ])

        source = worker.share_policy_values(
            worker.parse_runtime_values(
                b'SHARE_MIME_POLICY=all\n'
            )
        )

        rendered = worker.rendered_share_policy({
            'services': {
                'backend': {
                    'environment': {
                        'SHARE_MIME_POLICY': 'all',
                        'ALLOWED_SHARE_MIME_TYPES': None,
                        'MAX_SHARE_SIZE': None,
                        'MAX_PUBLIC_ARCHIVE_BYTES': None,
                    },
                },
            },
        })

        self.assertEqual(source, actual)
        self.assertEqual(rendered, actual)

    def test_all_policy_keys_absent(self):
        self.assertEqual(
            self.observe([
                'SHARE_MIME_POLICY',
                'ALLOWED_SHARE_MIME_TYPES',
                'MAX_SHARE_SIZE',
            'MAX_PUBLIC_ARCHIVE_BYTES',
            ]),
            {},
        )

    def test_explicit_values_preserved(self):
        self.assertEqual(
            self.observe([
                'SHARE_MIME_POLICY=allowlist',
                'ALLOWED_SHARE_MIME_TYPES=image/png,image/jpeg',
                'MAX_SHARE_SIZE=42',
                'MAX_PUBLIC_ARCHIVE_BYTES=84',
            ]),
            {
                'SHARE_MIME_POLICY': 'allowlist',
                'ALLOWED_SHARE_MIME_TYPES': 'image/png,image/jpeg',
                'MAX_SHARE_SIZE': '42',
                'MAX_PUBLIC_ARCHIVE_BYTES': '84',
            },
        )

    def test_explicit_empty_is_not_absent(self):
        self.assertEqual(
            self.observe([
                'SHARE_MIME_POLICY=all',
                'ALLOWED_SHARE_MIME_TYPES=',
                'MAX_SHARE_SIZE=',
                'MAX_PUBLIC_ARCHIVE_BYTES=',
            ]),
            {
                'SHARE_MIME_POLICY': 'all',
                'ALLOWED_SHARE_MIME_TYPES': '',
                'MAX_SHARE_SIZE': '',
                'MAX_PUBLIC_ARCHIVE_BYTES': '',
            },
        )

    def test_value_with_equals_preserved(self):
        self.assertEqual(
            self.observe([
                'ALLOWED_SHARE_MIME_TYPES=value=extra',
            ]),
            {
                'ALLOWED_SHARE_MIME_TYPES': 'value=extra',
            },
        )

    def test_duplicate_values_rejected(self):
        for key in worker.SHARE_POLICY_KEYS:
            with self.subTest(key=key):
                with self.assertRaisesRegex(
                    worker.Refusal,
                    'duplicate backend share policy key',
                ):
                    self.observe([
                        key + '=first',
                        key + '=second',
                    ])

    def test_duplicate_identical_values_rejected(self):
        with self.assertRaisesRegex(
            worker.Refusal,
            'duplicate backend share policy key',
        ):
            self.observe([
                'SHARE_MIME_POLICY=all',
                'SHARE_MIME_POLICY=all',
            ])

    def test_duplicate_unset_keys_rejected(self):
        for key in worker.SHARE_POLICY_KEYS:
            with self.subTest(key=key):
                with self.assertRaisesRegex(
                    worker.Refusal,
                    'duplicate backend share policy key',
                ):
                    self.observe([key, key])

    def test_unset_and_value_duplicates_rejected(self):
        for key in worker.SHARE_POLICY_KEYS:
            for entries in (
                [key, key + '=value'],
                [key + '=value', key],
                [key, key + '='],
                [key + '=', key],
            ):
                with self.subTest(entries=entries):
                    with self.assertRaisesRegex(
                        worker.Refusal,
                        'duplicate backend share policy key',
                    ):
                        self.observe(entries)

    def test_invalid_environment_item_rejected(self):
        for item in (None, 42, {}, []):
            with self.subTest(item=item):
                with self.assertRaisesRegex(
                    worker.Refusal,
                    'invalid backend runtime environment',
                ):
                    self.observe([item])

    def test_invalid_environment_container_rejected(self):
        for environment in (
            None,
            {},
            'SHARE_MIME_POLICY=all',
            42,
        ):
            with self.subTest(environment=environment):
                with self.assertRaisesRegex(
                    worker.Refusal,
                    'invalid backend runtime environment',
                ):
                    self.observe(environment)

    def test_unrelated_environment_not_returned(self):
        self.assertEqual(
            self.observe([
                'JWT_SECRET=test-secret',
                'DATABASE_PASSWORD=test-secret',
                'NODE_ENV=production',
                'OTHER_UNSET',
                'SHARE_MIME_POLICY=all',
            ]),
            {'SHARE_MIME_POLICY': 'all'},
        )

    def test_unset_does_not_hide_policy_mismatch(self):
        values = {
            'SHARE_MIME_POLICY': 'allowlist',
            'ALLOWED_SHARE_MIME_TYPES': 'text/plain',
            'MAX_SHARE_SIZE': '42',
            'MAX_PUBLIC_ARCHIVE_BYTES': '84',
        }

        self.assertEqual(
            set(values), set(worker.SHARE_POLICY_KEYS)
        )

        raw = ''.join(
            key + '=' + value + '\n'
            for key, value in values.items()
        ).encode()

        rendered = {
            'services': {
                'backend': {
                    'image': 'fixture-image',
                    'environment': dict(values),
                },
            },
        }

        config = {'runtime_env': '/fixture/runtime.env'}

        for missing in values:
            for discovery in (False, True):
                with self.subTest(
                    missing=missing, discovery=discovery,
                ):
                    entries = [
                        key if key == missing else
                        key + '=' + value
                        for key, value in values.items()
                    ]

                    staged = {
                        'runtime_env': '/fixture/staged.env',
                    }
                    before = dict(staged)
                    planner = mock.Mock()

                    with (
                        mock.patch.object(
                            worker, 'compose_command',
                            return_value=['docker', 'compose'],
                        ),
                        mock.patch.object(
                            worker, 'docker_prefix',
                            return_value=['docker'],
                        ),
                        mock.patch.object(
                            worker, 'check_output',
                            side_effect=[
                                'a' * 64, json.dumps(entries),
                            ],
                        ),
                        mock.patch.object(
                            worker, 'read_deployment_file',
                            return_value=raw,
                        ) as reader,
                        mock.patch.object(
                            worker, 'write_private_file',
                        ) as writer,
                        mock.patch.object(
                            worker, 'image_supports_share_policy',
                            return_value=False,
                        ) as capability,
                        mock.patch.object(
                            worker, 'load_signed_module',
                            return_value={
                                'plan_legacy_share_policy': planner,
                            },
                        ) as loader,
                    ):
                        with self.assertRaisesRegex(
                            worker.Refusal,
                            'public share policy differs across source, running backend and staged Compose',
                        ):
                            worker.verify_staged_share_policy(
                                config,
                                object(),
                                staged,
                                {'manifest_sha256': 'b' * 64},
                                rendered,
                                rendered,
                                previous='a' * 64,
                                discovery=discovery,
                            )

                        reader.assert_called_once_with(
                            Path(config['runtime_env']),
                            0o600,
                        )
                        writer.assert_not_called()
                        capability.assert_not_called()
                        loader.assert_not_called()
                        planner.assert_not_called()

                    self.assertEqual(staged, before)

    def test_each_policy_key_empty_and_unset(self):
        for key in worker.SHARE_POLICY_KEYS:
            with self.subTest(key=key):
                self.assertEqual(self.observe([key]), {})
                self.assertEqual(
                    self.observe([key + '=']), {key: ''},
                )

    def test_invalid_json_rejected(self):
        with (
            mock.patch.object(
                worker, 'compose_command',
                return_value=['docker', 'compose'],
            ),
            mock.patch.object(
                worker, 'docker_prefix',
                return_value=['docker'],
            ),
            mock.patch.object(
                worker, 'check_output',
                side_effect=['a' * 64, '{"broken":'],
            ),
        ):
            with self.assertRaises(json.JSONDecodeError):
                worker.live_share_policy({}, object())


class UploadLifecycleFixture(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.root.chmod(0o700)
        self.inventory = self.root / 'host-disks.json'
        self.config = self.root / 'update-worker.json'
        self.config.write_text(json.dumps({
            'format': 'homecloud-user-update-worker-v1',
            'compose_project_dir': '/fixture/project',
            'runtime_env': str(self.root / 'runtime.env'),
            'docker_config': str(self.root / 'docker'),
            'public_host': 'cloud.example.invalid', 'https_port': 443,
            'repositories': ['acme/homecloud'],
        }))
        self.config.chmod(0o600)
        self.off = {'ssd': {'data': '/fixture/db'},
                    'hdd': {'data': '/fixture/storage'}}
        self.write_inventory(self.off)
        for guard in (
            mock.patch.object(worker, 'CONFIG_PATH', self.config),
            mock.patch.object(worker, 'ROOT_UID', os.getuid()),
            mock.patch.object(worker, 'ROOT_GID', os.getgid()),
            mock.patch.object(worker, 'verify_deployment_parents'),
        ):
            guard.start()
            self.addCleanup(guard.stop)

    def write_inventory(self, value):
        self.inventory.write_text(json.dumps(value))
        self.inventory.chmod(0o600)


    def _checkpoint_dispatch_fixture(self):
        from contextlib import nullcontext

        contract = {
            'mode': 'off', 'inventory_sha256': 'd' * 64,
            'override': None, 'override_sha256': None,
            'gate_sha256': None,
        }
        lock = {
            'manifest_sha256': 'a' * 64,
            'source_files': {'deploy/user/update-backup.py': 'b' * 64},
        }
        config = worker.load_config()
        state = self.root / 'state'
        (state / 'status').mkdir(parents=True)
        directory = self.root / 'checkpoint'
        directory.mkdir(mode=0o700)
        intent = state / 'status' / 'checkpoint-intent.json'
        intent.write_text(json.dumps({
            'candidate': 'e' * 64, 'previous': lock['manifest_sha256'],
        }))
        intent.chmod(0o600)
        capture = mock.Mock(return_value={'backup_id': 'fixture'})
        module = {
            'SSD_CHECKPOINT_HANDOFF': 'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT',
            'SSD_SIGNED_POLICY_HANDOFF': '__homecloud_signed_recovery_config__',
            'capture': capture,
        }
        def signed(config, lock, name, directory='deploy/user'):
            if (directory, name) == ('scripts', 'recovery_config.py'):
                return {'validate_share_policy_snapshot': mock.Mock(), 'ConfigError': ValueError}
            self.assertEqual(name, 'update-backup.py')
            return module
        guards = {
            'BASE_DIR': state,
            'verify_ssd_rollback_locks': mock.Mock(),
            'read_upload_lifecycle_contract': mock.Mock(return_value=contract),
            'checkpoint_directory': mock.Mock(return_value=directory),
            'verify_recovery_runtime': mock.Mock(return_value=('homecloud-user', 'c' * 64)),
            'load_signed_module': mock.Mock(side_effect=signed),
            'recovery_handoff_descriptors': mock.Mock(
                return_value=nullcontext((10, 11))),
        }
        for name, value in guards.items():
            guard = mock.patch.object(worker, name, value)
            guard.start()
            self.addCleanup(guard.stop)
        return contract, lock, config, capture, module



class UploadLifecycleBarrierTests(UploadLifecycleFixture):
    def test_explicit_off_preserves_worker_config(self):
        worker.assert_upload_lifecycle_off()
        self.assertEqual(worker.load_config(), json.loads(self.config.read_text()))

    def test_signed_launcher_configuration_can_select_new_generation(self):
        self.write_inventory(dict(self.off, upload={}))
        self.assertEqual(worker.load_config(), json.loads(self.config.read_text()))

    def test_upload_entry_never_defaults_to_off(self):
        for value in (None, {}, {'data': '/fixture/upload'}):
            with self.subTest(value=value):
                self.write_inventory(dict(self.off, upload=value))
                with self.assertRaisesRegex(worker.Refusal, 'SSD ON'):
                    worker.assert_upload_lifecycle_off()

    def test_missing_or_invalid_inventory_refused(self):
        self.inventory.unlink()
        with self.assertRaises(worker.Refusal):
            worker.assert_upload_lifecycle_off()
        self.write_inventory({})
        with self.assertRaises(worker.Refusal):
            worker.assert_upload_lifecycle_off()
        self.inventory.write_text('{broken')
        with self.assertRaises(worker.Refusal):
            worker.assert_upload_lifecycle_off()

    def test_unsafe_inventory_refused(self):
        self.inventory.chmod(0o644)
        with self.assertRaises(worker.Refusal):
            worker.assert_upload_lifecycle_off()
        self.inventory.unlink()
        self.inventory.symlink_to(self.config)
        with self.assertRaises(worker.Refusal):
            worker.assert_upload_lifecycle_off()

    def test_stale_artifacts_and_dangling_symlinks_refused(self):
        for name in ('upload-ssd.compose.json', 'startup-upload.gate'):
            with self.subTest(name=name):
                artifact = self.root / name
                artifact.write_text('stale')
                with self.assertRaisesRegex(worker.Refusal, 'unexpected upload artifact'):
                    worker.assert_upload_lifecycle_off()
                artifact.unlink()
                artifact.symlink_to(self.root / 'missing')
                with self.assertRaisesRegex(worker.Refusal, 'unexpected upload artifact'):
                    worker.assert_upload_lifecycle_off()
                artifact.unlink()

    def test_install_refuses_before_operation_lock_or_request(self):
        self.write_inventory(dict(self.off, upload={}))
        with mock.patch.object(worker.os, 'geteuid', return_value=0), \
                mock.patch.object(worker, 'acquire_operation_locks') as locks, \
                mock.patch.object(worker, 'read_request') as request:
            with self.assertRaisesRegex(worker.Refusal, 'SSD ON'):
                worker.install(mock.Mock())
            locks.assert_not_called()
            request.assert_not_called()

    def _local_test_inbox(self, reject=False, channel='test'):
        state = self.root / 'state'
        (state / 'status').mkdir(parents=True)
        (state / 'inbox').mkdir()
        request = state / 'inbox' / 'request.json'
        request.write_text('fixture request')
        local = {'manifest_sha256': 'a' * 64}
        deps = mock.Mock()
        with mock.patch.object(worker.os, 'geteuid', return_value=0), mock.patch.multiple(
                worker,
                BASE_DIR=state,
                check_ssd_setup=mock.Mock(),
                acquire_operation_locks=mock.Mock(return_value=(3, 4)),
                release_operation_locks=mock.Mock(),
                verify_ssd_rollback_locks=mock.Mock(),
                assert_no_foreign_operation=mock.Mock(),
                read_installed_lock=mock.Mock(return_value=(local, b'lock')),
                load_public_key=mock.Mock(return_value=b'key'),
                verify_local_deployment=mock.Mock(return_value=(local, b'lock')),
                verify_recovery_runtime=mock.Mock(return_value=('fixture', 'id')),
                require_qualified_ssd_update_source=mock.Mock(
                    side_effect=worker.Refusal('old source') if reject else None),
                read_nas_inbox=mock.Mock(return_value=None),
                read_request=mock.Mock(return_value='f' * 64),
                publish_status=mock.Mock(),
                install_signed_bundle=mock.Mock(return_value='fixture-completed')):
            if reject:
                with self.assertRaisesRegex(worker.Refusal, 'old source'):
                    worker.install_ssd(deps, channel=channel)
                worker.read_request.assert_not_called()
                worker.install_signed_bundle.assert_not_called()
                worker.publish_status.assert_not_called()
            else:
                self.assertEqual(worker.install_ssd(deps, channel=channel), 'fixture-completed')
                worker.read_request.assert_called_once_with(channel)
                self.assertEqual(worker.install_signed_bundle.call_args.kwargs, {'ssd_forward': True})
                worker.publish_status.assert_called_once_with('f' * 64, 'VALIDATION_REQUIRED', None, deps)
            worker.release_operation_locks.assert_called_once_with((3, 4))
        self.assertEqual(request.exists(), reject)

    def test_release_ssd_needs_capability_from_signed_exact_source(self):
        config = {'channel': 'release'}
        previous = {'manifest_sha256': 'a' * 64}
        candidate = {'manifest_sha256': 'b' * 64}
        with mock.patch.object(worker, 'configured_channel', return_value='release'), \
                mock.patch.object(worker, 'load_signed_module', return_value={}) as signed:
            with self.assertRaisesRegex(worker.Refusal, 'RELEASE SSD'):
                worker.require_ssd_release_baseline(config, previous)
            signed.return_value = {'SSD_RELEASE_BASELINE_PROTOCOL': worker.SSD_RELEASE_BASELINE_PROTOCOL}
            worker.require_ssd_release_baseline(config, candidate)
            signed.assert_called_with(config, candidate, 'update-compatibility.py')

    def test_normal_install_mode_routes_signed_ssd_by_channel(self):
        for launcher, channel, inventory, expected in (
                (worker.SSD_LAUNCHER_PROTOCOL, 'test', {'upload': {}}, True),
                (worker.SSD_LAUNCHER_PROTOCOL, 'test', {}, False),
                (worker.SSD_LAUNCHER_PROTOCOL, 'release', {'upload': {}}, True),
                (None, 'test', {'upload': {}}, False)):
            with self.subTest(launcher=launcher, channel=channel, inventory=inventory), \
                    mock.patch.object(worker, '__homecloud_ssd_launcher_protocol__', launcher, create=True), \
                    mock.patch.object(worker, 'active_channel', return_value=channel), \
                    mock.patch.object(worker, 'read_upload_lifecycle_inventory', return_value=(None, inventory, b'')), \
                    mock.patch.object(worker, 'install_ssd') as tested, \
                    mock.patch.object(worker, 'install') as legacy:
                deps = mock.Mock()
                worker.main(['install'], deps=deps)
                self.assertEqual(tested.call_count, int(expected))
                self.assertEqual(legacy.call_count, int(not expected))
                if expected:
                    tested.assert_called_once_with(deps, channel=channel)

    def _test_resume_route(self, phase, channel='test'):
        intent = {'candidate': 'a' * 64, 'previous': 'b' * 64, 'upload_contract': {'mode': 'on'}}
        entry = {'candidate': intent['candidate'], 'previous': intent['previous'], 'step': phase}
        with mock.patch.object(worker.os, 'geteuid', return_value=0), mock.patch.multiple(
                worker,
                check_ssd_setup=mock.Mock(),
                acquire_operation_locks=mock.Mock(return_value=(3, 4)),
                release_operation_locks=mock.Mock(),
                verify_ssd_rollback_locks=mock.Mock(),
                read_checkpoint_intent=mock.Mock(return_value=(intent, b'identity')),
                journal_exists=mock.Mock(return_value=True),
                read_bundle_journal=mock.Mock(return_value=entry),
                load_public_key=mock.Mock(return_value=b'key'),
                recover_checkpoint=mock.Mock(),
                execute_bound_ssd_forward_transaction=mock.Mock()), \
                mock.patch.object(worker, '__homecloud_ssd_launcher_protocol__',
                                  worker.SSD_LAUNCHER_PROTOCOL, create=True):
            result = worker.resume_ssd(mock.Mock(), channel=channel)
            worker.release_operation_locks.assert_called_once_with((3, 4))
            if phase == 'DEPLOY':
                self.assertEqual(worker.recover_checkpoint.call_args.kwargs, {'resume': True})
                worker.execute_bound_ssd_forward_transaction.assert_not_called()
            else:
                worker.recover_checkpoint.assert_not_called()
                self.assertEqual(worker.execute_bound_ssd_forward_transaction.call_args.args[2:],
                                 (b'key', 'a' * 64, (3, 4)))
        return result

    def test_ssd_test_resume_uses_qualified_forward_only_after_database_boundary(self):
        for phase in ('DEPLOY', 'DATABASE', 'APPLICATION', 'INGRESS', 'COMPLETE'):
            with self.subTest(phase=phase):
                self._test_resume_route(phase)

    def test_ssd_release_resume_is_forward_only_after_database_boundary(self):
        for phase in ('DEPLOY', 'DATABASE', 'APPLICATION', 'INGRESS', 'COMPLETE'):
            with self.subTest(phase=phase):
                self._test_resume_route(phase, channel='release')

    def test_ssd_test_aliases_do_not_admit_release_channel(self):
        for mode in ('bootstrap-ssd-test', 'discover-ssd-test', 'install-ssd-test', 'resume-ssd-test'):
            with self.subTest(mode=mode), \
                    mock.patch.object(worker, 'active_channel', return_value='release'), \
                    mock.patch.object(worker.os, 'geteuid', return_value=0), \
                    mock.patch.object(worker, '__homecloud_ssd_launcher_protocol__',
                                      worker.SSD_LAUNCHER_PROTOCOL, create=True), \
                    mock.patch.object(worker, 'acquire_operation_locks') as locks:
                with self.assertRaisesRegex(worker.Refusal, 'channel'):
                    worker.main([mode], deps=mock.Mock())
                locks.assert_not_called()

    def test_normal_archive_mode_routes_only_signed_test_ssd(self):
        with mock.patch.object(worker, '__homecloud_ssd_launcher_protocol__',
                               worker.SSD_LAUNCHER_PROTOCOL, create=True), \
                mock.patch.object(worker, 'active_channel', return_value='test'), \
                mock.patch.object(worker, 'read_upload_lifecycle_inventory', return_value=(None, {'upload': {}}, b'')), \
                mock.patch.object(worker, 'archive') as archive, \
                mock.patch.object(worker, 'refresh_release_candidate') as refresh:
            deps = mock.Mock()
            worker.main(['archive'], deps=deps)
            archive.assert_called_once_with(deps, ssd_channel='test')
            refresh.assert_called_once_with(deps, ssd_channel='test')

    def test_ssd_release_request_reads_only_release_channel(self):
        self._local_test_inbox(channel='release')

    def test_ssd_release_ineligible_source_does_not_consume_request(self):
        self._local_test_inbox(reject=True, channel='release')

    def test_ssd_test_request_passes_same_verified_admin_inbox(self):
        self._local_test_inbox()

    def test_ssd_test_old_source_does_not_consume_admin_request(self):
        self._local_test_inbox(reject=True)

    def test_archive_refuses_before_recovery_and_releases_locks(self):
        self.write_inventory(dict(self.off, upload={}))
        with mock.patch.object(worker.os, 'geteuid', return_value=0), \
                mock.patch.object(worker, 'acquire_operation_locks', return_value=(3, 4)), \
                mock.patch.object(worker, 'release_operation_locks') as release, \
                mock.patch.object(worker, 'recover_checkpoint') as checkpoint, \
                mock.patch.object(worker, 'recover_bundle') as recover:
            with self.assertRaisesRegex(worker.Refusal, 'SSD ON'):
                worker.archive(mock.Mock())
            checkpoint.assert_not_called()
            recover.assert_not_called()
            release.assert_called_once_with((3, 4))


    def _write_recovery_intent(self, bound):
        state = self.root / 'state'
        (state / 'status').mkdir(parents=True)
        guard = mock.patch.object(worker, 'BASE_DIR', state)
        guard.start()
        self.addCleanup(guard.stop)
        intent = {'candidate': 'a' * 64, 'previous': 'b' * 64}
        if bound:
            intent['upload_contract'] = {
                'mode': 'on', 'inventory_sha256': 'c' * 64,
                'override': '/etc/homecloud/upload-ssd.compose.json',
                'override_sha256': 'd' * 64, 'gate_sha256': 'e' * 64,
            }
        worker.write_private_file(worker.checkpoint_intent(),
                                  worker.canonical(intent).encode(),
                                  gid=worker.ROOT_GID)
        self.write_inventory(dict(self.off, upload={}))

    def test_bound_ssd_intent_reaches_recovery_from_all_worker_entrypoints(self):
        self._write_recovery_intent(True)
        raw = worker.checkpoint_intent().read_bytes()
        config = worker.load_config()
        deps = mock.Mock()
        for mode in ('install', 'archive', 'resume'):
            with self.subTest(mode=mode), \
                    mock.patch.object(worker.os, 'geteuid', return_value=0), \
                    mock.patch.object(worker, 'acquire_operation_locks', return_value=(10, 11)), \
                    mock.patch.object(worker, 'release_operation_locks') as release, \
                    mock.patch.object(worker, 'verify_ssd_rollback_locks') as locks, \
                    mock.patch.object(worker, 'recover_checkpoint', return_value=True) as recover, \
                    mock.patch.object(worker, 'read_request') as request, \
                    mock.patch.object(worker, 'recover_bundle') as legacy:
                if mode == 'install':
                    worker.install(deps)
                elif mode == 'archive':
                    worker.archive(deps)
                else:
                    worker.main(['resume'], deps)
                recover.assert_called_once_with(config, deps, (10, 11),
                                                resume=(mode == 'resume'))
                locks.assert_called_once_with((10, 11))
                release.assert_called_once_with((10, 11))
                request.assert_not_called()
                legacy.assert_not_called()
        self.assertEqual(worker.checkpoint_intent().read_bytes(), raw)

    def test_unbound_intent_does_not_bypass_ssd_barrier(self):
        self._write_recovery_intent(False)
        with mock.patch.object(worker.os, 'geteuid', return_value=0), \
                mock.patch.object(worker, 'acquire_operation_locks', return_value=(10, 11)), \
                mock.patch.object(worker, 'release_operation_locks') as release, \
                mock.patch.object(worker, 'recover_checkpoint') as recover:
            with self.assertRaisesRegex(worker.Refusal, 'SSD ON'):
                worker.install(mock.Mock())
            recover.assert_not_called()
            release.assert_called_once_with((10, 11))




class UploadLifecycleContractFixture(UploadLifecycleFixture):
    def setUp(self):
        super().setUp()
        self.disk = {
            'mount': '/srv/upload', 'uuid': 'upload-uuid', 'serial': 'SSD-UPLOAD',
            'min_free_bytes': 4096, 'min_free_inodes': 100,
            'data': '/srv/upload/homecloud-upload',
            'mount_source': '/dev/sdc1', 'filesystem_type': 'ext4',
        }
        self.off['ssd']['uuid'] = 'database-uuid'
        self.off['hdd']['uuid'] = 'storage-uuid'
        self.write_inventory(self.off)
        # Synthetic signed-deployment fixture; the actual module bytes and hash
        # are used, without pretending to verify a release signature in this test.
        self.preflight_path = self.root / 'deploy/linux/preflight.py'
        self.preflight_path.parent.mkdir(parents=True)
        checkout = Path(__file__).resolve().parents[2]
        raw = (checkout / 'deploy/linux/preflight.py').read_bytes()
        self.preflight_path.write_bytes(raw)
        self.preflight_path.chmod(0o644)
        self.lock = {'source_files': {'deploy/linux/preflight.py': hashlib.sha256(raw).hexdigest()}}
        self.worker_config = worker.load_config()
        self.worker_config['compose_project_dir'] = str(self.root)
        self.override = self.root / 'upload-ssd.compose.json'
        self.gate = self.root / 'startup-upload.gate'

    def prepare_on(self):
        self.write_inventory(dict(self.off, upload=self.disk))
        module = worker.load_signed_module(self.worker_config, self.lock,
                                           'preflight.py', directory='deploy/linux')
        override, gate = module['upload_configuration'](self.disk)
        self.override.write_text(json.dumps(override, indent=2) + '\n')
        self.override.chmod(0o600)
        self.gate.write_text(gate)
        self.gate.chmod(0o644)

    def contract(self):
        return worker.read_upload_lifecycle_contract(self.worker_config, self.lock)


class UploadLifecycleContractTests(UploadLifecycleContractFixture):
    def test_off_receipt_no_override(self):
        with mock.patch.object(worker, 'load_signed_module') as load:
            self.assertEqual(self.contract(), {
                'mode': 'off', 'inventory_sha256': hashlib.sha256(self.inventory.read_bytes()).hexdigest(),
                'override': None, 'override_sha256': None, 'gate_sha256': None,
            })
            load.assert_not_called()

    def test_on_receipt_exact_bytes_and_barrier_preserved(self):
        self.prepare_on()
        self.assertEqual(self.contract(), {
            'mode': 'on', 'inventory_sha256': hashlib.sha256(self.inventory.read_bytes()).hexdigest(),
            'override': str(self.override),
            'override_sha256': hashlib.sha256(self.override.read_bytes()).hexdigest(),
            'gate_sha256': hashlib.sha256(self.gate.read_bytes()).hexdigest(),
        })
        with self.assertRaisesRegex(worker.Refusal, 'SSD ON'):
            worker.assert_upload_lifecycle_off()

    def test_on_requires_signed_preflight_and_correct_runtime(self):
        self.prepare_on()
        for config, lock in ((None, self.lock), (self.worker_config, None),
                             (self.worker_config, {'source_files': {}}),
                             (dict(self.worker_config, runtime_env='/foreign/runtime.env'), self.lock)):
            with self.subTest(config=config is not None, lock=lock is not None):
                with self.assertRaises(worker.Refusal):
                    worker.read_upload_lifecycle_contract(config, lock)
        self.preflight_path.write_bytes(self.preflight_path.read_bytes() + b'\n')
        with self.assertRaisesRegex(worker.Refusal, 'signed update module changed'):
            self.contract()

    def test_on_refuses_tampered_or_missing_artifacts(self):
        for path in (self.override, self.gate):
            with self.subTest(path=path.name):
                self.prepare_on()
                path.write_bytes(path.read_bytes() + b'\n')
                with self.assertRaises(worker.Refusal):
                    self.contract()
                path.unlink()
                with self.assertRaises(worker.Refusal):
                    self.contract()

    def test_on_refuses_unsafe_artifacts(self):
        for path in (self.override, self.gate):
            with self.subTest(path=path.name):
                self.prepare_on()
                path.chmod(0o666)
                with self.assertRaises(worker.Refusal):
                    self.contract()
                path.unlink()
                path.symlink_to(self.inventory)
                with self.assertRaises(worker.Refusal):
                    self.contract()
                path.unlink()
                self.prepare_on()
                alias = self.root / 'alias'
                os.link(path, alias)
                with self.assertRaises(worker.Refusal):
                    self.contract()
                alias.unlink()

    def test_on_refuses_wrong_inventory_binding(self):
        self.prepare_on()
        for changes in ({'uuid': 'database-uuid'}, {'data': '/srv/foreign'},
                        {'mount_source': '/dev/sdd1'}, {'filesystem_type': 'xfs'}):
            with self.subTest(changes=changes):
                self.write_inventory(dict(self.off, upload=dict(self.disk, **changes)))
                with self.assertRaises(worker.Refusal):
                    self.contract()

    def test_duplicate_inventory_key_refused(self):
        self.inventory.write_text('{"ssd":{"data":"/db"},"hdd":{"data":"/hdd"},"upload":{},"upload":null}')
        with self.assertRaises(worker.Refusal):
            self.contract()

    def test_inventory_replacement_during_admission_refused(self):
        self.prepare_on()
        original = worker.read_upload_config_bytes
        def read(path, mode, limit):
            raw = original(path, mode, limit)
            if path == self.gate:
                self.write_inventory(self.off)
            return raw
        with mock.patch.object(worker, 'read_upload_config_bytes', side_effect=read):
            with self.assertRaises(worker.Refusal):
                self.contract()



class UploadComposePlanningTests(UploadLifecycleContractFixture):
    def setUp(self):
        super().setUp()
        active = self.root / 'active'
        self.preflight_path = active / 'deploy/linux/preflight.py'
        self.preflight_path.parent.mkdir(parents=True)
        self.preflight_path.write_bytes((self.root / 'deploy/linux/preflight.py').read_bytes())
        self.preflight_path.chmod(0o644)
        self.worker_config['compose_project_dir'] = str(active)
        self.candidate_lock = dict(self.lock, manifest_sha256='a' * 64)
        stage = self.root / '.homecloud-updater' / self.candidate_lock['manifest_sha256']
        candidate = stage / 'repo'
        self.candidate_preflight = candidate / 'deploy/linux/preflight.py'
        self.candidate_preflight.parent.mkdir(parents=True)
        self.candidate_preflight.write_bytes(self.preflight_path.read_bytes())
        self.candidate_preflight.chmod(0o644)
        self.staged = dict(self.worker_config, compose_project_dir=str(candidate),
                           runtime_env=str(stage / 'runtime.env'))

    def render(self, output):
        return worker.render_upload_compose_pair(
            self.worker_config, output, self.lock, self.staged, self.candidate_lock)

    def test_off_pair_with_published_baseline_and_no_external_capability(self):
        for channel in ('release', 'test'):
            with self.subTest(channel=channel):
                self.worker_config['channel'] = self.staged['channel'] = channel
                deps = mock.Mock()
                with mock.patch.object(worker, 'check_output', side_effect=['{"name":"active"}', '{"name":"staged"}']) as check:
                    first, second, receipt = self.render(deps)
                self.assertEqual((first['name'], second['name'], receipt['mode']), ('active', 'staged', 'off'))
                self.assertEqual(check.call_args_list, [
                    mock.call(config, deps, worker.compose_command(config, 'config', '--format', 'json'))
                    for config in (self.worker_config, self.staged)
                ])

    def prepare_external(self, *, candidate_protocol=None):
        self.prepare_on()
        self.external_plan = {'services': {'backend': {'environment': {}, 'volumes': []}}}
        external = self.root / worker.EXTERNAL_PROFILE_NAME
        external.write_bytes(b'{}')
        external.chmod(0o600)
        overlay = self.root / worker.EXTERNAL_OVERLAY_NAME
        overlay.write_text(worker.canonical(self.external_plan) + '\n')
        overlay.chmod(0o600)

        def write_source(path, content, lock):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
            path.chmod(0o644)
            root = path.parents[2]
            lock['source_files'] = {**lock['source_files'],
                                    str(path.relative_to(root)): hashlib.sha256(content).hexdigest()}

        for preflight, lock in ((self.preflight_path, self.lock),
                                (self.candidate_preflight, self.candidate_lock)):
            write_source(preflight, preflight.read_bytes() + (
                '\ndef qualify_external_profile(profile, *, protected_paths=()):\n'
                '    assert profile.is_file()\n    return ' + repr(self.external_plan) + '\n').encode(), lock)
            write_source(preflight.parents[2] / 'deploy/user/update-compatibility.py',
                         ('SSD_RELEASE_BASELINE_PROTOCOL = ' + repr(worker.SSD_RELEASE_BASELINE_PROTOCOL) + '\n'
                          'def without_qualified_external(project, external):\n    return project\n'
                          'def check_upload_compose(*args, **kwargs):\n    return {"backend": "signed-fixture"}\n').encode(),
                         lock)
            write_source(preflight.parents[2] / 'deploy/user/update-backup.py',
                         ('EXTERNAL_AUTHORITY_HANDOFF = ' + repr(worker.EXTERNAL_AUTHORITY_HANDOFF) + '\n').encode(),
                         lock)
        protocol = candidate_protocol or worker.EXTERNAL_PROFILE_PROTOCOL
        write_source(self.candidate_preflight.parents[2] / 'deploy/user/update-worker.py',
                     ('EXTERNAL_PROFILE_PROTOCOL = ' + repr(protocol) + '\n').encode(), self.candidate_lock)
        # Model only the already verified manifest handoff. The workers still
        # hash and execute real local Python files under that exact lock.
        for patch in (
                mock.patch.object(worker, 'load_public_key', return_value=b'fixture'),
                mock.patch.object(worker, 'verify_local_deployment',
                                  side_effect=lambda config, *_: (
                                      self.lock if config['compose_project_dir'] == self.worker_config['compose_project_dir']
                                      else self.candidate_lock, b'fixture'))):
            patch.start()
            self.addCleanup(patch.stop)
        return overlay

    def test_staged_pair_uses_generation_envs_and_same_qualified_external_overlay(self):
        overlay = self.prepare_external()
        for channel in ('release', 'test'):
            with self.subTest(channel=channel):
                self.worker_config['channel'] = self.staged['channel'] = channel
                deps = mock.Mock()
                with mock.patch.object(worker, 'check_output', return_value='{}') as check:
                    _, _, receipt = self.render(deps)
                self.assertEqual(receipt, self.contract())
                self.assertEqual(check.call_args_list, [
                    mock.call(config, deps, worker.base_compose_command(config, upload_receipt=receipt)
                              + ['-f', str(overlay), 'config', '--format', 'json'])
                    for config in (self.worker_config, self.staged)
                ])

    def test_explicit_mismatched_staged_channel_is_refused_before_compose(self):
        self.worker_config['channel'] = 'release'
        self.staged['channel'] = 'test'
        with mock.patch.object(worker, 'check_output', return_value='{}') as check:
            with self.assertRaisesRegex(worker.Refusal, 'channel'):
                self.render(mock.Mock())
            check.assert_not_called()

    def test_missing_external_overlay_fails_before_any_compose(self):
        overlay = self.prepare_external()
        overlay.unlink()
        with mock.patch.object(worker, 'check_output') as check:
            with self.assertRaises(worker.Refusal):
                self.render(mock.Mock())
            check.assert_not_called()

    def test_candidate_with_only_historical_test_profile_protocol_is_refused(self):
        self.prepare_external(candidate_protocol='external-libraries-v1')
        self.worker_config['channel'] = self.staged['channel'] = 'test'
        with mock.patch.object(worker, 'check_output', return_value='{}'):
            with self.assertRaisesRegex(worker.Refusal, 'candidate signed worker cannot resume external libraries'):
                worker.qualify_upload_compose_pair(self.worker_config, mock.Mock(), self.lock,
                                                   self.staged, self.candidate_lock)

    def test_pull_uses_same_qualified_staged_compose(self):
        overlay = self.prepare_external()
        self.worker_config['channel'] = self.staged['channel'] = 'test'
        image = 'ghcr.io/fixture/backend@sha256:' + 'b' * 64
        artifact = {'reference': image, 'config_digest': 'sha256:' + 'c' * 64,
                    'platform_digest': 'sha256:' + 'd' * 64}
        deps = mock.Mock()
        deps.run.return_value.returncode = 0

        with (mock.patch.object(worker, 'check_output', return_value='{}'),
              mock.patch.object(worker, 'runtime_qualification', return_value={'backend': artifact}),
              mock.patch.object(worker, 'inspect_candidate_image', side_effect=[
                  worker.Refusal('not present'),
                  {'Os': 'linux', 'Architecture': 'amd64', 'Id': artifact['config_digest']}]),
              mock.patch.object(worker, 'registry_image_bytes', return_value=worker.MIB),
              mock.patch.object(worker, 'check_pull_capacity')):
            worker.qualify_upload_compose_pair(self.worker_config, deps, self.lock,
                                               self.staged, self.candidate_lock)
            worker.qualify_staged_images(self.worker_config, deps, self.candidate_lock, self.staged,
                                         {'backend': image})

        deps.run.assert_called_once_with(
            worker.base_compose_command(self.staged, upload_receipt=self.contract())
            + ['-f', str(overlay), 'pull', 'backend'], env=worker.compose_env(self.staged), timeout=900)

    def test_share_preflight_render_uses_the_same_qualified_stage(self):
        overlay = self.prepare_external()
        self.worker_config['channel'] = self.staged['channel'] = 'test'
        deps = mock.Mock()
        with mock.patch.object(worker, 'check_output', return_value='{}') as check:
            _, _, receipt = self.render(deps)
            check.reset_mock()
            self.assertEqual(worker.render_staged_release(self.worker_config, deps, self.staged,
                                                          self.candidate_lock, upload_receipt=receipt), {})
            check.assert_called_once_with(
                self.staged, deps, worker.base_compose_command(self.staged, upload_receipt=receipt)
                + ['-f', str(overlay), 'config', '--format', 'json'])

    def test_missing_qualified_profile_cannot_be_removed_during_staging(self):
        overlay = self.prepare_external()
        self.worker_config['channel'] = self.staged['channel'] = 'test'
        with mock.patch.object(worker, 'check_output', return_value='{}') as check:
            self.render(mock.Mock())
            overlay.unlink()
            (self.root / worker.EXTERNAL_PROFILE_NAME).unlink()
            check.reset_mock()
            with self.assertRaisesRegex(worker.Refusal, 'external library configuration changed'):
                self.render(mock.Mock())
            check.assert_not_called()

    def test_on_pair_appends_same_local_override_last(self):
        self.prepare_on()
        deps = mock.Mock()
        with mock.patch.object(worker, 'check_output', return_value='{}') as check:
            _, _, receipt = self.render(deps)
        self.assertEqual(receipt, self.contract())
        self.assertEqual(check.call_args_list, [
            mock.call(config, deps, worker.compose_command(config) + [
                '-f', str(self.override), 'config', '--format', 'json'])
            for config in (self.worker_config, self.staged)
        ])
        self.assertNotIn(str(self.override), worker.compose_command(self.worker_config, 'up'))
        with self.assertRaises(worker.Refusal):
            worker.assert_upload_lifecycle_off()

    def test_arbitrary_compose_files_refused(self):
        for config in (self.worker_config, self.staged):
            for names in (['foreign.yml'], list(worker.RELEASE_COMPOSE_FILES) + [str(self.override)],
                          list(reversed(worker.RELEASE_COMPOSE_FILES)), None):
                with self.subTest(names=names):
                    config['compose_files'] = names
                    with mock.patch.object(worker, 'check_output') as check:
                        with self.assertRaises(worker.Refusal):
                            self.render(mock.Mock())
                        check.assert_not_called()
            config.pop('compose_files')

    def test_candidate_preflight_must_be_signed_and_match_local_contract(self):
        self.prepare_on()
        original = self.candidate_preflight.read_bytes()
        for raw, lock in ((original + b'\n', self.candidate_lock),
                          (original, dict(self.candidate_lock, source_files={})),
                          (original + b'\ndef upload_contract(inventory):\n    return {}, "wrong"\n', None)):
            self.candidate_preflight.write_bytes(raw)
            if lock is None:
                lock = dict(self.candidate_lock, source_files={
                    'deploy/linux/preflight.py': hashlib.sha256(raw).hexdigest()})
            with mock.patch.object(worker, 'check_output') as check:
                with self.assertRaises(worker.Refusal):
                    worker.render_upload_compose_pair(self.worker_config, mock.Mock(), self.lock, self.staged, lock)
                check.assert_not_called()

    def test_foreign_staged_runtime_or_docker_authority_refused(self):
        for key, value in (('runtime_env', str(self.root / 'runtime.env')),
                           ('compose_project_dir', str(self.root)),
                           ('docker_config', '/foreign/docker')):
            with self.subTest(key=key), mock.patch.object(worker, 'check_output') as check:
                with self.assertRaises(worker.Refusal):
                    worker.render_upload_compose_pair(self.worker_config, mock.Mock(), self.lock,
                                                      dict(self.staged, **{key: value}), self.candidate_lock)
                check.assert_not_called()

    def test_changed_contract_after_first_render_refused(self):
        self.prepare_on()
        def output(*args):
            self.override.write_bytes(self.override.read_bytes() + b'\n')
            return '{}'
        with mock.patch.object(worker, 'check_output', side_effect=output) as check:
            with self.assertRaises(worker.Refusal):
                self.render(mock.Mock())
            check.assert_called_once()


class UploadComposeCompatibilityTests(UploadLifecycleContractFixture):
    def qualify(self, module, receipt, *, changed=False):
        staged = dict(self.worker_config, compose_project_dir='/candidate', runtime_env='/staged/runtime.env')
        pair = ({'services': {}}, {'services': {}}, receipt)
        with mock.patch.object(worker, 'render_upload_compose_pair', return_value=pair), \
                mock.patch.object(worker, 'load_signed_module', return_value=module), \
                mock.patch.object(worker, 'read_upload_lifecycle_contract',
                                  return_value=dict(receipt, mode='changed') if changed else receipt):
            return worker.qualify_upload_compose_pair(self.worker_config, mock.Mock(), self.lock,
                                                       staged, self.lock)

    def test_off_uses_historical_compatibility_entry(self):
        receipt = self.contract()
        check = mock.Mock(return_value={'backend': 'image'})
        self.assertEqual(self.qualify({'check_compose': check}, receipt), ({'backend': 'image'}, receipt))
        check.assert_called_once()
        self.assertNotIn('upload_backend', check.call_args.kwargs)

    def test_on_passes_only_verified_override(self):
        self.prepare_on()
        receipt = self.contract()
        check = mock.Mock(return_value={'backend': 'image'})
        self.assertEqual(self.qualify({'check_upload_compose': check}, receipt), ({'backend': 'image'}, receipt))
        self.assertEqual(check.call_args.kwargs['upload_backend'],
                         json.loads(self.override.read_bytes())['services']['backend'])
        with self.assertRaises(worker.Refusal):
            worker.assert_upload_lifecycle_off()

    def test_on_requires_candidate_capability_and_stable_contract(self):
        self.prepare_on()
        receipt = self.contract()
        with self.assertRaises(worker.Refusal):
            self.qualify({}, receipt)
        with self.assertRaises(worker.Refusal):
            self.qualify({'check_upload_compose': mock.Mock()}, receipt, changed=True)
        self.override.write_bytes(self.override.read_bytes() + b'\n')
        check = mock.Mock()
        with self.assertRaises(worker.Refusal):
            self.qualify({'check_upload_compose': check}, receipt)
        check.assert_not_called()


class UploadRuntimeDeps(RecoveryDeps):
    def __init__(self, case, *, enabled):
        super().__init__(case)
        self.enabled = enabled
        self.environments = {role: {} for role in self.roles}
        self.environments['backend'] = {'UPLOAD_SSD_ENABLED': 'false',
                                        'UPLOAD_SSD_RECOVERY_MODE': 'manual'}
        if enabled:
            fragment = json.loads(case.override.read_bytes())['services']['backend']
            self.environments['backend'] = fragment['environment']
            self.mounts['backend'] += fragment['volumes']
        self.ps_count = {}

    def run(self, args, **kwargs):
        args = list(args)
        if 'compose' in args:
            index = max(i for i, value in enumerate(args) if value == '-f') + 2
            sub = args[index:]
            expected = list(worker.compose_file_paths(self.case.worker_config))
            if self.enabled:
                expected.append(str(self.case.override))
            self.case.assertEqual([args[i + 1] for i, value in enumerate(args)
                                   if value == '-f'], expected)
            if sub == ['config', '--format', 'json']:
                result = json.loads(super().run(args, **kwargs).stdout)
                for role, service in result['services'].items():
                    service['environment'] = self.overrides.get(
                        ('declared_env', role), self.environments[role])
                return self.response(args, json.dumps(result))
            if sub[:3] == ['ps', '--all', '-q']:
                role = sub[3]
                self.ps_count[role] = self.ps_count.get(role, 0) + 1
                if self.ps_count[role] > 1 and self.overrides.get('replace') == role:
                    return self.response(args, 'f' * 64)
        if 'container' in args and 'inspect' in args:
            role = next(role for role in self.roles if self.ids[role] == args[-1])
            if args[-2].startswith('{{json .Id}}\n{{json .Config.Hostname}}'):
                prepared = [
                    self.ids[role], self.ids[role][:12], '1001:65533',
                    ['sh', '/run/homecloud/startup-gate.sh', 'backend'], ['node', 'dist/main.js'],
                    {'Name': 'no', 'MaximumRetryCount': 0}, False, 0,
                    'created', False, False, False, False, 0, '0001-01-01T00:00:00Z',
                ]
                return self.response(args, '\n'.join(
                    json.dumps(value) for value in self.overrides.get(('prepared', role), prepared)))
            if args[-2] == '{{json .Config.Env}}':
                values = [key + '=' + value for key, value in self.environments[role].items()]
                return self.response(args, json.dumps(self.overrides.get(('env', role), values)))
            if self.enabled and args[-2] != '{{json .Mounts}}':
                result = super().run(args, **kwargs).stdout.decode().splitlines()
                labels = json.loads(result[1])
                if ('labels', role) not in self.overrides:
                    labels['com.docker.compose.project.config_files'] += ',' + str(self.case.override)
                result[1] = json.dumps(labels)
                return self.response(args, '\n'.join(result))
        return super().run(args, **kwargs)


class UploadRuntimeQualificationTests(UploadLifecycleContractFixture):
    def setUp(self):
        super().setUp()
        self.project = self.root
        self.values = {'COMPOSE_PROJECT_NAME': 'homecloud-user',
                       'SSD_DB_DIR': '/fixture/db', 'HDD_STORAGE_DIR': '/fixture/storage',
                       'RELEASE_BACKEND_IMAGE': OLD_BACKEND, 'RELEASE_FRONTEND_IMAGE': OLD_FRONTEND}
        self.runtime_path = Path(self.worker_config['runtime_env'])
        self.runtime_path.write_text(''.join(k + '=' + v + '\n' for k, v in self.values.items()))
        self.runtime_path.chmod(0o600)
        path = self.root / 'deploy/user/update-compatibility.py'
        path.parent.mkdir(parents=True)
        raw = (Path(__file__).resolve().parents[2] / 'deploy/user/update-compatibility.py').read_bytes()
        path.write_bytes(raw)
        path.chmod(0o644)
        self.lock['source_files']['deploy/user/update-compatibility.py'] = hashlib.sha256(raw).hexdigest()
        self.lock['manifest_sha256'] = 'a' * 64
        self.lock['images'] = {role: dict(zip(('repository', 'digest'), self.values['RELEASE_' + role.upper() + '_IMAGE'].split('@')))
                               for role in ('backend', 'frontend')}

    def qualify(self, deps):
        return worker.qualify_upload_runtime(self.worker_config, deps, self.lock,
                                             self.values['COMPOSE_PROJECT_NAME'])

    def test_database_prepare_mode_reaches_exact_compose_inspector(self):
        self.prepare_on()
        deps = UploadRuntimeDeps(self, enabled=True)
        deps.overrides['state', 'db'] = 'created false false'
        with mock.patch.object(worker, 'verify_ssd_forward_db_state',
                               return_value='created-armed') as observe:
            proof = worker.qualify_upload_runtime(
                self.worker_config, deps, self.lock, self.values['COMPOSE_PROJECT_NAME'],
                roles=('db',), expected_receipt=self.contract(), forward_database='prepare')
        self.assertEqual(proof['containers']['db']['container_id'], deps.ids['db'])
        self.assertEqual(proof['containers']['db']['forward_state'], 'created-armed')
        self.assertEqual(deps.verified_mount_roles, {'db'})
        self.assertTrue(all(call.kwargs['allow_prepared_restart'] for call in observe.call_args_list))

    def ssd_forward_backend_projection_checks_exact_role_and_environment(self):
        self.prepare_on()
        deps = UploadRuntimeDeps(self, enabled=True)
        deps.overrides['state', 'backend'] = 'created false false'
        with mock.patch.object(worker, 'verify_ssd_forward_service_state',
                               return_value='created-armed') as observe:
            proof = worker.qualify_upload_runtime(
                self.worker_config, deps, self.lock, self.values['COMPOSE_PROJECT_NAME'],
                roles=('backend',), expected_receipt=self.contract(), forward_service='prepare')
        self.assertEqual(proof['containers']['backend']['container_id'], deps.ids['backend'])
        self.assertEqual(proof['containers']['backend']['forward_state'], 'created-armed')
        self.assertEqual(deps.verified_mount_roles, {'backend'})
        self.assertTrue(all(call.args[-1] == 'backend' for call in observe.call_args_list))

    def test_prepared_backend_allows_only_declared_unset_optional_share_policy(self):
        self.prepare_on()
        deps = UploadRuntimeDeps(self, enabled=True)
        deps.overrides['state', 'backend'] = 'created false false'
        declared = dict(deps.environments['backend'], MAX_SHARE_SIZE=None)
        deps.overrides['declared_env', 'backend'] = declared
        entries = [key + '=' + value for key, value in deps.environments['backend'].items()]
        def admit(values):
            deps.overrides['env', 'backend'] = entries + values
            return worker.qualify_upload_runtime(
                self.worker_config, deps, self.lock, self.values['COMPOSE_PROJECT_NAME'],
                roles=('backend',), expected_receipt=self.contract(), prepared_backend=True)
        self.assertIn('backend', admit(['MAX_SHARE_SIZE'])['containers'])
        for values in (['MAX_SHARE_SIZE='], ['MAX_SHARE_SIZE', 'MAX_SHARE_SIZE'], ['NODE_OPTIONS']):
            with self.subTest(values=values), self.assertRaises(worker.Refusal):
                admit(values)

    def test_created_backend_is_exact_pinned_nonrestarting_and_read_only(self):
        self.prepare_on()
        deps = UploadRuntimeDeps(self, enabled=True)
        deps.overrides['state', 'backend'] = 'created false false'
        proof = worker.qualify_upload_runtime(
            self.worker_config, deps, self.lock, self.values['COMPOSE_PROJECT_NAME'],
            roles=('backend',), expected_receipt=self.contract(), prepared_backend=True)
        self.assertEqual(list(proof['containers']), ['backend'])
        self.assertEqual(proof['containers']['backend']['container_id'], deps.ids['backend'])
        self.assertEqual(deps.verified_mount_roles, {'backend'})
        self.assertEqual(deps.compose_calls, [])

    def test_created_backend_refuses_prior_start_restart_policy_or_foreign_hostname(self):
        self.prepare_on()
        for index, value in [(1, 'f' * 12), (5, {'Name': 'unless-stopped', 'MaximumRetryCount': 0}),
                             (6, True), (7, 1), (12, True), (14, '2026-12-14T01:00:00Z')]:
            deps = UploadRuntimeDeps(self, enabled=True)
            deps.overrides['state', 'backend'] = 'created false false'
            base = [deps.ids['backend'], deps.ids['backend'][:12], '1001:65533',
                    ['sh', '/run/homecloud/startup-gate.sh', 'backend'], ['node', 'dist/main.js'],
                    {'Name': 'no', 'MaximumRetryCount': 0}, False, 0,
                    'created', False, False, False, False, 0, '0001-01-01T00:00:00Z']
            base[index] = value
            deps.overrides['prepared', 'backend'] = base
            with self.subTest(index=index), self.assertRaises(worker.Refusal):
                worker.qualify_upload_runtime(
                    self.worker_config, deps, self.lock, self.values['COMPOSE_PROJECT_NAME'],
                    roles=('backend',), expected_receipt=self.contract(), prepared_backend=True)
            self.assertEqual(deps.compose_calls, [])

    def test_created_backend_refuses_startup_env_override_and_old_health_path(self):
        self.prepare_on()
        deps = UploadRuntimeDeps(self, enabled=True)
        deps.overrides['state', 'backend'] = 'created false false'
        with self.assertRaisesRegex(worker.Refusal, 'not healthy'):
            self.qualify(deps)
        deps.overrides['env', 'backend'] = [
            key + '=' + value for key, value in deps.environments['backend'].items()
        ] + ['NODE_OPTIONS=--require=/tmp/example.cjs']
        with self.assertRaisesRegex(worker.Refusal, 'prepared backend startup environment'):
            worker.qualify_upload_runtime(
                self.worker_config, deps, self.lock, self.values['COMPOSE_PROJECT_NAME'],
                roles=('backend',), expected_receipt=self.contract(), prepared_backend=True)
        self.assertEqual(deps.compose_calls, [])

    def test_full_runtime_uses_two_complete_compose_hash_snapshots(self):
        self.prepare_on()
        deps = UploadRuntimeDeps(self, enabled=True)
        proof = self.qualify(deps)
        self.assertEqual(deps.hash_queries, ['*', '*'])
        self.assertEqual({name: row['config_hash'] for name, row in proof['containers'].items()},
                         deps.ids)

    def test_full_runtime_refuses_changed_or_ambiguous_second_hash_snapshot(self):
        self.prepare_on()
        for change in ('changed', 'missing', 'duplicate', 'foreign', 'invalid'):
            with self.subTest(change=change):
                deps = UploadRuntimeDeps(self, enabled=True)
                lines = [name + ' ' + deps.ids[name] for name in deps.roles]
                if change == 'changed':
                    lines[1] = 'backend ' + 'f' * 64
                elif change == 'missing':
                    lines.pop()
                elif change == 'duplicate':
                    lines.append(lines[0])
                elif change == 'foreign':
                    lines.append('foreign ' + 'a' * 64)
                else:
                    lines[1] = 'backend bad'
                deps.overrides['hash_batch', 2] = '\n'.join(lines)
                with self.assertRaises(worker.Refusal):
                    self.qualify(deps)

    def test_on_returns_bound_readonly_evidence_and_keeps_barrier(self):
        self.prepare_on()
        deps = UploadRuntimeDeps(self, enabled=True)
        evidence = self.qualify(deps)
        self.assertEqual(evidence['upload'], self.contract())
        self.assertEqual(evidence['manifest_sha256'], self.lock['manifest_sha256'])
        self.assertEqual(evidence['runtime_sha256'], hashlib.sha256(self.runtime_path.read_bytes()).hexdigest())
        self.assertEqual(set(evidence['containers']), set(deps.roles))
        self.assertEqual(evidence['containers']['backend']['container_id'], deps.ids['backend'])
        self.assertEqual(deps.verified_mount_roles, set(deps.roles))
        self.assertEqual(deps.compose_calls, [])
        with self.assertRaises(worker.Refusal):
            worker.assert_upload_lifecycle_off()

    def test_off_preserves_signed_file_list(self):
        deps = UploadRuntimeDeps(self, enabled=False)
        self.assertEqual(self.qualify(deps)['upload']['mode'], 'off')
        self.assertEqual(deps.compose_calls, [])

    def test_wrong_actual_environment_or_duplicates_refused(self):
        self.prepare_on()
        for role, values in (
            ('backend', ['UPLOAD_SSD_ENABLED=false']),
            ('backend', ['UPLOAD_SSD_ENABLED=true', 'UPLOAD_SSD_ENABLED=true']),
            ('frontend', ['UPLOAD_SSD_ENABLED=false']),
        ):
            with self.subTest(role=role, values=values):
                deps = UploadRuntimeDeps(self, enabled=True)
                deps.overrides['env', role] = values
                with self.assertRaisesRegex(worker.Refusal, 'actual upload environment'):
                    self.qualify(deps)

    def test_on_missing_or_changed_runtime_mount_refused(self):
        self.prepare_on()
        for wrong in ('missing', 'readonly', 'source'):
            deps = UploadRuntimeDeps(self, enabled=True)
            actual = [{'Type': item['type'], 'Source': item['source'],
                       'Destination': item['target'], 'RW': not item['read_only']}
                      for item in deps.mounts['backend']]
            selected = next(m for m in actual if m['Destination'] == '/ssd')
            if wrong == 'missing':
                actual.remove(selected)
            elif wrong == 'readonly':
                selected['RW'] = False
            else:
                selected['Source'] = '/srv/foreign'
            deps.overrides['actual_mounts', 'backend'] = actual
            with self.assertRaisesRegex(worker.Refusal, 'actual recovery mount mismatch'):
                self.qualify(deps)

    def test_on_wrong_compose_labels_and_unhealthy_container_refused(self):
        self.prepare_on()
        deps = UploadRuntimeDeps(self, enabled=True)
        deps.overrides['labels', 'backend'] = {}
        with self.assertRaisesRegex(worker.Refusal, 'recovery Compose label mismatch'):
            self.qualify(deps)
        deps = UploadRuntimeDeps(self, enabled=True)
        deps.overrides['state', 'backend'] = 'running unhealthy false false'
        with self.assertRaisesRegex(worker.Refusal, 'not healthy'):
            self.qualify(deps)

    def test_container_replacement_during_inspection_refused(self):
        self.prepare_on()
        deps = UploadRuntimeDeps(self, enabled=True)
        deps.overrides['replace'] = 'backend'
        with self.assertRaisesRegex(worker.Refusal, 'container changed during inspection'):
            self.qualify(deps)

    def test_changed_local_authority_refused(self):
        self.prepare_on()
        receipt = self.contract()
        deps = UploadRuntimeDeps(self, enabled=True)
        with mock.patch.object(worker, 'read_upload_lifecycle_contract',
                               side_effect=[receipt, dict(receipt, gate_sha256='f' * 64)]):
            with self.assertRaisesRegex(worker.Refusal, 'authority changed'):
                self.qualify(deps)

    def test_rendered_on_without_contract_refused_before_inspect(self):
        self.prepare_on()
        deps = UploadRuntimeDeps(self, enabled=True)
        deps.overrides['declared_env', 'backend'] = {'UPLOAD_SSD_ENABLED': 'false'}
        with self.assertRaises(ValueError):
            self.qualify(deps)
        self.assertEqual(deps.verified_mount_roles, set())


    def operational(self, deps, roles=None):
        return worker.verify_recovery_services(
            self.worker_config, deps, self.lock,
            self.values['COMPOSE_PROJECT_NAME'], roles=roles)

    def test_operational_off_uses_runtime_qualification(self):
        deps = UploadRuntimeDeps(self, enabled=False)
        self.assertIsNone(self.operational(deps))
        self.assertEqual(deps.verified_mount_roles, set(deps.roles))
        self.assertTrue(all(deps.ps_count[role] >= 2 for role in deps.roles))
        self.assertEqual(deps.compose_calls, [])

    def test_operational_off_refuses_wrong_actual_upload_env(self):
        deps = UploadRuntimeDeps(self, enabled=False)
        deps.overrides['env', 'backend'] = [
            'UPLOAD_SSD_ENABLED=true',
            'UPLOAD_SSD_RECOVERY_MODE=manual',
        ]

        with self.assertRaisesRegex(
            worker.Refusal, 'actual upload environment mismatch',
        ):
            self.operational(deps)

        self.assertEqual(deps.compose_calls, [])

    def test_operational_off_refuses_replaced_container(self):
        deps = UploadRuntimeDeps(self, enabled=False)
        deps.overrides['replace'] = 'backend'

        with self.assertRaisesRegex(
            worker.Refusal, 'container changed during inspection',
        ):
            self.operational(deps)

        self.assertEqual(deps.compose_calls, [])

    def test_operational_partial_roles_preserve_database_boundary(self):
        deps = UploadRuntimeDeps(self, enabled=False)
        deps.overrides['state', 'ingress'] = 'exited unhealthy false false'
        self.assertIsNone(self.operational(deps, roles=('db',)))
        self.assertEqual(deps.verified_mount_roles, {'db'})
        self.assertEqual(set(deps.ps_count), {'db'})

        for roles in ((), ('db', 'db'), ('unknown',)):
            with self.subTest(roles=roles):
                fresh = UploadRuntimeDeps(self, enabled=False)
                with self.assertRaisesRegex(
                    worker.Refusal, 'invalid upload runtime inspection roles',
                ):
                    self.operational(fresh, roles=roles)
                self.assertEqual(fresh.verified_mount_roles, set())

    def test_operational_on_refuses_before_docker(self):
        self.prepare_on()
        deps = UploadRuntimeDeps(self, enabled=True)

        with self.assertRaisesRegex(worker.Refusal, 'SSD ON'):
            self.operational(deps)

        self.assertEqual(deps.readonly_calls, [])
        self.assertEqual(deps.compose_calls, [])

    def test_operational_historical_off_preserves_existing_inspection(self):
        path = self.root / 'deploy/user/update-compatibility.py'
        historical = b'# Historical signed compatibility fixture\n'
        path.write_bytes(historical)
        self.lock['source_files']['deploy/user/update-compatibility.py'] = (
            hashlib.sha256(historical).hexdigest())

        deps = RecoveryDeps(self)

        with mock.patch.object(worker, 'qualify_upload_runtime') as qualify:
            self.assertIsNone(self.operational(deps))
            qualify.assert_not_called()

        self.assertEqual(deps.verified_mount_roles, set(deps.roles))
        self.assertEqual(deps.compose_calls, [])

    def test_operational_changed_signed_module_never_falls_back(self):
        path = self.root / 'deploy/user/update-compatibility.py'
        path.write_bytes(path.read_bytes() + b'\n# changed\n')

        deps = UploadRuntimeDeps(self, enabled=False)

        with self.assertRaisesRegex(worker.Refusal, 'signed update module changed'):
            self.operational(deps)

        self.assertEqual(deps.readonly_calls, [])
        self.assertEqual(deps.compose_calls, [])

    def test_operational_runtime_refuses_inventory_drift(self):
        receipt = self.contract()
        changed = dict(receipt, inventory_sha256='f' * 64)
        deps = UploadRuntimeDeps(self, enabled=False)

        with mock.patch.object(
            worker, 'read_upload_lifecycle_contract',
            side_effect=[receipt, receipt, changed],
        ):
            with self.assertRaisesRegex(worker.Refusal, 'authority changed'):
                self.operational(deps)

        self.assertEqual(deps.compose_calls, [])



class SSDStartupLeaseTests(unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name) / "maintenance"
        self.directory.mkdir(mode=0o711)
        self.directory.chmod(0o711)
        self.marker = self.directory / "maintenance.inhibit"
        self.marker.write_bytes(b"homecloud-maintenance-v1\n")
        self.marker.chmod(0o600)
        self.operation = "e" * 64
        self.container = "a" * 64
        opened = self.marker.stat()
        self.identity = [opened.st_dev, opened.st_ino]
        for name, value in (("ROOT_UID", os.getuid()), ("ROOT_GID", os.getgid()),
                            ("verify_deployment_parents", mock.DEFAULT)):
            patcher = mock.patch.object(worker, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_inhibitor_requires_exact_checkpoint_operation_attribute(self):
        operation = "b" * 64
        attribute = "user.homecloud.update-operation"
        for names, token, accepted in (
            ([attribute], operation.encode(), True),
            ([], operation.encode(), False),
            ([attribute], b"c" * 64, False),
            ([attribute, "user.unexpected"], operation.encode(), False),
        ):
            with self.subTest(names=names, accepted=accepted), \
                    mock.patch.object(worker.os, "listxattr", create=True, return_value=names), \
                    mock.patch.object(worker.os, "getxattr", create=True, return_value=token) as read:
                if accepted:
                    self.assertEqual(worker.verify_ssd_restart_inhibitor(
                        self.marker, self.identity, operation_id=operation, running=False), self.identity)
                    self.assertIsInstance(read.call_args.args[0], int)
                    self.assertEqual(read.call_args.args[1], attribute)
                    with self.assertRaises(worker.Refusal):
                        worker.read_upload_config_bytes(self.marker, 0o600, 128)
                else:
                    with self.assertRaises(worker.Refusal):
                        worker.verify_ssd_restart_inhibitor(
                            self.marker, self.identity, operation_id=operation, running=False)
        self.marker.unlink()
        self.assertIsNone(worker.verify_ssd_restart_inhibitor(
            self.marker, self.identity, operation_id=operation, running=True))
        with self.assertRaises(worker.Refusal):
            worker.verify_ssd_restart_inhibitor(
                self.marker, self.identity, operation_id=operation, running=False)

    @unittest.skipUnless(sys.platform == "linux", "requires Linux descriptor xattrs")
    def test_inhibitor_validates_native_descriptor_xattrs(self):
        operation = "b" * 64
        attribute = "user.homecloud.update-operation"

        def check():
            return worker.verify_ssd_restart_inhibitor(
                self.marker, self.identity, operation_id=operation, running=False)

        with self.assertRaises(worker.Refusal):
            check()
        os.setxattr(self.marker, attribute, b"c" * 64)
        with self.assertRaises(worker.Refusal):
            check()
        os.setxattr(self.marker, attribute, operation.encode("ascii"))
        self.assertEqual(check(), self.identity)
        os.setxattr(self.marker, "user.unexpected", b"extra")
        with self.assertRaises(worker.Refusal):
            check()

    def tag_lease_marker(self):
        if not hasattr(os, 'setxattr'):
            self.skipTest("requires Linux descriptor xattrs")
        os.setxattr(self.marker, 'user.homecloud.update-operation', self.operation.encode('ascii'))

    def locked_by_another_description(self, path):
        with path.open("rb") as probe:
            try:
                worker.fcntl.flock(probe, worker.fcntl.LOCK_SH | worker.fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            return False

    def test_publishes_only_live_lease_then_removes_it(self):
        self.tag_lease_marker()
        with worker.ssd_backend_startup_lease(self.marker, self.identity, self.container, operation_id=self.operation) as lease:
            self.assertEqual(lease.name, f"ssd-update-start.{self.container[:12]}.{self.identity[0]}.{self.identity[1]}")
            self.assertEqual(lease.stat().st_mode & 0o777, 0o644)
            self.assertTrue(self.locked_by_another_description(lease))
        self.assertFalse(lease.exists())
        self.assertEqual(self.marker.read_bytes(), b"homecloud-maintenance-v1\n")

    def test_error_revokes_and_never_touches_existing_or_foreign_grant(self):
        self.tag_lease_marker()
        with self.assertRaisesRegex(RuntimeError, "synthetic cutoff"):
            with worker.ssd_backend_startup_lease(self.marker, self.identity, self.container, operation_id=self.operation) as grant:
                raise RuntimeError("synthetic cutoff")
        self.assertFalse(grant.exists())
        grant.write_bytes(b"existing")
        with self.assertRaises(worker.Refusal):
            with worker.ssd_backend_startup_lease(self.marker, self.identity, self.container, operation_id=self.operation):
                self.fail("permitted duplicate lease")
        self.assertEqual(grant.read_bytes(), b"existing")

    def test_only_exact_unlocked_stale_lease_is_reclaimed_for_pristine_container(self):
        self.tag_lease_marker()
        path = self.directory / f"ssd-update-start.{self.container[:12]}.{self.identity[0]}.{self.identity[1]}"
        path.touch()
        path.chmod(0o644)
        with path.open('rb') as live:
            worker.fcntl.flock(live, worker.fcntl.LOCK_EX | worker.fcntl.LOCK_NB)
            with self.assertRaises(worker.Refusal):
                with worker.ssd_backend_startup_lease(
                        self.marker, self.identity, self.container, operation_id=self.operation, reclaim_pristine=True):
                    self.fail('accepted a live grant')
        self.assertTrue(path.exists())
        with path.open('rb') as stale:
            old = os.fstat(stale.fileno())
            with worker.ssd_backend_startup_lease(
                    self.marker, self.identity, self.container, operation_id=self.operation, reclaim_pristine=True) as lease:
                self.assertFalse(os.path.samestat(old, lease.stat()))
                self.assertTrue(self.locked_by_another_description(lease))
        self.assertFalse(path.exists())

    def test_rejects_marker_identity_and_full_container_id(self):
        self.tag_lease_marker()
        for marker, container in [
            ([self.identity[0], self.identity[1] + 1], self.container),
            (self.identity, self.container[:12]),
            (self.identity, "../" + self.container),
        ]:
            with self.subTest(marker=marker, container=container), self.assertRaises(worker.Refusal):
                with worker.ssd_backend_startup_lease(self.marker, marker, container, operation_id=self.operation):
                    self.fail("permitted foreign identity")
        self.assertEqual(list(self.directory.iterdir()), [self.marker])

    def test_replaced_grant_is_never_unlinked(self):
        self.tag_lease_marker()
        with self.assertRaises(worker.Refusal):
            with worker.ssd_backend_startup_lease(self.marker, self.identity, self.container, operation_id=self.operation) as grant:
                replacement = self.directory / "stub"
                replacement.touch()
                replacement.replace(grant)
        self.assertTrue(grant.exists())
        self.assertFalse(self.locked_by_another_description(grant))


class UploadRollbackBindingTests(UploadLifecycleContractFixture):
    def setUp(self):
        super().setUp()
        self.off['hdd']['mount'] = '/fixture'
        self.prepare_on()
        self.previous = 'b' * 64
        self.candidate = 'a' * 64
        self.operation = 'd' * 64
        self.backup_id = '20261214_120000_12345678'
        active = self.root / 'active'
        self.stage = self.root / '.homecloud-updater' / self.candidate
        pending = self.stage / 'repo'
        self.stage.mkdir(parents=True, mode=0o700)
        active.mkdir()
        pending.mkdir()
        self.worker_config['compose_project_dir'] = str(active)
        self.staged = dict(self.worker_config, compose_project_dir=str(pending),
                           runtime_env=str(self.stage / 'runtime.env'))
        self.preflight = worker.load_signed_module(dict(self.worker_config, compose_project_dir=str(self.root)),
                                                    self.lock, 'preflight.py', directory='deploy/linux')
        self.backend_gate = self.root / 'startup-backend.gate'
        self.put(self.backend_gate, self.preflight['startup_gate_bytes'](
            'backend', self.off['hdd'], 1001, 65533, upload_uuid=self.disk['uuid']), 0o644)
        raw = self.preflight_path.read_bytes()
        for path in (active, pending):
            target = path / 'deploy/linux/preflight.py'
            target.parent.mkdir(parents=True)
            self.put(target, raw, 0o644)
        helper = Path(__file__).with_name('update-backup.py').read_bytes()
        helper_path = active / 'deploy/user/update-backup.py'
        helper_path.parent.mkdir(parents=True)
        self.put(helper_path, helper, 0o644)
        def generation(manifest):
            return {'manifest_sha256': manifest,
                    'source_files': {**self.lock['source_files'], 'deploy/user/update-backup.py': hashlib.sha256(helper).hexdigest()},
                    'images': {role: {'repository': 'ghcr.io/acme/' + role, 'digest': 'sha256:' + manifest}
                               for role in ('backend', 'frontend')}}
        self.lock = generation(self.previous)
        self.candidate_lock = generation(self.candidate)
        self.payload = b'previous signed payload'
        self.candidate_payload = b'candidate signed payload'
        def verified(config, deps, public_der):
            if config['compose_project_dir'] == str(active):
                return self.lock, self.payload
            self.assertEqual(config['compose_project_dir'], str(pending))
            return self.candidate_lock, self.candidate_payload
        self.verify_deployment = mock.patch.object(worker, 'verify_local_deployment', side_effect=verified)
        self.verify_deployment.start()
        self.addCleanup(self.verify_deployment.stop)
        installed = mock.patch.object(worker, 'read_installed_lock', side_effect=lambda: (self.lock, self.payload))
        installed.start()
        self.addCleanup(installed.stop)
        def runtime(manifest):
            return (f'RELEASE_BACKEND_IMAGE=ghcr.io/acme/backend@sha256:{manifest}\n'
                    f'RELEASE_FRONTEND_IMAGE=ghcr.io/acme/frontend@sha256:{manifest}\n'
                    'SHARE_MIME_POLICY=all\n').encode()
        self.original = runtime(self.previous)
        self.desired = runtime(self.candidate)
        self.put(Path(self.worker_config['runtime_env']), self.original)
        self.put(Path(self.staged['runtime_env']), self.desired)
        self.state = self.root / 'state'
        (self.state / 'status').mkdir(parents=True)
        self.directory = self.state / 'checkpoints' / self.candidate
        self.directory.mkdir(parents=True, mode=0o700)
        guard = mock.patch.object(worker, 'BASE_DIR', self.state)
        guard.start()
        self.addCleanup(guard.stop)
        maintenance = self.root / 'maintenance'
        maintenance.mkdir(mode=0o711)
        self.lock_paths = (maintenance / 'release-operation.lock', self.state / 'status/install.lock')
        descriptors = []
        for path in self.lock_paths:
            self.put(path, b'lock\n')
            fd = os.open(path, os.O_RDWR)
            self.addCleanup(os.close, fd)
            worker.fcntl.flock(fd, worker.fcntl.LOCK_EX | worker.fcntl.LOCK_NB)
            descriptors.append(fd)
        self.descriptors = tuple(descriptors)
        self.helper = worker.load_signed_module(self.worker_config, self.lock, 'update-backup.py')
        # The signed receipt requires the production absolute override path.
        # Read and validate real fixture bytes, then translate only this path.
        read_contract = worker.read_upload_lifecycle_contract
        guard = mock.patch.object(worker, 'read_upload_lifecycle_contract',
                                  side_effect=lambda *args: dict(read_contract(*args),
                                      override='/etc/homecloud/upload-ssd.compose.json'))
        guard.start()
        self.addCleanup(guard.stop)
        self.environment = {'HOMECLOUD_RECOVERY_MANIFEST_SHA256': self.previous,
                            'HOMECLOUD_RECOVERY_RUNTIME_SHA256': hashlib.sha256(self.original).hexdigest()}
        self.capture = {'format': self.helper['CAPTURE_FORMAT'], 'operation_id': self.operation,
                        'installed_manifest_sha256': self.previous,
                        'runtime_sha256': self.environment['HOMECLOUD_RECOVERY_RUNTIME_SHA256'],
                        'marker_identity': [1, 2], 'storage_identity': [3, 4],
                        'service_identities': {role: ['1' * 64, 'sha256:' + '2' * 64]
                                               for role in ('db', 'backend', 'frontend', 'ingress')}}
        self.evidence = {'format': 'homecloud-ssd-quiescence-v1',
                         'manifest_sha256': self.previous, 'runtime_sha256': self.capture['runtime_sha256'],
                         'upload_contract': self.contract(), 'marker_identity': [1, 2],
                         'storage_identity': [3, 4], 'container_id': '1' * 64,
                         'workspace_inventory_sha256': '3' * 64, 'pending_guard_sha256': '4' * 64,
                         'upload_physical': {'uuid': self.disk['uuid'], 'mount_source': self.disk['mount_source'],
                                             'filesystem_type': 'ext4', 'mount_identity': [5, 6],
                                             'workspace_identity': [5, 7], 'marker_identity': [5, 8],
                                             'marker_sha256': '5' * 64}}
        self.put(self.directory / 'capture.json', self.helper['ssd_record_bytes'](self.capture))
        self.intent = self.helper['ssd_capture_intent'](self.directory, self.environment, self.evidence)
        self.intent_raw = self.helper['ssd_record_bytes'](self.intent)
        self.put(self.directory / 'ssd-checkpoint.intent.json', self.intent_raw)
        self.names = worker.rollback_names(self.backup_id)
        self.metadata = {'format_version': '2', 'backup_id': self.backup_id,
                         'app_version': 'manifest:' + self.previous,
                         'share_policy': {'version': 1, 'configuration': {'SHARE_MIME_POLICY': 'all'}}}
        for role in ('db_dump', 'storage_archive'):
            payload = role.encode()
            self.put(self.directory / self.names[role], payload)
            self.metadata.update({role: self.names[role], role + '_size': len(payload),
                                  role + '_sha256': hashlib.sha256(payload).hexdigest()})
        meta = json.dumps(self.metadata).encode()
        self.put(self.directory / self.names['meta'], meta)
        self.put(self.directory / self.names['meta_sha256'],
                 (hashlib.sha256(meta).hexdigest() + '  ' + self.names['meta'] + '\n').encode())
        self.receipt = {'format': self.helper['SSD_RECEIPT_FORMAT'], 'operation_id': self.operation,
                        'intent_sha256': hashlib.sha256(self.intent_raw).hexdigest(),
                        'backup_id': self.backup_id, 'metadata_sha256': hashlib.sha256(meta).hexdigest()}
        receipt_raw = self.helper['ssd_record_bytes'](self.receipt)
        self.put(self.directory / 'ssd-checkpoint.json', receipt_raw)
        self.put(worker.checkpoint_intent(), json.dumps(
            {'candidate': self.candidate, 'previous': self.previous,
             'upload_contract': self.evidence['upload_contract']}).encode())
        self.entry = {'format': 'homecloud-update-bundle-v1', 'candidate': self.candidate,
                      'previous': self.previous, 'step': 'DEPLOY', 'backup_id': self.backup_id,
                      'runtime_sha256': hashlib.sha256(self.original).hexdigest(),
                      'candidate_runtime_sha256': hashlib.sha256(self.desired).hexdigest(),
                      'ssd_operation_id': self.operation,
                      'ssd_checkpoint_sha256': hashlib.sha256(receipt_raw).hexdigest()}

    @staticmethod
    def put(path, data, mode=0o600):
        path.write_bytes(data)
        path.chmod(mode)

    def record(self, entry=None, descriptors=None):
        return worker.record_ssd_rollback_binding(self.worker_config, mock.Mock(), b'key',
                                                  self.entry if entry is None else entry,
                                                  self.descriptors if descriptors is None else descriptors)

    def verify(self, entry):
        return worker.verify_ssd_rollback_binding(self.worker_config, mock.Mock(), b'key', entry, self.descriptors)

    def make_db_only_kit(self):
        # The source helper is the signed implementation under test. Change
        # only the typed fixture receipt and its exact artifact inventory.
        (self.directory / self.names['storage_archive']).unlink()
        for key in ('storage_archive', 'storage_archive_size', 'storage_archive_sha256'):
            self.metadata.pop(key)
        self.metadata['format_version'] = 'update-db-only-v1'
        raw = json.dumps(self.metadata).encode()
        digest = hashlib.sha256(raw).hexdigest()
        self.put(self.directory / self.names['meta'], raw)
        self.put(self.directory / self.names['meta_sha256'],
                 (digest + '  ' + self.names['meta'] + '\n').encode())
        self.receipt.update(format='homecloud-update-ssd-db-only-checkpoint-v1',
                            metadata_sha256=digest)
        receipt_raw = self.helper['ssd_record_bytes'](self.receipt)
        self.put(self.directory / 'ssd-checkpoint.json', receipt_raw)
        self.entry['ssd_checkpoint_sha256'] = hashlib.sha256(receipt_raw).hexdigest()
        return digest

    def test_database_only_bound_checkpoint_has_no_storage_archive(self):
        digest = self.make_db_only_kit()
        proposed = self.record()
        proof = self.verify(proposed)
        self.assertEqual(proof['metadata_sha256'], digest)
        self.assertFalse(any(path.name.endswith('.tar.gz') for path in self.directory.iterdir()))
        self.put(self.directory / self.names['storage_archive'], b'foreign payload')
        with self.assertRaises(worker.Refusal):
            self.verify(proposed)

    def test_record_and_verify_exact_binding_without_cutover(self):
        with mock.patch.object(worker, 'compose') as compose:
            proposed = self.record()
            proof = self.verify(proposed)
        compose.assert_not_called()
        self.assertEqual(proof['candidate'], self.candidate)
        self.assertEqual(proof['previous'], self.previous)
        self.assertEqual(proof['ssd_operation_id'], self.operation)
        self.assertEqual(proof['checkpoint_intent_sha256'], hashlib.sha256(worker.checkpoint_intent().read_bytes()).hexdigest())
        self.assertEqual(proof['startup_gate_sha256'], hashlib.sha256(self.backend_gate.read_bytes()).hexdigest())
        self.assertEqual(proof['upload_contract'], self.evidence['upload_contract'])
        self.assertEqual(proof['upload_physical'], self.evidence['upload_physical'])
        self.assertEqual(proposed['ssd_rollback_sha256'], hashlib.sha256((self.directory / worker.SSD_ROLLBACK_PROOF).read_bytes()).hexdigest())
        self.assertEqual((self.stage / worker.ROLLBACK_RUNTIME).read_bytes(), self.original)
        self.assertFalse(worker.journal_exists())
        with self.assertRaises(worker.Refusal):
            worker.assert_upload_lifecycle_off()

    def external_checkpoint_files(self):
        profile = self.root / worker.EXTERNAL_PROFILE_NAME
        overlay = self.root / worker.EXTERNAL_OVERLAY_NAME
        return profile, overlay

    def test_existing_profile_requires_bound_capture_before_any_rollback_kit(self):
        for path in self.external_checkpoint_files():
            self.put(path, b'fixture')
        with mock.patch.object(worker, 'external_compose_pair',
                               return_value={'authority_sha256': 'e' * 64}), \
                mock.patch.object(worker, 'compose') as compose:
            with self.assertRaisesRegex(worker.Refusal, 'external library checkpoint authority'):
                self.record()
            compose.assert_not_called()
        self.assertFalse((self.stage / worker.ROLLBACK_RUNTIME).exists())

    def test_durable_external_authority_survives_cutover_and_refuses_missing_profile_and_overlay(self):
        profile, overlay = self.external_checkpoint_files()
        for path in (profile, overlay):
            self.put(path, b'fixture')
        self.capture['external_authority_sha256'] = 'e' * 64
        self.environment['HOMECLOUD_RECOVERY_EXTERNAL_AUTHORITY_SHA256'] = 'e' * 64
        self.put(self.directory / 'capture.json', self.helper['ssd_record_bytes'](self.capture))
        intent = self.helper['ssd_capture_intent'](self.directory, self.environment, self.evidence)
        intent_raw = self.helper['ssd_record_bytes'](intent)
        self.put(self.directory / 'ssd-checkpoint.intent.json', intent_raw)
        receipt_raw = self.helper['ssd_record_bytes'](dict(
            self.receipt, intent_sha256=hashlib.sha256(intent_raw).hexdigest()))
        self.put(self.directory / 'ssd-checkpoint.json', receipt_raw)
        self.entry['ssd_checkpoint_sha256'] = hashlib.sha256(receipt_raw).hexdigest()

        def observed(*_):
            if not profile.exists() and not overlay.exists():
                return None
            return {'authority_sha256': 'e' * 64 if profile.read_bytes() == b'fixture' else 'f' * 64,
                    'backend': {'environment': {'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES': '[]'}}}

        with mock.patch.object(worker, 'external_compose_pair', side_effect=observed), \
                mock.patch.object(worker, 'compose') as compose:
            proposed = self.prepare_forward_journal()
            self.assertEqual(self.verify_recovery(proposed)['capture_sha256'],
                             hashlib.sha256((self.directory / 'capture.json').read_bytes()).hexdigest())
            self.put(profile, b'other even though overlay same')
            with self.assertRaisesRegex(worker.Refusal, 'external library checkpoint authority'):
                self.verify_recovery(proposed)
            profile.unlink()
            overlay.unlink()
            with self.assertRaisesRegex(worker.Refusal, 'external library checkpoint authority'):
                self.verify_recovery(proposed)
            current = dict(proposed, step='DATABASE')
            self.publish_recovery_journal(current)
            with self.assertRaisesRegex(worker.Refusal, 'external library checkpoint authority'):
                worker.inspect_ssd_rollback_binding(self.worker_config, mock.Mock(), b'key',
                                                    current, self.descriptors, published=True,
                                                    recovery=True, forward=True)
            compose.assert_not_called()
            self.assertEqual(worker.read_bundle_journal(ssd_recovery=True, dispatch_only=True), current)

    def test_missing_or_changed_mandatory_gate_refused(self):
        raw = self.backend_gate.read_bytes()
        self.backend_gate.unlink()
        with self.assertRaises(worker.Refusal):
            self.record()
        self.put(self.backend_gate, raw.replace(b'upload-uuid', b'foreign-uuid'), 0o644)
        with self.assertRaises(worker.Refusal):
            self.record()
        self.assertFalse((self.stage / worker.ROLLBACK_RUNTIME).exists())

    def test_candidate_without_signed_startup_capability_refused(self):
        target = Path(self.staged['compose_project_dir']) / 'deploy/linux/preflight.py'
        raw = target.read_bytes() + b'\nstartup_gate_bytes = None\n'
        self.put(target, raw, 0o644)
        self.candidate_lock['source_files'] = {**self.candidate_lock['source_files'],
                                              'deploy/linux/preflight.py': hashlib.sha256(raw).hexdigest()}
        with self.assertRaisesRegex(worker.Refusal, 'mandatory startup authority'):
            self.record()

    def test_wrong_operation_receipt_or_runtime_refused(self):
        for key in ('ssd_operation_id', 'ssd_checkpoint_sha256', 'runtime_sha256', 'candidate_runtime_sha256'):
            with self.subTest(key=key), self.assertRaises(worker.Refusal):
                self.record(dict(self.entry, **{key: 'f' * 64}))
        self.assertFalse((self.directory / worker.SSD_ROLLBACK_PROOF).exists())

    def test_captured_physical_device_must_match_local_inventory(self):
        self.evidence['upload_physical']['uuid'] = 'foreign-uuid'
        intent = self.helper['ssd_capture_intent'](self.directory, self.environment, self.evidence)
        raw = self.helper['ssd_record_bytes'](intent)
        self.put(self.directory / 'ssd-checkpoint.intent.json', raw)
        receipt = dict(self.receipt, intent_sha256=hashlib.sha256(raw).hexdigest())
        raw = self.helper['ssd_record_bytes'](receipt)
        self.put(self.directory / 'ssd-checkpoint.json', raw)
        with self.assertRaisesRegex(worker.Refusal, 'capture binding mismatch'):
            self.record(dict(self.entry, ssd_checkpoint_sha256=hashlib.sha256(raw).hexdigest()))

    def test_archive_corruption_refused(self):
        self.put(self.directory / self.names['db_dump'], b'X' * self.metadata['db_dump_size'])
        with self.assertRaisesRegex(worker.Refusal, 'content integrity'):
            self.record()

    def test_missing_and_foreign_locks_refused(self):
        contender = os.open(self.lock_paths[0], os.O_RDWR)
        self.addCleanup(os.close, contender)
        with self.assertRaises(BlockingIOError):
            self.record(descriptors=(contender, self.descriptors[1]))
        worker.fcntl.flock(self.descriptors[0], worker.fcntl.LOCK_UN)
        with self.assertRaisesRegex(worker.Refusal, 'lock is not held'):
            self.record()

    def test_changed_authority_during_archive_check_refused(self):
        verify = worker.verify_rollback_metadata
        def changed(*args, **kwargs):
            result = verify(*args, **kwargs)
            self.backend_gate.write_bytes(self.backend_gate.read_bytes() + b'\n')
            return result
        with mock.patch.object(worker, 'verify_rollback_metadata', side_effect=changed):
            with self.assertRaises(worker.Refusal):
                self.record()
        self.assertFalse((self.directory / worker.SSD_ROLLBACK_PROOF).exists())

    def test_retained_proof_and_runtime_never_overwritten(self):
        proposed = self.record()
        path = self.directory / worker.SSD_ROLLBACK_PROOF
        saved = path.read_bytes()
        with self.assertRaises(worker.Refusal):
            self.record()
        self.assertEqual(path.read_bytes(), saved)
        self.put(self.stage / worker.ROLLBACK_RUNTIME, b'changed')
        with self.assertRaises(worker.Refusal):
            self.verify(proposed)

    def test_tampered_proof_or_proposed_journal_refused(self):
        proposed = self.record()
        with self.assertRaisesRegex(worker.Refusal, 'differs from proposed journal'):
            self.verify(dict(proposed, ssd_rollback_sha256='f' * 64))
        path = self.directory / worker.SSD_ROLLBACK_PROOF
        self.put(path, path.read_bytes() + b'\n')
        with self.assertRaisesRegex(worker.Refusal, 'differs from proposed journal'):
            self.verify(proposed)

    def test_foreign_checkpoint_intent_refused(self):
        self.put(worker.checkpoint_intent(), json.dumps(
            {'candidate': 'f' * 64, 'previous': self.previous}).encode())
        with self.assertRaisesRegex(worker.Refusal, 'checkpoint intent mismatch'):
            self.record()
        self.assertFalse((self.stage / worker.ROLLBACK_RUNTIME).exists())

    def test_duplicate_checkpoint_intent_refused(self):
        original = worker.checkpoint_intent().read_text()
        self.assertTrue(original.endswith('}'))
        raw = (original[:-1] + ',"candidate":"' + self.candidate + '"}').encode()

        # The input must be syntactically valid JSON with a duplicate key,
        # not merely malformed JSON rejected for another reason.
        self.assertEqual(json.loads(raw)['candidate'], self.candidate)

        self.put(worker.checkpoint_intent(), raw)
        with self.assertRaisesRegex(worker.Refusal, 'duplicate upload inventory key'):
            self.record()

        self.assertEqual(worker.checkpoint_intent().read_bytes(), raw)
        self.assertFalse((self.stage / worker.ROLLBACK_RUNTIME).exists())
        self.assertFalse(worker.journal_exists())

    def test_malformed_checkpoint_intent_json_refused(self):
        for raw in (b'{', b'{"candidate":', b'\xff'):
            with self.subTest(raw=raw):
                self.put(worker.checkpoint_intent(), raw)
                with self.assertRaisesRegex(
                    worker.Refusal, 'invalid checkpoint intent JSON',
                ):
                    self.record()

                self.assertEqual(worker.checkpoint_intent().read_bytes(), raw)
                self.assertFalse((self.stage / worker.ROLLBACK_RUNTIME).exists())
                self.assertFalse(worker.journal_exists())

    def test_malformed_ssd_journal_json_refused(self):
        for raw in (b'{', b'{"candidate":', b'\xff'):
            with self.subTest(raw=raw):
                worker.write_private_file(
                    worker.journal_path(), raw, gid=worker.ROOT_GID)

                with self.assertRaisesRegex(
                    worker.Refusal, 'invalid SSD journal JSON',
                ):
                    worker.read_bundle_journal(ssd_recovery=True)

                self.assertEqual(worker.journal_path().read_bytes(), raw)
                self.assertFalse((self.stage / worker.ROLLBACK_RUNTIME).exists())

    def test_interruption_after_original_runtime_retains_evidence(self):
        publish = worker.publish_ssd_rollback_file
        def interrupted(path, raw):
            if path.name == worker.SSD_ROLLBACK_PROOF:
                raise OSError('simulated interruption')
            publish(path, raw)
        with mock.patch.object(worker, 'publish_ssd_rollback_file', side_effect=interrupted):
            with self.assertRaises(OSError):
                self.record()
        self.assertEqual((self.stage / worker.ROLLBACK_RUNTIME).read_bytes(), self.original)
        self.assertFalse((self.directory / worker.SSD_ROLLBACK_PROOF).exists())
        self.assertFalse(worker.journal_exists())
        with self.assertRaises(worker.Refusal):
            worker.reject_ssd_rollback_evidence(self.candidate)
        with self.assertRaises(worker.Refusal):
            self.record()

    def test_existing_journal_refused_without_mutation(self):
        worker.write_private_file(worker.journal_path(), b'{}', gid=worker.ROOT_GID)
        with self.assertRaisesRegex(worker.Refusal, 'existing update journal'):
            self.record()
        self.assertEqual(worker.journal_path().read_bytes(), b'{}')
        self.assertFalse((self.stage / worker.ROLLBACK_RUNTIME).exists())

    def test_legacy_recovery_refuses_ssd_artifacts_and_new_journal(self):
        proposed = self.record()
        legacy = {key: value for key, value in proposed.items() if not key.startswith('ssd_')}
        for journal, reason in ((legacy, 'SSD checkpoint requires qualified rollback'),
                                (proposed, 'invalid bundle transaction')):
            raw = json.dumps(journal).encode()
            worker.write_private_file(worker.journal_path(), raw, gid=worker.ROOT_GID)
            with mock.patch.object(worker, 'compose') as compose:
                with self.assertRaisesRegex(worker.Refusal, reason):
                    worker.recover_bundle(self.worker_config, mock.Mock())
            compose.assert_not_called()
            self.assertEqual(worker.journal_path().read_bytes(), raw)
        with self.assertRaises(worker.Refusal):
            worker.require_bound_rollback_kit(self.worker_config, mock.Mock(), b'key',
                                               {key: value for key, value in legacy.items() if not key.endswith('runtime_sha256')})
        with self.assertRaises(worker.Refusal):
            worker.record_verified_rollback(self.worker_config, self.candidate, self.previous, self.backup_id)

    def publish_recovery_journal(self, entry):
        worker.write_private_file(worker.journal_path(), json.dumps(entry).encode(), gid=worker.ROOT_GID)

    def verify_recovery(self, entry):
        return worker.verify_ssd_pre_database_recovery(
            self.worker_config, mock.Mock(), b'key', entry, self.descriptors)

    def moved_generations(self, state):
        active = Path(self.worker_config['compose_project_dir'])
        pending = self.stage / 'repo'
        prior = self.stage / 'previous'
        previous_inode = active.stat().st_ino
        candidate_inode = pending.stat().st_ino
        if state != 'PREVIOUS_ACTIVE':
            active.rename(prior)
        if state == 'CANDIDATE_ACTIVE':
            pending.rename(active)
        def verified(config, deps, public_der):
            identity = Path(config['compose_project_dir']).stat().st_ino
            if identity == previous_inode:
                return self.lock, self.payload
            if identity == candidate_inode:
                return self.candidate_lock, self.candidate_payload
            raise worker.Refusal('foreign deployment fixture')
        guard = mock.patch.object(worker, 'verify_local_deployment', side_effect=verified)
        guard.start()
        self.addCleanup(guard.stop)

    def test_recovery_requires_durable_journal(self):
        proposed = self.record()
        with self.assertRaises((worker.Refusal, FileNotFoundError)):
            self.verify_recovery(proposed)
        self.publish_recovery_journal(dict(proposed, step='ROLLBACK_DEPLOY'))
        with self.assertRaisesRegex(worker.Refusal, 'durable journal mismatch'):
            self.verify_recovery(proposed)

    def test_recovery_before_move_is_readonly(self):
        proposed = self.record()
        self.publish_recovery_journal(proposed)
        raw = worker.journal_path().read_bytes()
        with mock.patch.object(worker, 'compose') as compose:
            self.assertEqual(self.verify_recovery(proposed), self.verify(proposed))
        compose.assert_not_called()
        self.assertEqual(worker.journal_path().read_bytes(), raw)

    def test_recovery_after_previous_move(self):
        proposed = self.record()
        expected = self.verify(proposed)
        self.publish_recovery_journal(proposed)
        self.moved_generations('PREVIOUS_MOVED')
        self.assertEqual(self.verify_recovery(proposed), expected)
        self.assertFalse(Path(self.worker_config['compose_project_dir']).exists())

    def test_recovery_after_candidate_move_before_runtime_switch(self):
        proposed = self.record()
        expected = self.verify(proposed)
        self.publish_recovery_journal(proposed)
        self.moved_generations('CANDIDATE_ACTIVE')
        self.assertEqual(self.verify_recovery(proposed), expected)

    def test_recovery_after_candidate_runtime_switch(self):
        proposed = self.record()
        expected = self.verify(proposed)
        self.publish_recovery_journal(proposed)
        self.moved_generations('CANDIDATE_ACTIVE')
        self.put(Path(self.worker_config['runtime_env']), self.desired)
        self.assertEqual(self.verify_recovery(proposed), expected)

    def test_recovery_rollback_step_original_active_candidate_runtime(self):
        proposed = self.record()
        expected = self.verify(proposed)
        proposed['step'] = 'ROLLBACK_DEPLOY'
        self.publish_recovery_journal(proposed)
        self.put(Path(self.worker_config['runtime_env']), self.desired)
        self.assertEqual(self.verify_recovery(proposed), expected)
        self.assertEqual(Path(self.worker_config['runtime_env']).read_bytes(), self.desired)

    def test_recovery_refuses_candidate_runtime_before_cutover(self):
        proposed = self.record()
        self.publish_recovery_journal(proposed)
        self.moved_generations('PREVIOUS_MOVED')
        self.put(Path(self.worker_config['runtime_env']), self.desired)
        with self.assertRaisesRegex(worker.Refusal, 'active runtime differs from layout'):
            self.verify_recovery(proposed)

    def test_recovery_refuses_database_boundary(self):
        proposed = self.record()
        for step in ('DATABASE', 'APPLICATION', 'INGRESS', 'COMPLETE'):
            with self.subTest(step=step):
                entry = dict(proposed, step=step)
                self.publish_recovery_journal(entry)
                with self.assertRaisesRegex(worker.Refusal, 'invalid SSD rollback transaction'):
                    self.verify_recovery(entry)

    def test_recovery_refuses_ambiguous_and_linked_layout(self):
        proposed = self.record()
        self.publish_recovery_journal(proposed)
        prior = self.stage / 'previous'
        prior.mkdir()
        with self.assertRaisesRegex(worker.Refusal, 'ambiguous SSD rollback layout'):
            self.verify_recovery(proposed)
        prior.rmdir()
        prior.symlink_to(self.stage / 'repo')
        with self.assertRaises(worker.Refusal):
            self.verify_recovery(proposed)

    def test_recovery_refuses_foreign_active_runtime(self):
        proposed = self.record()
        self.publish_recovery_journal(proposed)
        self.moved_generations('CANDIDATE_ACTIVE')
        self.put(Path(self.worker_config['runtime_env']), b'foreign')
        with self.assertRaisesRegex(worker.Refusal, 'active runtime differs from layout'):
            self.verify_recovery(proposed)

    def test_recovery_refuses_journal_change_during_verification(self):
        proposed = self.record()
        self.publish_recovery_journal(proposed)
        verify = worker.verify_rollback_metadata
        def changed(*args, **kwargs):
            result = verify(*args, **kwargs)
            self.publish_recovery_journal(dict(proposed, step='ROLLBACK_DEPLOY'))
            return result
        with mock.patch.object(worker, 'verify_rollback_metadata', side_effect=changed):
            with self.assertRaisesRegex(worker.Refusal, 'durable journal mismatch'):
                self.verify_recovery(proposed)

    def test_recovery_refuses_missing_intent(self):
        proposed = self.record()
        self.publish_recovery_journal(proposed)
        worker.checkpoint_intent().unlink()
        with self.assertRaises((worker.Refusal, FileNotFoundError)):
            self.verify_recovery(proposed)

    def test_recovery_refuses_changed_installed_manifest(self):
        proposed = self.record()
        self.publish_recovery_journal(proposed)
        self.moved_generations('CANDIDATE_ACTIVE')
        with mock.patch.object(worker, 'read_installed_lock', return_value=(self.candidate_lock, self.candidate_payload)):
            with self.assertRaisesRegex(worker.Refusal, 'manifest pair mismatch'):
                self.verify_recovery(proposed)

    def resume_publication(self, entry=None, descriptors=None):
        return worker.resume_ssd_rollback_binding(
            self.worker_config, mock.Mock(), b'key',
            self.entry if entry is None else entry,
            self.descriptors if descriptors is None else descriptors)

    def interrupt_publication(self):
        publish = worker.publish_ssd_rollback_file
        def interrupted(path, raw):
            if path.name == worker.SSD_ROLLBACK_PROOF:
                raise OSError('simulated interruption')
            publish(path, raw)
        with mock.patch.object(worker, 'publish_ssd_rollback_file', side_effect=interrupted):
            with self.assertRaises(OSError):
                self.record()

    def test_resume_partial_publication_preserves_original_runtime(self):
        self.interrupt_publication()
        path = self.stage / worker.ROLLBACK_RUNTIME
        identity = path.stat().st_ino
        with mock.patch.object(worker, 'compose') as compose:
            proposed = self.resume_publication()
            self.verify(proposed)
        compose.assert_not_called()
        self.assertEqual(path.stat().st_ino, identity)
        self.assertEqual(path.read_bytes(), self.original)
        self.assertFalse(worker.journal_exists())

    def test_resume_complete_publication_is_idempotent(self):
        proposed = self.record()
        path = self.directory / worker.SSD_ROLLBACK_PROOF
        identity = path.stat().st_ino
        with mock.patch.object(worker, 'publish_ssd_rollback_file') as publish:
            self.assertEqual(self.resume_publication(), proposed)
            self.assertEqual(self.resume_publication(), proposed)
        publish.assert_not_called()
        self.assertEqual(path.stat().st_ino, identity)
        self.assertFalse(worker.journal_exists())

    def test_resume_without_retained_runtime_refused(self):
        with self.assertRaisesRegex(worker.Refusal, 'missing retained SSD rollback runtime'):
            self.resume_publication()
        self.assertFalse((self.directory / worker.SSD_ROLLBACK_PROOF).exists())

    def test_resume_proof_without_runtime_refused(self):
        self.record()
        (self.stage / worker.ROLLBACK_RUNTIME).unlink()
        proof = self.directory / worker.SSD_ROLLBACK_PROOF
        raw = proof.read_bytes()
        with self.assertRaisesRegex(worker.Refusal, 'missing retained SSD rollback runtime'):
            self.resume_publication()
        self.assertEqual(proof.read_bytes(), raw)

    def test_resume_changed_retained_runtime_refused(self):
        self.interrupt_publication()
        self.put(self.stage / worker.ROLLBACK_RUNTIME, b'foreign')
        with self.assertRaisesRegex(worker.Refusal, 'runtime binding mismatch'):
            self.resume_publication()
        self.assertFalse((self.directory / worker.SSD_ROLLBACK_PROOF).exists())

    def test_resume_unknown_temporary_artifacts_refused(self):
        self.interrupt_publication()
        path = self.directory / '.ssd-rollback-interrupted'
        self.put(path, b'partial')
        with self.assertRaisesRegex(worker.Refusal, 'artifact inventory mismatch'):
            self.resume_publication()
        self.assertEqual(path.read_bytes(), b'partial')
        self.assertFalse((self.directory / worker.SSD_ROLLBACK_PROOF).exists())

    def test_resume_tampered_complete_proof_refused_without_replacement(self):
        self.record()
        path = self.directory / worker.SSD_ROLLBACK_PROOF
        self.put(path, b'{}')
        with self.assertRaisesRegex(worker.Refusal, 'proof differs'):
            self.resume_publication()
        self.assertEqual(path.read_bytes(), b'{}')

    def test_resume_existing_journal_refused(self):
        proposed = self.record()
        self.publish_recovery_journal(proposed)
        raw = worker.journal_path().read_bytes()
        with self.assertRaisesRegex(worker.Refusal, 'existing update journal'):
            self.resume_publication()
        self.assertEqual(worker.journal_path().read_bytes(), raw)

    def test_resume_moved_deployment_without_journal_refused(self):
        self.interrupt_publication()
        self.moved_generations('PREVIOUS_MOVED')
        with self.assertRaisesRegex(worker.Refusal, 'pre-cutover layout'):
            self.resume_publication()
        self.assertFalse((self.directory / worker.SSD_ROLLBACK_PROOF).exists())

    def test_resume_invalid_identity_or_missing_locks_refused(self):
        self.interrupt_publication()
        with self.assertRaisesRegex(worker.Refusal, 'invalid SSD rollback transaction'):
            self.resume_publication(dict(self.entry, candidate='../foreign'))
        with self.assertRaises(worker.Refusal):
            self.resume_publication(descriptors=[])
        self.assertFalse((self.directory / worker.SSD_ROLLBACK_PROOF).exists())

    def test_resume_interrupted_after_final_link_can_be_repeated(self):
        self.interrupt_publication()
        publish = worker.publish_ssd_rollback_file
        def interrupted(path, raw):
            publish(path, raw)
            raise OSError('simulated interruption after publication')
        with mock.patch.object(worker, 'publish_ssd_rollback_file', side_effect=interrupted):
            with self.assertRaises(OSError):
                self.resume_publication()
        path = self.directory / worker.SSD_ROLLBACK_PROOF
        identity = path.stat().st_ino
        proposed = self.resume_publication()
        self.verify(proposed)
        self.assertEqual(path.stat().st_ino, identity)

    def test_resume_changed_backup_refused(self):
        self.interrupt_publication()
        path = self.directory / self.names['db_dump']
        self.put(path, b'x' * path.stat().st_size)
        with self.assertRaises(worker.Refusal):
            self.resume_publication()
        self.assertFalse((self.directory / worker.SSD_ROLLBACK_PROOF).exists())

    def prepare_restart(self):
        import base64
        active = Path(self.worker_config['compose_project_dir'])
        self.hdd = self.root / 'hdd' / 'storage'
        self.db = self.root / 'db' / 'postgres'
        for path in (self.hdd, self.db):
            path.mkdir(parents=True, mode=0o700)
        self.off['hdd'].update(mount=str(self.hdd.parent), data=str(self.hdd))
        self.off['ssd'].update(mount=str(self.db.parent), data=str(self.db))
        self.prepare_on()
        self.put(self.backend_gate, self.preflight['startup_gate_bytes'](
            'backend', self.off['hdd'], 1001, 65533, upload_uuid=self.disk['uuid']), 0o644)
        checkout = Path(__file__).resolve().parents[2]
        for relative in ('scripts/recovery_config.py', 'scripts/recovery_storage.py',
                         'deploy/user/update-compatibility.py'):
            raw = (checkout / relative).read_bytes()
            path = active / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            self.put(path, raw, 0o644)
            self.lock['source_files'][relative] = hashlib.sha256(raw).hexdigest()
        self.lock['source_files']['backend/src/migrations/1760000000000-Initial.ts'] = '8' * 64
        self.lock['schema_migrations'] = ['Initial1760000000000']
        self.project = 'homecloud-user'
        def runtime(manifest):
            values = dict.fromkeys(worker.RECOVERY_RUNTIME_KEYS, 'fixture')
            values.update(COMPOSE_PROJECT_NAME=self.project,
                          PUBLIC_HOST=self.worker_config['public_host'],
                          PUBLIC_HTTPS_PORT=str(self.worker_config['https_port']),
                          UPDATE_RELEASE_PUBLIC_KEY=base64.b64encode(b'key').decode(),
                          UPDATE_CHANNEL='test', UPDATE_INSTALL_BRIDGE_ENABLED='false',
                          UPDATE_ADMIN_USER_ID='1', HDD_STORAGE_DIR=str(self.hdd),
                          SSD_DB_DIR=str(self.db), SHARE_MIME_POLICY='all',
                          RELEASE_BACKEND_IMAGE='ghcr.io/acme/backend@sha256:' + manifest,
                          RELEASE_FRONTEND_IMAGE='ghcr.io/acme/frontend@sha256:' + manifest)
            return ''.join(k + '=' + v + '\n' for k, v in sorted(values.items())).encode()
        self.original = runtime(self.previous)
        self.desired = runtime(self.candidate)
        self.put(Path(self.worker_config['runtime_env']), self.original)
        self.put(Path(self.staged['runtime_env']), self.desired)
        self.marker = self.root / 'maintenance' / 'maintenance.inhibit'
        self.marker.parent.chmod(0o711)
        self.put(self.marker, b'homecloud-maintenance-v1\n')
        if hasattr(os, 'setxattr'):
            os.setxattr(self.marker, 'user.homecloud.update-operation', self.operation.encode('ascii'))
        def identity(path):
            info = path.stat()
            return [info.st_dev, info.st_ino]
        self.capture.update(runtime_sha256=hashlib.sha256(self.original).hexdigest(),
                            marker_identity=identity(self.marker), storage_identity=identity(self.hdd))
        self.environment['HOMECLOUD_RECOVERY_RUNTIME_SHA256'] = self.capture['runtime_sha256']
        self.evidence.update(runtime_sha256=self.capture['runtime_sha256'],
                             marker_identity=self.capture['marker_identity'],
                             storage_identity=self.capture['storage_identity'], upload_contract=self.contract())
        self.put(self.directory / 'capture.json', self.helper['ssd_record_bytes'](self.capture))
        self.intent = self.helper['ssd_capture_intent'](self.directory, self.environment, self.evidence)
        self.intent_raw = self.helper['ssd_record_bytes'](self.intent)
        self.put(self.directory / 'ssd-checkpoint.intent.json', self.intent_raw)
        self.receipt['intent_sha256'] = hashlib.sha256(self.intent_raw).hexdigest()
        receipt_raw = self.helper['ssd_record_bytes'](self.receipt)
        self.put(self.directory / 'ssd-checkpoint.json', receipt_raw)
        self.entry.update(runtime_sha256=self.capture['runtime_sha256'],
                          candidate_runtime_sha256=hashlib.sha256(self.desired).hexdigest(),
                          ssd_checkpoint_sha256=hashlib.sha256(receipt_raw).hexdigest())
        self.put(worker.checkpoint_intent(), json.dumps({
            'candidate': self.candidate,
            'previous': self.previous,
            'upload_contract': self.evidence['upload_contract'],
        }).encode())

        bound, _ = worker.read_checkpoint_intent()
        self.assertEqual(bound['upload_contract'], self.contract())

        proposed = self.record()
        proposed['step'] = 'ROLLBACK_DEPLOY'
        self.publish_recovery_journal(proposed)
        self.proposed = proposed
        self.restart_storage_loader = worker.load_ssd_restart_storage
        self.storage = self.restart_storage_loader(self.worker_config, self.lock)
        self.physical = mock.Mock(return_value=self.evidence['upload_physical'])
        self.storage['qualify_upload_physical'] = self.physical
        self.preflight_check = mock.Mock()
        load = worker.load_signed_module
        def module(config, lock, name, directory='deploy/user'):
            result = load(config, lock, name, directory=directory)
            if name == 'preflight.py':
                result['check_config'] = self.preflight_check
            return result
        self.rendered = {'name': self.project, 'services': {}}
        self.migration_rows = '1760000000000|Initial1760000000000'
        self.commands = []
        def command(config, deps, argv, **kwargs):
            self.commands.append(argv)
            prefix = worker.compose_command(self.worker_config) + [
                '-f', '/etc/homecloud/upload-ssd.compose.json']
            self.assertEqual(argv[:len(prefix)], prefix)
            tail = argv[len(prefix):]
            if tail == ['config', '--format', 'json']:
                return json.dumps(self.rendered)
            self.assertEqual(tail[:5], ['exec', '-T', 'db', 'sh', '-ec'])
            self.assertIn('SELECT', tail[5])
            return self.migration_rows
        self.live = {'manifest_sha256': self.previous, 'runtime_sha256': self.entry['runtime_sha256'],
                     'project': self.project, 'upload': self.contract(), 'containers': {'backend': {'container_id': 'a' * 64}}}
        self.live_check = mock.Mock(return_value=self.live)
        for guard in (mock.patch.object(worker, 'load_signed_module', side_effect=module),
                      mock.patch.object(worker, 'load_ssd_restart_storage', return_value=self.storage),
                      mock.patch.object(worker, 'check_output', side_effect=command),
                      mock.patch.object(worker, 'qualify_upload_runtime', self.live_check)):
            guard.start()
            self.addCleanup(guard.stop)

    def restart(self, *, running=False):
        return worker.qualify_ssd_rollback_restart(self.worker_config, mock.Mock(), b'key',
                                                   self.proposed, self.descriptors, running=running)

    def test_restart_inhibited_original_is_readonly(self):
        self.prepare_restart()
        before = self.marker.stat().st_ino
        with mock.patch.object(worker, 'compose') as compose:
            receipt = self.restart()
        compose.assert_not_called()
        self.assertEqual(receipt['phase'], 'inhibited')
        self.assertEqual(receipt['maintenance_identity'], self.capture['marker_identity'])
        self.assertEqual(receipt['upload_physical'], self.evidence['upload_physical'])
        self.assertIsNone(receipt['runtime'])
        self.assertEqual(self.marker.stat().st_ino, before)
        self.assertEqual(self.physical.call_count, 2)
        self.assertEqual(len(self.commands), 2)
        self.live_check.assert_not_called()

    def test_restart_running_validates_migrations_and_live_runtime(self):
        self.prepare_restart()
        self.marker.unlink()
        receipt = self.restart(running=True)
        self.assertEqual(receipt['phase'], 'running')
        self.assertEqual(receipt['runtime'], self.live)
        self.assertIsNone(receipt['maintenance_identity'])
        self.assertEqual(self.live_check.call_count, 2)
        self.assertEqual(len(self.commands), 3)
        self.assertFalse(self.marker.exists())

    def test_restart_refuses_wrong_phase_before_probes(self):
        self.prepare_restart()
        self.proposed['step'] = 'DATABASE'
        with self.assertRaisesRegex(worker.Refusal, 'phase'):
            self.restart()
        self.physical.assert_not_called()

    def test_restart_refuses_candidate_active(self):
        self.prepare_restart()
        self.moved_generations('CANDIDATE_ACTIVE')
        self.put(Path(self.worker_config['runtime_env']), self.desired)
        with self.assertRaisesRegex(worker.Refusal, 'restored previous'):
            self.restart()
        self.physical.assert_not_called()

    def test_restart_refuses_wrong_runtime(self):
        self.prepare_restart()
        self.put(Path(self.worker_config['runtime_env']), self.desired)
        with self.assertRaisesRegex(worker.Refusal, 'original runtime'):
            self.restart()
        self.physical.assert_not_called()

    def test_restart_refuses_foreign_or_missing_marker(self):
        self.prepare_restart()
        with self.assertRaisesRegex(worker.Refusal, 'still inhibited'):
            self.restart(running=True)
        self.marker.rename(self.marker.with_name('old-marker'))
        self.put(self.marker, b'homecloud-maintenance-v1\n')
        if hasattr(os, 'setxattr'):
            os.setxattr(self.marker, 'user.homecloud.update-operation', self.operation.encode('ascii'))
        with self.assertRaisesRegex(worker.Refusal, 'differs from capture'):
            self.restart()
        self.marker.unlink()
        with self.assertRaisesRegex(worker.Refusal, 'requires original'):
            self.restart()
        self.physical.assert_not_called()

    def test_restart_refuses_dangling_marker_running(self):
        self.prepare_restart()
        self.marker.unlink()
        self.marker.symlink_to(self.root / 'missing')
        with self.assertRaisesRegex(worker.Refusal, 'still inhibited'):
            self.restart(running=True)
        self.physical.assert_not_called()

    def test_restart_refuses_changed_permanent_storage(self):
        self.prepare_restart()
        self.hdd.rename(self.hdd.with_name('old-storage'))
        self.hdd.mkdir()
        with self.assertRaisesRegex(worker.Refusal, 'permanent storage identity'):
            self.restart()
        self.physical.assert_not_called()

    def test_restart_refuses_restore_journal(self):
        self.prepare_restart()
        self.put(self.marker.parent / 'restore.pending.json', b'{}')
        with self.assertRaisesRegex(worker.Refusal, 'physical qualification refused'):
            self.restart()
        self.physical.assert_not_called()

    def test_restart_refuses_changed_physical_evidence(self):
        self.prepare_restart()
        self.physical.side_effect = [self.evidence['upload_physical'],
                                     dict(self.evidence['upload_physical'], marker_sha256='0' * 64)]
        with self.assertRaisesRegex(worker.Refusal, 'physical identity changed'):
            self.restart()
        self.assertTrue(self.marker.exists())

    def test_restart_refuses_failed_compose_validation(self):
        self.prepare_restart()
        self.preflight_check.side_effect = self.preflight['Refusal']('fixture refuses')
        # Each signed exec defines a separate Refusal type; use the actual one
        # returned for the check rather than a class from the fixture module.
        original = worker.load_signed_module.side_effect
        def module(config, lock, name, directory='deploy/user'):
            result = original(config, lock, name, directory=directory)
            if name == 'preflight.py':
                result['check_config'] = mock.Mock(side_effect=result['Refusal']('fixture refuses'))
            return result
        with mock.patch.object(worker, 'load_signed_module', side_effect=module):
            with self.assertRaisesRegex(worker.Refusal, 'Compose admission refused'):
                self.restart()
        self.assertTrue(self.marker.exists())

    def test_restart_refuses_migration_mismatch(self):
        self.prepare_restart()
        self.marker.unlink()
        self.migration_rows = '1760000000000|Foreign1760000000000'
        with self.assertRaisesRegex(ValueError, 'APPLIED_MIGRATION_HISTORY_MISMATCH'):
            self.restart(running=True)

    def test_restart_refuses_changed_live_runtime(self):
        self.prepare_restart()
        self.marker.unlink()
        self.live_check.side_effect = [self.live, dict(self.live, containers={})]
        with self.assertRaisesRegex(worker.Refusal, 'live containers changed'):
            self.restart(running=True)

    def test_restart_refuses_lost_lock_at_final_verification(self):
        self.prepare_restart()
        def physical(*args):
            worker.fcntl.flock(self.descriptors[0], worker.fcntl.LOCK_UN)
            return self.evidence['upload_physical']
        self.physical.side_effect = physical
        with self.assertRaises(worker.Refusal):
            self.restart()
        self.assertTrue(self.marker.exists())

    def test_restart_signed_storage_rejects_unsigned_and_ambient_modules(self):
        import sys
        import types
        self.prepare_restart()
        # Restore the actual loader in this test, then prove it resolves the
        # signed sibling, not the ambient object named recovery_config.
        path = Path(self.worker_config['compose_project_dir']) / 'scripts/recovery_config.py'
        loader = self.restart_storage_loader
        with mock.patch.dict(sys.modules, {'recovery_config': types.ModuleType('recovery_config')}):
            self.assertTrue(callable(loader(self.worker_config, self.lock)['qualify_upload_physical']))
        raw = path.read_bytes()
        self.put(path, raw + b'\n', 0o644)
        with self.assertRaisesRegex(worker.Refusal, 'source is not signed'):
            loader(self.worker_config, self.lock)

    def test_partial_or_dangling_ssd_record_blocks_legacy(self):
        for path in tuple(self.directory.iterdir()):
            path.unlink()
        for name in worker.SSD_CHECKPOINT_FILES:
            path = self.directory / name
            path.symlink_to(self.directory / 'missing')
            with self.assertRaises(worker.Refusal):
                worker.reject_ssd_rollback_evidence(self.candidate)
            path.unlink()
        worker.reject_ssd_rollback_evidence(self.candidate)


    def operational_publication_recovery(self, *, resume=False):
        deps = mock.Mock()

        with mock.patch.object(
            worker, 'load_public_key', return_value=b'key',
        ), mock.patch.object(
            worker, 'checkpoint_call',
        ) as legacy, mock.patch.object(
            worker, 'compose',
        ) as compose, mock.patch.object(
            worker, 'publish_status',
        ) as status, mock.patch.object(
            worker, 'clear_checkpoint_intent',
        ) as clear:

            try:
                result = worker.recover_checkpoint(
                    self.worker_config, deps,
                    self.descriptors, resume=resume,
                )
                status.assert_called_once_with(
                    self.candidate, 'MANUAL_RECOVERY_REQUIRED',
                    'RECOVER', deps, 'RECOVERY_REQUIRED',
                )
                return result
            finally:
                legacy.assert_not_called()
                compose.assert_not_called()
                clear.assert_not_called()

    def test_operational_resume_partial_ssd_publication(self):
        self.interrupt_publication()

        original = self.stage / worker.ROLLBACK_RUNTIME
        inode = original.stat().st_ino
        intent = worker.checkpoint_intent().read_bytes()

        with mock.patch.object(
            worker, 'resume_ssd_rollback_binding',
            wraps=worker.resume_ssd_rollback_binding,
        ) as resume:
            self.assertTrue(self.operational_publication_recovery())
            resume.assert_called_once()

        self.assertEqual(original.stat().st_ino, inode)
        self.assertEqual(original.read_bytes(), self.original)
        self.assertEqual(worker.checkpoint_intent().read_bytes(), intent)
        self.assertFalse(worker.journal_exists())

        proposed = self.resume_publication()
        self.verify(proposed)

    def test_operational_resume_complete_ssd_publication_is_idempotent(self):
        proposed = self.record()
        proof = self.directory / worker.SSD_ROLLBACK_PROOF
        inode = proof.stat().st_ino
        raw = proof.read_bytes()

        with mock.patch.object(
            worker, 'publish_ssd_rollback_file',
        ) as publish:
            self.assertTrue(self.operational_publication_recovery())
            self.assertTrue(
                self.operational_publication_recovery(resume=True),
            )
            publish.assert_not_called()

        self.assertEqual(proof.stat().st_ino, inode)
        self.assertEqual(proof.read_bytes(), raw)
        self.assertEqual(self.resume_publication(), proposed)
        self.assertTrue(worker.checkpoint_intent().exists())
        self.assertFalse(worker.journal_exists())

    def test_operational_ssd_recovery_never_creates_missing_original(self):
        original = self.stage / worker.ROLLBACK_RUNTIME

        self.assertFalse(original.exists())

        with self.assertRaises(worker.RecoveryRequired):
            self.operational_publication_recovery()

        self.assertFalse(original.exists())
        self.assertFalse(
            (self.directory / worker.SSD_ROLLBACK_PROOF).exists(),
        )
        self.assertTrue(worker.checkpoint_intent().exists())
        self.assertFalse(worker.journal_exists())

    def test_operational_ssd_recovery_preserves_durable_journal(self):
        proposed = self.record()
        self.publish_recovery_journal(proposed)

        journal = worker.journal_path().read_bytes()
        intent = worker.checkpoint_intent().read_bytes()

        with mock.patch.object(
            worker, 'resume_ssd_rollback_binding',
        ) as resume, mock.patch.object(
            worker, 'verify_ssd_pre_database_recovery',
            wraps=worker.verify_ssd_pre_database_recovery,
        ) as verify:
            self.assertTrue(self.operational_publication_recovery())
            verify.assert_called_once()
            resume.assert_not_called()

        self.assertEqual(worker.journal_path().read_bytes(), journal)
        self.assertEqual(worker.checkpoint_intent().read_bytes(), intent)

    def test_operational_ssd_recovery_never_replaces_tampered_proof(self):
        self.record()

        proof = self.directory / worker.SSD_ROLLBACK_PROOF
        self.put(proof, b'{}')

        with self.assertRaises(worker.RecoveryRequired):
            self.operational_publication_recovery()

        self.assertEqual(proof.read_bytes(), b'{}')
        self.assertTrue(worker.checkpoint_intent().exists())
        self.assertFalse(worker.journal_exists())

    def test_operational_ssd_recovery_refuses_foreign_status(self):
        self.interrupt_publication()

        status_path = worker.BASE_DIR / 'status' / 'current.json'

        self.put(status_path, json.dumps({
            'manifestSha256': 'f' * 64,
            'status': 'MANUAL_RECOVERY_REQUIRED',
        }).encode(), 0o640)

        raw = status_path.read_bytes()

        with mock.patch.object(
            worker, 'GID', os.getgid(),
        ), mock.patch.object(
            worker, 'publish_status',
        ) as status, mock.patch.object(
            worker, 'resume_ssd_rollback_binding',
        ) as resume, mock.patch.object(
            worker, 'checkpoint_call',
        ) as legacy:

            with self.assertRaisesRegex(
                worker.Refusal, 'SSD checkpoint receipt identity changed',
            ):
                worker.recover_checkpoint(
                    self.worker_config, mock.Mock(),
                    self.descriptors, resume=True,
                )

            status.assert_not_called()
            resume.assert_not_called()
            legacy.assert_not_called()

        self.assertEqual(status_path.read_bytes(), raw)
        self.assertTrue(worker.checkpoint_intent().exists())
        self.assertFalse(worker.journal_exists())


    def test_operational_bound_intent_before_artifacts_never_uses_legacy(self):
        intent = worker.checkpoint_intent().read_bytes()
        self.directory.rename(self.directory.with_name('retained-fixture'))
        self.write_inventory(self.off)

        with self.assertRaises(worker.RecoveryRequired):
            self.operational_publication_recovery(resume=True)

        self.assertEqual(worker.checkpoint_intent().read_bytes(), intent)
        self.assertFalse(self.directory.exists())
        self.assertFalse(worker.journal_exists())

    def prepare_forward_journal(self):
        proposed = self.record()
        self.moved_generations('CANDIDATE_ACTIVE')
        self.put(Path(self.worker_config['runtime_env']), self.desired)
        self.publish_recovery_journal(proposed)
        return proposed

    def prepare_application_start(self):
        self.prepare_restart()
        self.directory.parent.chmod(0o700)
        self.moved_generations('CANDIDATE_ACTIVE')
        self.put(Path(self.worker_config['runtime_env']), self.desired)
        current = dict(self.proposed, step='APPLICATION')
        self.publish_recovery_journal(current)
        return current

    def test_ssd_backend_start_window_binds_exact_prepared_container_and_inhibitor(self):
        current = self.prepare_application_start()
        container = 'c' * 64
        report = {'manifest_sha256': self.candidate, 'runtime_sha256': current['candidate_runtime_sha256'],
                  'project': self.project, 'upload': self.contract(),
                  'containers': {'backend': {'container_id': container, 'image_id': 'sha256:' + 'd' * 64,
                                             'config_hash': 'e' * 64}}}
        with mock.patch.object(worker, 'qualify_upload_runtime', return_value=report) as qualify:
            with worker.ssd_candidate_backend_start_window(
                    self.worker_config, mock.Mock(), b'key', current, self.descriptors) as authorized:
                self.assertEqual(authorized, container)
                paths = list(self.marker.parent.glob('ssd-update-start.*'))
                self.assertEqual(len(paths), 1)
                self.assertTrue(paths[0].name.startswith('ssd-update-start.' + container[:12] + '.'))
                self.assertTrue(self.marker.exists())
            self.assertEqual(qualify.call_count, 2)
            self.assertTrue(all(call.kwargs['prepared_backend'] for call in qualify.call_args_list))
        self.assertEqual(list(self.marker.parent.glob('ssd-update-start.*')), [])
        self.assertEqual(worker.read_bundle_journal(ssd_recovery=True, dispatch_only=True), current)

    def test_ssd_backend_start_window_refuses_an_identity_replaced_during_issuance(self):
        current = self.prepare_application_start()
        def report(container):
            return {'manifest_sha256': self.candidate, 'runtime_sha256': current['candidate_runtime_sha256'],
                    'project': self.project, 'upload': self.contract(),
                    'containers': {'backend': {'container_id': container, 'image_id': 'sha256:' + 'd' * 64,
                                               'config_hash': 'e' * 64}}}
        with mock.patch.object(worker, 'qualify_upload_runtime', side_effect=[
                report('c' * 64), report('f' * 64)]):
            with self.assertRaisesRegex(worker.Refusal, 'prepared backend changed'):
                with worker.ssd_candidate_backend_start_window(
                        self.worker_config, mock.Mock(), b'key', current, self.descriptors):
                    self.fail('unexpected authorization')
        self.assertEqual(list(self.marker.parent.glob('ssd-update-start.*')), [])
        self.assertTrue(self.marker.exists())
        self.assertEqual(worker.read_bundle_journal(ssd_recovery=True, dispatch_only=True), current)

    def test_ssd_starts_only_exact_backend_under_lease_before_checking_migrations(self):
        current = self.prepare_application_start()
        relative = 'deploy/user/update-compatibility.py'
        path = Path(self.worker_config['compose_project_dir']) / relative
        raw = Path(__file__).with_name('update-compatibility.py').read_bytes()
        path.parent.mkdir(parents=True, exist_ok=True)
        self.put(path, raw, 0o644)
        self.candidate_lock['source_files'][relative] = hashlib.sha256(raw).hexdigest()
        target, db_id = 'c' * 64, 'b' * 64
        calls = []

        def observe(config, deps, lock, project, *, roles, expected_receipt, prepared_backend=False):
            calls.append(('inspect', roles, prepared_backend))
            return {'manifest_sha256': self.candidate, 'runtime_sha256': current['candidate_runtime_sha256'],
                    'project': self.project, 'upload': self.contract(),
                    'containers': {role: {'container_id': target if role == 'backend' else db_id,
                                          'image_id': 'sha256:' + 'd' * 64, 'config_hash': 'e' * 64}
                                   for role in roles}}

        def output(config, deps, args, **kwargs):
            self.assertEqual(list(args[:len(worker.docker_prefix(config))]), worker.docker_prefix(config))
            tail = args[len(worker.docker_prefix(config)):]
            self.assertEqual(tail[-1], target)
            self.assertEqual(worker.read_bundle_journal(
                ssd_recovery=True, dispatch_only=True), current)
            self.assertEqual(len(list(self.marker.parent.glob('ssd-update-start.*'))), 1)
            if tail[:1] == ['start']:
                self.assertEqual(tail, ['start', target])
                calls.append('start')
                return target
            self.assertEqual(tail[:3], ['container', 'inspect', '--format'])
            calls.append('health')
            return target + '\nrunning healthy false false'

        with mock.patch.object(worker, 'qualify_upload_runtime', side_effect=observe), \
             mock.patch.object(worker, 'check_output', side_effect=output), \
             mock.patch.object(worker, 'check_applied_history', side_effect=lambda *a, **k: calls.append('history')):
            result = worker.start_bound_ssd_backend_once(
                self.worker_config, mock.Mock(), b'key', current, self.descriptors)
        self.assertEqual(result['backend']['container_id'], target)
        self.assertEqual(calls, [
            ('inspect', ('db',), False), ('inspect', ('backend',), True),
            ('inspect', ('backend',), True), 'start', 'health',
            ('inspect', ('db', 'backend'), False), 'history',
        ])
        self.assertEqual(list(self.marker.parent.glob('ssd-update-start.*')), [])
        self.assertTrue(self.marker.exists())
        self.assertEqual(worker.read_bundle_journal(ssd_recovery=True, dispatch_only=True), current)

    def exercise_ssd_db_forward(self, mode):
        current = dict(self.prepare_forward_journal(), step='DATABASE')
        self.publish_recovery_journal(current)
        container = 'b' * 64
        database = {'container_id': container, 'image_id': 'sha256:' + 'c' * 64,
                    'config_hash': 'd' * 64}
        live = {'state': 'created', 'container': dict(database)}
        path = worker.BASE_DIR / 'status' / ('ssd-forward-db-' + self.candidate + '.json')
        path.parent.mkdir(exist_ok=True)
        calls = []

        def observe(*args, **kwargs):
            return live['state'], dict(live['container'])

        def command(config, deps, argv, **kwargs):
            self.assertEqual(argv, worker.docker_prefix(config) + ['start', container])
            self.assertEqual(worker.read_bundle_journal(
                ssd_recovery=True, dispatch_only=True), current)
            self.assertTrue(path.is_file())
            calls.append('start')
            live['state'] = 'healthy'
            if mode == 'interrupt':
                raise InterruptedError('daemon start response lost')
            return container

        def history(*args, **kwargs):
            self.assertEqual(kwargs['database_container'], container)
            self.assertEqual(args[3], self.lock)
            calls.append('history')
            if mode == 'history':
                raise worker.Refusal('history mismatch')

        if mode == 'unbound':
            live['state'] = 'healthy'
        invoke = lambda: worker.reconcile_bound_ssd_database(
            self.worker_config, mock.Mock(), b'key', current, self.descriptors)
        with mock.patch.object(worker, 'inspect_bound_ssd_database', side_effect=observe, create=True), \
             mock.patch.object(worker, 'qualify_ssd_database_authority',
                               return_value=(self.candidate_lock, self.lock,
                                             "fixture-project", self.contract(), (7, 42)), create=True), \
             mock.patch.object(worker, 'load_signed_module',
                               return_value={'check_applied_migrations': lambda *a: None}), \
             mock.patch.object(worker, 'check_output', side_effect=command), \
             mock.patch.object(worker, 'check_applied_history', side_effect=history):
            if mode == 'unbound':
                with self.assertRaisesRegex(worker.Refusal, 'without a durable binding'):
                    invoke()
                self.assertEqual(calls, [])
                self.assertFalse(path.exists())
                return
            if mode == 'interrupt':
                with self.assertRaises(InterruptedError):
                    invoke()
                self.assertEqual(calls, ['start'])
            elif mode == 'history':
                with self.assertRaisesRegex(worker.Refusal, 'history mismatch'):
                    invoke()
                self.assertEqual(calls, ['start', 'history'])
                self.assertTrue(path.is_file())
                return
            else:
                self.assertEqual(invoke(), database)
            if mode == 'replaced':
                live['container']['container_id'] = 'f' * 64
                with self.assertRaisesRegex(worker.Refusal, 'database binding differs'):
                    invoke()
            else:
                self.assertEqual(invoke(), database)
            self.assertEqual(calls.count('start'), 1)
            self.assertEqual(calls.count('history'), 2 if mode == 'normal' else 1)

    def test_ssd_database_start_pins_and_reconciles_the_same_container(self):
        self.exercise_ssd_db_forward('normal')

    def test_ssd_database_replay_after_lost_start_response(self):
        self.exercise_ssd_db_forward('interrupt')

    def test_ssd_database_replay_refuses_replaced_container(self):
        self.exercise_ssd_db_forward('replaced')

    def test_ssd_database_refuses_already_running_without_prior_binding(self):
        self.exercise_ssd_db_forward('unbound')

    def test_ssd_database_history_mismatch_keeps_binding_and_refuses(self):
        self.exercise_ssd_db_forward('history')

    def test_ssd_database_preparation_replaces_only_captured_stopped_db(self):
        current = dict(self.prepare_forward_journal(), step='DATABASE')
        self.publish_recovery_journal(current)
        old_id, candidate_id = 'a' * 64, 'b' * 64
        old_image = 'sha256:' + 'c' * 64
        observed = old_id
        policy = 'unless-stopped'
        calls = []

        def output(config, deps, command, **options):
            nonlocal observed, policy
            if command[-4:] == ['ps', '--all', '-q', 'db']:
                return observed
            if command[:len(worker.docker_prefix(config))] == worker.docker_prefix(config):
                command = command[len(worker.docker_prefix(config)):]
            if command[0] == 'compose':
                self.assertIn('--no-start', command)
                self.assertIn('--force-recreate', command)
                self.assertEqual(observed, old_id)
                observed = candidate_id
                calls.append('create')
                return ''
            if command[:2] == ['container', 'inspect']:
                self.assertEqual(command[-1], old_id)
                return old_id + '\n' + old_image + '\nexited false false false'
            if command[:2] == ['update', '--restart=no']:
                self.assertEqual(command[-1], candidate_id)
                policy = 'no'
                calls.append('disarm')
                return candidate_id
            raise AssertionError(command)

        def inspect(*args, **kwargs):
            if policy != 'no':
                self.assertTrue(kwargs['allow_prepared_restart'])
            return ('created' if policy == 'no' else 'created-armed'), {
                               'container_id': observed, 'image_id': old_image,
                               'config_hash': 'd' * 64}

        with mock.patch.object(worker, 'qualify_ssd_database_authority', create=True,
                               return_value=(self.candidate_lock, self.lock, 'fixture-project',
                                             self.contract(), (7, 42, old_id, old_image))), \
             mock.patch.object(worker, 'inspect_bound_ssd_database', side_effect=inspect, create=True), \
             mock.patch.object(worker, 'check_output', side_effect=output):
            def invoke():
                return worker.prepare_bound_ssd_database(
                    self.worker_config, mock.Mock(), b'key', current, self.descriptors)
            self.assertEqual(invoke()['container_id'], candidate_id)
            self.assertEqual(invoke()['container_id'], candidate_id)
            observed = 'e' * 64
            path = worker.BASE_DIR / 'status' / ('ssd-forward-db-' + self.candidate + '.json')
            path.parent.mkdir(exist_ok=True)
            self.put(path, b'bound')
            with self.assertRaisesRegex(worker.Refusal, 'already exists'):
                invoke()
        self.assertEqual(calls, ['create', 'disarm'])

    def test_ssd_database_adapter_is_called_by_forward_phase_runner(self):
        current = dict(self.prepare_forward_journal(), step='DATABASE')
        self.publish_recovery_journal(current)
        events = []
        path = worker.BASE_DIR / 'status' / ('ssd-forward-db-' + self.candidate + '.json')
        path.parent.mkdir(exist_ok=True)

        def prepare(*args):
            events.append('prepare')

        def reconcile(*args):
            events.append('reconcile')
            self.put(path, b'bound')
            return {'container_id': 'a' * 64}

        def application(entry, proof):
            events.append(entry['step'])
            return False

        with mock.patch.object(worker, 'stop_original_ssd_database'), \
             mock.patch.object(worker, 'prepare_bound_ssd_database', side_effect=prepare), \
             mock.patch.object(worker, 'reconcile_bound_ssd_database', side_effect=reconcile):
            with self.assertRaisesRegex(worker.Refusal, 'phase not confirmed: APPLICATION'):
                worker.drive_ssd_forward_with_database(
                    self.worker_config, mock.Mock(), b'key', current,
                    self.descriptors, application=application, ingress=mock.Mock())
        self.assertEqual(events, ['prepare', 'reconcile', 'APPLICATION'])
        self.assertEqual(worker.read_bundle_journal(
            ssd_recovery=True, dispatch_only=True)['step'], 'APPLICATION')

    def test_ssd_database_state_refuses_exit_and_automatic_restart(self):
        target = 'a' * 64
        common = {'Running': True, 'Paused': False, 'Restarting': False, 'Dead': False,
                  'Health': {'Status': 'healthy'}, 'Status': 'running', 'Pid': 21,
                  'ExitCode': 0, 'Error': '', 'StartedAt': '2026-12-14T01:00:00Z'}
        fields = [target, ['sh', '/run/homecloud/startup-gate.sh', 'db'], ['postgres'],
                  {'Name': 'no', 'MaximumRetryCount': 0}, False, 0, common]
        def observe(values):
            with mock.patch.object(worker, 'check_output', return_value='\n'.join(
                    json.dumps(item) for item in values)):
                return worker.verify_ssd_forward_db_state(
                    self.worker_config, mock.Mock(), ['docker'], target)
        self.assertEqual(observe(fields), 'healthy')
        for change in (
                {5: 1}, {3: {'Name': 'unless-stopped', 'MaximumRetryCount': 0}},
                {6: dict(common, Status='exited', Running=False, Pid=0)},
                {6: dict(common, Health={'Status': 'unhealthy'})}):
            attempted = [change.get(index, value) for index, value in enumerate(fields)]
            with self.subTest(change=change), self.assertRaises(worker.Refusal):
                observe(attempted)

    def test_ssd_application_refuses_changed_database_before_issuing_start_lease(self):
        current = self.prepare_application_start()
        database = {'container_id': 'b' * 64, 'image_id': 'sha256:' + 'c' * 64,
                    'config_hash': 'd' * 64}
        disk = (7, 42, 'a' * 64, 'sha256:' + 'e' * 64)
        path = worker.BASE_DIR / 'status' / ('ssd-forward-db-' + self.candidate + '.json')
        path.parent.mkdir(exist_ok=True)
        binding = {
            'format': 'homecloud-ssd-forward-db-v1',
            'entry': dict(current, step='DATABASE'),
            'project': 'fixture-project', 'disk': list(disk), 'database': database,
        }
        self.put(path, (worker.canonical(binding) + '\n').encode())
        observed = mock.Mock(return_value=('healthy', dict(database, container_id='f' * 64)))
        authority = (self.candidate_lock, self.lock, 'fixture-project', self.contract(), disk)
        with mock.patch.object(worker, 'qualify_ssd_database_authority', return_value=authority), \
             mock.patch.object(worker, 'inspect_bound_ssd_database', side_effect=observed), \
             mock.patch.object(worker, 'start_bound_ssd_backend_once') as start:
            with self.assertRaisesRegex(worker.Refusal, 'database binding differs'):
                worker.start_ssd_application_with_bound_database(
                    self.worker_config, mock.Mock(), b'key', current, self.descriptors)
            start.assert_not_called()
            observed.return_value = ('healthy', database)
            start.return_value = {'db': database, 'backend': {'container_id': '1' * 64}}
            self.assertEqual(worker.start_ssd_application_with_bound_database(
                self.worker_config, mock.Mock(), b'key', current, self.descriptors), start.return_value)
            self.assertEqual(start.call_args.kwargs['expected_database'], database)

    def test_ssd_forward_backend_replay_uses_the_durable_pin_and_never_issues_second_start(self):
        entry = self.prepare_application_start()
        role = 'backend'
        service = {'container_id': 'f' * 64, 'image_id': 'sha256:' + 'c' * 64,
                   'config_hash': 'd' * 64}
        live = {'state': 'created', 'service': service}
        path = worker.BASE_DIR / 'status' / ('ssd-forward-backend-' + self.candidate + '.json')
        path.parent.mkdir(exist_ok=True)
        authority = (self.candidate_lock, self.lock, 'fixture-project', self.contract(), (7, 42))
        def inspect(*args, **kwargs):
            return live['state'], live['service']
        def first_start(*args, **kwargs):
            self.assertTrue(path.is_file())
            self.assertEqual(kwargs['expected_backend'], service)
            live['state'] = 'healthy'
            raise InterruptedError('worker lost response to start')
        with mock.patch.object(worker, 'qualify_ssd_database_authority', return_value=authority), \
             mock.patch.object(worker, 'inspect_bound_ssd_service', side_effect=inspect, create=True), \
             mock.patch.object(worker, 'prepare_bound_ssd_service', create=True) as prepare, \
             mock.patch.object(worker, 'start_ssd_application_with_bound_database',
                               side_effect=first_start) as start:
            def invoke():
                return worker.reconcile_bound_ssd_service(
                    self.worker_config, mock.Mock(), b'key', entry, self.descriptors, role)
            with self.assertRaises(InterruptedError):
                invoke()
            self.assertEqual(invoke(), service)
            live['service'] = dict(service, container_id='e' * 64)
            with self.assertRaisesRegex(worker.Refusal, 'service binding differs'):
                invoke()
        prepare.assert_called_once()
        start.assert_called_once()

    def test_ssd_ingress_refuses_to_open_if_application_generation_not_confirmed(self):
        entry = dict(self.prepare_application_start(), step='INGRESS')
        self.publish_recovery_journal(entry)
        with mock.patch.object(worker, 'verify_ssd_application_ready',
                               side_effect=worker.Refusal('backend not qualified'), create=True), \
             mock.patch.object(worker, 'reconcile_bound_ssd_service', create=True) as start, \
             mock.patch.object(worker, 'smoke_https', create=True) as smoke:
            with self.assertRaisesRegex(worker.Refusal, 'backend not qualified'):
                worker.reconcile_ssd_forward_ingress(
                    self.worker_config, mock.Mock(), b'key', entry, self.descriptors)
        start.assert_not_called()
        smoke.assert_not_called()

    def test_ssd_completion_replays_interruption_after_installed_lock_and_after_journal_retirement(self):
        entry = dict(self.prepare_application_start(), step='COMPLETE')
        self.publish_recovery_journal(entry)
        installed = [self.lock, self.payload]
        intents = []
        checkpoint = worker.checkpoint_intent()
        status = worker.BASE_DIR / 'status' / 'current.json'
        proof = {'receipt': 'terminal'}
        services = {role: {'container_id': letter * 64, 'image_id': 'sha256:' + 'b' * 64,
                           'config_hash': 'c' * 64}
                    for role, letter in [('db', 'a'), ('backend', 'b'), ('frontend', 'c'), ('ingress', 'd')]}
        binding = dict(entry=entry, project='fixture-project', services=services,
                       marker=self.capture['marker_identity'], candidate_payload_sha256=
                       hashlib.sha256(self.candidate_payload).hexdigest(),
                       proof_sha256=hashlib.sha256(worker.canonical(proof).encode()).hexdigest())

        def write(payload):
            self.assertEqual(payload, self.candidate_payload)
            installed[:] = [self.candidate_lock, payload]
            intents.append('installed-lock')
            raise InterruptedError('after writing installed lock')

        def status_write(identity, state, phase, deps):
            self.assertEqual((identity, state, phase), (self.candidate, 'INSTALLED', 'COMPLETE'))
            self.put(status, worker.canonical({'format': worker.STATUS_FORMAT,
                     'manifestSha256': identity, 'status': state, 'phase': phase}).encode(), 0o640)
            intents.append('status')

        def clear():
            raise InterruptedError('after retiring journal')

        with mock.patch.object(worker, 'qualify_ssd_terminal_state',
                               return_value=(binding, self.candidate_payload, self.lock,
                                             self.candidate_lock, self.payload), create=True), \
             mock.patch.object(worker, 'read_installed_lock', side_effect=lambda: tuple(installed)), \
             mock.patch.object(worker, 'GID', os.getgid()), \
             mock.patch.object(worker, 'write_installed_lock', side_effect=write), \
             mock.patch.object(worker, 'restore_ssd_terminal_restart_policies', create=True), \
             mock.patch.object(worker, 'publish_status', side_effect=status_write), \
             mock.patch.object(worker, 'clear_checkpoint_intent', side_effect=clear) as retire:
            def invoke():
                return worker.finalize_ssd_candidate(
                    self.worker_config, mock.Mock(), b'key', entry, self.descriptors)
            with self.assertRaisesRegex(InterruptedError, 'after writing installed lock'):
                invoke()
            self.assertTrue(self.marker.exists())
            self.assertTrue(worker.journal_exists())
            with self.assertRaisesRegex(InterruptedError, 'after retiring journal'):
                invoke()
            self.assertFalse(self.marker.exists())
            self.assertFalse(worker.journal_exists())
            self.assertTrue(checkpoint.exists())
            retire.side_effect = checkpoint.unlink
            self.assertTrue(invoke())
            self.assertFalse(checkpoint.exists())
            self.assertTrue(invoke())
        self.assertEqual(intents, ['installed-lock', 'status'])

    def test_ssd_completion_refuses_foreign_inhibitor_before_terminal_side_effects(self):
        entry = dict(self.prepare_application_start(), step='COMPLETE')
        self.publish_recovery_journal(entry)
        binding = {'entry': entry, 'marker': [1, 2]}
        with mock.patch.object(worker, 'qualify_ssd_terminal_state',
                return_value=(binding, self.candidate_payload, self.lock,
                              self.candidate_lock, self.payload), create=True), \
             mock.patch.object(worker, 'write_installed_lock') as write:
            with self.assertRaisesRegex(worker.Refusal, 'inhibitor differs'):
                worker.finalize_ssd_candidate(
                    self.worker_config, mock.Mock(), b'key', entry, self.descriptors)
        write.assert_not_called()
        self.assertTrue(worker.journal_exists())
        self.assertTrue(self.marker.exists())

    def test_ssd_terminal_proof_allows_candidate_lock_only_after_final_receipt(self):
        entry = dict(self.prepare_application_start(), step='COMPLETE')
        self.publish_recovery_journal(entry)
        original = worker.verify_ssd_forward_startup(
            self.worker_config, mock.Mock(), b'key', entry, self.descriptors)
        with mock.patch.object(worker, 'read_installed_lock',
                               return_value=(self.candidate_lock, self.candidate_payload)):
            with self.assertRaisesRegex(worker.Refusal, 'manifest pair mismatch'):
                worker.verify_ssd_forward_startup(
                    self.worker_config, mock.Mock(), b'key', entry, self.descriptors)
            with self.assertRaisesRegex(worker.Refusal, 'terminal historical proof state'):
                worker.verify_ssd_forward_startup(
                    self.worker_config, mock.Mock(), b'key', entry, self.descriptors, finalizing=True)
            self.put(worker.ssd_terminal_receipt_path(entry), worker.canonical({
                'format': 'homecloud-ssd-terminal-v1', 'entry': entry, 'project': 'fixture-project',
                'services': {}, 'marker': self.capture['marker_identity'], 'upload_contract': self.contract(),
                'candidate_payload_sha256': hashlib.sha256(self.candidate_payload).hexdigest(),
                'proof_sha256': hashlib.sha256(worker.canonical(original).encode()).hexdigest(),
            }).encode())
            before = worker.verify_ssd_forward_startup(
                self.worker_config, mock.Mock(), b'key', entry, self.descriptors, finalizing=True)
            worker.journal_path().rename(worker.ssd_retired_journal_path(entry))
            self.assertEqual(worker.verify_ssd_forward_startup(
                self.worker_config, mock.Mock(), b'key', entry, self.descriptors,
                finalizing=True, retired=True), before)
            illegal = dict(entry, step='APPLICATION')
            with self.assertRaisesRegex(worker.Refusal, 'terminal historical proof state'):
                worker.verify_ssd_forward_startup(
                    self.worker_config, mock.Mock(), b'key', illegal, self.descriptors, finalizing=True)

    def test_concrete_ssd_driver_finalizes_without_reentering_readiness_after_terminal_receipt(self):
        entry = dict(self.prepare_application_start(), step='COMPLETE')
        self.publish_recovery_journal(entry)
        self.put(worker.ssd_terminal_receipt_path(entry), b'{}')
        with mock.patch.object(worker, 'drive_ssd_candidate_to_completion') as start, \
             mock.patch.object(worker, 'finalize_ssd_candidate', return_value=True) as finalize:
            self.assertTrue(worker.execute_bound_ssd_forward_transaction(
                self.worker_config, mock.Mock(), b'key', self.candidate, self.descriptors))
            worker.journal_path().rename(worker.ssd_retired_journal_path(entry))
            self.assertTrue(worker.execute_bound_ssd_forward_transaction(
                self.worker_config, mock.Mock(), b'key', self.candidate, self.descriptors))
        start.assert_not_called()
        self.assertEqual(finalize.call_count, 2)
        self.assertEqual(finalize.call_args.args[3], entry)

    def test_ssd_database_diagnostics_are_fixed_and_preserve_original_error(self):
        import io
        from contextlib import redirect_stderr
        failure = RuntimeError('private argv or path')
        for code in ('DISARM_DB', 'STOP_REPLY', 'POST_STOP_VERIFY', 'PREPARE_DB', 'BIND_START_DB'):
            with self.subTest(stage=code):
                captured = io.StringIO()
                with redirect_stderr(captured), self.assertRaises(RuntimeError) as raised:
                    with worker.ssd_database_stage(code):
                        raise failure
                self.assertIs(raised.exception, failure)
                self.assertEqual(captured.getvalue(), 'SSD_DATABASE_STAGE_FAILED ' + code + '\n')

    def test_original_ssd_database_stop_is_exact_and_replay_safe(self):
        self.directory.parent.chmod(0o700)
        entry = dict(self.prepare_forward_journal(), step='DATABASE')
        self.publish_recovery_journal(entry)
        for mode in ('normal', 'before_stop', 'lost_reply', 'failed_reply', 'delayed_exit',
                     'unclean', 'still_running', 'foreign_reply'):
            with self.subTest(mode=mode):
                self.check_original_ssd_database_stop(entry, mode)

    def check_original_ssd_database_stop(self, entry, mode):
        from contextlib import contextmanager
        db_id, image = self.capture['service_identities']['db']
        running = True
        restart = 'unless-stopped'
        calls = []
        pending_exit = False
        @contextmanager
        def fence(*args):
            yield lambda: self.assertEqual(worker.read_bundle_journal(
                ssd_recovery=True, dispatch_only=True), entry)
        def output(config, deps, args, **kw):
            nonlocal running, restart, pending_exit
            if args[-4:] == ['ps', '--all', '-q', 'db']:
                return db_id
            cmd = args[len(worker.docker_prefix(config)):]
            if cmd[:2] == ['container', 'ls']:
                return db_id
            if cmd[:2] == ['container', 'inspect']:
                was_running = running
                if pending_exit:
                    running, pending_exit = False, False
                return json.dumps([{
                    'Id': db_id, 'Image': image,
                    'Config': {'Labels': {'com.docker.compose.project': 'fixture-project',
                        'com.docker.compose.service': 'db', 'com.docker.compose.oneoff': 'False'}},
                    'HostConfig': {'RestartPolicy': {'Name': restart, 'MaximumRetryCount': 0}},
                    'State': {'Running': was_running, 'Paused': False, 'Restarting': False, 'Dead': False,
                              'Status': 'running' if was_running else 'exited',
                              'ExitCode': 137 if mode == 'unclean' else 0, 'Health': {'Status': 'healthy'}},
                    'Mounts': [{'Type': 'bind', 'Source': '/fixture/db',
                                'Destination': '/var/lib/postgresql/data', 'RW': True}],
                }])
            if cmd == ['update', '--restart=no', db_id]:
                calls.append('disarm')
                restart = 'no'
                if mode == 'before_stop':
                    raise RuntimeError('interrupted after disarming')
                return db_id
            if cmd in (['stop', '-t', '60', db_id], ['stop', '--time', '60', db_id]):
                self.assertEqual(restart, 'no')
                calls.append('stop')
                if mode == 'delayed_exit':
                    pending_exit = True
                elif mode != 'still_running':
                    running = False
                if mode == 'foreign_reply':
                    return 'f' * 64
                if cmd[1] == '--time':
                    # Docker emits this flag diagnostic on stdout, before the
                    # echoed ID. It is not a trusted alternate reply format.
                    return 'Flag --time has been deprecated, use --timeout instead\n' + db_id
                if mode == 'lost_reply':
                    raise subprocess.TimeoutExpired(cmd, 75)
                if mode == 'failed_reply':
                    raise worker.Refusal('runtime verification command failed')
                return db_id
            raise AssertionError(cmd)
        with mock.patch.object(worker, 'ssd_deployment_fence', side_effect=fence), \
             mock.patch.object(worker, 'check_output', side_effect=output), \
             mock.patch.object(worker.time, 'sleep') as delay, \
             mock.patch.object(worker, 'read_runtime_values', return_value={
                 'COMPOSE_PROJECT_NAME': 'fixture-project', 'SSD_DB_DIR': '/fixture/db'}), \
             mock.patch.object(worker, 'verify_ssd_forward_startup',
                               return_value={'upload_contract': self.contract(), 'capture_sha256': hashlib.sha256(
                                   (self.directory / 'capture.json').read_bytes()).hexdigest()}):
            def stop():
                worker.stop_original_ssd_database(
                    self.worker_config, mock.Mock(), b'key', entry, self.descriptors)
            if mode == 'before_stop':
                with self.assertRaisesRegex(RuntimeError, 'after disarming'):
                    stop()
                self.assertEqual(calls, ['disarm'])
                stop()
                stop()
            elif mode == 'unclean':
                with self.assertRaisesRegex(worker.Refusal, 'cleanly stopped'):
                    stop()
            elif mode == 'still_running':
                with self.assertRaisesRegex(worker.Refusal, 'did not stop cleanly'):
                    stop()
                self.assertEqual(delay.call_count, 4)
            elif mode == 'foreign_reply':
                with self.assertRaisesRegex(worker.Refusal, 'stop identity changed'):
                    stop()
            else:
                stop()
                stop()
        self.assertEqual(calls, ['disarm', 'stop'])

    def test_ssd_terminal_accepts_signed_preview_restart_policy_before_publication(self):
        candidate = {'services': {
            'db': {'restart': 'unless-stopped'}, 'backend': {'restart': 'unless-stopped'},
            'frontend': {'restart': 'unless-stopped'}, 'preview-worker': {'restart': 'unless-stopped'},
            'ingress': {'restart': 'unless-stopped'}}, 'name': 'fixture-project'}
        roles = set(candidate['services'])
        with mock.patch.object(worker, 'check_output', return_value=json.dumps(candidate)):
            self.assertEqual(worker.signed_ssd_terminal_restart_policies(
                self.worker_config, mock.Mock(), 'fixture-project', self.contract(), roles)
                ['preview-worker'], 'unless-stopped')
        candidate['services']['preview-worker']['restart'] = 'always'
        with mock.patch.object(worker, 'check_output', return_value=json.dumps(candidate)):
            with self.assertRaisesRegex(worker.Refusal, 'restart policy'):
                worker.signed_ssd_terminal_restart_policies(
                    self.worker_config, mock.Mock(), 'fixture-project', self.contract(), roles)

    def test_ssd_database_boundary_is_written_under_fence_before_any_start(self):
        from contextlib import contextmanager
        proposed = self.prepare_forward_journal()
        seen = []

        @contextmanager
        def fence(config, deps, key, initial, descriptors, proof):
            self.assertEqual(initial, proposed)
            self.assertEqual(descriptors, self.descriptors)
            self.assertEqual(proof['candidate'], self.candidate)
            seen.append('entered')
            def confirm():
                seen.append(worker.read_bundle_journal(
                    ssd_recovery=True, dispatch_only=True)['step'])
            yield confirm
            seen.append('releasing')

        with mock.patch.object(worker, 'ssd_deployment_fence', side_effect=fence), \
             mock.patch.object(worker, 'compose') as compose:
            result = worker.publish_ssd_database_boundary(
                self.worker_config, mock.Mock(), b'key', proposed, self.descriptors)
        self.assertEqual(result, dict(proposed, step='DATABASE'))
        self.assertEqual(proposed['step'], 'DEPLOY')
        self.assertEqual(seen, ['entered', 'DEPLOY', 'DATABASE', 'releasing'])
        self.assertEqual(worker.read_bundle_journal(
            ssd_recovery=True, dispatch_only=True), result)
        with self.assertRaises(worker.Refusal):
            worker.read_bundle_journal(ssd_recovery=True)
        self.assertTrue(worker.checkpoint_intent().exists())
        self.assertEqual(worker.read_installed_lock()[0], self.lock)
        compose.assert_not_called()

    def test_ssd_forward_resume_reconciles_exact_recorded_phase(self):
        proposed = self.prepare_forward_journal()
        current = dict(proposed, step='DATABASE')
        self.publish_recovery_journal(current)
        events = []
        interrupted = True

        def reconcile(phase):
            def action(entry, proof):
                nonlocal interrupted
                self.assertEqual(entry['step'], phase)
                self.assertEqual(proof['candidate'], entry['candidate'])
                self.assertEqual(worker.read_bundle_journal(
                    ssd_recovery=True, dispatch_only=True), entry)
                events.append(phase)
                if phase == 'APPLICATION' and interrupted:
                    interrupted = False
                    raise OSError('simulated interruption after candidate action')
                return True
            return action

        callbacks = {step: reconcile(step) for step in ('DATABASE', 'APPLICATION', 'INGRESS')}
        with self.assertRaisesRegex(OSError, 'simulated interruption'):
            worker.drive_ssd_forward_startup(
                self.worker_config, mock.Mock(), b'key', current, self.descriptors, callbacks)
        latest = worker.read_bundle_journal(ssd_recovery=True, dispatch_only=True)
        self.assertEqual(latest, dict(proposed, step='APPLICATION'))
        self.assertEqual(current, dict(proposed, step='DATABASE'))
        result = worker.drive_ssd_forward_startup(
            self.worker_config, mock.Mock(), b'key', latest, self.descriptors, callbacks)
        self.assertEqual(events, ['DATABASE', 'APPLICATION', 'APPLICATION', 'INGRESS'])
        self.assertEqual(result, dict(proposed, step='COMPLETE'))
        self.assertEqual(worker.read_bundle_journal(
            ssd_recovery=True, dispatch_only=True), result)
        self.assertTrue(worker.checkpoint_intent().exists())
        self.assertEqual(worker.read_installed_lock()[0], self.lock)

    def test_ssd_forward_unconfirmed_or_changed_authority_never_advances(self):
        proposed = self.prepare_forward_journal()
        current = dict(proposed, step='DATABASE')
        self.publish_recovery_journal(current)
        callbacks = {step: mock.Mock(return_value=True) for step in (
            'DATABASE', 'APPLICATION', 'INGRESS')}
        callbacks['DATABASE'].return_value = False
        with self.assertRaisesRegex(worker.Refusal, 'phase not confirmed'):
            worker.drive_ssd_forward_startup(
                self.worker_config, mock.Mock(), b'key', current, self.descriptors, callbacks)
        self.assertEqual(worker.read_bundle_journal(
            ssd_recovery=True, dispatch_only=True), current)
        callbacks['APPLICATION'].assert_not_called()

        def changed(entry, proof):
            self.put(Path(self.worker_config['runtime_env']), self.original)
            return True

        callbacks['DATABASE'].side_effect = changed
        with self.assertRaisesRegex(worker.Refusal, 'active runtime differs'):
            worker.drive_ssd_forward_startup(
                self.worker_config, mock.Mock(), b'key', current, self.descriptors, callbacks)
        self.assertEqual(worker.read_bundle_journal(
            ssd_recovery=True, dispatch_only=True), current)
        callbacks['INGRESS'].assert_not_called()

    def test_operational_ssd_journal_database_boundary_blocks_rollback(self):
        proposed = dict(self.record(), step='DATABASE')
        self.publish_recovery_journal(proposed)
        journal = worker.journal_path().read_bytes()
        intent = worker.checkpoint_intent().read_bytes()

        with mock.patch.object(worker, 'verify_ssd_pre_database_recovery') as verify:
            with self.assertRaises(worker.RecoveryRequired):
                self.operational_publication_recovery(resume=True)
            verify.assert_not_called()

        self.assertEqual(worker.journal_path().read_bytes(), journal)
        self.assertEqual(worker.checkpoint_intent().read_bytes(), intent)

    def test_operational_bound_intent_rejects_legacy_journal(self):
        proposed = self.record()
        legacy = {key: value for key, value in proposed.items()
                  if not key.startswith('ssd_')}
        self.publish_recovery_journal(legacy)
        journal = worker.journal_path().read_bytes()
        intent = worker.checkpoint_intent().read_bytes()

        with mock.patch.object(worker, 'verify_ssd_pre_database_recovery') as verify:
            with self.assertRaises(worker.RecoveryRequired):
                self.operational_publication_recovery(resume=True)
            verify.assert_not_called()

        self.assertEqual(worker.journal_path().read_bytes(), journal)
        self.assertEqual(worker.checkpoint_intent().read_bytes(), intent)

    def test_bound_intent_upload_contract_mismatch_refused(self):
        entry, _ = worker.read_checkpoint_intent()
        entry['upload_contract']['inventory_sha256'] = 'f' * 64
        self.put(worker.checkpoint_intent(), json.dumps(entry).encode())

        with self.assertRaisesRegex(worker.Refusal, 'checkpoint intent mismatch'):
            self.record()

        self.assertFalse((self.stage / worker.ROLLBACK_RUNTIME).exists())
        self.assertFalse(worker.journal_exists())


    def _capture_transaction(self, failure=None, *, db_only=False):
        from contextlib import contextmanager
        if db_only:
            self.make_db_only_kit()
            self.lock['schema_migrations'] = ['CreateExample1']
            self.candidate_lock['schema_migrations'] = ['CreateExample1']
            target = Path(self.staged['compose_project_dir']) / 'deploy/user/update-backup.py'
            target.parent.mkdir(parents=True, exist_ok=True)
            self.put(target, Path(__file__).with_name('update-backup.py').read_bytes(), 0o644)

        # The fixture already owns a verified captured kit. Exercise the
        # actual capture_and_activate path with its native boundary mocked.
        worker.checkpoint_intent().unlink()
        events = []
        admission = {
            'operation_id': self.operation,
            'backup_id': self.backup_id,
            'metadata_sha256': self.receipt['metadata_sha256'],
            'receipt_sha256': self.entry['ssd_checkpoint_sha256'],
            'manifest_sha256': self.previous,
            'runtime_sha256': self.entry['runtime_sha256'],
            'upload_contract': self.contract(),
            'upload_physical': self.evidence['upload_physical'],
        }
        helper = mock.Mock()
        helper.SSD_RECEIPT_FILE = self.helper['SSD_RECEIPT_FILE']
        helper.read_ssd_record = self.helper['read_ssd_record']
        root_fence = mock.Mock()

        def fenced(*args, validate, commit, **kwargs):
            events.append('fence')
            validate(dict(admission))
            self.assertFalse(worker.journal_exists())

            def confirm():
                events.append('confirm')
                if failure == 'fence' and (
                    self.directory / worker.SSD_ROLLBACK_PROOF
                ).exists():
                    raise worker.Refusal('fixture final fence lost')
                return self.evidence

            commit(dict(admission), confirm)
            events.append('journal')
            return admission

        helper.qualify_ssd_checkpoint_restore = fenced

        @contextmanager
        def window(*args):
            yield (helper, mock.Mock(), {}, self.descriptors[0],
                   self.capture, self.environment, self.directory, root_fence)

        def validate_db(docker, db_ref, dump, history, *,
                        database_bytes, restore_timeout=None):
            events.append('sql')
            self.assertFalse(worker.journal_exists())
            self.assertFalse((self.directory / worker.SSD_ROLLBACK_PROOF).exists())
            self.assertEqual(dump, self.directory / self.names['db_dump'])
            self.assertEqual((database_bytes, restore_timeout), (100, 120))
            history([])
            if failure == 'sql':
                raise RuntimeError('fixture isolated SQL refused')

        original_loader = worker.load_signed_module

        def load_module(config, lock, name, directory='deploy/user'):
            if name == 'update-db-checkpoint.py':
                return {'validate': validate_db}
            if name == 'update-compatibility.py':
                return {'check_applied_migrations': mock.Mock()}
            loaded = original_loader(config, lock, name, directory=directory)
            if name == 'update-backup.py':
                loaded = dict(loaded, SSD_DRAIN_HANDOFF_PROTOCOL=worker.SSD_DRAIN_HANDOFF_PROTOCOL)
                if not db_only:
                    # Historical full-checkpoint contract in this existing fixture.
                    for key in ('DB_ONLY_FORMAT', 'DB_ONLY_RECEIPT_FORMAT', 'DB_ONLY_HANDOFF'):
                        loaded.pop(key, None)
            return loaded

        @contextmanager
        def admitted(*_args):
            yield mock.Mock()

        def run_checkpoint(*_args, drain_handoff, **_kwargs):
            self.assertFalse(worker.checkpoint_intent().exists())
            drain_handoff('before-intent')
            self.put(worker.checkpoint_intent(), worker.canonical({
                'candidate': self.candidate, 'previous': self.previous,
                'upload_contract': self.contract(),
            }).encode())
            drain_handoff('before-stop')
            drain_handoff('writers-fenced')
            return self.receipt

        plan = {'restore_seconds': 120}
        deps = mock.Mock()
        with mock.patch.object(worker, '__homecloud_ssd_launcher_protocol__',
                               worker.SSD_LAUNCHER_PROTOCOL, create=True), \
                mock.patch.object(worker, 'active_channel', return_value='test'), \
                mock.patch.object(worker, 'load_signed_module', side_effect=load_module), \
                mock.patch.object(worker, 'cleanup_retention'), \
                mock.patch.object(worker, 'cleanup_failed_retention'), \
                mock.patch.object(worker, 'plan_update_resources', return_value=plan), \
                mock.patch.object(worker, 'verify_recovery_runtime', return_value=('fixture', 'id')), \
                mock.patch.object(worker, 'bind_ssd_drain_session', return_value=(None, None)), \
                mock.patch.object(worker, 'ssd_update_drain', side_effect=admitted), \
                mock.patch.object(worker, 'checkpoint_call', side_effect=run_checkpoint) as capture, \
                mock.patch.object(worker, 'ssd_checkpoint_transaction_window', side_effect=window), \
                mock.patch.object(worker, 'qualify_public_share_links'), \
                mock.patch.object(worker, 'database_size', return_value=100), \
                mock.patch.object(worker, 'recover_checkpoint') as legacy, \
                mock.patch.object(worker, 'recover_bundle') as activate, \
                mock.patch.object(worker, 'transition_ssd_pre_database_deployment',
                                  side_effect=lambda *args: events.append('cutover')) as cutover, \
                mock.patch.object(worker, 'compose') as compose, \
                mock.patch.object(worker, 'publish_status') as status:
            args = (self.worker_config, deps, self.descriptors,
                    self.lock, self.lock, b'key', self.candidate_lock,
                    self.staged, {'db': 'fixture-db'})
            if failure is None:
                worker.capture_and_activate(*args)
            else:
                with self.assertRaises(worker.RecoveryRequired):
                    worker.capture_and_activate(*args)
            capture.assert_called_once_with(
                self.worker_config, b'key', self.lock, self.lock,
                self.descriptors, self.candidate, 'capture',
                plan=plan, allow_ssd_capture=True, drain_handoff=mock.ANY, expected_external=None,
                **({'db_only': True} if db_only else {}))
            legacy.assert_not_called()
            activate.assert_not_called()
            compose.assert_not_called()
            if failure is None:
                cutover.assert_called_once()
            else:
                cutover.assert_not_called()
            self.assertEqual(status.call_args.args,
                             (self.candidate, 'MANUAL_RECOVERY_REQUIRED',
                              'RECOVER', deps, 'RECOVERY_REQUIRED'))

        self.assertEqual(worker.read_checkpoint_intent()[0]['upload_contract'],
                         self.contract())
        self.assertGreaterEqual(root_fence.call_count, 1)
        return events

    def test_operational_capture_publishes_journal_after_sql_and_fence(self):
        events = self._capture_transaction()
        self.assertEqual(events, ['fence', 'sql', 'confirm', 'confirm', 'journal', 'cutover'])
        journal = worker.read_bundle_journal(ssd_recovery=True)
        self.assertEqual(journal['step'], 'DEPLOY')
        self.assertEqual(journal['candidate'], self.candidate)
        worker.verify_ssd_pre_database_recovery(
            self.worker_config, mock.Mock(), b'key', journal, self.descriptors)

    def test_operational_database_only_capture_uses_same_fenced_transaction(self):
        events = self._capture_transaction(db_only=True)
        self.assertEqual(events, ['fence', 'sql', 'confirm', 'confirm', 'journal', 'cutover'])
        journal = worker.read_bundle_journal(ssd_recovery=True)
        self.assertEqual(journal['step'], 'DEPLOY')
        self.assertFalse(any(path.name.endswith('.tar.gz') for path in self.directory.iterdir()))
        worker.verify_ssd_pre_database_recovery(
            self.worker_config, mock.Mock(), b'key', journal, self.descriptors)

    def test_operational_capture_sql_failure_never_publishes_journal(self):
        events = self._capture_transaction(failure='sql')
        self.assertEqual(events, ['fence', 'sql'])
        self.assertFalse(worker.journal_exists())
        self.assertFalse((self.directory / worker.SSD_ROLLBACK_PROOF).exists())
        self.assertTrue((self.directory / 'ssd-checkpoint.json').exists())

    def test_operational_capture_lost_fence_retains_proof_without_journal(self):
        events = self._capture_transaction(failure='fence')
        self.assertEqual(events, ['fence', 'sql', 'confirm', 'confirm'])
        self.assertFalse(worker.journal_exists())
        self.assertTrue((self.directory / worker.SSD_ROLLBACK_PROOF).exists())
        self.assertTrue((self.stage / worker.ROLLBACK_RUNTIME).exists())

    def test_operational_resume_qualifies_restored_original_without_start(self):
        self.prepare_restart()
        journal = worker.journal_path().read_bytes()
        intent = worker.checkpoint_intent().read_bytes()
        marker = self.marker.stat().st_ino
        self.assertTrue(self.operational_publication_recovery(resume=True))
        self.assertEqual(self.physical.call_count, 2)
        self.assertEqual(worker.journal_path().read_bytes(), journal)
        self.assertEqual(worker.checkpoint_intent().read_bytes(), intent)
        self.assertEqual(self.marker.stat().st_ino, marker)


    def _operational_cutover(self, entry, *, rollback=False, confirm=None):
        from contextlib import nullcontext
        confirm = mock.Mock() if confirm is None else confirm
        with mock.patch.object(
            worker, 'ssd_deployment_fence', return_value=nullcontext(confirm),
        ) as fence, mock.patch.object(worker, 'compose') as compose:
            try:
                return worker.transition_ssd_pre_database_deployment(
                    self.worker_config, mock.Mock(), b'key', entry,
                    self.descriptors, rollback=rollback)
            finally:
                compose.assert_not_called()

    def test_operational_cutover_and_rollback_preserve_generation_inodes(self):
        journal = self.record()
        self.publish_recovery_journal(journal)
        self.moved_generations('PREVIOUS_ACTIVE')
        root = Path(self.worker_config['compose_project_dir'])
        pending, prior = self.stage / 'repo', self.stage / 'previous'
        runtime = Path(self.worker_config['runtime_env'])
        old_inode, new_inode = root.stat().st_ino, pending.stat().st_ino
        intent = worker.checkpoint_intent().read_bytes()
        proof = (self.directory / worker.SSD_ROLLBACK_PROOF).read_bytes()

        switched = self._operational_cutover(journal)
        self.assertEqual(switched, journal)
        self.assertEqual(root.stat().st_ino, new_inode)
        self.assertEqual(prior.stat().st_ino, old_inode)
        self.assertFalse(pending.exists())
        self.assertEqual(runtime.read_bytes(), self.desired)
        self.assertEqual(worker.read_bundle_journal(ssd_recovery=True)['step'], 'DEPLOY')

        rolled = self._operational_cutover(switched, rollback=True)
        self.assertEqual(rolled['step'], 'ROLLBACK_DEPLOY')
        self.assertEqual(root.stat().st_ino, old_inode)
        self.assertEqual(pending.stat().st_ino, new_inode)
        self.assertFalse(prior.exists())
        self.assertEqual(runtime.read_bytes(), self.original)
        self.assertEqual(worker.read_bundle_journal(ssd_recovery=True), rolled)
        self.assertEqual(worker.checkpoint_intent().read_bytes(), intent)
        self.assertEqual((self.directory / worker.SSD_ROLLBACK_PROOF).read_bytes(), proof)
        self.assertEqual(self._operational_cutover(rolled, rollback=True), rolled)

    def test_operational_cutover_power_loss_after_first_rename(self):
        journal = self.record()
        self.publish_recovery_journal(journal)
        self.moved_generations('PREVIOUS_ACTIVE')
        root = Path(self.worker_config['compose_project_dir'])
        old_inode = root.stat().st_ino
        with mock.patch.object(worker, 'fsync_dir', side_effect=OSError('fixture power loss')):
            with self.assertRaisesRegex(OSError, 'fixture power loss'):
                self._operational_cutover(journal)
        self.assertFalse(root.exists())
        self.assertEqual((self.stage / 'previous').stat().st_ino, old_inode)
        self.assertEqual(worker.read_bundle_journal(ssd_recovery=True), journal)
        rolled = self._operational_cutover(journal, rollback=True)
        self.assertEqual(rolled['step'], 'ROLLBACK_DEPLOY')
        self.assertEqual(root.stat().st_ino, old_inode)
        self.assertEqual(Path(self.worker_config['runtime_env']).read_bytes(), self.original)

    def test_operational_cutover_rollback_before_runtime_switch(self):
        journal = self.record()
        self.publish_recovery_journal(journal)
        self.moved_generations('CANDIDATE_ACTIVE')
        root = Path(self.worker_config['compose_project_dir'])
        old_inode = (self.stage / 'previous').stat().st_ino
        self.assertEqual(Path(self.worker_config['runtime_env']).read_bytes(), self.original)
        rolled = self._operational_cutover(journal, rollback=True)
        self.assertEqual(rolled['step'], 'ROLLBACK_DEPLOY')
        self.assertEqual(root.stat().st_ino, old_inode)
        self.assertFalse((self.stage / 'previous').exists())

    def test_operational_cutover_lost_fence_never_moves_generation(self):
        journal = self.record()
        self.publish_recovery_journal(journal)
        self.moved_generations('PREVIOUS_ACTIVE')
        root = Path(self.worker_config['compose_project_dir'])
        inode = root.stat().st_ino
        original_journal = worker.journal_path().read_bytes()
        confirm = mock.Mock(side_effect=worker.Refusal('fixture writer fence lost'))
        with self.assertRaisesRegex(worker.Refusal, 'fixture writer fence lost'):
            self._operational_cutover(journal, confirm=confirm)
        self.assertEqual(root.stat().st_ino, inode)
        self.assertFalse((self.stage / 'previous').exists())
        self.assertEqual(worker.journal_path().read_bytes(), original_journal)
        self.assertEqual(Path(self.worker_config['runtime_env']).read_bytes(), self.original)

    def test_operational_cutover_database_boundary_refuses_before_fence(self):
        journal = self.record()
        journal['step'] = 'DATABASE'
        self.publish_recovery_journal(journal)
        raw = worker.journal_path().read_bytes()
        with mock.patch.object(worker, 'ssd_deployment_fence') as fence:
            with self.assertRaisesRegex(worker.Refusal, 'unsafe SSD automatic rollback boundary'):
                worker.transition_ssd_pre_database_deployment(
                    self.worker_config, mock.Mock(), b'key', journal,
                    self.descriptors, rollback=True)
            fence.assert_not_called()
        self.assertEqual(worker.journal_path().read_bytes(), raw)

    def test_operational_resume_restores_candidate_layout_before_restart_admission(self):
        from contextlib import nullcontext
        journal = self.record()
        self.publish_recovery_journal(journal)
        self.moved_generations('CANDIDATE_ACTIVE')
        root = Path(self.worker_config['compose_project_dir'])
        original_inode = (self.stage / 'previous').stat().st_ino
        runtime = Path(self.worker_config['runtime_env'])
        self.put(runtime, self.desired)

        def admit(config, deps, key, entry, descriptors, *, running):
            self.assertFalse(running)
            self.assertEqual(entry['step'], 'ROLLBACK_DEPLOY')
            self.assertEqual(root.stat().st_ino, original_inode)
            self.assertEqual(runtime.read_bytes(), self.original)
            self.assertEqual(worker.read_bundle_journal(ssd_recovery=True), entry)

        with mock.patch.object(
            worker, 'ssd_deployment_fence', return_value=nullcontext(mock.Mock()),
        ), mock.patch.object(worker, 'qualify_ssd_rollback_restart', side_effect=admit) as qualify:
            self.assertTrue(self.operational_publication_recovery(resume=True))
            qualify.assert_called_once()


    def test_operational_capture_defers_active_upload_without_touching_checkpoint(self):
        from contextlib import contextmanager
        worker.checkpoint_intent().unlink()
        validate = lambda *a, restore_timeout=None, **k: None

        original_loader = worker.load_signed_module

        def load_module(config, lock, name, **kwargs):
            fixtures = {
                'update-backup.py': {
                    'SSD_CHECKPOINT_TRANSACTION': 'fenced-sql-and-journal-v1',
                    'SSD_DRAIN_HANDOFF_PROTOCOL': 'ssd-drain-private-fd-v1',
                },
                'update-compatibility.py': {'check_applied_migrations': mock.Mock()},
                'update-db-checkpoint.py': {'validate': validate},
            }
            return fixtures[name] if name in fixtures else original_loader(config, lock, name, **kwargs)

        @contextmanager
        def busy(*_args):
            raise worker.SSDUpdateDrainBusy('fixture upload still running')
            yield

        with mock.patch.object(worker, '__homecloud_ssd_launcher_protocol__',
                               worker.SSD_LAUNCHER_PROTOCOL, create=True), \
                mock.patch.object(worker, 'active_channel', return_value='test'), \
                mock.patch.object(worker, 'load_signed_module', side_effect=load_module), \
                mock.patch.object(worker, 'cleanup_retention') as retention, \
                mock.patch.object(worker, 'cleanup_failed_retention') as failed_retention, \
                mock.patch.object(worker, 'verify_recovery_runtime', return_value=('fixture', 'id')), \
                mock.patch.object(worker, 'plan_update_resources', return_value={}), \
                mock.patch.object(worker, 'bind_ssd_drain_session', return_value=(None, None)), \
                mock.patch.object(worker, 'ssd_update_drain', side_effect=busy), \
                mock.patch.object(worker, 'checkpoint_call') as capture, \
                mock.patch.object(worker, 'compose') as compose, \
                mock.patch.object(worker, 'publish_status') as status:
            with self.assertRaises(worker.Refusal):
                worker.capture_and_activate(
                    self.worker_config, mock.Mock(), self.descriptors,
                    self.lock, self.lock, b'key', self.candidate_lock,
                    self.staged, {'db': 'fixture-db'})
            capture.assert_not_called()
            compose.assert_not_called()
            retention.assert_not_called()
            failed_retention.assert_not_called()
            self.assertEqual(status.call_args.args[1:3], ('STOP', 'PREPARATION'))
            self.assertEqual(status.call_args.args[4], 'SSD_UPLOADS_BUSY')
        self.assertFalse(worker.checkpoint_intent().exists())
        self.assertFalse(worker.journal_exists())

    def test_operational_release_capture_refuses_either_legacy_generation(self):
        worker.checkpoint_intent().unlink()
        for missing in (self.lock, self.candidate_lock):
            with self.subTest(missing=missing['manifest_sha256']):
                def module(config, lock, name, **options):
                    if name == 'update-backup.py':
                        return {'SSD_CHECKPOINT_TRANSACTION': 'fenced-sql-and-journal-v1',
                                'SSD_DRAIN_HANDOFF_PROTOCOL': worker.SSD_DRAIN_HANDOFF_PROTOCOL}
                    self.assertEqual(name, 'update-compatibility.py')
                    return {} if lock == missing else {
                        'SSD_RELEASE_BASELINE_PROTOCOL': worker.SSD_RELEASE_BASELINE_PROTOCOL}
                with mock.patch.object(worker, 'active_channel', return_value='release'), \
                        mock.patch.object(worker, 'configured_channel', return_value='release'), \
                        mock.patch.object(worker, 'read_upload_lifecycle_contract', return_value=self.contract()), \
                        mock.patch.object(worker, 'load_signed_module', side_effect=module), \
                        mock.patch.object(worker, '__homecloud_ssd_launcher_protocol__',
                                          worker.SSD_LAUNCHER_PROTOCOL, create=True), \
                        mock.patch.object(worker, 'publish_status'), \
                        mock.patch.object(worker, 'checkpoint_call') as capture, \
                        mock.patch.object(worker, 'execute_bound_ssd_forward_transaction') as advance:
                    with self.assertRaises(worker.Refusal):
                        worker.capture_and_activate(
                            self.worker_config, mock.Mock(), self.descriptors,
                            self.lock, self.lock, b'key', self.candidate_lock,
                            self.staged, {'db': 'fixture-db'}, ssd_forward=True)
                    capture.assert_not_called()
                    advance.assert_not_called()
                self.assertFalse(worker.checkpoint_intent().exists())

    def test_operational_capture_refuses_incompatible_permanent_launcher(self):
        worker.checkpoint_intent().unlink()
        with mock.patch.object(worker, '__homecloud_ssd_launcher_protocol__',
                               None, create=True), \
                mock.patch.object(worker, 'checkpoint_call') as capture, \
                mock.patch.object(worker, 'publish_status') as status:
            with self.assertRaisesRegex(worker.Refusal, 'update resource admission refused'):
                worker.capture_and_activate(
                    self.worker_config, mock.Mock(), self.descriptors,
                    self.lock, self.lock, b'key', self.candidate_lock,
                    self.staged, {'db': 'fixture-db'})
            capture.assert_not_called()
            self.assertEqual(status.call_args.args[1:3], ('STOP', 'PREPARATION'))
        self.assertFalse(worker.checkpoint_intent().exists())
        self.assertFalse(worker.journal_exists())








class UploadStageIntegrationTests(UploadLifecycleFixture):
    """Exercise the actual stage_release operational entry point."""

    def setUp(self):
        super().setUp()

        active = self.root / 'active'
        active.mkdir(mode=0o700)

        self.worker_config = worker.load_config()
        self.worker_config['compose_project_dir'] = str(active)

        runtime = Path(self.worker_config['runtime_env'])
        runtime.write_bytes(b'COMPOSE_PROJECT_NAME=fixture\n')
        runtime.chmod(0o600)

        sources = {
            path: 'f' * 64
            for path in worker.USER_DEPLOYMENT_PATHS + worker.UPGRADE_PATHS
        }

        self.installed = {
            'format': 'homecloud-ci-candidate-v1',
            'tag': 'v1.0.6',
            'commit': '1' * 40,
            'manifest_sha256': 'c' * 64,
            'repository': worker.REPOSITORY,
            'source_files': sources,
        }

        self.candidate = dict(
            self.installed,
            tag='v1.0.7',
            commit='2' * 40,
            manifest_sha256='a' * 64,
        )

        work = self.root / '.homecloud-updater'
        work.mkdir(mode=0o700)

        self.stage = work / self.candidate['manifest_sha256']
        self.stage.mkdir(mode=0o700)

        (self.stage / 'repo').mkdir(mode=0o700)

        self.entry = {
            'tag': self.candidate['tag'],
            'manifestSha256': self.candidate['manifest_sha256'],
        }

        self.deps = mock.Mock()
        self.key = b'fixture-key'

        self.installed_render = {
            'services': {'backend': {
                'image': 'previous',
                'environment': {},
            }},
        }

        self.candidate_render = {
            'services': {'backend': {
                'image': 'candidate',
                'environment': {},
            }},
        }

        self.refs = {'backend': 'candidate'}
        self.check_compose = mock.Mock(return_value=self.refs)
        self.check_migrations = mock.Mock(return_value=[])

        self.module = {
            'check_compose': self.check_compose,
            'check_migrations': self.check_migrations,
        }

        self.verify = mock.Mock(
            return_value=(self.candidate, b'fixture-payload'),
        )

        self.load_module = mock.Mock(return_value=self.module)
        self.write_runtime = mock.Mock()
        self.switch = mock.Mock()
        self.output = mock.Mock()
        self.policy = mock.Mock()

        replacements = {
            'active_channel': mock.Mock(return_value='release'),
            'verify_local_deployment': self.verify,
            'load_signed_module': self.load_module,
            'write_private_file': self.write_runtime,
            'switch_images': self.switch,
            'check_output': self.output,
            'verify_staged_share_policy': self.policy,
        }

        for name, value in replacements.items():
            guard = mock.patch.object(worker, name, value)
            guard.start()
            self.addCleanup(guard.stop)

    def set_renders(self, *renders):
        self.output.side_effect = [
            json.dumps(render) for render in renders
        ]

    def run_stage(self):
        return worker.stage_release(
            self.worker_config,
            self.deps,
            self.key,
            self.installed,
            self.installed,
            self.entry,
        )

    def test_stage_off_uses_verified_pair_and_legacy_compatibility(self):
        self.set_renders(
            self.installed_render, self.candidate_render,
            self.installed_render, self.candidate_render,
        )

        candidate, _, stage, staged, refs, appended = self.run_stage()

        self.assertEqual(candidate, self.candidate)
        self.assertEqual(stage, self.stage)
        self.assertEqual(refs, self.refs)
        self.assertEqual(appended, [])

        self.check_migrations.assert_called_once_with(
            self.installed, self.candidate,
        )

        self.check_compose.assert_called_once_with(
            self.installed_render,
            self.candidate_render,
            installed_root=self.worker_config['compose_project_dir'],
            candidate_root=staged['compose_project_dir'],
            installed_lock=self.installed,
            candidate_lock=self.candidate,
        )

        self.assertEqual(
            [call.args[2] for call in self.output.call_args_list],
            [
                worker.compose_command(
                    config, 'config', '--format', 'json',
                )
                for config in (
                    self.worker_config, staged,
                    self.worker_config, staged,
                )
            ],
        )

        self.policy.assert_not_called()

    def test_stage_on_stops_before_staging(self):
        self.write_inventory(dict(self.off, upload={}))

        with mock.patch.object(worker, 'update_work_dir') as work:
            with self.assertRaisesRegex(worker.Refusal, 'SSD ON'):
                self.run_stage()

            work.assert_not_called()

        self.verify.assert_not_called()
        self.write_runtime.assert_not_called()
        self.switch.assert_not_called()
        self.output.assert_not_called()
        self.check_compose.assert_not_called()

    def test_stage_on_refuses_candidate_without_signed_protocol_before_switch(self):
        source = {'mode': 'on', 'inventory_sha256': 'd' * 64}
        with mock.patch.object(worker, 'verify_recovery_runtime',
                               return_value=('homecloud-user', 'fixture')), \
                mock.patch.object(worker, 'require_qualified_ssd_update_source',
                                  return_value=source) as qualified:
            with self.assertRaisesRegex(worker.Refusal, 'does not support SSD-on updates'):
                worker.stage_release(
                    self.worker_config, self.deps, self.key,
                    self.installed, self.installed, self.entry,
                    qualified_ssd_source=source)
            qualified.assert_called_once()
        self.verify.assert_called_once()
        self.write_runtime.assert_not_called()
        self.switch.assert_not_called()
        self.output.assert_not_called()

    def test_stage_on_refuses_changed_source_before_creating_staging(self):
        with mock.patch.object(worker, 'verify_recovery_runtime',
                               return_value=('homecloud-user', 'fixture')), \
                mock.patch.object(worker, 'require_qualified_ssd_update_source',
                                  return_value={'mode': 'on', 'inventory_sha256': 'a' * 64}), \
                mock.patch.object(worker, 'update_work_dir') as work:
            with self.assertRaisesRegex(worker.Refusal, 'SSD stage authority changed'):
                worker.stage_release(
                    self.worker_config, self.deps, self.key,
                    self.installed, self.installed, self.entry,
                    qualified_ssd_source={'mode': 'on', 'inventory_sha256': 'b' * 64})
            work.assert_not_called()
        self.verify.assert_not_called()

    def test_stage_refuses_final_render_drift(self):
        changed = {
            'services': {'backend': {
                'image': 'unexpected',
                'environment': {},
            }},
        }

        self.set_renders(
            self.installed_render, self.candidate_render,
            self.installed_render, changed,
        )

        with self.assertRaisesRegex(
            worker.Refusal, 'prepared Compose pair changed',
        ):
            self.run_stage()

        self.check_compose.assert_not_called()

    def test_stage_refuses_inventory_drift(self):
        def output(config, deps, argv):
            if self.output.call_count == 3:
                self.write_inventory(dict(
                    self.off,
                    hdd={'data': '/fixture/changed-storage'},
                ))

            render = (
                self.installed_render
                if self.output.call_count % 2
                else self.candidate_render
            )

            return json.dumps(render)

        self.output.side_effect = output

        with self.assertRaisesRegex(
            worker.Refusal, 'upload contract changed',
        ):
            self.run_stage()

        self.check_compose.assert_not_called()

    def test_stage_preserves_share_policy_transition(self):
        source = {
            key: 'source' for key in worker.SHARE_POLICY_KEYS
        }

        target = {
            key: 'target' for key in worker.SHARE_POLICY_KEYS
        }

        self.installed_render['services']['backend']['environment'] = source
        self.candidate_render['services']['backend']['environment'] = source

        prepared = {
            'services': {'backend': {
                'image': 'candidate',
                'environment': target,
            }},
        }

        def prepare(
            config, deps, staged, candidate,
            installed_render, candidate_render, **options,
        ):
            self.assertEqual(installed_render, self.installed_render)
            self.assertEqual(candidate_render, self.candidate_render)

            staged['share_policy_transition_required'] = True
            staged['share_policy_source'] = source
            staged['share_policy_target'] = target

            return prepared

        self.policy.side_effect = prepare

        self.set_renders(
            self.installed_render, self.candidate_render,
            self.installed_render, prepared,
        )

        _, _, _, _, refs, _ = self.run_stage()

        self.assertEqual(refs, self.refs)
        self.policy.assert_called_once()
        self.check_compose.assert_called_once()

        self.assertEqual(
            self.check_compose.call_args.args,
            (self.installed_render, prepared),
        )

        options = self.check_compose.call_args.kwargs

        self.assertTrue(options['share_policy_verified'])
        self.assertTrue(options['bound_rollback_admission'])

        self.assertEqual(
            options['share_policy_transition'],
            (source, target),
        )




class SSDTransactionSignedRestoreImportTests(unittest.TestCase):
    def test_signed_window_resolves_transitive_restore_fence_without_ambient_module(self):
        import builtins
        import types
        from contextlib import nullcontext

        root = Path(__file__).resolve().parents[2]
        relatives = ('scripts/recovery_config.py', 'scripts/recovery_storage.py',
                     'scripts/restore_storage.py', 'deploy/user/update-backup.py')
        deployment = {'manifest_sha256': 'a' * 64, 'source_files': {
            name: hashlib.sha256((root / name).read_bytes()).hexdigest()
            for name in relatives}}
        config = {'compose_project_dir': str(root)}
        upload = {'mode': 'on'}
        inventory = ('1 0 8:1 / / rw - ext4 /dev/fixture rw\n'
                     '71 1 0:4 net:[4026532994] /run/docker/netns/test rw - nsfs nsfs rw\n'
                     '72 1 0:54 / /mnt/nas-alias rw - nfs4 10.77.0.1:/ rw,hard\n')
        private_prefix = '_homecloud_ssd_transaction_'
        ambient = types.ModuleType('restore_storage')
        ambient.mount_path = mock.Mock(side_effect=AssertionError('ambient restore module used'))
        old_environment = os.environ.copy()
        old_sys_path = list(sys.path)
        class ProbeFinished(Exception):
            pass

        def probe():
            storage = sys.modules[private_prefix + 'recovery_storage']
            self.assertEqual(storage.reference_blocked_mounts(inventory), {Path('/mnt/nas-alias')})
            restore = sys.modules[private_prefix + 'restore_storage']
            self.assertIs(restore.storage, storage)
            self.assertEqual(restore.mount_path('/mnt/has\\040space'), '/mnt/has space')
            raise ProbeFinished()

        def execute(source, namespace):
            builtins.exec(source, namespace)
            if namespace['__name__'] == private_prefix + 'recovery_config':
                # Stop at the first native-boundary call after all authentic
                # modules were loaded. Exercise the exact parser on signed code.
                namespace['load_config'] = probe

        with mock.patch.dict(sys.modules, {'restore_storage': ambient}), \
             mock.patch.object(worker, 'verify_ssd_rollback_locks'), \
             mock.patch.object(worker, 'verify_local_deployment', return_value=(deployment, b'lock')), \
             mock.patch.object(worker, 'read_installed_lock', return_value=(deployment, b'lock')), \
             mock.patch.object(worker, 'read_upload_lifecycle_contract', return_value=upload), \
             mock.patch.object(worker, 'verify_recovery_runtime', return_value=('fixture', 'id')), \
             mock.patch.object(worker, 'verify_deployment_directory'), \
             mock.patch.object(worker, 'verify_deployment_parents'), \
             mock.patch.object(worker, 'read_upload_config_bytes', side_effect=lambda path, *_: path.read_bytes()), \
             mock.patch.object(worker, 'recovery_handoff_descriptors', return_value=nullcontext((10, 11))), \
             mock.patch.object(worker, 'recovery_child_environment', return_value={}), \
             mock.patch.object(worker, '_nfs_profile_present', return_value=False), \
             mock.patch.object(worker, 'exec', side_effect=execute, create=True):
            with self.assertRaises(ProbeFinished):
                with worker.ssd_checkpoint_transaction_window(config, None, b'key', deployment,
                        deployment, (10, 11), 'b' * 64, upload):
                    self.fail('unexpected native transaction')
            self.assertIs(sys.modules['restore_storage'], ambient)
            ambient.mount_path.assert_not_called()
            self.assertTrue(all(private_prefix + name not in sys.modules for name in
                                ('recovery_config', 'recovery_storage', 'restore_storage', 'update_backup')))
            self.assertEqual(os.environ.copy(), old_environment)
            self.assertEqual(sys.path, old_sys_path)
            deployment['source_files']['scripts/restore_storage.py'] = '0' * 64
            with self.assertRaisesRegex(worker.Refusal, 'recovery source is not signed'):
                with worker.ssd_checkpoint_transaction_window(config, None, b'key', deployment,
                        deployment, (10, 11), 'b' * 64, upload):
                    self.fail('unexpected unsigned module execution')
            ambient.mount_path.assert_not_called()
            self.assertEqual(os.environ.copy(), old_environment)
            self.assertEqual(sys.path, old_sys_path)
            self.assertTrue(all(private_prefix + name not in sys.modules for name in
                                ('recovery_config', 'recovery_storage', 'restore_storage', 'update_backup')))

class UploadCheckpointDispatchTests(UploadLifecycleFixture):
    def dispatch(self, config, lock, action='capture', allow=False, handoff=None):
        return worker.checkpoint_call(
            config, b'fixture', lock, lock, (10, 11),
            'e' * 64, action, allow_ssd_capture=allow, drain_handoff=handoff)

    def test_checkpoint_off_preserves_legacy_handoff(self):
        contract, lock, config, capture, _ = self._checkpoint_dispatch_fixture()
        self.dispatch(config, lock)
        env = capture.call_args.args[2]
        self.assertNotIn('HOMECLOUD_RECOVERY_UPLOAD_CONTRACT', env)

    def test_checkpoint_on_requires_explicit_transaction_admission(self):
        contract, lock, config, capture, _ = self._checkpoint_dispatch_fixture()
        contract['mode'] = 'on'
        for action, allow in (('capture', False), ('recover', True)):
            with self.assertRaisesRegex(worker.Refusal, 'transaction is not admitted'):
                self.dispatch(config, lock, action, allow)
        worker.checkpoint_directory.assert_not_called()
        capture.assert_not_called()

    def test_checkpoint_on_binds_exact_contract_to_signed_helper(self):
        contract, lock, config, capture, _ = self._checkpoint_dispatch_fixture()
        contract.update(
            mode='on', override='/etc/homecloud/upload-ssd.compose.json',
            override_sha256='1' * 64, gate_sha256='2' * 64)
        def capture_bound(*args):
            intent, _ = worker.read_checkpoint_intent()
            self.assertEqual(intent, {
                'candidate': 'e' * 64, 'previous': lock['manifest_sha256'],
                'upload_contract': contract,
            })
            return {'backup_id': 'fixture'}
        capture.side_effect = capture_bound
        self.dispatch(config, lock, allow=True)
        env = capture.call_args.args[2]
        self.assertEqual(
            env['HOMECLOUD_RECOVERY_UPLOAD_CONTRACT'],
            worker.canonical(contract))
        self.assertEqual(worker.load_signed_module.call_args.args[2], 'recovery_config.py')
        self.assertEqual(worker.load_signed_module.call_args.kwargs['directory'], 'scripts')
        self.assertEqual(worker.read_upload_lifecycle_contract.call_count, 2)

    def test_checkpoint_on_refuses_old_helper_capability(self):
        contract, lock, config, capture, module = self._checkpoint_dispatch_fixture()
        contract['mode'] = 'on'
        module.pop('SSD_CHECKPOINT_HANDOFF')
        with self.assertRaisesRegex(worker.Refusal, 'lacks SSD checkpoint handoff'):
            self.dispatch(config, lock, allow=True)
        capture.assert_not_called()


    def test_checkpoint_on_refuses_foreign_intent_before_directory(self):
        contract, lock, config, capture, _ = self._checkpoint_dispatch_fixture()
        contract['mode'] = 'on'
        worker.write_private_file(worker.checkpoint_intent(),
                                  worker.canonical({
                                      'candidate': 'f' * 64,
                                      'previous': lock['manifest_sha256'],
                                  }).encode(), gid=worker.ROOT_GID)
        with self.assertRaisesRegex(worker.Refusal, 'capture intent mismatch'):
            self.dispatch(config, lock, allow=True)
        worker.checkpoint_directory.assert_not_called()
        capture.assert_not_called()

    def test_checkpoint_on_helper_failure_retains_bound_intent(self):
        contract, lock, config, capture, _ = self._checkpoint_dispatch_fixture()
        contract.update(
            mode='on', override='/etc/homecloud/upload-ssd.compose.json',
            override_sha256='1' * 64, gate_sha256='2' * 64)
        capture.side_effect = OSError('fixture interrupted helper')
        with self.assertRaisesRegex(OSError, 'interrupted helper'):
            self.dispatch(config, lock, allow=True)
        intent, _ = worker.read_checkpoint_intent()
        self.assertEqual(intent['upload_contract'], contract)
        self.assertFalse(worker.journal_exists())

    def test_checkpoint_off_refuses_bound_ssd_intent(self):
        contract, lock, config, capture, _ = self._checkpoint_dispatch_fixture()
        bound = dict(contract, mode='on', override='/etc/homecloud/upload-ssd.compose.json',
                     override_sha256='1' * 64, gate_sha256='2' * 64)
        worker.write_private_file(worker.checkpoint_intent(),
                                  worker.canonical({
                                      'candidate': 'e' * 64,
                                      'previous': lock['manifest_sha256'],
                                      'upload_contract': bound,
                                  }).encode(), gid=worker.ROOT_GID)
        with self.assertRaisesRegex(worker.Refusal, 'cannot use legacy handoff'):
            self.dispatch(config, lock)
        worker.checkpoint_directory.assert_not_called()
        capture.assert_not_called()


    def test_checkpoint_drain_decline_never_persists_intent(self):
        contract, lock, config, capture, module = self._checkpoint_dispatch_fixture()
        contract['mode'] = 'on'
        worker.checkpoint_intent().unlink()
        module['SSD_DRAIN_HANDOFF_PROTOCOL'] = worker.SSD_DRAIN_HANDOFF_PROTOCOL

        def decline(phase):
            self.assertEqual(phase, 'before-intent')
            self.assertFalse(worker.checkpoint_intent().exists())
            raise worker.SSDUpdateDrainBusy('still running')

        capture.side_effect = lambda *a, drain_handoff: drain_handoff('before-intent')
        with self.assertRaises(worker.SSDUpdateDrainBusy):
            self.dispatch(config, lock, allow=True, handoff=decline)
        self.assertFalse(worker.checkpoint_intent().exists())
        self.assertFalse(worker.journal_exists())

    def test_checkpoint_drain_records_contract_before_first_helper_mutation(self):
        contract, lock, config, capture, module = self._checkpoint_dispatch_fixture()
        contract.update(mode='on', override='/etc/homecloud/upload-ssd.compose.json',
                        override_sha256='1' * 64, gate_sha256='2' * 64)
        worker.checkpoint_intent().unlink()
        module['SSD_DRAIN_HANDOFF_PROTOCOL'] = worker.SSD_DRAIN_HANDOFF_PROTOCOL
        phases = []

        def confirm(phase):
            phases.append(phase)
            if phase == 'before-intent':
                self.assertFalse(worker.checkpoint_intent().exists())
            else:
                self.assertEqual(worker.read_checkpoint_intent()[0]['upload_contract'], contract)

        def capture_bound(*_args, drain_handoff):
            drain_handoff('before-intent')
            self.assertEqual(worker.read_checkpoint_intent()[0]['upload_contract'], contract)
            drain_handoff('before-stop')
            drain_handoff('writers-fenced')
            return {'backup_id': 'fixture'}
        capture.side_effect = capture_bound
        self.dispatch(config, lock, allow=True, handoff=confirm)
        self.assertEqual(phases, ['before-intent', 'before-stop', 'writers-fenced'])

    def test_checkpoint_on_preserves_prebound_intent(self):
        contract, lock, config, capture, _ = self._checkpoint_dispatch_fixture()
        contract.update(
            mode='on', override='/etc/homecloud/upload-ssd.compose.json',
            override_sha256='1' * 64, gate_sha256='2' * 64)
        raw = worker.canonical({
            'candidate': 'e' * 64, 'previous': lock['manifest_sha256'],
            'upload_contract': contract,
        }).encode()
        worker.write_private_file(worker.checkpoint_intent(), raw, gid=worker.ROOT_GID)
        inode = worker.checkpoint_intent().stat().st_ino
        self.dispatch(config, lock, allow=True)
        capture.assert_called_once()
        self.assertEqual(worker.checkpoint_intent().stat().st_ino, inode)
        self.assertEqual(worker.checkpoint_intent().read_bytes(), raw)




class SSDUpdateDrainAdmissionTests(unittest.TestCase):
    def setUp(self):
        self.elapsed = 0
        self.session = mock.MagicMock()
        self.session.try_acquire.return_value = True
        self.session.writer_state.return_value = "idle"
        self.runtime = mock.Mock()

    def sleep(self, seconds):
        self.elapsed += seconds

    def window(self):
        return worker.ssd_update_drain(
            lambda _deadline: self.session, self.runtime, timeout=3, interval=1,
            monotonic=lambda: self.elapsed, sleep=self.sleep)

    def test_only_append_checkpoint_gets_bounded_extended_drain(self):
        self.assertEqual(worker.checkpoint_drain_options(None), {})
        self.assertEqual(worker.checkpoint_drain_options({'backend': {}}), {})
        options = worker.checkpoint_drain_options({'append_writer': {}})
        self.assertEqual(options, {'timeout': 120})
        with worker.ssd_update_drain(lambda _deadline: self.session, self.runtime,
                                     monotonic=lambda: self.elapsed, sleep=self.sleep,
                                     **options) as confirm:
            self.elapsed = 61
            confirm()
            self.elapsed = 119
            confirm()
            self.elapsed = 120
            with self.assertRaises(worker.SSDUpdateDrainBusy):
                confirm()
        self.session.close.assert_called_once()

    def test_waits_for_active_work_and_keeps_admission_closed_through_handoff(self):
        self.session.try_acquire.side_effect = [False, True]
        self.session.writer_state.side_effect = ["busy", "idle", "idle"]
        with self.window() as confirm:
            self.assertEqual(self.elapsed, 2)
            self.session.close.assert_not_called()
            confirm()
            self.session.confirm.assert_called()
        self.session.close.assert_called_once()

    def test_busy_times_out_without_yielding_and_releases_the_session(self):
        self.session.writer_state.return_value = "busy"
        with self.assertRaises(worker.SSDUpdateDrainBusy):
            with self.window():
                self.fail("must not start the handoff while uploads are active")
        self.assertEqual(self.elapsed, 3)
        self.session.close.assert_called_once()

    def test_untrusted_or_changed_authority_is_not_treated_as_idle(self):
        for state in (None, "other"):
            with self.subTest(state=state):
                self.session.writer_state.return_value = state
                with self.assertRaises(worker.Refusal):
                    with self.window():
                        self.fail("unknown state must fail closed")
        self.assertEqual(self.session.close.call_count, 2)

    def test_disconnect_before_handoff_fails_closed_and_cleans_up(self):
        with self.assertRaises(worker.Refusal):
            with self.window() as confirm:
                self.session.confirm.side_effect = worker.Refusal("lost dedicated session")
                confirm()
                self.fail("must not pass the handoff after a disconnect")
        self.session.close.assert_called_once()

    def test_idle_response_at_deadline_does_not_authorize_handoff(self):
        def late_idle(_deadline):
            self.elapsed = 3
            return "idle"
        self.session.writer_state.side_effect = late_idle
        with self.assertRaises(worker.SSDUpdateDrainBusy):
            with self.window():
                self.fail("a late empty result cannot authorize the handoff")
        self.session.close.assert_called_once()


class SSDUpdateSourceAdmissionTests(unittest.TestCase):
    def setUp(self):
        self.lock = {'manifest_sha256': 'a' * 64}
        self.config = {'compose_project_dir': '/signed'}
        self.receipt = {'mode': 'on'}
        self.evidence = {'manifest_sha256': 'a' * 64, 'upload': self.receipt}
        self.compatibility = {'SSD_UPDATE_SOURCE_PROTOCOL': 'homecloud-ssd-update-source-v1',
                              'SSD_RELEASE_BASELINE_PROTOCOL': worker.SSD_RELEASE_BASELINE_PROTOCOL}
        self.helper = {'SSD_DRAIN_HANDOFF_PROTOCOL': 'ssd-drain-private-fd-v1',
                       'SSD_CHECKPOINT_TRANSACTION': 'fenced-sql-and-journal-v1'}

    def admission(self, *, launcher='homecloud-ssd-bound-worker-v2', lock=None):
        def signed(*args, **kwargs):
            return {'update-compatibility.py': self.compatibility,
                    'update-backup.py': self.helper}[args[2]]
        with mock.patch.object(worker, '__homecloud_ssd_launcher_protocol__', launcher, create=True), \
                mock.patch.object(worker, 'load_signed_module', side_effect=signed), \
                mock.patch.object(worker, 'require_bound_runtime_launcher') as verify_launcher, \
                mock.patch.object(worker, 'read_upload_lifecycle_contract', return_value=self.receipt), \
                mock.patch.object(worker, 'qualify_upload_runtime', return_value=self.evidence) as verify_runtime:
            try:
                return worker.require_qualified_ssd_update_source(
                    self.config, None, self.lock if lock is None else lock,
                    self.lock, 'homecloud-user')
            finally:
                self.verify_runtime = verify_runtime
                self.verify_launcher = verify_launcher

    def test_exact_signed_source_gate_then_live_runtime_proof(self):
        self.assertEqual(self.admission(), self.receipt)
        self.verify_launcher.assert_called_once_with(self.config, self.lock)
        self.verify_runtime.assert_called_once_with(
            self.config, None, self.lock, 'homecloud-user', expected_receipt=self.receipt)

    def test_legacy_release_cannot_arm_while_same_test_protocol_is_unchanged(self):
        self.compatibility.pop('SSD_RELEASE_BASELINE_PROTOCOL')
        with self.assertRaisesRegex(worker.Refusal, 'RELEASE SSD baseline'):
            self.admission()
        self.verify_runtime.assert_not_called()
        self.config['channel'] = 'test'
        self.assertEqual(self.admission(), self.receipt)

    def test_rejects_mismatched_deployment_or_launcher_before_runtime(self):
        for options in ({'launcher': None}, {'lock': {'manifest_sha256': 'b' * 64}}):
            with self.subTest(options=options), self.assertRaises(worker.Refusal):
                self.admission(**options)
            self.verify_runtime.assert_not_called()

    def test_refuses_older_signed_source_and_helper_without_falling_back(self):
        for mapping in (self.compatibility, self.helper):
            with self.subTest(mapping=mapping.copy()):
                original = mapping.copy()
                mapping.clear()
                try:
                    with self.assertRaises(worker.Refusal):
                        self.admission()
                    self.verify_runtime.assert_not_called()
                finally:
                    mapping.update(original)

    def test_rejects_drift_that_changes_the_runtime_upload_contract(self):
        self.evidence['upload'] = {'mode': 'off'}
        with self.assertRaises(worker.Refusal):
            self.admission()


class SSDDrainRuntimeBindingTests(unittest.TestCase):
    def setUp(self):
        self.config = {"docker_config": "/etc/homecloud/docker",
                       "compose_project_dir": "/srv/homecloud",
                       "runtime_env": "/etc/homecloud/runtime.env"}
        self.installed = {"manifest_sha256": "a" * 64}
        self.upload = {"mode": "on"}
        self.evidence = {
            "manifest_sha256": self.installed["manifest_sha256"],
            "upload": self.upload,
            "project": "homecloud-user",
            "runtime_sha256": "e" * 64,
            "containers": {"db": {"container_id": "b" * 64},
                           "backend": {"container_id": "c" * 64}},
        }

    def binding(self):
        return worker.bind_ssd_drain_session(
            self.config, None, self.installed, "homecloud-user", self.upload)

    def test_exact_verified_container_argv_and_sanitized_environment(self):
        with mock.patch.object(worker, "qualify_upload_runtime",
                               return_value=self.evidence) as qualify, \
                mock.patch.object(worker, "SSDDrainPostgresSession") as transport:
            open_session, confirm_runtime = self.binding()
            confirm_runtime()
            result = open_session(18)
            self.assertIs(result, transport.return_value)
            self.assertEqual(qualify.call_args.kwargs,
                             {"roles": ("db", "backend"), "expected_receipt": self.upload})
            argv, env, deadline = transport.call_args.args
            self.assertEqual(argv[:7], ["docker", "--config", self.config["docker_config"],
                                       "--host", "unix:///var/run/docker.sock", "exec", "-i"])
            self.assertEqual(argv[7], "b" * 64)
            self.assertIn("psql -X -Atqw -v ON_ERROR_STOP=1 -h /var/run/postgresql", argv[-1])
            self.assertIn("exec env -i", argv[-1])
            self.assertEqual(env, {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root"})
            self.assertEqual(deadline, 18)

    def test_refuses_changed_database_or_backend_before_exec_and_handoff(self):
        for role in ("db", "backend"):
            new = dict(self.evidence, containers={**self.evidence["containers"],
                       role: {"container_id": "d" * 64}})
            with self.subTest(role=role), \
                    mock.patch.object(worker, "qualify_upload_runtime",
                                      side_effect=[self.evidence, new]), \
                    mock.patch.object(worker, "SSDDrainPostgresSession") as transport:
                open_session, _confirm_runtime = self.binding()
                with self.assertRaises(worker.Refusal):
                    open_session(18)
                transport.assert_not_called()

    def test_refuses_non_container_or_wrong_project(self):
        for update in ({"project": "other"}, {"containers": {
                "db": {"container_id": "db"}, "backend": {"container_id": "c" * 64}}}):
            with self.subTest(update=update), mock.patch.object(
                    worker, "qualify_upload_runtime", return_value={**self.evidence, **update}):
                with self.assertRaises(worker.Refusal):
                    self.binding()


class SSDDrainPostgresTransportTests(unittest.TestCase):
    def peer(self, body):
        import time
        return worker.SSDDrainPostgresSession(
            [sys.executable, "-u", "-c", body], {}, time.monotonic() + 2)

    def test_exact_connection_protocol_and_cleanup(self):
        import time
        body = """import sys
for line in sys.stdin:
    if line.startswith("SET "):
        continue
    if "pg_try_advisory_lock" in line:
        print("t")
    elif "pg_locks" in line:
        print("t")
    else:
        print("idle")
"""
        session = self.peer(body)
        try:
            deadline = time.monotonic() + 2
            with self.assertRaises(worker.Refusal):
                session.writer_state(deadline)
            self.assertIs(session.try_acquire(deadline), True)
            self.assertEqual(session.writer_state(deadline), "idle")
            session.confirm(deadline)
            with self.assertRaises(worker.Refusal):
                session.try_acquire(deadline)
        finally:
            session.close()
        self.assertIsNotNone(session.process.poll())

    def test_bad_output_lost_lock_and_timeout_are_not_idle(self):
        import time
        for response in ("f", "more than one answer\nextra"):
            with self.subTest(response=response):
                session = self.peer(
                    "import sys\nfor l in sys.stdin:\n"
                    " if l.startswith('SET '): continue\n"
                    " print('t' if 'pg_try_advisory_lock' in l else " + repr(response) + ")\n")
                try:
                    deadline = time.monotonic() + 2
                    self.assertIs(session.try_acquire(deadline), True)
                    with self.assertRaises(worker.Refusal):
                        session.confirm(deadline)
                finally:
                    session.close()
        session = self.peer("import time; time.sleep(20)")
        try:
            with self.assertRaises(worker.Refusal):
                session.try_acquire(time.monotonic() + 0.1)
        finally:
            session.close()
        self.assertIsNotNone(session.process.poll())


class ManualSSDAdmissionTests(unittest.TestCase):
    def exercise(self, channel='release', external=True, *, queued=False, late=False, browser_mode=False,
                 digest_changed=False, installed_changed=False, probe_bad=False, action=None, signed_drift=False):
        from contextlib import ExitStack, nullcontext
        with tempfile.TemporaryDirectory() as work, ExitStack() as stack:
            root = Path(work).resolve()
            inbox = root/'inbox'; inbox.mkdir()
            if queued:
                (inbox/'request.json').touch()
            config = {'channel':channel,'compose_project_dir':str(root), 'runtime_env':'/etc/homecloud/runtime.env'}
            lock = {'commit':'1'*40,'manifest_sha256':'2'*64}
            upload = {'mode':'on','inventory_sha256':'3'*64,'override':'/etc/homecloud/upload-ssd.compose.json',
                      'override_sha256':'4'*64,'gate_sha256':'5'*64}
            approved = {'path':'/etc/homecloud/external-libraries.compose.json',
                        'authority_sha256':'6'*64,'sha256':'7'*64,'ssd':upload,
                        'backend':{'environment':{'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES':'[{"key":"disk"}]'}}} if external else None
            expected = {'format':'homecloud-manual-ssd-admission-v1','channel':channel,
                        'manifest_sha256':lock['manifest_sha256'],'external_profile':external}
            descriptors = (8,9)
            inherited = (11,12)
            probe_response = dict(expected,channel='foreign') if probe_bad else expected
            mocks = {}
            def fake(name, **kwargs):
                mocks[name] = stack.enter_context(mock.patch.object(worker,name,**kwargs))
                return mocks[name]
            stack.enter_context(mock.patch.object(worker.sys,'platform','linux'))
            stack.enter_context(mock.patch.object(worker.os,'geteuid',return_value=0))
            stack.enter_context(mock.patch.object(worker,'BASE_DIR',root))
            stack.enter_context(mock.patch.object(worker,'__homecloud_ssd_launcher_protocol__',
                                                  worker.SSD_LAUNCHER_PROTOCOL if not browser_mode else 'missing',create=True))
            for key, value in {
                'acquire_operation_locks':descriptors, 'release_operation_locks':None,
                'verify_ssd_rollback_locks':None, 'assert_no_foreign_operation':None,
                'journal_exists':False, 'load_config':config, 'load_public_key':b'verified-key',
                'verify_local_deployment':(lock,b'signed'), 'read_installed_lock':
                    (lock,b'other' if installed_changed else b'signed'),
                'require_bound_runtime_launcher':None, 'active_channel':channel,
                'read_upload_lifecycle_contract':upload,
                'qualified_external_compose':approved,
                'qualify_upload_runtime':{'runtime':'exact'},
                'load_signed_module':{'read':'actual'},
                'check_applied_history':None, 'recovery_handoff_descriptors':nullcontext(inherited),
            }.items():
                fake(key,return_value=value)
            fake('verify_recovery_runtime',side_effect=[
                ('hc-recovery','a'*64),('hc-recovery','b'*64 if digest_changed else 'a'*64)])
            if late:
                mocks['qualified_external_compose'].side_effect=[approved,dict(approved,sha256='8'*64)]
            probe = fake('run_manual_ssd_recovery_admission_probe',return_value=probe_response,create=True)
            deps=object()
            if action is not None:
                generation = None if action == 'backup' else 'hc_20261222T010203Z_1234567890abcdef'
                with worker.manual_ssd_recovery_window(deps, action=action, generation=generation) as window:
                    intent = json.loads(window.environment['HOMECLOUD_RECOVERY_MANUAL_SSD_INTENT'])
                    self.assertEqual((intent['action'], intent['generation']), (action, generation))
                    self.assertEqual(window.descriptors, inherited)
                    mocks['release_operation_locks'].assert_not_called()
                    if signed_drift:
                        mocks['verify_local_deployment'].return_value = (lock, b'different')
                        with self.assertRaises(worker.Refusal):
                            window.verify_readiness()
                    else:
                        window.verify_readiness()
                with self.assertRaises(worker.Refusal):
                    window.verify_readiness()
                mocks['release_operation_locks'].assert_called_once_with(descriptors)
                probe.assert_not_called()
                return
            if queued or browser_mode or digest_changed or installed_changed or probe_bad or late:
                with self.assertRaises(worker.Refusal):
                    worker.manual_ssd_recovery_admission(deps)
                if queued or browser_mode or installed_changed:
                    probe.assert_not_called()
            else:
                result=worker.manual_ssd_recovery_admission(deps)
                self.assertEqual(result['channel'],channel)
                self.assertEqual(result['ssd_mode'],'on')
                self.assertEqual(result['external_profile'],external)
                mocks['verify_recovery_runtime'].assert_called_with(config,b'verified-key',signed_updates=True)
                probe.assert_called_once()
                arguments=probe.call_args.args
                self.assertEqual(arguments[1],inherited)
                environment = arguments[0]
                self.assertNotIn('HOMECLOUD_UPDATE_CHECKPOINT_DIR',environment)
                self.assertNotIn('HOMECLOUD_RECOVERY_UPLOAD_CONTRACT',environment)
                intent=json.loads(environment['HOMECLOUD_RECOVERY_MANUAL_SSD_INTENT'])
                self.assertEqual((intent['action'],intent['generation'],intent['channel']),('admission',None,channel))
                self.assertEqual(intent['upload_contract'],upload)
                self.assertEqual(intent['external'],
                                 {'overlay_sha256':approved['sha256'],'authority_sha256':approved['authority_sha256']}
                                 if approved else None)
                self.assertEqual(mocks['qualify_upload_runtime'].call_count,2)
                mocks['check_applied_history'].assert_called_once_with(config,deps,{'read':'actual'},lock,upload_receipt=upload)
            if browser_mode:
                mocks['acquire_operation_locks'].assert_not_called()
            else:
                mocks['release_operation_locks'].assert_called_once_with(descriptors)

    def test_typed_window_holds_both_locks_and_detects_signed_drift(self):
        for action in ('backup', 'validate', 'restore'):
            for drift in (False, True):
                with self.subTest(action=action, drift=drift):
                    self.exercise(action=action, signed_drift=drift)

    def test_typed_window_refuses_stage_or_generation_mismatch_before_locks(self):
        for action, generation in (('backup', 'hc_20261222T010203Z_1234567890abcdef'),
                                   ('validate', None), ('restore', '../bad'), ('unknown', None)):
            with self.subTest(action=action), mock.patch.object(worker, 'acquire_operation_locks') as locks:
                with self.assertRaises(worker.Refusal):
                    with worker.manual_ssd_recovery_window(object(), action=action, generation=generation):
                        self.fail('unexpected admission')
                locks.assert_not_called()

    def test_signed_release_and_test_same_fenced_read_only_paths(self):
        for channel in ('release','test'):
            for external in (True,False):
                with self.subTest(channel=channel,external=external):
                    self.exercise(channel,external)

    def test_busy_unsigned_and_stale_physical_runtime_fail_closed(self):
        for failure in ('queued','browser_mode','digest_changed','installed_changed','probe_bad','late'):
            with self.subTest(failure=failure):
                self.exercise(**{failure:True})

    def test_stock_route_changes_only_for_verified_signed_ssd_runtime(self):
        deps=object()
        with mock.patch.object(worker,'signed_ssd_lifecycle_channel',return_value='release'), \
             mock.patch.object(worker,'manual_ssd_recovery_admission',return_value={'sentinel':1},create=True) as manual, \
             mock.patch.object(worker,'recovery_operation_window') as legacy:
            self.assertEqual(worker.recovery_admission(deps),{'sentinel':1})
            manual.assert_called_once_with(deps)
            legacy.assert_not_called()



class OrdinaryArtifactInspectionTests(unittest.TestCase):
    def setUp(self):
        from contextlib import contextmanager
        self.generation='hc_20261222T123456Z_'+'a'*16
        self.identity={'channel':'test','manifest_sha256':'5'*64}
        self.environment={'HOMECLOUD_RECOVERY_ROOT':'/opt/homecloud','marker':'fixture'}
        self.receipt={'format':'homecloud-ordinary-archive-inspection-v1','channel':'test',
                      'manifest_sha256':'5'*64,'generation':self.generation,
                      'application_members':4,'verified_sources':2,'sql_validated':False}
        self.events=[]
        self.refuse_at=None

        @contextmanager
        def admitted(deps, *, action, generation):
            self.assertEqual((action,generation),('validate',self.generation))
            self.events.append('acquire')
            def readiness():
                self.events.append('readiness')
                if self.events.count('readiness')==self.refuse_at: raise worker.Refusal('drift')
            try:
                yield worker.ManualSSDRecoveryWindow(self.identity,True,self.environment,(11,12),readiness)
            finally:
                self.events.append('release')
        self.admitted=admitted

    def inspect(self):
        def probe(*args):
            self.assertEqual(args,(self.environment,(11,12),self.generation))
            self.events.append('probe')
            return self.receipt
        with mock.patch.object(worker,'manual_ssd_recovery_window',side_effect=self.admitted), \
             mock.patch.object(worker,'run_ordinary_archive_inspection_probe',side_effect=probe,create=True):
            return worker.ordinary_archive_inspection(object(),self.generation)

    def test_exact_signed_artifact_only_receipt_and_readiness_with_locks(self):
        self.assertEqual(self.inspect(),self.receipt)
        self.assertEqual(self.events,['acquire','readiness','probe','readiness','release'])

    def test_foreign_or_claimed_sql_ready_receipt_and_drift_never_pass(self):
        original=self.receipt.copy()
        for key,value in [('generation','hc_20261222T123456Z_'+'b'*16),
                          ('channel','release'),('manifest_sha256','8'*64),('sql_validated',True),
                          ('application_members',3),('verified_sources',0),('verified_sources',True)]:
            self.receipt={**original,key:value}
            self.events.clear()
            with self.subTest(key=key,value=value),self.assertRaises(worker.Refusal): self.inspect()
            self.assertEqual(self.events[-1],'release')
        self.receipt=original
        self.events.clear()
        self.refuse_at=1
        with self.assertRaises(worker.Refusal): self.inspect()
        self.assertEqual(self.events,['acquire','readiness','release'])
        self.events.clear()
        self.refuse_at=2
        with self.assertRaises(worker.Refusal): self.inspect()
        self.assertEqual(self.events,['acquire','readiness','probe','readiness','release'])

    def test_new_mode_does_not_dispatch_legacy_validate_restore_or_backup(self):
        with mock.patch.object(worker,'ordinary_archive_inspection',return_value=self.receipt,create=True) as inspect, \
             mock.patch.object(worker,'run_user_recovery') as mutation, mock.patch('builtins.print') as output:
            worker.main(['recovery-inspect',self.generation],deps=object())
            inspect.assert_called_once()
            self.assertEqual(inspect.call_args.args[1],self.generation)
            mutation.assert_not_called()
            self.assertEqual(json.loads(output.call_args.args[0]),self.receipt)



    def test_native_validation_cannot_promote_an_archive_only_receipt(self):
        with mock.patch.object(worker,'manual_ssd_recovery_window',side_effect=self.admitted), \
             mock.patch.object(worker,'run_ordinary_archive_inspection_probe',return_value=self.receipt):
            with self.assertRaises(worker.Refusal):
                worker.ordinary_archive_validation(object(),self.generation)
        native = {**self.receipt,'format':'homecloud-ordinary-archive-validation-v1','sql_validated':True}
        with mock.patch.object(worker,'manual_ssd_recovery_window',side_effect=self.admitted), \
             mock.patch.object(worker,'run_ordinary_archive_inspection_probe',return_value=native) as probe:
            self.assertEqual(worker.ordinary_archive_validation(object(),self.generation),native)
            probe.assert_called_once_with(self.environment,(11,12),self.generation,validate_sql=True)

    def test_manual_validate_routes_only_signed_ssd_on_to_isolated_replay(self):
        for on in (True,False):
            with self.subTest(on=on), \
                 mock.patch.object(worker,'signed_ssd_lifecycle_channel',return_value='test' if on else None), \
                 mock.patch.object(worker,'ordinary_archive_validation',return_value=self.receipt,create=True) as native, \
                 mock.patch.object(worker,'run_user_recovery',return_value={}) as legacy, mock.patch('builtins.print'):
                worker.main(['recovery-validate',self.generation],deps=object())
                self.assertEqual(native.call_count,int(on))
                self.assertEqual(legacy.call_count,int(not on))
                if on: self.assertEqual(native.call_args.args[1],self.generation)



class OrdinarySSDWriterDrainTests(unittest.TestCase):
    def prepare(self, *, post_failure=False):
        events=[]
        class Session:
            def try_acquire(self,deadline):
                events.append('pg-acquired'); return True
            def confirm(self,deadline):
                events.append('pg-still-held')
            def writer_state(self,deadline):
                events.append('pg-idle'); return 'idle'
            def close(self):
                events.append('pg-closed')
        def open_session(deadline):
            events.append('pg-open'); return Session()
        def verify_runtime():
            if 'owned-stopped' in events:
                self.fail('running backend was queried after writer shutdown')
            events.append('runtime')
        def verify(phase):
            events.append(phase)
            if post_failure and phase=='owned-stopped':
                raise worker.Refusal('owned writer fence changed')
        return events,open_session,verify_runtime,verify

    def run_scope(self,*args,**kwargs):
        return worker.ordinary_ssd_writer_drain(*args,action='backup',generation=None,**kwargs)

    def test_drain_starts_lazily_and_transfers_only_after_owned_stopped_fence(self):
        events,opener,runtime,verify=self.prepare()
        with self.run_scope(opener,runtime,verify) as phase:
            self.assertEqual(events,[])
            phase('before-intent')
            self.assertIn('pg-acquired',events)
            self.assertNotIn('owned-pre-stop',events)
            phase('before-stop')
            self.assertIn('owned-pre-stop',events)
            self.assertNotIn('pg-closed',events)
            phase('writers-fenced')
            self.assertEqual(events[-5:],['owned-stopped','pg-still-held','pg-idle','owned-stopped','pg-closed'])
        self.assertEqual(events.count('pg-closed'),1)
        with self.assertRaises(worker.Refusal): phase('writers-fenced')

    def test_append_retirement_holds_lease_and_fourth_phase_restarts_under_owned_inhibit(self):
        events,opener,runtime,verify=self.prepare()
        def retire(confirm_idle):
            self.assertNotIn('pg-closed',events)
            self.assertEqual(events.count('owned-pre-stop'),1)
            confirm_idle()
            events.append('retire')
        def restart():
            self.assertIn('retire',events)
            self.assertEqual(events.count('pg-closed'),1)
            self.assertEqual(events[-1],'owned-before-restart')
            events.append('restart')
        with self.run_scope(opener,runtime,verify,retire_append=retire,restart_append=restart) as phase:
            phase('before-intent');phase('before-stop');phase('writers-fenced')
            self.assertNotIn('restart',events)
            phase('before-restart')
            self.assertEqual(events[-3:],['owned-before-restart','restart','owned-before-restart'])
        self.assertEqual(events.count('retire'),1)
        self.assertEqual(events.count('restart'),1)
        with self.assertRaises(worker.Refusal):phase('before-restart')

    def test_append_retirement_refusal_never_acknowledges_capture_or_restarts(self):
        events,opener,runtime,verify=self.prepare()
        def refuse(confirm_idle):
            confirm_idle();raise worker.Refusal('unproved retirement')
        with self.assertRaisesRegex(worker.Refusal,'unproved retirement'):
            with self.run_scope(opener,runtime,verify,retire_append=refuse,restart_append=lambda:events.append('restart')) as phase:
                phase('before-intent');phase('before-stop');phase('writers-fenced')
        self.assertNotIn('owned-stopped',events)
        self.assertNotIn('restart',events)
        self.assertEqual(events.count('pg-closed'),1)

    def test_early_return_or_invalid_phase_refuses_and_drops_only_own_session(self):
        for rejected in ('early','out-of-order','duplicate'):
            events,opener,runtime,verify=self.prepare()
            with self.subTest(rejected=rejected),self.assertRaises(worker.Refusal):
                with self.run_scope(opener,runtime,verify) as phase:
                    if rejected!='out-of-order': phase('before-intent')
                    if rejected=='out-of-order': phase('before-stop')
                    elif rejected=='duplicate': phase('before-intent')
            self.assertEqual(events.count('pg-closed'),int(rejected!='out-of-order'))
            self.assertNotIn('owned-stopped',events)

    def test_lost_owned_writer_fence_does_not_authorize_capture(self):
        events,opener,runtime,verify=self.prepare(post_failure=True)
        with self.assertRaisesRegex(worker.Refusal,'owned writer fence changed'):
            with self.run_scope(opener,runtime,verify) as phase:
                phase('before-intent')
                phase('before-stop')
                phase('writers-fenced')
                self.fail('capture survived owned writer fence failure')
        self.assertEqual(events[-2:],['owned-stopped','pg-closed'])



class OrdinarySourceExportTests(unittest.TestCase):
    def setUp(self):
        from contextlib import contextmanager
        self.environment={'HOMECLOUD_RECOVERY_ROOT':'/opt/homecloud','fixture':'signed'}
        self.receipt={'format':'homecloud-ordinary-source-export-v1','channel':'test','manifest_sha256':'5'*64,
                      'source_key':'photos','generation':'hc_20261222T123456Z_'+'a'*16,'offsite_verified':True}
        self.events=[]
        @contextmanager
        def admitted(deps, *, action, generation=None):
            self.assertEqual((action,generation),('backup',None))
            def readiness():
                self.events.append('ready')
            try:
                yield worker.ManualSSDRecoveryWindow({'channel':'test','manifest_sha256':'5'*64},
                    True,self.environment,(11,12),readiness)
            finally:
                self.events.append('release')
        self.admitted=admitted

    def export(self, key='photos'):
        def generated(*args):
            self.assertEqual(args,(self.environment,(11,12),'photos'))
            self.events.append('signed child')
            return self.receipt
        with mock.patch.object(worker,'manual_ssd_recovery_window',side_effect=self.admitted), \
             mock.patch.object(worker,'run_ordinary_source_export_probe',side_effect=generated,create=True):
            return worker.ordinary_source_export(object(),key)

    def test_exact_independent_source_export_separate_from_app_backup(self):
        self.assertEqual(self.export(),self.receipt)
        self.assertEqual(self.events,['ready','signed child','ready','release'])
        with mock.patch.object(worker,'ordinary_source_export',return_value=self.receipt) as export, \
             mock.patch.object(worker,'run_user_recovery') as application, mock.patch('builtins.print'):
            worker.main(['recovery-export-source','photos'],deps=object())
            export.assert_called_once()
            self.assertEqual(export.call_args.args[1],'photos')
            application.assert_not_called()

    def test_invalid_key_generation_or_unverified_export_refuses(self):
        with self.assertRaises(worker.Refusal): self.export('../../filesystem')
        self.assertEqual(self.events,[])
        good=self.receipt
        for changes in ({'source_key':'elsewhere'},{'generation':'../outside'},{'channel':'release'},
                        {'offsite_verified':False},{'offsite_verified':1},{'database_backed_up':True}):
            self.receipt={**good,**changes}
            with self.subTest(changes=changes),self.assertRaises(worker.Refusal): self.export()
            self.assertEqual(self.events[-1],'release')



class OrdinaryApplicationBackupTests(unittest.TestCase):
    def setUp(self):
        from contextlib import contextmanager
        self.environment={'fixture':'signed child environment'}
        self.receipt={'format':'homecloud-ordinary-archive-backup-v1','channel':'test',
                      'manifest_sha256':'5'*64,'generation':'hc_20261222T123456Z_'+'a'*16,
                      'verified_sources':1,'source_cut_verified':True,'offsite_verified':True}
        self.events=[]
        self.refuse_post=False
        @contextmanager
        def admitted(deps, *, action, generation=None):
            self.assertEqual((action,generation),('backup',None))
            def readiness():
                self.events.append('ready')
                if self.events.count('ready')==2 and self.refuse_post:
                    raise worker.Refusal('late signed backup drift')
            try:
                yield worker.ManualSSDRecoveryWindow({'channel':'test','manifest_sha256':'5'*64},
                    True,self.environment,(11,12),readiness)
            finally:
                self.events.append('release')
        self.admitted=admitted

    def execute(self):
        def produced(window,deps):
            self.assertEqual(window.descriptors,(11,12))
            self.events.append('producer')
            return self.receipt
        with mock.patch.object(worker,'manual_ssd_recovery_window',side_effect=self.admitted), \
             mock.patch.object(worker,'run_ordinary_backup_producer',side_effect=produced):
            return worker.ordinary_application_backup(object())

    def test_signed_app_backup_offsite_evidence_is_not_source_export_or_partial_ack(self):
        self.assertEqual(self.execute(),self.receipt)
        self.assertEqual(self.events,['ready','producer','ready','release'])
        good=self.receipt
        for changes in ({'format':'homecloud-ordinary-source-export-v1'},{'offsite_verified':False},
                        {'generation':'../outside'},{'verified_sources':0},{'verified_sources':True},
                        {'source_cut_verified':False},{'source_cut_verified':1},
                        {'channel':'release'},{'manifest_sha256':'6'*64}):
            self.receipt={**good,**changes}
            with self.subTest(changes=changes),self.assertRaises(worker.Refusal): self.execute()
            self.assertEqual(self.events[-1],'release')
        self.receipt=good
        self.events.clear()
        self.refuse_post=True
        with self.assertRaisesRegex(worker.Refusal,'late signed backup drift'): self.execute()

    def test_signed_ssd_on_routes_only_backup_and_never_legacy_mutation(self):
        for on in (True,False):
            with self.subTest(on=on), \
                 mock.patch.object(worker,'signed_ssd_lifecycle_channel',return_value='test' if on else None), \
                 mock.patch.object(worker,'ordinary_application_backup',return_value=self.receipt) as native, \
                 mock.patch.object(worker,'run_user_recovery',return_value={}) as legacy, mock.patch('builtins.print'):
                worker.main(['recovery-backup'],deps=object())
                self.assertEqual(native.call_count,int(on))
                self.assertEqual(legacy.call_count,int(not on))
                if on: self.assertIsNone(native.call_args.args[1])


class OrdinaryApplicationRestoreTests(unittest.TestCase):
    def setUp(self):
        from contextlib import contextmanager
        self.generation='hc_20261222T123456Z_'+'a'*16
        self.events=[]
        self.receipt={'format':'homecloud-ordinary-archive-restore-v1','channel':'test',
                      'manifest_sha256':'5'*64,'generation':self.generation,'restored':True,
                      'verified_sources':1,'guest_registry_rewritten':False,'external_reindex_required':True}
        @contextmanager
        def admitted(deps,*,action,generation=None):
            self.assertEqual((action,generation),('restore',self.generation))
            try:
                yield worker.ManualSSDRecoveryWindow({'channel':'test','manifest_sha256':'5'*64},
                    True,{},(11,12),lambda:self.events.append('ready'))
            finally:
                self.events.append('release')
        self.admitted=admitted

    def execute(self,generation=None):
        def restored(window,deps,*,action,generation):
            self.assertEqual((window.descriptors,action,generation),((11,12),'restore',self.generation))
            self.events.append('restore')
            return self.receipt
        with mock.patch.object(worker,'manual_ssd_recovery_window',side_effect=self.admitted), \
             mock.patch.object(worker,'run_ordinary_writer_producer',side_effect=restored):
            return worker.ordinary_application_restore(object(),self.generation if generation is None else generation)

    def test_exact_native_receipt_and_fresh_restarted_health_required(self):
        self.assertEqual(self.execute(),self.receipt)
        self.assertEqual(self.events,['ready','restore','ready','release'])
        good=self.receipt
        for changes in ({'generation':'../outside'},{'restored':False},{'restored':1},
                        {'guest_registry_rewritten':True},{'guest_registry_rewritten':0},
                        {'external_reindex_required':False},{'external_reindex_required':1},
                        {'verified_sources':False},{'channel':'release'},{'manifest_sha256':'a'*64}):
            self.receipt={**good,**changes}
            with self.subTest(changes=changes),self.assertRaises(worker.Refusal): self.execute()
            self.assertEqual(self.events[-1],'release')

    def test_restore_warning_and_acknowledgement_precede_every_manual_dispatch(self):
        import contextlib
        import io
        warning = ('Восстановление вернёт состояние прав и публичных ссылок на момент копии. '
                   'Доступы и ссылки, отозванные после создания копии, могут снова стать действующими. '
                   'После восстановления проверьте выданные права.')
        for on in (True,False):
            with self.subTest(on=on), \
                 mock.patch.object(worker,'signed_ssd_lifecycle_channel',return_value='test' if on else None), \
                 mock.patch.object(worker,'ordinary_application_restore',return_value=self.receipt) as native, \
                 mock.patch.object(worker,'run_user_recovery',return_value=self.receipt) as legacy, \
                 contextlib.redirect_stderr(io.StringIO()) as stderr, \
                 contextlib.redirect_stdout(io.StringIO()) as stdout:
                with self.assertRaises(worker.Refusal):
                    worker.main(['recovery-restore',self.generation],deps=object())
                self.assertIn(warning,stderr.getvalue())
                self.assertEqual(stdout.getvalue(),'')
                native.assert_not_called()
                legacy.assert_not_called()
                stderr.seek(0)
                stderr.truncate()
                def approved(*args):
                    self.assertIn(warning,stderr.getvalue())
                    return self.receipt
                native.side_effect=legacy.side_effect=approved
                worker.main(['recovery-restore',self.generation,'--acknowledge-access-restore'],deps=object())
                self.assertEqual((native.call_count,legacy.call_count),(int(on),int(not on)))
                self.assertEqual(json.loads(stdout.getvalue()),self.receipt)

    def test_acknowledgement_is_restore_only(self):
        import contextlib
        import io
        for mode in ('recovery-backup','recovery-inspect','recovery-validate','install'):
            with self.subTest(mode=mode), \
                 mock.patch.object(worker,'ordinary_archive_inspection') as inspect, \
                 mock.patch.object(worker,'ordinary_archive_validation') as validate, \
                 mock.patch.object(worker,'ordinary_application_backup') as backup, \
                 contextlib.redirect_stderr(io.StringIO()) as stderr:
                with self.assertRaises(worker.Refusal):
                    worker.main([mode,'--acknowledge-access-restore'],deps=object())
                self.assertNotIn('Восстановление вернёт',stderr.getvalue())
                inspect.assert_not_called()
                validate.assert_not_called()
                backup.assert_not_called()

    def test_unselected_generation_do_not_call_admission_or_legacy_on_ssd_on(self):
        with mock.patch.object(worker,'manual_ssd_recovery_window') as admit:
            for gen in (None,'../outside','latest'):
                with self.assertRaises(worker.Refusal): worker.ordinary_application_restore(object(),gen)
            admit.assert_not_called()
        for on in (True,False):
            with self.subTest(on=on), \
                 mock.patch.object(worker,'signed_ssd_lifecycle_channel',return_value='test' if on else None), \
                 mock.patch.object(worker,'ordinary_application_restore',return_value=self.receipt) as native, \
                 mock.patch.object(worker,'run_user_recovery',return_value={}) as legacy,mock.patch('builtins.print'):
                worker.main(['recovery-restore',self.generation,'--acknowledge-access-restore'],deps=object())
                self.assertEqual((native.call_count,legacy.call_count),(int(on),int(not on)))


if __name__ == '__main__':
    unittest.main()
