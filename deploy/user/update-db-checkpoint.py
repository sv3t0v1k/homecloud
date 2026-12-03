"""Validate a local SQL checkpoint on the qualified candidate PostgreSQL image."""

import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import subprocess
import time


PIN = re.compile(r'[A-Za-z0-9][A-Za-z0-9./:_-]*@sha256:[a-f0-9]{64}\Z')
IMAGE_ID = re.compile(r'sha256:[a-f0-9]{64}\Z')
PGDATA = '/var/lib/postgresql/data'
TMPFS = {
    '/var/run/postgresql': 16777216,
    '/tmp': 16777216,
}
PSQL = ('psql', '-X', '-v', 'ON_ERROR_STOP=1', '-At', '-U', 'homecloud', '-d', 'homecloud')
STARTED = 'test "$(head -n 1 "$PGDATA/postmaster.pid")" = 1; exec "$@"'
RESTORE = 'set -o pipefail; gzip -dc | psql -X -v ON_ERROR_STOP=1 -U homecloud -d homecloud >/dev/null'
ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/root'}


class ValidationError(Exception):
    """The isolated validation could not prove recovery of the SQL dump."""


def command(docker, *args, timeout=30, stdin=subprocess.DEVNULL):
    try:
        return subprocess.run(
            [*docker, *args], env=ENV, stdin=stdin, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, timeout=timeout, check=False,
        )
    except subprocess.TimeoutExpired:
        raise ValidationError(
            'isolated PostgreSQL command exceeded time budget'
        ) from None
    except (OSError, subprocess.SubprocessError):
        raise ValidationError('isolated PostgreSQL Docker command unavailable') from None


def image_id(docker, ref):
    result = command(docker, 'image', 'inspect', '--format', '{{.Id}}\n{{json .Config.Volumes}}', ref)
    if result.returncode:
        raise ValidationError('qualified PostgreSQL image unavailable locally')
    try:
        identity, raw_volumes = result.stdout.decode('utf-8').splitlines()
        volumes = json.loads(raw_volumes)
    except (UnicodeError, ValueError):
        raise ValidationError('invalid PostgreSQL image evidence') from None
    if not IMAGE_ID.fullmatch(identity):
        raise ValidationError('invalid PostgreSQL image identity')
    if volumes is not None and (not isinstance(volumes, dict) or set(volumes) - (set(TMPFS) | {PGDATA})):
        raise ValidationError('unexpected PostgreSQL image volumes')
    return identity


def check_restore_space(docker, database_bytes, dump_bytes):
    if type(database_bytes) is not int or database_bytes <= 0:
        raise ValidationError('invalid source database size')

    result = command(docker, 'info', '--format', '{{.DockerRootDir}}')
    if result.returncode:
        raise ValidationError('Docker storage location unavailable')

    try:
        location = Path(result.stdout.decode('utf-8').strip())
        if not location.is_absolute():
            raise ValueError('invalid Docker root')
        location = (location / 'volumes').resolve(strict=True)
        if not location.is_dir():
            raise ValueError('invalid Docker volume root')
        available = shutil.disk_usage(location).free
    except (OSError, ValueError):
        raise ValidationError('Docker storage capacity unavailable') from None

    # Conservative reserve for restored data, indexes, WAL and initdb.
    required = 2 * max(database_bytes, dump_bytes) + 256 * 1024 * 1024

    if available < required:
        raise ValidationError(
            'insufficient Docker storage for isolated PostgreSQL restore'
        )


    return location


def check_actual_volume(docker, name, expected_root, required_bytes):
    result = command(
        docker, 'inspect', '--format', '{{json .Mounts}}', name,
    )

    if result.returncode:
        raise ValidationError('isolated volume identity unavailable')

    try:
        mounts = json.loads(result.stdout)
        selected = [
            item for item in mounts
            if item.get('Destination') == PGDATA
        ]

        if len(selected) != 1:
            raise ValueError('invalid PostgreSQL mount count')

        mount = selected[0]

        if mount.get('Type') != 'volume' or mount.get('Driver') != 'local':
            raise ValueError('unqualified PostgreSQL volume driver')

        source = Path(mount['Source']).resolve(strict=True)

        if (
            expected_root not in source.parents
            or source.stat().st_dev != expected_root.stat().st_dev
            or not source.is_dir()
        ):
            raise ValueError('unexpected PostgreSQL volume filesystem')

        if shutil.disk_usage(source).free < required_bytes:
            raise ValidationError(
                'insufficient actual PostgreSQL volume capacity'
            )

    except (OSError, ValueError, TypeError, KeyError):
        raise ValidationError(
            'isolated PostgreSQL volume identity refused'
        ) from None


def bounded_restore_timeout(database_bytes, dump_bytes, requested=None):
    if (
        type(database_bytes) is not int or database_bytes <= 0
        or type(dump_bytes) is not int or dump_bytes <= 0
    ):
        raise ValidationError('invalid restore resource size')

    baseline = (
        600
        + (max(database_bytes, dump_bytes) + 262143) // 262144
    )

    if requested is not None:
        if type(requested) is not int or requested <= 0:
            raise ValidationError('invalid restore time budget')
        baseline = max(baseline, requested)

    if baseline > 30 * 86400:
        raise ValidationError('restore time budget exceeds admission limit')

    return baseline


def validate(docker, db_ref, dump_path, check_history, *,
             database_bytes, restore_timeout=None):
    """Require a successful SQL restore and the previous migration history.

    The HomeCloud user installer fixes the database and role to ``homecloud``.
    The checkpoint already passed the worker's content-hash verification.
    """
    if not isinstance(db_ref, str) or not PIN.fullmatch(db_ref):
        raise ValidationError('unpinned PostgreSQL image')
    if (len(docker) != 5 or tuple(docker[:2]) != ('docker', '--config')
            or not Path(docker[2]).is_absolute() or '..' in Path(docker[2]).parts
            or tuple(docker[3:]) != ('--host', 'unix:///var/run/docker.sock')):
        raise ValidationError('invalid local Docker authority')

    try:
        fd = os.open(dump_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        raise ValidationError('PostgreSQL checkpoint unavailable') from None
    with os.fdopen(fd, 'rb') as dump:
        info = os.fstat(dump.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size == 0):
            raise ValidationError('unsafe PostgreSQL checkpoint file')
        validate_isolated(
            docker, db_ref, dump, check_history,
            database_bytes=database_bytes,
            restore_timeout=restore_timeout,
        )


def validate_isolated(docker, ref, dump, check_history, *,
                      database_bytes, restore_timeout=None):
    image = image_id(docker, ref)
    dump_bytes = os.fstat(dump.fileno()).st_size

    volume_root = check_restore_space(
        docker, database_bytes, dump_bytes,
    )

    timeout = bounded_restore_timeout(
        database_bytes, dump_bytes, restore_timeout,
    )
    name = 'homecloud-checkpoint-' + secrets.token_hex(16)
    mounts = [
        '--mount',
        'type=volume,target=' + PGDATA + ',volume-nocopy',
    ]
    for path, limit in TMPFS.items():
        mounts += ['--tmpfs', f'{path}:rw,noexec,nosuid,size={limit}']
    created = command(
        docker, 'create', '--name', name, '--pull=never', '--platform=linux/amd64',
        '--network', 'none', '--read-only', '--security-opt', 'no-new-privileges',
        '--memory', '512m', '--memory-swap', '512m', '--cpus', '1', '--pids-limit', '128',
        *mounts, '-e', 'PGDATA=' + PGDATA, '-e', 'POSTGRES_USER=homecloud',
        '-e', 'POSTGRES_DB=homecloud', '-e', 'POSTGRES_PASSWORD=' + secrets.token_hex(24),
        image, 'postgres', '-c', 'listen_addresses=',
    )
    if created.returncode:
        raise ValidationError('isolated PostgreSQL container creation refused')

    try:
        check_actual_volume(
            docker, name, volume_root,
            2 * max(database_bytes, dump_bytes) + 256 * 1024 * 1024,
        )

        if command(docker, 'start', name).returncode:
            raise ValidationError('isolated PostgreSQL container failed to start')
        # Check the final foreground server, not the entrypoint's temporary initdb server.
        for _ in range(30):
            ready = command(docker, 'exec', name, 'sh', '-ec', STARTED, 'sh', *PSQL, '-c', 'SELECT 1', timeout=5)
            if not ready.returncode and ready.stdout.strip() == b'1':
                break
            time.sleep(1)
        else:
            raise ValidationError('isolated PostgreSQL server did not become ready')

        if command(docker, 'exec', '-i', name, 'sh', '-ec', RESTORE, timeout=timeout, stdin=dump).returncode:
            raise ValidationError('isolated PostgreSQL restore refused')
        applied = command(docker, 'exec', name, *PSQL, '-c', 'SELECT "timestamp", name FROM public.migrations ORDER BY id')
        if applied.returncode or len(applied.stdout) > 1024 * 1024:
            raise ValidationError('isolated PostgreSQL migration history unavailable')
        check_history([line.split('|') for line in applied.stdout.decode('utf-8').splitlines()])
    finally:
        if command(docker, 'rm', '-f', '-v', name).returncode:
            raise ValidationError('isolated PostgreSQL cleanup failed')
