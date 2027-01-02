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
import socket
import stat
import subprocess
import sys
import tempfile
import time


BACKUP_ID = re.compile(r'[0-9]{8}_[0-9]{6}_[a-f0-9]{8}\Z')
HASH = re.compile(r'[a-f0-9]{64}\Z')
CONTROL_FILE = 'checkpoint.json'
FORMAT = 'homecloud-update-checkpoint-v1'
CAPTURE_FILE = 'capture.json'
CAPTURE_FORMAT = 'homecloud-update-capture-v2'
SSD_CHECKPOINT_HANDOFF = 'HOMECLOUD_RECOVERY_UPLOAD_CONTRACT'
EXTERNAL_AUTHORITY_HANDOFF = 'HOMECLOUD_RECOVERY_EXTERNAL_AUTHORITY_SHA256'
EXTERNAL_AUTHORITY_KEY = 'external_authority_sha256'
EXTERNAL_NFS_PROFILE_PROTOCOL = 'external-nfs-readonly-v2'
EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL = 'external-nfs-appendonly-v3'
SSD_SIGNED_POLICY_HANDOFF = '__homecloud_signed_recovery_config__'
SSD_CHECKPOINT_TRANSACTION = 'fenced-sql-and-journal-v1'
SSD_DRAIN_HANDOFF_PROTOCOL = 'ssd-drain-private-fd-v1'
SSD_DRAIN_FD_ENV = 'HOMECLOUD_SSD_DRAIN_FD'
# Match the bounded append checkpoint host drain. Ordinary backup/restore and
# non-append checkpoints retain their existing budgets.
SSD_APPEND_CHECKPOINT_ACK_TIMEOUT = 120
SSD_DRAIN_PHASES = (
    (b'I', 'before-intent'), (b'S', 'before-stop'), (b'F', 'writers-fenced'),
)
SSD_INTENT_FILE = 'ssd-checkpoint.intent.json'
SSD_RECEIPT_FILE = 'ssd-checkpoint.json'
SSD_INTENT_FORMAT = 'homecloud-update-ssd-intent-v1'
SSD_RECEIPT_FORMAT = 'homecloud-update-ssd-checkpoint-v1'
DB_ONLY_FORMAT = 'update-db-only-v1'
DB_ONLY_RECEIPT_FORMAT = 'homecloud-update-ssd-db-only-checkpoint-v1'
DB_ONLY_HANDOFF = 'HOMECLOUD_UPDATE_CHECKPOINT_PROFILE'


class CheckpointError(ValueError):
    pass


def require(condition, reason):
    if not condition:
        raise CheckpointError(reason)


def artifact_names(backup_id, *, db_only=False):
    require(type(backup_id) is str and BACKUP_ID.fullmatch(backup_id), 'invalid backup identity')
    require(type(db_only) is bool, 'invalid checkpoint profile')
    return {
        'db_dump': f'homecloud_db_{backup_id}.sql.gz',
        **({} if db_only else {'storage_archive': f'homecloud_storage_{backup_id}.tar.gz'}),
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


def verify_backup(directory, backup_id, installed_manifest, *, db_only=False):
    names = artifact_names(backup_id, db_only=db_only)
    metadata = read_small(directory / names['meta'], 16384)
    expected_sidecar = hashlib.sha256(metadata).hexdigest() + '  ' + names['meta'] + '\n'
    require(
        read_small(directory / names['meta_sha256'], 256) == expected_sidecar.encode('ascii'),
        'checkpoint metadata integrity mismatch',
    )
    meta = json.loads(metadata)
    require(
        type(meta) is dict and meta.get('format_version') in ((DB_ONLY_FORMAT,) if db_only else ('1', '2')) and meta.get('backup_id') == backup_id
        and type(installed_manifest) is str and HASH.fullmatch(installed_manifest)
        and meta.get('app_version') == 'manifest:' + installed_manifest,
        'checkpoint installed manifest mismatch',
    )

    if db_only:
        require(set(meta) == {'format_version', 'backup_id', 'app_version', 'share_policy',
                              'db_dump', 'db_dump_size', 'db_dump_sha256'},
                'database-only checkpoint metadata inventory mismatch')
    if meta['format_version'] == '1':
        require('share_policy' not in meta,
                'unexpected legacy backup policy')
    else:
        policy = globals().get(SSD_SIGNED_POLICY_HANDOFF)
        if policy is None:
            # The isolated helper CLI binds sys.path to its signed source tree.
            from recovery_config import validate_share_policy_snapshot, ConfigError
        else:
            validate_share_policy_snapshot = policy['validate_share_policy_snapshot']
            ConfigError = policy['ConfigError']
        try:
            validate_share_policy_snapshot(meta.get('share_policy'))
        except ConfigError:
            raise CheckpointError('invalid checkpoint share policy') from None

    for role in (('db_dump',) if db_only else ('db_dump', 'storage_archive')):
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
    if metadata['format_version'] in ('2', DB_ONLY_FORMAT):
        from recovery_config import check_share_policy_restore, ConfigError
        try:
            check_share_policy_restore(dict(metadata, format_version='2'), snapshot['share_policy'])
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
    external_authority = environment.get(EXTERNAL_AUTHORITY_HANDOFF)
    expected = {'format', 'installed_manifest_sha256', 'runtime_sha256', 'marker_identity',
                'storage_identity', 'service_identities', 'operation_id'}
    if external_authority is not None:
        require(type(external_authority) is str and HASH.fullmatch(external_authority),
                'invalid external library checkpoint authority')
        expected.add(EXTERNAL_AUTHORITY_KEY)
    require(
        type(record) is dict and set(record) == expected
        and record.get(EXTERNAL_AUTHORITY_KEY) == external_authority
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


@contextmanager
def open_ssd_drain_channel(notify):
    require(callable(notify), 'invalid SSD drain checkpoint callback')
    left, right = socket.socketpair()
    with left, right:
        yield left, right, notify


def check_ssd_drain_peer(endpoint, notify, deadline, *, prepare_timeout=120, append_recovery=False):
    require(type(prepare_timeout) is int and 0 < prepare_timeout <= MAX_WORK_SECONDS,
            'invalid SSD drain helper preparation budget')
    require(type(append_recovery) is bool,'invalid NFS append drain mode')
    phases=SSD_DRAIN_PHASES+(((b'R','before-restart'),) if append_recovery else ())
    for index,(expected,phase) in enumerate(phases):
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError('SSD drain helper deadline expired')
        endpoint.settimeout(min(prepare_timeout if index == 0 else left if phase=='before-restart' else 120,left))
        require(endpoint.recv(1) == expected, 'invalid SSD drain checkpoint phase')
        notify(phase)
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError('SSD drain callback deadline expired')
        endpoint.settimeout(min(5, left))
        endpoint.sendall(expected)


@contextmanager
def receive_ssd_drain_channel(raw, inherited_fds, *, ack_timeout=15, append_recovery=False, append_checkpoint=False):
    require(isinstance(raw, str) and re.fullmatch(r'[0-9]{1,9}', raw),
            'invalid SSD drain descriptor')
    require(type(ack_timeout) is int and 1 <= ack_timeout <= 120,'invalid SSD drain acknowledgement budget')
    fd = int(raw)
    require(fd > 2 and fd not in inherited_fds
            and stat.S_ISSOCK(os.fstat(fd).st_mode),
            'invalid SSD drain descriptor authority')
    with socket.socket(fileno=fd) as peer:
        require(peer.family == socket.AF_UNIX and peer.type == socket.SOCK_STREAM,
                'invalid SSD drain socket')
        peer.set_inheritable(False)
        require(type(append_recovery) is bool and type(append_checkpoint) is bool
                and not (append_recovery and append_checkpoint),'invalid NFS append drain mode')
        phases = iter(SSD_DRAIN_PHASES+(((b'R','before-restart'),) if append_recovery else ()))

        def request(phase):
            token, expected = next(phases, (None, None))
            require(token is not None and phase == expected, 'unexpected SSD drain phase')
            # Before intent ACK the host re-proves live SSD/external authority
            # and durably publishes both intent and append generation. Before
            # stop ACK it additionally retires the exact writer and proves
            # container/cgroup absence. Both are part of the same bounded host
            # drain. A legacy 15s intent ACK can leave durable host intent but
            # no child capture; do not time out earlier than that host window.
            # All other phases, ordinary backup/restore and non-append retain
            # their established budgets.
            budget = (max(ack_timeout, SSD_APPEND_CHECKPOINT_ACK_TIMEOUT)
                      if append_checkpoint and phase in ('before-intent', 'before-stop')
                      else ack_timeout)
            peer.settimeout(budget)
            peer.sendall(token)
            require(peer.recv(1) == token, 'SSD drain permission withheld')

        yield request


def run_helper_process(args, *, timeout, drain_channel=None, drain_prepare_timeout=120, append_recovery=False, **kwargs):
    """Bound the helper and its host-side subprocess group."""
    require(type(append_recovery) is bool and (not append_recovery or drain_channel is not None),
            'invalid NFS append recovery transport mode')
    process = subprocess.Popen(
        args, start_new_session=True, **kwargs,
    )

    def terminate_group():
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

    try:
        if drain_channel is not None:
            parent, child, notify = drain_channel
            child.close()
            deadline = time.monotonic() + timeout
            check_ssd_drain_peer(parent,notify,deadline,prepare_timeout=drain_prepare_timeout,
                                 **({'append_recovery':True} if append_recovery else {}))
            parent.close()
            timeout = max(0, deadline - time.monotonic())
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


def produce_db_only_backup(storage, snapshot, root, compose_argv, directory,
                           installed_manifest, capture_timeout):
    """Produce only an SQL dump under the existing exclusive HDD fence.

    The caller owns the SSD upload checkpoint fence and its pending-work
    checks. No file enumeration or archive creation occurs on the HDD.
    """
    from datetime import datetime, timezone
    require(type(installed_manifest) is str and HASH.fullmatch(installed_manifest),
            'invalid database-only source identity')
    require(type(capture_timeout) is int and capture_timeout > 0,
            'invalid database-only capture timeout')
    backup_id = datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S_') + secrets.token_hex(4)
    names = artifact_names(backup_id, db_only=True)
    require(not any(os.path.lexists(directory / name) for name in names.values()),
            'database-only checkpoint already exists')
    deadline = time.monotonic() + capture_timeout
    def remaining():
        seconds = deadline - time.monotonic()
        require(seconds > 0, 'database-only capture exceeded time budget')
        return seconds
    source_fd = os.open(snapshot['source'], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        storage.backup_fence(snapshot, source_fd, acquire=True)
        dump = directory / names['db_dump']
        fd = os.open(dump, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as stream:
            with subprocess.Popen(
                [*compose_argv, 'exec', '-T', 'db', 'pg_dump',
                 '-U', 'homecloud', '-d', 'homecloud', '--clean', '--if-exists',
                 '--exclude-table-data=public.viewer_capabilities',
                 '--exclude-table-data=public.download_capabilities'],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
            ) as producer:
                try:
                    result = subprocess.run(
                        ['/usr/bin/gzip', '-c'], stdin=producer.stdout, stdout=stream,
                        stderr=subprocess.DEVNULL, timeout=remaining(), check=False)
                    producer.stdout.close()
                    require(result.returncode == 0 and producer.wait(timeout=remaining()) == 0,
                            'database-only pg_dump failed')
                finally:
                    if producer.poll() is None:
                        producer.kill()
                        producer.wait()
            stream.flush()
            os.fsync(stream.fileno())
        result = subprocess.run(
            ['/bin/bash', str(root / 'scripts/backup-dump-structure.sh'), str(dump)],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=remaining(), check=False)
        require(result.returncode == 0, 'database-only dump structure invalid')
        with private_file(dump) as (stream, info):
            digest = hashlib.sha256()
            for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                remaining()
                digest.update(chunk)
            metadata = {'format_version': DB_ONLY_FORMAT, 'backup_id': backup_id,
                        'app_version': 'manifest:' + installed_manifest,
                        'share_policy': snapshot['share_policy'],
                        'db_dump': names['db_dump'], 'db_dump_size': info.st_size,
                        'db_dump_sha256': digest.hexdigest()}
        storage.backup_fence(snapshot, source_fd, acquire=False)
        write_control(directory, metadata, names['meta'])
        raw = read_small(directory / names['meta'], 16384)
        fd = os.open(directory / names['meta_sha256'],
                     os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as stream:
            stream.write((hashlib.sha256(raw).hexdigest() + '  ' + names['meta'] + '\n').encode())
            stream.flush()
            os.fsync(stream.fileno())
        fsync_directory(directory)
        return backup_id
    finally:
        os.close(source_fd)


def capture_active(storage, root, inherited_fds, environment, directory, *, drain_handoff=None):
    require(not any(directory.iterdir()), 'checkpoint destination must be empty')
    identity = environment['HOMECLOUD_RECOVERY_MANIFEST_SHA256']
    operation_id = secrets.token_hex(32)

    db_only = requested_db_only(environment)
    require(not db_only or SSD_CHECKPOINT_HANDOFF in environment,
            'database-only checkpoint requires SSD admission')
    upload_plan = None
    external_authority = environment.get(EXTERNAL_AUTHORITY_HANDOFF)
    if external_authority is not None:
        require(type(external_authority) is str and HASH.fullmatch(external_authority)
                and SSD_CHECKPOINT_HANDOFF in environment, 'invalid external library checkpoint authority')
    if SSD_CHECKPOINT_HANDOFF in environment:
        from recovery_config import qualify_user_upload_recovery_config
        upload_plan = qualify_user_upload_recovery_config(
            environment, verify_physical=True)
        require(upload_plan['upload_contract']['mode'] == 'on',
                'SSD checkpoint requires ON authority')
        require(str(directory) == environment.get('HOMECLOUD_UPDATE_CHECKPOINT_DIR'),
                'SSD checkpoint destination differs from handoff')
        require(upload_plan.get(EXTERNAL_AUTHORITY_KEY) == external_authority
                and ('external_override' in upload_plan) == (external_authority is not None),
                'external library checkpoint authority differs from the qualified plan')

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
        if external_authority is not None:
            record[EXTERNAL_AUTHORITY_KEY] = external_authority
        write_control(directory, record, CAPTURE_FILE)

    options = {} if upload_plan is None else {'upload_plan': upload_plan}
    if drain_handoff is not None:
        require(upload_plan is not None, 'SSD drain requires qualified checkpoint upload plan')
        options['drain_handoff'] = drain_handoff
    with storage.release_backup_window(
        restart=False,
        before_stop=record_capture,
        checkpoint_operation=operation_id,
        **options,
    ) as window:
        operation_fd = window['operation_fd']
        marker_identity = window['marker_identity']
        require(operation_fd in inherited_fds and valid_marker(marker_identity), 'invalid checkpoint fence')
        backup_environment = {
            **environment,
            'HOMECLOUD_BACKUP_OPERATION_FD': str(operation_fd),
            'HOMECLOUD_BACKUP_MARKER_IDENTITY': json.dumps(marker_identity),
        }
        def produce_backup():
            if db_only:
                from recovery_config import compose_command
                return produce_db_only_backup(storage, window['snapshot'], root,
                                              compose_command(), directory, identity, capture_timeout)
            process = subprocess.run(
                ['/bin/bash', str(root / 'scripts/backup.sh'), '--yes'],
                cwd=root, env=backup_environment, pass_fds=inherited_fds,
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                timeout=capture_timeout, check=False,
            )
            require(process.returncode == 0, 'checkpoint backup failed')
            return completed_backup(process.stdout)

        if upload_plan is not None:
            snapshot = window['snapshot']
            receipt = capture_ssd_checkpoint(
                storage, snapshot, operation_fd, marker_identity,
                environment, directory, produce_backup)
            admission = qualify_ssd_checkpoint_restore(
                storage, snapshot, operation_fd, marker_identity,
                environment, directory, operation_id=operation_id)
            require(
                admission['backup_id'] == receipt['backup_id']
                and admission['operation_id'] == receipt['operation_id']
                and admission['metadata_sha256'] == receipt['metadata_sha256']
                and admission['upload_contract'] == upload_plan['upload_contract']
                and admission['upload_physical'] == upload_plan['upload_physical'],
                'SSD checkpoint restore admission differs from capture',
            )
            return receipt

        backup_id = produce_backup()
        metadata = verify_backup(directory, backup_id, identity)
        if metadata['format_version'] == '2':
            check_checkpoint_policy(metadata, storage.resolve_storage())
        receipt = {
            'format': FORMAT, 'installed_manifest_sha256': identity,
            'backup_id': backup_id, 'marker_identity': marker_identity,
        }
        write_control(directory, receipt)
    return receipt


def ssd_record_bytes(record):
    return json.dumps(record, sort_keys=True).encode() + b'\n'


def read_ssd_record(directory, name):
    raw = read_small(directory / name, 16384)
    record = json.loads(raw)
    require(type(record) is dict and raw == ssd_record_bytes(record),
            'invalid SSD checkpoint record encoding')
    return record, hashlib.sha256(raw).hexdigest()


def new_ssd_record(directory, name, record):
    # The operation lock and the private checkpoint directory belong to the
    # caller. Never overwrite retained evidence from a previous attempt.
    require(not os.path.lexists(directory / name), 'retained SSD checkpoint record')
    descriptor, temporary = tempfile.mkstemp(prefix='.ssd-checkpoint-', dir=directory)
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            stream.write(ssd_record_bytes(record))
            stream.flush()
            os.fsync(stream.fileno())
        # Atomic no-clobber publication. The temporary link is removed before
        # the strict single-link reader or directory fsync can admit success.
        os.link(temporary, directory / name, follow_symlinks=False)
        Path(temporary).unlink()
        fsync_directory(directory)
    finally:
        Path(temporary).unlink(missing_ok=True)
    actual, digest = read_ssd_record(directory, name)
    require(actual == record, 'SSD checkpoint record changed')
    return digest


def ssd_capture_intent(directory, environment, evidence):
    raw = read_small(directory / CAPTURE_FILE, 4096)
    capture = parse_capture(raw, environment)
    require(type(evidence) is dict and set(evidence) == {
        'format', 'manifest_sha256', 'runtime_sha256', 'upload_contract',
        'upload_physical', 'workspace_inventory_sha256', 'marker_identity',
        'container_id', 'storage_identity', 'pending_guard_sha256',
    } and evidence['format'] == 'homecloud-ssd-quiescence-v1',
        'invalid SSD quiescence evidence')
    require(evidence['manifest_sha256'] == capture['installed_manifest_sha256']
            and evidence['runtime_sha256'] == capture['runtime_sha256']
            and valid_marker(capture['marker_identity'])
            and evidence['marker_identity'] == capture['marker_identity']
            and evidence['storage_identity'] == capture['storage_identity']
            and evidence['container_id'] == capture['service_identities']['backend'][0],
            'SSD checkpoint capture identity mismatch')
    require(all(type(evidence[k]) is str and HASH.fullmatch(evidence[k])
                for k in ('workspace_inventory_sha256', 'pending_guard_sha256')),
            'invalid SSD checkpoint evidence hash')
    contract = evidence['upload_contract']
    require(type(contract) is dict and set(contract) == {
        'mode', 'inventory_sha256', 'override', 'override_sha256', 'gate_sha256',
    } and contract['mode'] == 'on'
        and contract['override'] == '/etc/homecloud/upload-ssd.compose.json'
        and all(type(contract[k]) is str and HASH.fullmatch(contract[k])
                for k in ('inventory_sha256', 'override_sha256', 'gate_sha256')),
        'invalid SSD checkpoint local contract')
    physical = evidence['upload_physical']
    require(type(physical) is dict and set(physical) == {
        'uuid', 'mount_source', 'filesystem_type', 'mount_identity',
        'workspace_identity', 'marker_identity', 'marker_sha256',
    } and type(physical['uuid']) is str and re.fullmatch(r'[A-Za-z0-9-]+', physical['uuid'])
        and type(physical['mount_source']) is str and re.fullmatch(r'/dev/[A-Za-z0-9_-]+', physical['mount_source'])
        and physical['filesystem_type'] in ('ext4', 'xfs')
        and all(valid_marker(physical[k]) for k in ('mount_identity', 'workspace_identity', 'marker_identity'))
        and len({physical[k][0] for k in ('mount_identity', 'workspace_identity', 'marker_identity')}) == 1
        and len({tuple(physical[k]) for k in ('mount_identity', 'workspace_identity', 'marker_identity')}) == 3
        and physical['workspace_identity'][0] != capture['storage_identity'][0]
        and type(physical['marker_sha256']) is str and HASH.fullmatch(physical['marker_sha256']),
        'invalid SSD checkpoint physical evidence')
    return {'format': SSD_INTENT_FORMAT, 'operation_id': capture['operation_id'],
            'capture_sha256': hashlib.sha256(raw).hexdigest(),
            'evidence': json.loads(ssd_record_bytes(evidence))}


def ssd_artifact_identity(directory, names):
    result = {}
    for role, name in names.items():
        with private_file(directory / name) as (_, info):
            result[role] = (info.st_dev, info.st_ino, info.st_size,
                            info.st_mtime_ns, info.st_ctime_ns)
    return result


def requested_db_only(environment):
    profile = environment.get(DB_ONLY_HANDOFF, 'full-v1')
    require(profile in ('full-v1', DB_ONLY_FORMAT), 'invalid update checkpoint profile')
    return profile == DB_ONLY_FORMAT


def receipt_db_only(receipt, environment):
    format_ = receipt.get('format')
    require(format_ in (SSD_RECEIPT_FORMAT, DB_ONLY_RECEIPT_FORMAT),
            'invalid SSD checkpoint receipt format')
    db_only = format_ == DB_ONLY_RECEIPT_FORMAT
    if DB_ONLY_HANDOFF in environment:
        require(db_only == requested_db_only(environment),
                'SSD checkpoint profile differs from requested mode')
    return db_only


def verify_ssd_checkpoint(directory, environment, evidence):
    """Validate an SSD receipt against independently qualified current evidence.

    Not a recovery admission API: the caller must still own the write fence
    and perform the recovery/rollback checks for the appropriate generation.
    """
    require(not os.path.lexists(directory / CONTROL_FILE), 'legacy checkpoint receipt present')
    intent, digest = read_ssd_record(directory, SSD_INTENT_FILE)
    require(intent == ssd_capture_intent(directory, environment, evidence),
            'SSD checkpoint intent mismatch')
    receipt, _ = read_ssd_record(directory, SSD_RECEIPT_FILE)
    db_only = receipt_db_only(receipt, environment)
    require(set(receipt) == {'format', 'operation_id', 'intent_sha256', 'backup_id', 'metadata_sha256'}
            and receipt['operation_id'] == intent['operation_id']
            and receipt['intent_sha256'] == digest,
            'SSD checkpoint receipt mismatch')
    names = artifact_names(receipt['backup_id'], db_only=db_only)
    if db_only:
        require({p.name for p in directory.iterdir()} == set(names.values()) |
                {CAPTURE_FILE, SSD_INTENT_FILE, SSD_RECEIPT_FILE},
                'database-only checkpoint artifact inventory mismatch')
    raw = read_small(directory / names['meta'], 16384)
    require(hashlib.sha256(raw).hexdigest() == receipt['metadata_sha256'],
            'SSD checkpoint metadata binding mismatch')
    metadata = verify_backup(directory, receipt['backup_id'], environment['HOMECLOUD_RECOVERY_MANIFEST_SHA256'], db_only=db_only)
    require(read_small(directory / names['meta'], 16384) == raw,
            'SSD checkpoint metadata changed during verification')
    return receipt, metadata


def capture_ssd_checkpoint(storage, snapshot, operation_fd, marker_identity,
                           environment, directory, capture_backup):
    """Bind a capture to a stopped, inhibited SSD ON system under its flock.

    capture_backup is the existing backup artifact producer (returns backup id).
    This primitive does not stop/start services or clear the maintenance marker.
    Its separate receipt is deliberately not accepted by the legacy OFF path.
    """
    for name in (CONTROL_FILE, SSD_INTENT_FILE, SSD_RECEIPT_FILE):
        require(not os.path.lexists(directory / name), 'retained checkpoint evidence')
    require({path.name for path in directory.iterdir()} == {CAPTURE_FILE},
            'SSD checkpoint requires a fresh capture directory')
    prepared = None
    committed = None
    db_only = requested_db_only(environment)

    def publish(evidence):
        nonlocal committed
        require(prepared is not None, 'SSD checkpoint capture missing')
        intent, digest, backup_id, metadata_sha, identities = prepared
        actual, actual_digest = read_ssd_record(directory, SSD_INTENT_FILE)
        require(actual == intent == ssd_capture_intent(directory, environment, evidence)
                and digest == actual_digest, 'SSD checkpoint intent changed')
        names = artifact_names(backup_id, db_only=db_only)
        if db_only:
            require({p.name for p in directory.iterdir()} == set(names.values()) | {CAPTURE_FILE, SSD_INTENT_FILE},
                    'database-only checkpoint artifact inventory mismatch')
        require(hashlib.sha256(read_small(directory / names['meta'], 16384)).hexdigest() == metadata_sha,
                'SSD checkpoint metadata changed before publication')
        require(ssd_artifact_identity(directory, names) == identities,
                'SSD checkpoint artifacts changed before publication')
        require(not os.path.lexists(directory / CONTROL_FILE), 'legacy checkpoint receipt present')
        receipt = {'format': DB_ONLY_RECEIPT_FORMAT if db_only else SSD_RECEIPT_FORMAT, 'operation_id': intent['operation_id'],
                   'intent_sha256': digest, 'backup_id': backup_id,
                   'metadata_sha256': metadata_sha}
        new_ssd_record(directory, SSD_RECEIPT_FILE, receipt)
        committed = receipt

    with storage.upload_checkpoint_fence(snapshot, operation_fd, marker_identity, publish=publish) as (evidence, confirm):
        intent = ssd_capture_intent(directory, environment, evidence)
        require(evidence['storage_identity'] == snapshot['bind_identity']
                and evidence['container_id'] == snapshot['container_id']
                and evidence['marker_identity'] == marker_identity,
                'SSD checkpoint snapshot mismatch')
        digest = new_ssd_record(directory, SSD_INTENT_FILE, intent)
        backup_id = capture_backup()
        names = artifact_names(backup_id, db_only=db_only)
        identities = ssd_artifact_identity(directory, names)
        raw = read_small(directory / names['meta'], 16384)
        metadata = verify_backup(directory, backup_id, environment['HOMECLOUD_RECOVERY_MANIFEST_SHA256'], db_only=db_only)
        check_checkpoint_policy(metadata, snapshot)
        require(read_small(directory / names['meta'], 16384) == raw,
                'SSD checkpoint metadata changed during capture')
        require(ssd_capture_intent(directory, environment, confirm()) == intent,
                'SSD checkpoint authority changed during capture')
        require(ssd_artifact_identity(directory, names) == identities,
                'SSD checkpoint artifacts changed during capture')
        prepared = (intent, digest, backup_id, hashlib.sha256(raw).hexdigest(), identities)
    require(committed is not None, 'SSD checkpoint publication missing')
    return committed


def qualify_ssd_checkpoint_restore(storage, snapshot, operation_fd, marker_identity,
                                   environment, directory, *, operation_id,
                                   validate=None, commit=None):
    """Admit the original inhibited capture, optionally publish a transaction.

    The paired internal callbacks run inside the live SSD fence. Validation
    may restore SQL only into an isolated probe; commit may publish rollback
    evidence and the durable journal, never remove maintenance or start writers.
    Without callbacks this remains the existing read-only admission.
    """
    require((validate is None and commit is None)
            or (callable(validate) and callable(commit)),
            'SSD transaction requires paired validation and publication')
    require(type(operation_id) is str and HASH.fullmatch(operation_id),
            'invalid expected SSD restore operation')
    directory = Path(directory)
    require(str(directory) == environment.get('HOMECLOUD_UPDATE_CHECKPOINT_DIR'),
            'SSD restore checkpoint directory differs from handoff')

    def directory_identity():
        info = directory.lstat()
        require(directory.is_absolute() and directory.resolve(strict=True) == directory
                and stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
                and stat.S_IMODE(info.st_mode) == 0o700,
                'unsafe SSD restore checkpoint directory')
        return (info.st_dev, info.st_ino, info.st_uid, info.st_gid,
                info.st_mode, info.st_mtime_ns, info.st_ctime_ns)

    original_directory = directory_identity()
    snapshot = json.loads(ssd_record_bytes(snapshot))
    marker_identity = list(marker_identity)
    capture_raw = read_small(directory / CAPTURE_FILE, 4096)
    capture = parse_capture(capture_raw, environment)
    require(capture['operation_id'] == operation_id
            and capture['marker_identity'] == marker_identity
            and capture['storage_identity'] == snapshot['bind_identity']
            and capture['service_identities']['backend'][0] == snapshot['container_id'],
            'SSD restore capture differs from expected transaction')

    def verify_services():
        services = storage.release_service_inventory(snapshot, require_ready=False)
        actual = {name: list(pair) for name, pair in
                  storage.release_service_identities(services).items()}
        require(actual == capture['service_identities'],
                'SSD restore original service identities changed')
        for name, item in services.items():
            state = item.get('State') or {}
            require(state.get('Paused') is False and state.get('Restarting') is False,
                    'SSD restore service state unqualified')
            if name == 'db':
                require(state.get('Running') is True and state.get('Status') == 'running'
                        and (state.get('Health') or {}).get('Status') == 'healthy',
                        'SSD restore database not healthy')
            else:
                require(state.get('Running') is False and state.get('Status') == 'exited',
                        'SSD restore writers not stopped')

    prepared = None
    result = None

    def finalize(evidence):
        nonlocal result
        require(prepared is not None, 'SSD restore qualification incomplete')
        plan, frozen, names, identities = prepared
        require(ssd_record_bytes(evidence) == frozen,
                'SSD restore current authority changed')
        verify_services()
        require(directory_identity() == original_directory
                and {path.name for path in directory.iterdir()} == set(names.values())
                and ssd_artifact_identity(directory, names) == identities
                and not os.path.lexists(directory / CONTROL_FILE),
                'SSD restore checkpoint artifacts changed')
        if commit is not None:
            commit(json.loads(ssd_record_bytes(plan)), confirm)
        result = json.loads(ssd_record_bytes(plan))

    with storage.upload_checkpoint_fence(snapshot, operation_fd, marker_identity,
                                         publish=finalize) as (evidence, confirm):
        verify_services()
        receipt, receipt_sha = read_ssd_record(directory, SSD_RECEIPT_FILE)
        db_only = receipt_db_only(receipt, environment)
        names = {**artifact_names(receipt.get('backup_id'), db_only=db_only),
                 'capture': CAPTURE_FILE, 'intent': SSD_INTENT_FILE,
                 'receipt': SSD_RECEIPT_FILE}
        require({path.name for path in directory.iterdir()} == set(names.values()),
                'SSD restore checkpoint artifact inventory mismatch')
        identities = ssd_artifact_identity(directory, names)
        verified, metadata = verify_ssd_checkpoint(directory, environment, evidence)
        # Restore admission is stricter than the legacy capture/abort check:
        # a v1 backup without policy evidence is only valid for a legacy target.
        from recovery_config import check_share_policy_restore, ConfigError
        try:
            check_share_policy_restore(dict(metadata, format_version='2') if db_only else metadata, snapshot['share_policy'])
        except (ConfigError, KeyError):
            raise CheckpointError('SSD restore checkpoint share policy mismatch') from None
        require(verified == receipt
                and read_small(directory / CAPTURE_FILE, 4096) == capture_raw
                and read_ssd_record(directory, SSD_RECEIPT_FILE) == (receipt, receipt_sha)
                and ssd_artifact_identity(directory, names) == identities
                and directory_identity() == original_directory,
                'SSD restore checkpoint changed during qualification')
        plan = {'format': 'homecloud-ssd-restore-admission-v1',
                'operation_id': operation_id, 'backup_id': receipt['backup_id'],
                'capture_sha256': hashlib.sha256(capture_raw).hexdigest(),
                'receipt_sha256': receipt_sha, 'metadata_sha256': receipt['metadata_sha256'],
                'intent_sha256': receipt['intent_sha256'],
                'manifest_sha256': capture['installed_manifest_sha256'],
                'runtime_sha256': capture['runtime_sha256'],
                'upload_contract': evidence['upload_contract'],
                'upload_physical': evidence['upload_physical']}
        prepared = (json.loads(ssd_record_bytes(plan)), ssd_record_bytes(evidence),
                    names, identities)
        if validate is not None:
            validate(json.loads(ssd_record_bytes(plan)))
    require(result is not None, 'SSD restore final qualification missing')
    return result


def recover_active(storage, environment, directory):
    require(SSD_CHECKPOINT_HANDOFF not in environment,
            'SSD checkpoint cannot use legacy recovery')
    identity = environment['HOMECLOUD_RECOVERY_MANIFEST_SHA256']
    with storage.release_backup_operation_lock(environment) as operation_fd:
        storage.assert_no_release_foreign_transaction()
        # Never treat SSD evidence, including a half-written capture or a
        # dangling link, as a legacy OFF checkpoint. Resume is a separate gate.
        require(not any(os.path.lexists(directory / name) for name in
                        (SSD_INTENT_FILE, SSD_RECEIPT_FILE)),
                'SSD checkpoint requires qualified SSD recovery')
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


def run_helper(action, config, inherited_fds, environment, directory, *, drain_handoff=None):
    ssd = SSD_CHECKPOINT_HANDOFF in environment
    require(not ssd or action == 'capture',
            'SSD checkpoint cannot use legacy recovery')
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

    require(SSD_DRAIN_FD_ENV not in environment, 'unexpected SSD drain descriptor')
    args = ['/usr/bin/python3', '-I', '-B', '-S', str(code / 'deploy/user/update-backup.py'), action]
    options = dict(cwd=root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                   stderr=subprocess.PIPE, timeout=helper_timeout)
    if drain_handoff is None:
        process = run_helper_process(
            args, env=child_env, pass_fds=tuple(inherited_fds), **options)
    else:
        require(ssd and action == 'capture', 'SSD drain requires owned checkpoint capture')
        with open_ssd_drain_channel(drain_handoff) as channel:
            fd = channel[1].fileno()
            process = run_helper_process(
                args, env={**child_env, SSD_DRAIN_FD_ENV: str(fd)},
                pass_fds=(*inherited_fds, fd), drain_channel=channel, **options)
    require(process.returncode == 0 and len(process.stdout) <= 4096, 'checkpoint helper failed')
    if ssd:
        intent, _ = read_ssd_record(directory, SSD_INTENT_FILE)
        evidence = intent['evidence']
        require(environment[SSD_CHECKPOINT_HANDOFF] == json.dumps(
                    evidence['upload_contract'], sort_keys=True, separators=(',', ':')),
                'SSD checkpoint helper handoff differs from retained evidence')
        # Transport/artifact verification only, never restart authorization.
        receipt, _ = verify_ssd_checkpoint(directory, child_env, evidence)
        require(process.stdout == ssd_record_bytes(receipt),
                'SSD checkpoint helper receipt mismatch')
        return receipt

    return parse_control(process.stdout, environment['HOMECLOUD_RECOVERY_MANIFEST_SHA256'],
                         allow_incomplete=action == 'recover')


def capture(config, inherited_fds, environment, directory, *, drain_handoff=None):
    return run_helper('capture', config, inherited_fds, environment, directory,
                      drain_handoff=drain_handoff)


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
    drain_fd = environment.pop(SSD_DRAIN_FD_ENV, None)
    os.environ.pop(SSD_DRAIN_FD_ENV, None)
    os.environ.update(environment)
    if drain_fd is not None:
        require(sys.argv[1] == 'capture' and SSD_CHECKPOINT_HANDOFF in environment,
                'drain descriptor outside SSD capture')
        with receive_ssd_drain_channel(drain_fd, inherited_fds,
                append_checkpoint=recovery_config.ORDINARY_APPEND_GENERATION in environment) as notify:
            receipt = capture_active(recovery_storage, root, inherited_fds, environment, directory,
                                     drain_handoff=notify)
    elif sys.argv[1] == 'recover':
        receipt = recover_active(recovery_storage, environment, directory)
    else:
        receipt = capture_active(recovery_storage, root, inherited_fds, environment, directory)
    print(json.dumps(receipt, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        sys.exit('STOP: HomeCloud update checkpoint refused')
