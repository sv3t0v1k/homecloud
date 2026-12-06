"""Изолированная проверка поколений launcher под systemd."""

import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile


CHILD = r'''
import errno
import importlib.util
import os
from pathlib import Path
import sys

root = Path(sys.argv[1])
protocol, expected = sys.argv[2:]

spec = importlib.util.spec_from_file_location(
    'qa_worker', root / 'fixture/update-worker.py',
)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)

worker.BASE_DIR = root / 'state'
worker.CONFIG_PATH = root / 'etc/update-worker.json'
worker.PUBLIC_KEY_PATH = root / 'etc/release-public.b64'
worker.WORKER_PATH = root / 'launcher/homecloud-user-update'
worker.GID = 0

assert os.statvfs(worker.WORKER_PATH.parent).f_flag & os.ST_RDONLY
assert os.statvfs('/usr/local/sbin').f_flag & os.ST_RDONLY

descriptors = worker.acquire_operation_locks()

try:
    generation, active, payload = worker.select_signed_worker()
    installed, _ = worker.read_installed_lock()

    assert generation[0] == installed['manifest_sha256']

    namespace = {
        '__file__': str(active),
        '__name__': 'qa_active_worker',
    }

    exec(compile(payload, str(active), 'exec'), namespace)

    namespace['WORKER_PATH'] = worker.WORKER_PATH

    if protocol != 'legacy':
        namespace['__homecloud_launcher_protocol__'] = protocol

    check = (
        namespace.get('require_bound_runtime_launcher')
        or namespace['refresh_bound_runtime_launcher']
    )

    try:
        check(
            {'compose_project_dir': str(root / 'repo')},
            installed,
        )
    except OSError as error:
        assert expected == 'readonly-refusal'
        assert error.errno == errno.EROFS
        print('EXPECTED_READONLY_REFUSAL')
    else:
        assert expected == 'pass'
        print('SYSTEMD_GENERATION_PASS')

finally:
    worker.release_operation_locks(descriptors)
'''


def run(sources):
    assert os.geteuid() == 0
    assert os.uname().sysname == 'Linux'

    with tempfile.TemporaryDirectory(
        prefix='hc-launcher-qa-', dir='/run',
    ) as directory:

        root = Path(directory)
        fixture = root / 'fixture'
        fixture.mkdir()

        modern = base64.b64decode(sources['modern'])
        historical = base64.b64decode(sources['historical'])

        (fixture / 'update-worker.py').write_bytes(modern)
        (fixture / 'test_update_worker.py').write_bytes(
            base64.b64decode(sources['tests'])
        )

        spec = importlib.util.spec_from_file_location(
            'qa_tests', fixture / 'test_update_worker.py',
        )
        tests = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tests)

        worker = tests.worker

        assert hashlib.sha256(historical).hexdigest() == (
            worker.BOUND_LAUNCHER_LEGACY_SHA256
        )

        for name in (
            'repo',
            'state/status',
            'state/inbox',
            'etc/docker',
            'etc/maintenance',
            'launcher',
        ):
            (root / name).mkdir(
                parents=True, exist_ok=True,
            )

        (root / 'etc/maintenance').chmod(0o711)

        worker.BASE_DIR = root / 'state'
        worker.CONFIG_PATH = root / 'etc/update-worker.json'
        worker.PUBLIC_KEY_PATH = root / 'etc/release-public.b64'
        worker.WORKER_PATH = root / 'launcher/homecloud-user-update'
        worker.GID = 0

        worker.CONFIG_PATH.write_text(json.dumps({
            'format': 'homecloud-user-update-worker-v1',
            'compose_project_dir': str(root / 'repo'),
            'runtime_env': str(root / 'etc/runtime.env'),
            'docker_config': str(root / 'etc/docker'),
            'public_host': 'qa.example.test',
            'https_port': 443,
            'repositories': [tests.REPO],
        }))
        worker.CONFIG_PATH.chmod(0o600)

        worker.PUBLIC_KEY_PATH.write_text(
            tests.PUBLIC_B64 + '\n'
        )
        worker.PUBLIC_KEY_PATH.chmod(0o644)

        evidence = root / 'repo' / worker.RELEASE_EVIDENCE_DIR
        evidence.mkdir(mode=0o700)

        for name in worker.USER_DEPLOYMENT_PATHS + worker.UPGRADE_PATHS:
            target = root / 'repo' / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(b'qa fixture')
            target.chmod(
                0o755 if name.endswith('.sh') else 0o644
            )

        # Не обращаемся к действующему Docker runtime.
        worker.verify_recovery_runtime = (
            lambda *args, **kwargs: ('qa-project', 'd' * 64)
        )
        worker.verify_recovery_services = (
            lambda *args, **kwargs: None
        )

        child = root / 'check.py'
        child.write_text(CHILD)

        def activate(tag, payload):
            source = root / 'repo/deploy/user/update-worker.py'
            source.write_bytes(payload)

            hashes = {
                name: hashlib.sha256(
                    (root / 'repo' / name).read_bytes()
                ).hexdigest()
                for name in (
                    worker.USER_DEPLOYMENT_PATHS
                    + worker.UPGRADE_PATHS
                )
            }

            lock, raw = tests.make_lock(
                tag=tag, source_files=hashes,
            )

            for name, contents in (
                ('release-lock.json', raw),
                (
                    'release-lock.json.sig',
                    tests.openssl_sign(raw).encode(),
                ),
            ):
                target = evidence / name
                target.write_bytes(contents)
                target.chmod(0o600)

            installed = worker.installed_lock_path()
            installed.write_bytes(raw)
            installed.chmod(0o640)

            return lock['manifest_sha256']

        def launcher(payload):
            worker.WORKER_PATH.write_bytes(payload)
            worker.WORKER_PATH.chmod(0o700)

        def check(label, protocol='legacy', expected='pass'):
            before = worker.WORKER_PATH.read_bytes()

            subprocess.run([
                'systemd-run',
                '--quiet', '--wait', '--pipe', '--collect',
                '-p', 'Type=oneshot',
                '-p', 'User=root',
                '-p', 'Group=root',
                '-p', 'ProtectSystem=full',
                '-p', 'NoNewPrivileges=yes',
                '-p', 'PrivateTmp=yes',
                '-p', 'UMask=0077',
                '-p', 'ReadOnlyPaths=' + str(root / 'launcher'),
                '-p', 'ReadWritePaths=' + str(root / 'state'),
                '-p', 'ReadWritePaths=' + str(root / 'etc'),
                '/usr/bin/python3', '-I', '-S',
                str(child), str(root), protocol, expected,
            ], check=True, timeout=60)

            assert worker.WORKER_PATH.read_bytes() == before
            print('PASS', label, flush=True)

        identity = activate('v1.1.0', historical)

        launcher(b'incompatible historical launcher')

        worker.repair_bound_runtime_launcher(
            worker.Deps(), identity,
        )

        check('repaired S1 launcher + S1 worker')

        activate('v1.2.0', modern)
        check('S1 launcher + Bridge worker')

        following = modern + b'\n# next generation fixture\n'

        activate('v1.3.0', following)
        check('S1 launcher + next worker')

        activate('v1.1.0', historical)
        check('rollback to S1')

        launcher(modern)
        activate('v1.2.0', modern)

        check(
            'modern launcher + Bridge worker',
            worker.BOUND_LAUNCHER_PROTOCOL,
        )

        activate('v1.3.0', following)

        check(
            'modern launcher + next worker',
            worker.BOUND_LAUNCHER_PROTOCOL,
        )

        identity = activate('v1.1.0', historical)

        check(
            'modern launcher + historical S1 negative control',
            expected='readonly-refusal',
        )

        worker.repair_bound_runtime_launcher(
            worker.Deps(), identity,
        )

        check('historical worker after operator repair')

        activate('v1.2.0', modern)
        check('update after historical repair')

    print('BRIDGE_SYSTEMD_GENERATION_MATRIX_PASS')
