#!/usr/bin/env python3
"""Encrypted full backup coordinator. Never prints child output or secret values."""
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import uuid
from recovery_config import load_config

NAME = re.compile(r'hc_\d{8}T\d{6}Z_[0-9a-f]{16}')
MEMBER = re.compile(r'homecloud_(?:db_\d{8}_\d{6}_[0-9a-f]{8}\.sql\.gz|storage_\d{8}_\d{6}_[0-9a-f]{8}\.tar\.gz|\d{8}_\d{6}_[0-9a-f]{8}\.meta(?:\.sha256)?)')
SCRIPT = Path(__file__).resolve().parent
stage = 'configuration'

def event(kind, **fields):
    print(json.dumps(dict(event=kind, **fields)), flush=True)
    operations={'backup_production_completed':'backup','encrypted_offsite_restore_completed':'restore','encrypted_offsite_validation_completed':'restore-validation'}
    if kind in operations:
        marker(operations[kind],'success',dict(event=kind,**fields))

def marker(operation, status, fields):
    local=Path(os.environ['BACKUP_PRODUCTION_DIR'])
    fields=dict(fields, timestamp=dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'))
    fd,path=tempfile.mkstemp(prefix='.marker_',dir=local)
    try:
        with os.fdopen(fd,'w') as f:
            json.dump(fields,f); f.write('\n'); f.flush(); os.fsync(f.fileno())
        os.replace(path,local/('last-'+operation+'-'+status+'.json'))
    finally:
        if os.path.exists(path): os.unlink(path)

def digest(p):
    h = hashlib.sha256()
    with p.open('rb') as f:
        for b in iter(lambda: f.read(1024*1024), b''): h.update(b)
    return h.hexdigest()

def regular(p):
    return stat.S_ISREG(p.lstat().st_mode)

def root(key, create=True):
    p = Path(os.environ[key]).expanduser()
    if not p.is_absolute(): raise ValueError('absolute path required')
    # Reject symlink components before creating directories.
    for ancestor in (p, *p.parents):
        if ancestor.is_symlink(): raise ValueError('symlink root')
    if os.environ.get('HOMECLOUD_CONFIG_MODE') == 'user-recovery-v1':
        from recovery_storage import qualified_state_path
        qualified_state_path(p)
    elif create:
        p.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not p.is_dir(): raise ValueError('invalid root')
    if create and p.stat().st_mode & 0o077: raise ValueError('local root permissions')
    return p.resolve()

def keyfile(key, secret=False):
    p = Path(os.environ[key]).expanduser()
    if any(x.is_symlink() for x in (p,*p.parents)): raise ValueError('symlink key path')
    if not p.is_absolute() or not regular(p): raise ValueError('invalid key file')
    if p.stat().st_mode & 0o077: raise ValueError('key file permissions')
    if os.environ.get('HOMECLOUD_CONFIG_MODE') == 'user-recovery-v1':
        from recovery_storage import qualified_state_path
        qualified_state_path(p.parent)

        info = p.lstat()
        if (
            info.st_uid != 0
            or info.st_gid != 0
            or info.st_nlink != 1
            or stat.S_IMODE(info.st_mode) not in (0o400, 0o600)
        ):
            raise ValueError('untrusted recovery key')

    repo = SCRIPT.parent
    if p.resolve().is_relative_to(repo): raise ValueError('key file must be external')
    for variable in ('BACKUP_PRODUCTION_DIR','BACKUP_OFFSITE_DIR'):
        if p.resolve().is_relative_to(Path(os.environ[variable]).resolve()): raise ValueError('key inside backup root')
    return p

def child(args, env=None, pass_fds=()):
    r = subprocess.run(args, env=env, pass_fds=pass_fds, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if r.returncode:
        # Legacy backup already distinguishes these stages. Preserve only fixed codes.
        for code in ('pg_dump_failed', 'storage_tar_failed', 'storage_tar_integrity_failed', 'storage_not_accessible', 'storage_empty', 'dump_empty', 'dump_gzip_invalid', 'dump_no_ddl', 'db_checksum_mismatch', 'storage_checksum_mismatch', 'meta_generation_failed', 'sha256_meta_failed', 'sha256_db_failed', 'sha256_storage_failed', 'sha256_db_recheck_failed', 'sha256_storage_recheck_failed', 'storage_archive_unreadable', 'file_count_mismatch', 'meta_sidecar_verify_failed', 'meta_sidecar_malformed', 'meta_sidecar_hash_mismatch', 'meta_sidecar_name_mismatch', 'missing_staging_artifacts', 'insufficient_disk_space', 'disk_space_unknown'):
            if code.encode() in r.stdout + r.stderr: event('legacy_backup_failure', reason=code)
        raise RuntimeError('child failed')

def verify(p):
    if not NAME.fullmatch(p.name) or p.is_symlink() or not p.is_dir(): raise ValueError('invalid generation')
    if set(x.name for x in p.iterdir()) != {'backup.age','manifest.json'}: raise ValueError('partial generation')
    if not all(regular(p/x) for x in ('backup.age','manifest.json')): raise ValueError('invalid member')
    m = json.loads((p/'manifest.json').read_text())
    if set(m) != {'format','generation','created_at','size','sha256'} or m['format'] != 1 or m['generation'] != p.name: raise ValueError('manifest mismatch')
    if not isinstance(m['size'],int) or m['size'] <= 0 or not re.fullmatch('[0-9a-f]{64}',m['sha256']): raise ValueError('invalid manifest')
    dt.datetime.strptime(m['created_at'],'%Y-%m-%dT%H:%M:%SZ')
    if (p/'backup.age').stat().st_size != m['size'] or digest(p/'backup.age') != m['sha256']: raise ValueError('integrity mismatch')
    return m

def syncdir(path):
    fd=os.open(path,os.O_RDONLY)
    try: os.fsync(fd)
    finally: os.close(fd)

def publish(source, target, name):
    expected=verify(source)
    partial = target/('.partial_'+uuid.uuid4().hex)
    try:
        shutil.copytree(source,partial)
        # Verify using final naming without making the generation discoverable.
        check = partial/name
        check.mkdir()
        for filename in ('backup.age','manifest.json'): (partial/filename).rename(check/filename)
        if verify(check) != expected: raise ValueError('replication manifest changed')
        for filename in ('backup.age','manifest.json'):
            with (check/filename).open('rb') as f: os.fsync(f.fileno())
        syncdir(check)
        if (target/name).exists(): raise ValueError('collision')
        check.rename(target/name)
        syncdir(target)
    finally:
        shutil.rmtree(partial,ignore_errors=True)

def retain(target, count, days, protected=None):
    valid=[]
    for p in target.iterdir():
        if NAME.fullmatch(p.name):
            try: valid.append((verify(p)['created_at'],p))
            except Exception: event('retention_warning',reason='invalid_generation_ignored')
    valid.sort(key=lambda item: (item[0], item[1].name == protected, item[1].name), reverse=True)
    cutoff=dt.datetime.now(dt.timezone.utc)-dt.timedelta(days=days)
    for created,p in valid[count:]:
        if p.name != protected and dt.datetime.strptime(created,'%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=dt.timezone.utc) < cutoff:
            try:
                tombstone=target/('.expired_'+uuid.uuid4().hex)
                p.rename(tombstone)
                shutil.rmtree(tombstone)
            except OSError: event('retention_warning',reason='cleanup_failed')

EXTERNAL_PAYLOAD_MAGIC = b'homecloud-external-byte-source-v1\n'
EXTERNAL_PAYLOAD_FORMAT = 'homecloud-external-source-v1'
EXTERNAL_PAYLOAD_INDEX_MAX = 32 * 1024 * 1024
EXTERNAL_PAYLOAD_CHUNK = 1024 * 1024
EXTERNAL_PAYLOAD_KEY = re.compile(r'[a-z0-9][a-z0-9-]{0,62}')
EXTERNAL_PAYLOAD_HASH = re.compile(r'[a-f0-9]{64}')


APP_EXTERNAL_REFERENCE_MEMBER = 'external-sources.json'
APP_EXTERNAL_REFERENCE_FORMAT = 'homecloud-app-external-references-v1'
APP_EXTERNAL_REFERENCE_MAX = 128 * 1024
APP_EXTERNAL_CIPHER_MAX = (1 << 63) - 1


def application_reference_bytes(reference):
    """Canonical evidence only; never derive paths or target authority from it."""
    if (type(reference) is not dict or set(reference) != {'format', 'generation', 'project', 'sources'}
            or reference['format'] != APP_EXTERNAL_REFERENCE_FORMAT
            or type(reference['generation']) is not str or not NAME.fullmatch(reference['generation'])
            or type(reference['project']) is not str
            or not re.fullmatch(r'[a-z][a-z0-9-]{1,30}', reference['project'])
            or type(reference['sources']) is not list or len(reference['sources']) > 256):
        raise ValueError('invalid application external references')
    previous = ''
    for row in reference['sources']:
        if (type(row) is not dict or set(row) != {
                'source_key', 'source_authority', 'index_sha256', 'sha256', 'size', 'generation'}
                or type(row['source_key']) is not str or not EXTERNAL_PAYLOAD_KEY.fullmatch(row['source_key'])
                or row['source_key'] <= previous
                or type(row['generation']) is not str or not NAME.fullmatch(row['generation'])
                or type(row['size']) is not int or not (0 < row['size'] <= APP_EXTERNAL_CIPHER_MAX)
                or not all(type(row[key]) is str and EXTERNAL_PAYLOAD_HASH.fullmatch(row[key])
                           for key in ('source_authority', 'index_sha256', 'sha256'))):
            raise ValueError('invalid application external source evidence')
        previous = row['source_key']
    raw = json.dumps(reference, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii')
    if len(raw) > APP_EXTERNAL_REFERENCE_MAX:
        raise ValueError('application external references too large')
    return raw


def app_legacy_names(names, *, exact_generation):
    names = list(names)
    if len(names) != 4 or len(set(names)) != 4 or not all(MEMBER.fullmatch(n) for n in names):
        raise ValueError('invalid archive')
    if exact_generation:
        meta = next((name for name in names if name.endswith('.meta')), None)
        if meta is None:
            raise ValueError('missing application archive metadata')
        key = meta[len('homecloud_'):-len('.meta')]
        if set(names) != {meta, meta + '.sha256', 'homecloud_db_' + key + '.sql.gz',
                          'homecloud_storage_' + key + '.tar.gz'}:
            raise ValueError('application archive members differ in generation')


def write_application_members(archive, paths, *, reference):
    """The trusted coordinator supplies an independently verified reference."""
    paths = list(paths)
    app_legacy_names((path.name for path in paths), exact_generation=reference is not None)
    if not all(regular(path) for path in paths):
        raise ValueError('invalid application archive member')
    raw = application_reference_bytes(reference) if reference is not None else None
    for path in sorted(paths):
        archive.add(path, arcname=path.name, recursive=False)
    if raw is not None:
        import io
        member = tarfile.TarInfo(APP_EXTERNAL_REFERENCE_MEMBER)
        member.size, member.mode = len(raw), 0o600
        archive.addfile(member, io.BytesIO(raw))


def extract_application_members(archive, destination, *, expected):
    """Validate all effective headers and evidence before materializing any staging bytes.

    Passing None explicitly selects the legacy format, never fallback. For a
    full archive the caller supplies the independently qualified expected
    project, application generation and exact sidecar evidence/source set.
    Destination is a fresh, private coordinator-owned staging directory.
    """
    from itertools import islice

    count = 4 if expected is None else 5
    members = list(islice(archive, count + 1))
    if len(members) != count or not all(member.isfile() for member in members):
        raise ValueError('invalid archive')
    payload = [member for member in members if member.name != APP_EXTERNAL_REFERENCE_MEMBER]
    app_legacy_names((member.name for member in payload), exact_generation=expected is not None)
    if expected is not None:
        if not all(m.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and not m.issparse() for m in members):
            raise ValueError('invalid application archive file type')
        member = next(m for m in members if m.name == APP_EXTERNAL_REFERENCE_MEMBER)
        raw_expected = application_reference_bytes(expected)
        if member.size != len(raw_expected):
            raise ValueError('application external references differ')
        with archive.extractfile(member) as source:
            if source.read(APP_EXTERNAL_REFERENCE_MAX + 1) != raw_expected:
                raise ValueError('application external references differ')
    for member in payload:
        with archive.extractfile(member) as source, (destination / member.name).open('xb') as target:
            shutil.copyfileobj(source, target)


def external_payload_require(ok):
    if not ok:
        raise ValueError('external source payload refused')


def external_payload_index(source_key, source_authority, manifest, *, limits):
    from restore_storage import validate_external_bytes_manifest

    external_payload_require(
        type(source_key) is str and EXTERNAL_PAYLOAD_KEY.fullmatch(source_key)
        and type(source_authority) is str and EXTERNAL_PAYLOAD_HASH.fullmatch(source_authority)
    )
    entries = [row for _, row in validate_external_bytes_manifest(manifest, limits=limits)]
    manifest = {'version': 1, 'entries': entries}
    index = {
        'format': EXTERNAL_PAYLOAD_FORMAT, 'source_key': source_key,
        'source_authority_sha256': source_authority, 'manifest': manifest,
    }
    raw = json.dumps(index, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
    external_payload_require(0 < len(raw) <= EXTERNAL_PAYLOAD_INDEX_MAX)
    return raw, manifest, [row for row in entries if row['kind'] == 'file']


def external_payload_stage_guard(stage_fd, revalidate_stage):
    from restore_storage import external_mount_id

    external_payload_require(callable(revalidate_stage))
    revalidate_stage(stage_fd)
    opened = os.fstat(stage_fd)
    external_payload_require(stat.S_ISDIR(opened.st_mode)
                             and opened.st_uid == os.geteuid()
                             and stat.S_IMODE(opened.st_mode) == 0o700)
    def capture_identity():
        info = os.fstat(stage_fd)
        return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
                external_mount_id(stage_fd))

    expected = capture_identity()
    def check(file_fd=None):
        revalidate_stage(stage_fd)
        external_payload_require(capture_identity() == expected)
        if file_fd is not None:
            info = os.fstat(file_fd)
            external_payload_require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                                     and info.st_uid == opened.st_uid
                                     and stat.S_IMODE(info.st_mode) == 0o600
                                     and info.st_dev == expected[0]
                                     and external_mount_id(file_fd) == expected[-1])
    check()
    return check


def external_payload_write(output, data):
    pending = memoryview(data)
    while pending:
        size = output.write(pending)
        external_payload_require(type(size) is int and 0 < size <= len(pending))
        pending = pending[size:]


def external_payload_read(input_stream, length):
    data = bytearray()
    while len(data) < length:
        remaining = length - len(data)
        block = input_stream.read(min(remaining, EXTERNAL_PAYLOAD_CHUNK))
        external_payload_require(type(block) is bytes and 0 < len(block) <= remaining)
        data.extend(block)
    return bytes(data)


def external_payload_copy(input_stream, output, size, expected, guard):
    sha = hashlib.sha256()
    left = size
    while left:
        guard()
        blob = external_payload_read(input_stream, min(left, EXTERNAL_PAYLOAD_CHUNK))
        external_payload_write(output, blob)
        sha.update(blob)
        left -= len(blob)
    external_payload_require(sha.hexdigest() == expected)
    guard()


def external_payload_fd_signature(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
            info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def write_external_source_payload(output, stage_fd, source_key, source_authority, manifest, *,
                                  revalidate_stage, limits):
    """Frame a verified flat private byte stage for the existing age transport.

    Output is private plaintext supplied by the coordinator. The returned
    digest must come from the independently accepted offsite receipt at read
    time. No path, ACL or registry is sourced from the frame.
    """
    from restore_storage import validate_external_bytes

    raw, manifest, files = external_payload_index(source_key, source_authority, manifest, limits=limits)
    check = external_payload_stage_guard(stage_fd,revalidate_stage)
    validate_external_bytes(stage_fd,manifest,revalidate_stage=revalidate_stage,limits=limits)
    external_payload_write(output,EXTERNAL_PAYLOAD_MAGIC)
    external_payload_write(output,len(raw).to_bytes(8,'big'))
    external_payload_write(output,raw)
    for row in files:
        fd = os.open(row['blob'],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC,dir_fd=stage_fd)
        with os.fdopen(fd,'rb') as current:
            check(fd)
            before = external_payload_fd_signature(os.fstat(fd))
            external_payload_copy(current,output,row['size'],row['sha256'],lambda:check(fd))
            visible = os.stat(row['blob'],dir_fd=stage_fd,follow_symlinks=False)
            external_payload_require(not current.read(1) and before == external_payload_fd_signature(visible)
                                     == external_payload_fd_signature(os.fstat(fd)))
    check()
    return hashlib.sha256(raw).hexdigest()


def read_external_source_payload(input_stream, stage_fd, expected_index_sha256, *,
                                 expected_source_key, expected_source_authority, revalidate_stage, limits):
    """Check trusted origin and the bounded index before writing private blobs."""
    from restore_storage import validate_external_bytes

    external_payload_require(type(expected_index_sha256) is str
                             and EXTERNAL_PAYLOAD_HASH.fullmatch(expected_index_sha256))
    check = external_payload_stage_guard(stage_fd,revalidate_stage)
    with os.scandir(stage_fd) as contents:
        external_payload_require(next(contents,None) is None)
    external_payload_require(external_payload_read(input_stream,len(EXTERNAL_PAYLOAD_MAGIC))
                             == EXTERNAL_PAYLOAD_MAGIC)
    count = int.from_bytes(external_payload_read(input_stream,8),'big')
    external_payload_require(0 < count <= EXTERNAL_PAYLOAD_INDEX_MAX)
    raw = external_payload_read(input_stream,count)
    external_payload_require(hashlib.sha256(raw).hexdigest() == expected_index_sha256)
    def closed_object(pairs):
        obj = {}
        for key,value in pairs:
            external_payload_require(key not in obj)
            obj[key] = value
        return obj
    try:
        index = json.loads(raw.decode('utf-8'),object_pairs_hook=closed_object)
    except (ValueError,UnicodeError,RecursionError):
        raise ValueError('external source index refused') from None
    external_payload_require(type(index) is dict and set(index) == {
        'format','source_key','source_authority_sha256','manifest',
    } and (index['format'],index['source_key'],index['source_authority_sha256']) == (
        EXTERNAL_PAYLOAD_FORMAT,expected_source_key,expected_source_authority,
    ))
    wanted,manifest,files = external_payload_index(
        expected_source_key,expected_source_authority,index['manifest'],limits=limits,
    )
    external_payload_require(raw == wanted)

    owned = {}
    try:
        for row in files:
            check()
            name = row['blob']
            fd = os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600,dir_fd=stage_fd)
            with os.fdopen(fd,'wb') as output:
                opened = os.fstat(fd)
                owned[name] = (opened.st_dev,opened.st_ino)
                check(fd)
                external_payload_copy(input_stream,output,row['size'],row['sha256'],lambda:check(fd))
                output.flush()
                os.fsync(fd)
        external_payload_require(input_stream.read(1) == b'')
        validate_external_bytes(stage_fd,manifest,revalidate_stage=revalidate_stage,limits=limits)
        os.fsync(stage_fd)
        check()
        return manifest
    except BaseException:
        for name,identity in owned.items():
            check()
            info = os.stat(name,dir_fd=stage_fd,follow_symlinks=False)
            external_payload_require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                                     and (info.st_dev,info.st_ino) == identity)
            os.unlink(name,dir_fd=stage_fd)
        os.fsync(stage_fd)
        raise


def recovery_descriptors():
    if os.environ.get('HOMECLOUD_CONFIG_MODE') != 'user-recovery-v1':
        return ()

    from recovery_storage import verify_user_recovery_locks
    return verify_user_recovery_locks(os.environ)


def operation():
    global stage
    os.umask(0o077)
    if not shutil.which('age'): raise ValueError('age dependency missing')
    local=root('BACKUP_PRODUCTION_DIR'); remote=root('BACKUP_OFFSITE_DIR',create=False)
    if local == remote or local.is_relative_to(remote) or remote.is_relative_to(local): raise ValueError('overlapping roots')
    if os.environ.get('BACKUP_OFFSITE_CONFIRMED') != '1': raise ValueError('offsite storage confirmation required')
    if sys.argv[1] == 'backup':
        if os.environ.get('BACKUP_WRITE_BARRIER_CONFIRMED') != '1': raise ValueError('write barrier confirmation required')
        recipients=keyfile('BACKUP_AGE_RECIPIENTS_FILE')
        count=int(os.environ.get('BACKUP_RETAIN_COUNT','7')); days=int(os.environ.get('BACKUP_RETENTION_DAYS','30'))
        if count<2 or days<0: raise ValueError('invalid retention')
        with tempfile.TemporaryDirectory(prefix='.plaintext_',dir=local) as tmp:
            tmp=Path(tmp); plain=tmp/'plain'; plain.mkdir()
            env=os.environ.copy(); env['BACKUP_DIR']=str(plain)
            # Hold maintenance only for the verified local
            # database/storage snapshot, not offsite transport.
            from recovery_storage import release_backup_window

            stage='legacy_backup'
            with release_backup_window() as capture:
                fd = capture['operation_fd']
                env['HOMECLOUD_BACKUP_OPERATION_FD'] = str(fd)
                env['HOMECLOUD_BACKUP_MARKER_IDENTITY'] = json.dumps(capture['marker_identity'])
                child(
                    ['bash', str(SCRIPT / 'backup.sh')],
                    env,
                    pass_fds=tuple(dict.fromkeys(
                        (fd, *recovery_descriptors())
                    )),
                )
                members=[x for x in plain.iterdir() if MEMBER.fullmatch(x.name)]
                if len(members)!=4 or not all(regular(p) for p in members):
                    raise ValueError('legacy artifact set incomplete')

            stage='archive'; bundle=tmp/'bundle.tar'
            with tarfile.open(bundle,'w') as archive:
                for p in sorted(members): archive.add(p,arcname=p.name,recursive=False)
            name='hc_'+dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ')+'_'+uuid.uuid4().hex[:16]
            generation=tmp/name; generation.mkdir()
            stage='encryption'; child(['age','-R',str(recipients),'-o',str(generation/'backup.age'),str(bundle)])
            stage='metadata'
            manifest=dict(format=1,generation=name,created_at=dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),size=(generation/'backup.age').stat().st_size,sha256=digest(generation/'backup.age'))
            (generation/'manifest.json').write_text(json.dumps(manifest,sort_keys=True)+'\n'); verify(generation)
            stage='local_publication'; publish(generation,local,name)
            stage='offsite_replication'; publish(generation,remote,name); verify(remote/name)
        stage='retention'
        for target in (local,remote):
            try: retain(target,count,days,name)
            except Exception: event('retention_warning',reason='scan_failed')
        event('backup_production_completed',generation=name,offsite_verified=True)
    elif sys.argv[1]=='restore':
        if len(sys.argv)<3 or not NAME.fullmatch(sys.argv[2]) or any(x not in ('--yes','--validate-only') for x in sys.argv[3:]): raise ValueError('invalid restore arguments')
        identity=keyfile('BACKUP_AGE_IDENTITY_FILE',True)
        stage='offsite_verification'; source=remote/sys.argv[2]; expected=verify(source)
        with tempfile.TemporaryDirectory(prefix='.restore_',dir=local) as tmp:
            tmp=Path(tmp); copied=tmp/source.name; shutil.copytree(source,copied)
            if verify(copied) != expected: raise ValueError('fetched manifest changed')
            stage='decryption'; bundle=tmp/'bundle.tar'; child(['age','-d','-i',str(identity),'-o',str(bundle),str(copied/'backup.age')])
            stage='archive_validation'; plain=tmp/'plain'; plain.mkdir()
            with tarfile.open(bundle,'r:') as archive:
                members=archive.getmembers()
                if len(members)!=4 or len({x.name for x in members})!=4 or not all(MEMBER.fullmatch(x.name) and x.isfile() for x in members): raise ValueError('invalid archive')
                for member in members:
                    with archive.extractfile(member) as src, (plain/member.name).open('xb') as dst: shutil.copyfileobj(src,dst)
            stage='legacy_restore'; env=os.environ.copy(); env['BACKUP_DIR']=str(plain)
            child(
                ['bash', str(SCRIPT / 'restore.sh'), *sys.argv[3:]],
                env,
                pass_fds=recovery_descriptors(),
            )
            event('encrypted_offsite_validation_completed' if '--validate-only' in sys.argv[3:] else 'encrypted_offsite_restore_completed',generation=source.name)
    else: raise ValueError('invalid operation')

def probe_user_backup(environment):
    """Validate the worker handoff without starting backup."""
    from recovery_config import load_user_backup_config

    load_user_backup_config(environment)

    return {
        'format': 'homecloud-user-backup-probe-v1',
        'manifest_sha256':
            environment['HOMECLOUD_RECOVERY_MANIFEST_SHA256'],
    }


def probe_manual_ssd_admission(environment):
    """Return closed evidence for the signed worker's no-write probe."""
    from recovery_config import (ConfigError, qualify_user_upload_recovery_config,
                                 read_manual_ssd_recovery_intent)

    intent = read_manual_ssd_recovery_intent(environment, action='admission')
    plan = qualify_user_upload_recovery_config(environment, verify_physical=True)
    physical = plan.get('upload_physical')
    if (plan.get('manual_ssd_intent') != intent or type(physical) is not dict or not physical
            or ('external_override' in plan) != (intent['external'] is not None)):
        raise ConfigError('manual SSD physical recovery authority refused')
    return {'format': 'homecloud-manual-ssd-admission-v1', 'channel': intent['channel'],
            'manifest_sha256': intent['manifest_sha256'], 'external_profile': intent['external'] is not None}


def main():
    global stage
    os.umask(0o077)
    os.environ.update(load_config())
    local=root('BACKUP_PRODUCTION_DIR')
    lock=local/'.production.lock'
    lock.mkdir() # stale lock requires operator inspection
    try:
        operation()
    except Exception:
        marker(sys.argv[1] if len(sys.argv)>1 and sys.argv[1] in ('backup','restore') else 'backup','failure',dict(event='operation_failed',stage=stage))
        raise
    finally: lock.rmdir()

if __name__=='__main__':
    try:
        if sys.argv[1:] == ['probe-user-backup']:
            print(json.dumps(
                probe_user_backup(os.environ),
                sort_keys=True,
            ))
        elif sys.argv[1:] == ['probe-manual-ssd-admission']:
            print(json.dumps(probe_manual_ssd_admission(os.environ),sort_keys=True))
        else:
            main()
    except Exception:
        event('backup_production_failed',stage=stage)
        sys.exit({'configuration':2,'legacy_backup':10,'archive':11,'metadata':12,'encryption':13,'offsite_replication':14,'offsite_verification':15,'decryption':16,'archive_validation':17,'legacy_restore':18}.get(stage,1))
