"""Validate a local SQL checkpoint on the qualified candidate PostgreSQL image."""

import hashlib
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


def command(docker, *args, timeout=30, stdin=subprocess.DEVNULL, input_data=None):
    try:
        feed = {'stdin':stdin} if input_data is None else {'input':input_data}
        return subprocess.run(
            [*docker, *args], env=ENV, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, timeout=timeout, check=False, **feed,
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
    return _validate(docker,db_ref,dump_path,check_history,database_bytes=database_bytes,
                     restore_timeout=restore_timeout,ordinary_sql=None)



_ORDINARY_SCHEMA_GUARD = b"""DO $ordinary_schema$
BEGIN
 IF to_regclass('public.users') IS NULL OR to_regclass('public.files') IS NULL OR
    to_regclass('public.folders') IS NULL OR to_regclass('public.migrations') IS NULL OR
    to_regclass('public.upload_workspaces') IS NULL OR to_regclass('public.upload_chunks') IS NULL OR
    to_regclass('public.upload_sessions') IS NULL OR to_regclass('public.ssd_finalization_operations') IS NULL THEN
  RAISE EXCEPTION 'Missing ordinary recovery schema';
 END IF;
END $ordinary_schema$;
"""
_ORDINARY_EXTERNAL_GUARD = b"""DO $ordinary_external$
BEGIN
 IF to_regclass('public.external_library_uploads') IS NULL OR
    to_regclass('public.external_library_links') IS NULL THEN
  RAISE EXCEPTION 'Missing external library delivery schema';
 END IF;
 IF EXISTS (SELECT 1 FROM public.external_library_uploads
            WHERE state IS NULL OR state NOT IN ('done','failed')) THEN
  RAISE EXCEPTION 'External library delivery requires reconciliation';
 END IF;
END $ordinary_external$;
"""

# recovery-pending.sql already verifies all operation rows and exact migration
# identity when present. An active v3 scope must also reject the older schema
# if both its journal and migration are missing.
_ORDINARY_APPEND_GUARD = b"""DO $ordinary_append$
BEGIN
 IF to_regclass('public.nfs_append_operations') IS NULL OR
    to_regclass('public.migrations') IS NULL THEN
  RAISE EXCEPTION 'Missing NFS append operation schema';
 END IF;
END $ordinary_append$;
"""



def validate_ordinary(docker, db_ref, dump_path, check_history, *,
                      database_bytes, guard, guard_sha256, external_profile,
                      restore_timeout=None, append_profile=False, management_restore=False):
    """Run the signed ordinary SQL check only against its disposable PG.

    guard and its expected fingerprint are from the independently verified
    signed installed source, not from the application archive or operator environment.
    """
    if (type(external_profile) is not bool or type(append_profile) is not bool or type(management_restore) is not bool
            or (append_profile and not external_profile) or type(guard) is not bytes
            or not 1 <= len(guard) <= 64 * 1024 or type(guard_sha256) is not str
            or hashlib.sha256(guard).hexdigest() != guard_sha256):
        raise ValidationError('invalid signed ordinary restore validation guard')
    sql = (b'BEGIN READ ONLY;\nSET LOCAL statement_timeout = 45000;\n'
           + (b"SET LOCAL homecloud.management_restore = 'on';\n" if management_restore else b'')
           + _ORDINARY_SCHEMA_GUARD + guard + b'\n'
           + (_ORDINARY_EXTERNAL_GUARD if external_profile else b'')
           + (_ORDINARY_APPEND_GUARD if append_profile else b'') + b'COMMIT;\n')
    return _validate(docker,db_ref,dump_path,check_history,database_bytes=database_bytes,
                     restore_timeout=restore_timeout,ordinary_sql=sql)


def _validate(docker, db_ref, dump_path, check_history, *,
              database_bytes, restore_timeout, ordinary_sql):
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
            restore_timeout=restore_timeout,ordinary_sql=ordinary_sql,
        )



def recover_owned_ordinary_helper(docker, name, image, volume_root):
    """Retire an ambiguous create only when the exact owned helper is proved."""
    result = command(docker,'inspect',name)
    if result.returncode or not 1 <= len(result.stdout) <= 256 * 1024:
        return False
    try:
        records = json.loads(result.stdout)
        if type(records) is not list or len(records) != 1:
            return False
        view = records[0]
        identity = view['Id']
        settings = view['HostConfig']
        mounts = view['Mounts']
        if (type(identity) is not str or not re.fullmatch(r'[a-f0-9]{64}',identity)
                or view['Image'] != image or view['Config']['Labels']['homecloud.restore.validation'] != name
                or settings['NetworkMode'] != 'none' or settings['ReadonlyRootfs'] is not True
                or type(mounts) is not list or len(mounts) != 1
                or mounts[0]['Type'] != 'volume' or mounts[0]['Driver'] != 'local'
                or mounts[0]['Destination'] != PGDATA
                or mounts[0].get('RW') is not True):
            return False
        source = Path(mounts[0]['Source']).resolve(strict=True)
        if volume_root not in source.parents or source.stat().st_dev != volume_root.stat().st_dev:
            return False
        return command(docker,'rm','-f','-v',identity).returncode == 0
    except (OSError,ValueError,TypeError,KeyError,ValidationError):
        return False


def validate_isolated(docker, ref, dump, check_history, *,
                      database_bytes, restore_timeout=None, ordinary_sql=None):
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
        *(['--label','homecloud.restore.validation=' + name] if ordinary_sql is not None else []),
        '--network', 'none', '--read-only', '--security-opt', 'no-new-privileges',
        '--memory', '512m', '--memory-swap', '512m', '--cpus', '1', '--pids-limit', '128',
        *mounts, '-e', 'PGDATA=' + PGDATA, '-e', 'POSTGRES_USER=homecloud',
        '-e', 'POSTGRES_DB=homecloud', '-e', 'POSTGRES_PASSWORD=' + secrets.token_hex(24),
        image, 'postgres', '-c', 'listen_addresses=',
    )
    if created.returncode:
        raise ValidationError('isolated PostgreSQL container creation refused')

    if ordinary_sql is not None:
        try:
            created_id = created.stdout.decode('ascii').strip()
        except UnicodeError:
            created_id = ''
        if not re.fullmatch(r'[a-f0-9]{64}',created_id):
            cleaned = recover_owned_ordinary_helper(docker,name,image,volume_root)
            raise ValidationError('isolated ordinary recovery database identity unavailable'
                                  + ('' if cleaned else '; isolated resources may require review'))
        name = created_id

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
        if ordinary_sql is not None and command(
                docker, 'exec', '-i', name, *PSQL,
                timeout=60, input_data=ordinary_sql,
        ).returncode:
            raise ValidationError('isolated ordinary recovery pending-state guard refused')
    finally:
        if command(docker, 'rm', '-f', '-v', name).returncode:
            raise ValidationError('isolated PostgreSQL cleanup failed')
