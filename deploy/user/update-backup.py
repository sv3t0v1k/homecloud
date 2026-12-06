#!/usr/bin/python3 -IS
"""Local recovery checkpoint for a locked HomeCloud update."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import signal
import stat
import subprocess
import sys
import tempfile


BACKUP_ID = re.compile(r'[0-9]{8}_[0-9]{6}_[a-f0-9]{8}\Z')
HASH = re.compile(r'[a-f0-9]{64}\Z')
CONTROL_FILE = 'checkpoint.json'
FORMAT = 'homecloud-update-checkpoint-v1'
CAPTURE_FILE = 'capture.json'
CAPTURE_FORMAT = 'homecloud-update-capture-v2'


class CheckpointError(ValueError):
    pass


def require(condition, reason):
    if not condition:
        raise CheckpointError(reason)


def artifact_names(backup_id):
    require(type(backup_id) is str and BACKUP_ID.fullmatch(backup_id), 'invalid backup identity')
    return {
        'db_dump': f'homecloud_db_{backup_id}.sql.gz',
        'storage_archive': f'homecloud_storage_{backup_id}.tar.gz',
        'meta': f'homecloud_{backup_id}.meta',
        'meta_sha256': f'homecloud_{backup_id}.meta.sha256',
    }


@contextmanager
def private_file(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        require(
            stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
            and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size > 0,
            'unsafe checkpoint artifact',
        )
        yield stream, info


def read_small(path, limit):
    with private_file(path) as (stream, info):
        require(info.st_size <= limit, 'oversized checkpoint metadata')
        data = stream.read(limit + 1)
        require(len(data) == info.st_size, 'checkpoint metadata changed')
        os.fsync(stream.fileno())
        return data


def fsync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def verify_backup(directory, backup_id, installed_manifest):
    names = artifact_names(backup_id)
    metadata = read_small(directory / names['meta'], 16384)
    expected_sidecar = hashlib.sha256(metadata).hexdigest() + '  ' + names['meta'] + '\n'
    require(
        read_small(directory / names['meta_sha256'], 256) == expected_sidecar.encode('ascii'),
        'checkpoint metadata integrity mismatch',
    )
    meta = json.loads(metadata)
    require(
        type(meta) is dict and meta.get('format_version') in ('1', '2') and meta.get('backup_id') == backup_id
        and type(installed_manifest) is str and HASH.fullmatch(installed_manifest)
        and meta.get('app_version') == 'manifest:' + installed_manifest,
        'checkpoint installed manifest mismatch',
    )

    if meta['format_version'] == '1':
        require('share_policy' not in meta,
                'unexpected legacy backup policy')
    else:
        from recovery_config import validate_share_policy_snapshot, ConfigError
        try:
            validate_share_policy_snapshot(meta.get('share_policy'))
        except ConfigError:
            raise CheckpointError('invalid checkpoint share policy') from None

    for role in ('db_dump', 'storage_archive'):
        require(meta.get(role) == names[role], 'checkpoint artifact name mismatch')
        with private_file(directory / names[role]) as (stream, info):
            expected_size = meta.get(role + '_size')
            require(type(expected_size) is int and info.st_size == expected_size, 'checkpoint artifact size mismatch')
            digest = hashlib.sha256()
            for block in iter(lambda: stream.read(1024 * 1024), b''):
                digest.update(block)
            require(digest.hexdigest() == meta.get(role + '_sha256'), 'checkpoint artifact integrity mismatch')
            os.fsync(stream.fileno())

    return meta


def check_checkpoint_policy(metadata, snapshot):
    if metadata['format_version'] == '2':
        from recovery_config import check_share_policy_restore, ConfigError
        try:
            check_share_policy_restore(metadata, snapshot['share_policy'])
        except (ConfigError, KeyError):
            raise CheckpointError('checkpoint share policy mismatch') from None


def valid_marker(value):
    return (
        type(value) is list and len(value) == 2
        and all(type(number) is int and number >= 0 for number in value) and value[1] > 0
    )


def parse_control(data, installed_manifest, *, allow_incomplete=False):
    result = json.loads(data)
    require(
        type(result) is dict and set(result) == {'format', 'installed_manifest_sha256', 'backup_id', 'marker_identity'}
        and result.get('format') == FORMAT and result.get('installed_manifest_sha256') == installed_manifest
        and type(installed_manifest) is str and HASH.fullmatch(installed_manifest)
        and (
            valid_marker(result.get('marker_identity'))
            or (
                allow_incomplete
                and result.get('backup_id') is None
                and result.get('marker_identity') is None
            )
        ),
        'checkpoint control identity mismatch',
    )
    if not allow_incomplete or result['backup_id'] is not None:
        artifact_names(result['backup_id'])
    return result


def parse_capture(data, environment):
    record = json.loads(data)
    require(
        type(record) is dict and set(record) == {
            'format', 'installed_manifest_sha256', 'runtime_sha256', 'marker_identity',
            'storage_identity', 'service_identities',
            'operation_id',
        }
        and record.get('format') == CAPTURE_FORMAT
        and record.get('installed_manifest_sha256') == environment['HOMECLOUD_RECOVERY_MANIFEST_SHA256']
        and record.get('runtime_sha256') == environment['HOMECLOUD_RECOVERY_RUNTIME_SHA256']
        and all(type(record[key]) is str and HASH.fullmatch(record[key])
                for key in ('installed_manifest_sha256', 'runtime_sha256'))
        and type(record.get('operation_id')) is str
        and HASH.fullmatch(record['operation_id'])
        and (
            record.get('marker_identity') is None
            or valid_marker(record['marker_identity'])
        )
        and valid_marker(record.get('storage_identity')),
        'checkpoint capture identity mismatch',
    )
    services = record.get('service_identities')
    require(
        type(services) is dict and set(services) in (
            {'db', 'backend', 'frontend', 'ingress'},
            {'db', 'backend', 'frontend', 'ingress', 'preview-worker'},
        )
        and all(type(item) is list and len(item) == 2
                and all(type(part) is str for part in item)
                and HASH.fullmatch(item[0]) and item[1].startswith('sha256:') and HASH.fullmatch(item[1][7:])
                for item in services.values()),
        'checkpoint capture service identities invalid',
    )
    return record


def write_control(directory, receipt, name=CONTROL_FILE):
    descriptor, temporary = tempfile.mkstemp(prefix='.checkpoint-', dir=directory)
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            stream.write(json.dumps(receipt, sort_keys=True).encode() + b'\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, directory / name)
        fsync_directory(directory)
    finally:
        Path(temporary).unlink(missing_ok=True)


def completed_backup(output):
    completed = []
    for line in output.splitlines():
        if line.startswith(b'{'):
            event = json.loads(line)
            if type(event) is dict and event.get('event') == 'backup_completed':
                completed.append(event)
    require(len(completed) == 1, 'checkpoint completion missing or ambiguous')
    item = completed[0]
    backup_id = item.get('backup_id')
    require(
        type(item.get('exit_code')) is int and item['exit_code'] == 0
        and all(item.get(role) == name for role, name in artifact_names(backup_id).items()),
        'checkpoint completion identity mismatch',
    )
    return backup_id



MAX_WORK_SECONDS = 30 * 86400


def configured_timeout(environment, name, maximum):
    value = environment.get(name, '')

    require(
        type(value) is str and value.isdigit()
        and 600 <= int(value) <= maximum,
        'invalid checkpoint time budget',
    )

    return int(value)


def recovery_timeout(directory):
    # Recovering a completed capture re-reads both backup artifacts.
    # Measure existing bytes instead of using a fixed one-hour limit.
    total = 0

    for path in directory.iterdir():
        if re.fullmatch(
            r'homecloud_(db|storage)_[0-9]{8}_[0-9]{6}_[a-f0-9]{8}'
            r'\.(sql|tar)\.gz',
            path.name,
        ):
            info = path.lstat()

            require(
                stat.S_ISREG(info.st_mode)
                and info.st_uid == os.geteuid()
                and info.st_nlink == 1,
                'unsafe checkpoint recovery artifact',
            )

            total += info.st_size

    # Conservative verification throughput: 1 MiB/s,
    # four passes plus fixed orchestration overhead.
    return min(
        2 * MAX_WORK_SECONDS,
        900 + (4 * total + 1048575) // 1048576,
    )


def run_helper_process(args, *, timeout, **kwargs):
    """Bound the helper and its host-side subprocess group."""

    process = subprocess.Popen(
        args, start_new_session=True, **kwargs,
    )

    def terminate_group():
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

    try:
        output, errors = process.communicate(timeout=timeout)

        if process.returncode:
            terminate_group()

        return subprocess.CompletedProcess(
            args, process.returncode, output, errors,
        )

    except BaseException:
        terminate_group()
        process.wait(timeout=30)
        raise

    finally:
        if process.stdout is not None:
            process.stdout.close()
        if process.stderr is not None:
            process.stderr.close()


def capture_active(storage, root, inherited_fds, environment, directory):
    require(not any(directory.iterdir()), 'checkpoint destination must be empty')
    identity = environment['HOMECLOUD_RECOVERY_MANIFEST_SHA256']
    operation_id = secrets.token_hex(32)

    capture_timeout = configured_timeout(
        environment, 'HOMECLOUD_UPDATE_CAPTURE_TIMEOUT',
        MAX_WORK_SECONDS,
    )

    def record_capture(marker, snapshot, services):
        record = {
            'format': CAPTURE_FORMAT,
            'operation_id': operation_id,
            'installed_manifest_sha256': identity,
            'runtime_sha256': environment['HOMECLOUD_RECOVERY_RUNTIME_SHA256'],
            'marker_identity': marker,
            'storage_identity': snapshot['bind_identity'],
            'service_identities': {name: list(pair) for name, pair in services.items()},
        }
        write_control(directory, record, CAPTURE_FILE)

    with storage.release_backup_window(
        restart=False,
        before_stop=record_capture,
        checkpoint_operation=operation_id,
    ) as window:
        operation_fd = window['operation_fd']
        marker_identity = window['marker_identity']
        require(operation_fd in inherited_fds and valid_marker(marker_identity), 'invalid checkpoint fence')
        backup_environment = {
            **environment,
            'HOMECLOUD_BACKUP_OPERATION_FD': str(operation_fd),
            'HOMECLOUD_BACKUP_MARKER_IDENTITY': json.dumps(marker_identity),
        }
        process = subprocess.run(
            ['/bin/bash', str(root / 'scripts/backup.sh'), '--yes'],
            cwd=root, env=backup_environment, pass_fds=inherited_fds,
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            timeout=capture_timeout, check=False,
        )
        require(process.returncode == 0, 'checkpoint backup failed')
        backup_id = completed_backup(process.stdout)
        metadata = verify_backup(directory, backup_id, identity)
        if metadata['format_version'] == '2':
            check_checkpoint_policy(metadata, storage.resolve_storage())
        receipt = {
            'format': FORMAT, 'installed_manifest_sha256': identity,
            'backup_id': backup_id, 'marker_identity': marker_identity,
        }
        write_control(directory, receipt)
    return receipt


def recover_active(storage, environment, directory):
    identity = environment['HOMECLOUD_RECOVERY_MANIFEST_SHA256']
    with storage.release_backup_operation_lock(environment) as operation_fd:
        storage.assert_no_release_foreign_transaction()
        metadata = None
        try:
            receipt = parse_control(read_small(directory / CONTROL_FILE, 4096), identity)
        except FileNotFoundError:
            receipt = None
        else:
            metadata = verify_backup(directory, receipt['backup_id'], identity)

        # Never clear a marker using backup receipt alone.
        capture = parse_capture(
            read_small(directory / CAPTURE_FILE, 4096),
            environment,
        )

        snapshot = storage.resolve_storage()
        if metadata is not None:
            check_checkpoint_policy(metadata, snapshot)
        marker_identity = capture['marker_identity']

        require(
            snapshot['bind_identity'] == capture['storage_identity']
            and (
                receipt is None
                or receipt['marker_identity'] == marker_identity
            ),
            'checkpoint capture storage or inhibitor changed',
        )

        storage.abort_release_backup(
            snapshot, operation_fd, marker_identity,
            capture['service_identities'],
            operation_id=capture['operation_id'],
        )

        return receipt or {
            'format': FORMAT,
            'installed_manifest_sha256': identity,
            'backup_id': None,
            'marker_identity': marker_identity,
        }


def run_helper(action, config, inherited_fds, environment, directory):
    root = Path(config['compose_project_dir'])
    require(root.is_absolute() and str(root) == environment['HOMECLOUD_RECOVERY_ROOT'], 'checkpoint helper identity mismatch')
    code = Path(config.get('checkpoint_helper_root', root))
    child_env = {**environment, 'HOMECLOUD_UPDATE_CHECKPOINT_DIR': str(directory), 'BACKUP_DIR': str(directory)}
    if code != root:
        expected = root.parent / '.homecloud-updater' / Path(directory).name / 'repo'
        require(code == expected, 'invalid staged checkpoint helper location')
        child_env['HOMECLOUD_UPDATE_CHECKPOINT_HELPER_ROOT'] = str(code)
    if action == 'capture':
        capture_timeout = configured_timeout(
            environment, 'HOMECLOUD_UPDATE_CAPTURE_TIMEOUT',
            MAX_WORK_SECONDS,
        )

        helper_timeout = configured_timeout(
            environment, 'HOMECLOUD_UPDATE_HELPER_TIMEOUT',
            2 * MAX_WORK_SECONDS,
        )

        require(
            helper_timeout > capture_timeout,
            'checkpoint verification time is not reserved',
        )
    else:
        helper_timeout = recovery_timeout(directory)

    process = run_helper_process(
        ['/usr/bin/python3', '-I', '-B', '-S', str(code / 'deploy/user/update-backup.py'), action],
        cwd=root, env=child_env,
        pass_fds=tuple(inherited_fds), stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=helper_timeout,
    )
    require(process.returncode == 0 and len(process.stdout) <= 4096, 'checkpoint helper failed')
    return parse_control(process.stdout, environment['HOMECLOUD_RECOVERY_MANIFEST_SHA256'],
                         allow_incomplete=action == 'recover')


def capture(config, inherited_fds, environment, directory):
    return run_helper('capture', config, inherited_fds, environment, directory)


def recover(config, inherited_fds, environment, directory):
    return run_helper('recover', config, inherited_fds, environment, directory)


def main():
    require(len(sys.argv) == 2 and sys.argv[1] in ('capture', 'recover'), 'invalid checkpoint action')
    require(os.geteuid() == 0 and sys.platform == 'linux', 'checkpoint requires a root Linux host')
    root = Path(__file__).resolve().parents[2]
    sys.path.insert(0, str(root / 'scripts'))
    import recovery_config
    import recovery_storage

    inherited_fds = recovery_storage.verify_user_recovery_locks(os.environ)
    environment = {**os.environ, **recovery_config.load_config()}
    directory = Path(environment['HOMECLOUD_UPDATE_CHECKPOINT_DIR'])
    require(str(directory) == environment['BACKUP_DIR'], 'checkpoint destination mismatch')
    os.environ.update(environment)
    if sys.argv[1] == 'recover':
        receipt = recover_active(recovery_storage, environment, directory)
    else:
        receipt = capture_active(recovery_storage, root, inherited_fds, environment, directory)
    print(json.dumps(receipt, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        sys.exit('STOP: HomeCloud update checkpoint refused')
