#!/usr/bin/env python3
"""Encrypted full backup coordinator. Never prints child output or secret values."""
import datetime as dt
from contextlib import contextmanager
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
APP_NFS_REFERENCE_FORMAT = 'homecloud-app-external-references-v2'
APP_NFS_APPEND_REFERENCE_FORMAT = 'homecloud-app-external-references-v3'
NFS_REFERENCE_FIELDS = frozenset(('nfs_authority_sha256','nfs_sources'))
NFS_APPEND_REFERENCE_FIELDS = NFS_REFERENCE_FIELDS | {'nfs_append_sources'}
APP_EXTERNAL_REFERENCE_MAX = 128 * 1024
APP_EXTERNAL_CIPHER_MAX = (1 << 63) - 1


def application_reference_bytes(reference):
    """Canonical evidence only; never derive paths or target authority from it."""
    fields = {'format', 'generation', 'project', 'sources'}
    fmt=reference.get('format') if type(reference) is dict else None
    append=fmt==APP_NFS_APPEND_REFERENCE_FORMAT
    nfs=append or fmt==APP_NFS_REFERENCE_FORMAT
    expected_fields=fields|NFS_APPEND_REFERENCE_FIELDS if append else fields|NFS_REFERENCE_FIELDS if nfs else fields
    if (type(reference) is not dict or set(reference)!=expected_fields
            or fmt not in (APP_EXTERNAL_REFERENCE_FORMAT,APP_NFS_REFERENCE_FORMAT,APP_NFS_APPEND_REFERENCE_FORMAT)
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
    if nfs:
        rows = reference['nfs_sources']
        authority = reference['nfs_authority_sha256']
        if (type(authority) is not str or not EXTERNAL_PAYLOAD_HASH.fullmatch(authority)
                or type(rows) is not list or not (0 if append else 1) <= len(rows) <= 16
                or len(rows)+len(reference['sources']) > 16):
            raise ValueError('invalid application NFS references')
        previous = ''
        local_keys = {row['source_key'] for row in reference['sources']}
        for row in rows:
            if (type(row) is not dict or set(row) != {'source_key','source_identity','contents'}
                    or type(row['source_key']) is not str or not EXTERNAL_PAYLOAD_KEY.fullmatch(row['source_key'])
                    or row['source_key'] <= previous or row['source_key'] in local_keys
                    or type(row['source_identity']) is not str
                    or not re.fullmatch(r'nfs-v1:[a-f0-9]{64}',row['source_identity'])
                    or row['contents'] != 'reference-only'):
                raise ValueError('invalid application NFS reference evidence')
            previous = row['source_key']
    if append:
        rows=reference['nfs_append_sources']
        reserved={row['source_key'] for row in reference['sources']+reference['nfs_sources']}
        if (type(rows) is not list or len(rows)!=1 or len(reserved)+1>16):
            raise ValueError('invalid application NFS append references')
        row=rows[0]
        if (type(row) is not dict or set(row)!={'source_key','source_identity','contents'}
                or type(row['source_key']) is not str or not EXTERNAL_PAYLOAD_KEY.fullmatch(row['source_key'])
                or row['source_key'] in reserved or type(row['source_identity']) is not str
                or not re.fullmatch(r'nfs-append-v1:[a-f0-9]{64}',row['source_identity'])
                or row['contents']!='reference-only'):
            raise ValueError('invalid application NFS append reference evidence')
    raw = json.dumps(reference, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii')
    if len(raw) > APP_EXTERNAL_REFERENCE_MAX:
        raise ValueError('application external references too large')
    return raw


def ordinary_reference_nfs(reference):
    if reference.get('format')==APP_NFS_APPEND_REFERENCE_FORMAT:
        return {field:reference[field] for field in NFS_APPEND_REFERENCE_FIELDS}
    return ({field:reference[field] for field in NFS_REFERENCE_FIELDS}
            if reference.get('format') == APP_NFS_REFERENCE_FORMAT else None)


def ordinary_nfs_expectations(approved):
    evidence = approved['plan'].get('manual_nfs_reference')
    return {'expected_nfs':evidence} if evidence is not None else {}


def ordinary_nfs_result(reference):
    evidence = ordinary_reference_nfs(reference)
    if evidence is None:return {}
    result={'reference_only_nfs_sources':len(evidence['nfs_sources']),'nfs_contents_included':False}
    if 'nfs_append_sources' in evidence:
        result.update(reference_only_nfs_append_sources=len(evidence['nfs_append_sources']),nfs_append_contents_included=False)
    return result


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
        with archive.extractfile(member) as source:
            fd = os.open(destination / member.name,
                         os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
            with os.fdopen(fd, 'wb') as target:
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
        if output is not None:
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


def read_external_source_index(input_stream, expected_index_sha256, *,
                               expected_source_key, expected_source_authority, limits):
    """Parse the same canonical bounded frame for verification and staging."""
    external_payload_require(type(expected_index_sha256) is str
                             and EXTERNAL_PAYLOAD_HASH.fullmatch(expected_index_sha256))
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

    return manifest,files


def read_external_source_payload(input_stream, stage_fd, expected_index_sha256, *,
                                 expected_source_key, expected_source_authority, revalidate_stage, limits,
                                 verify_complete=None):
    """Check trusted origin and the bounded index before writing private blobs."""
    from restore_storage import validate_external_bytes

    check = external_payload_stage_guard(stage_fd,revalidate_stage)
    with os.scandir(stage_fd) as contents:
        external_payload_require(next(contents,None) is None)
    manifest,files = read_external_source_index(
        input_stream,expected_index_sha256,expected_source_key=expected_source_key,
        expected_source_authority=expected_source_authority,limits=limits,
    )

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
        if verify_complete is not None:
            verify_complete()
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


def verify_external_source_payload(input_stream, expected_index_sha256, *,
                                   expected_source_key, expected_source_authority,
                                   check, verify_complete, limits):
    """Hash and discard every exact payload byte; never open a stage or output."""
    external_payload_require(callable(check) and callable(verify_complete))
    check()
    manifest,files = read_external_source_index(
        input_stream,expected_index_sha256,expected_source_key=expected_source_key,
        expected_source_authority=expected_source_authority,limits=limits,
    )
    for row in files:
        external_payload_copy(input_stream,None,row['size'],row['sha256'],check)
    external_payload_require(input_stream.read(1) == b'')
    verify_complete()
    check()
    return manifest


EXTERNAL_AGE_REF_FIELDS = {'source_key','source_authority','generation','index_sha256','sha256','size'}


def external_age_max_size(limits):
    # age overhead: header (bounded separately here), plus one authentication
    # tag per 64 KiB STREAM chunk. Keep a generous but finite envelope.
    from restore_storage import _ext_limits
    policy = _ext_limits(limits)
    plain = policy['max_bytes'] + EXTERNAL_PAYLOAD_INDEX_MAX + len(EXTERNAL_PAYLOAD_MAGIC) + 8
    return plain + (plain // 65536 + 2) * 32 + 1024 * 1024


def validate_external_age_ref(ref, *, limits):
    """Pure closed receipt parser; the caller authenticates its provenance."""
    external_payload_require(type(ref) is dict and set(ref) == EXTERNAL_AGE_REF_FIELDS
                             and type(ref['source_key']) is str
                             and EXTERNAL_PAYLOAD_KEY.fullmatch(ref['source_key'])
                             and type(ref['generation']) is str and NAME.fullmatch(ref['generation'])
                             and all(type(ref[name]) is str and EXTERNAL_PAYLOAD_HASH.fullmatch(ref[name])
                                     for name in ('source_authority','index_sha256','sha256'))
                             and type(ref['size']) is int
                             and 0 < ref['size'] <= external_age_max_size(limits))
    return ref.copy()


class _ExternalAgePipe:
    """Check independently pinned authorities around bounded pipe I/O."""
    def __init__(self, stream, check):
        self.stream, self.check = stream, check

    def read(self, size):
        self.check()
        data = self.stream.read(size)
        self.check()
        return data

    def write(self, data):
        self.check()
        size = self.stream.write(data)
        self.check()
        return size


def _external_age_finish(process):
    if process.wait():
        raise RuntimeError('external age child failed')


def _external_age_close(process):
    # Do not keep child stdout/stderr (or report their potentially sensitive
    # contents). Close pipes before terminating any unfinished child.
    for stream in (process.stdin, process.stdout):
        if stream is not None:
            stream.close()
    if process.poll() is None:
        process.kill()
    process.wait()


def _external_age_file_hash(fd, check, max_size):
    check()
    before = external_payload_fd_signature(os.fstat(fd))
    size = before[6]
    external_payload_require(0 < size <= max_size)
    sha = hashlib.sha256()
    offset = 0
    while offset < size:
        check()
        block = os.pread(fd,min(EXTERNAL_PAYLOAD_CHUNK,size-offset),offset)
        external_payload_require(bool(block))
        sha.update(block)
        offset += len(block)
    check()
    external_payload_require(offset == size and not os.pread(fd,1,size)
                             and before == external_payload_fd_signature(os.fstat(fd)))
    return sha.hexdigest(),size


def encrypt_external_generation(source_fd, output_dir_fd, output_name, *, source_key,
                                source_authority, generation, manifest, recipients,
                                revalidate_source, revalidate_output, limits):
    """Encrypt a captured flat private byte stage into an exclusive new file.

    Recipient path and stage/output extents have already been independently
    qualified by the caller. A ref is not an offsite or app-generation receipt.
    """
    raw, manifest, _ = external_payload_index(source_key,source_authority,manifest,limits=limits)
    external_payload_require(type(generation) is str and NAME.fullmatch(generation)
                            and type(output_name) is str
                            and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,126}\.age',output_name))
    maximum = external_age_max_size(limits)
    source_check = external_payload_stage_guard(source_fd,revalidate_source)
    output_check = external_payload_stage_guard(output_dir_fd,revalidate_output)
    a,b = os.fstat(source_fd),os.fstat(output_dir_fd)
    external_payload_require((a.st_dev,a.st_ino)!=(b.st_dev,b.st_ino))
    source_check(); output_check()
    fd = os.open(output_name,os.O_RDWR|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,
                 0o600,dir_fd=output_dir_fd)
    owned = os.fstat(fd)
    def check():
        source_check()
        output_check(fd)
        visible = os.stat(output_name,dir_fd=output_dir_fd,follow_symlinks=False)
        external_payload_require((owned.st_dev,owned.st_ino)==(visible.st_dev,visible.st_ino))

    try:
        check()
        key,key_fds = external_age_identity_argument(recipients)
        process = subprocess.Popen(['age','-R',key],stdin=subprocess.PIPE,
                                   stdout=fd,stderr=subprocess.DEVNULL,bufsize=0,
                                   pass_fds=key_fds,start_new_session=True)
        try:
            index_digest = write_external_source_payload(
                _ExternalAgePipe(process.stdin,check),source_fd,source_key,source_authority,
                manifest,revalidate_stage=revalidate_source,limits=limits,
            )
            process.stdin.close()
            _external_age_finish(process)
        finally:
            _external_age_close(process)
        external_payload_require(index_digest == hashlib.sha256(raw).hexdigest())
        check()
        os.fsync(fd)
        sha,size = _external_age_file_hash(fd,check,maximum)
        os.fsync(output_dir_fd)
        check()
        return validate_external_age_ref({'source_key':source_key,'source_authority':source_authority,
                    'generation':generation,'index_sha256':index_digest,'sha256':sha,'size':size},
                    limits=limits)
    except BaseException:
        # Cleanup only the owned inode, and do not require a still-valid
        # source to remove our own incomplete encrypted file.
        output_check(fd)
        visible = os.stat(output_name,dir_fd=output_dir_fd,follow_symlinks=False)
        external_payload_require((owned.st_dev,owned.st_ino)==(visible.st_dev,visible.st_ino))
        os.unlink(output_name,dir_fd=output_dir_fd)
        os.fsync(output_dir_fd)
        raise
    finally:
        os.close(fd)



def external_age_identity_argument(identity_file):
    if type(identity_file) is not int:
        return os.fspath(identity_file), ()
    info = os.fstat(identity_file)
    external_payload_require(identity_file > 2 and stat.S_ISREG(info.st_mode)
                             and info.st_nlink == 1 and info.st_uid == os.geteuid()
                             and stat.S_IMODE(info.st_mode) in (0o400,0o600))
    return f'/proc/self/fd/{identity_file}', (identity_file,)


def _read_external_age_generation(cipher_fd, *, expected_ref, identity_file,
                                  revalidate_cipher, limits, read_payload, check_output=None):
    """Pin/authenticate ciphertext once, and share the native age transport."""
    ref = validate_external_age_ref(expected_ref,limits=limits)
    external_payload_require(callable(revalidate_cipher))
    revalidate_cipher(cipher_fd)
    opened = os.fstat(cipher_fd)
    external_payload_require(stat.S_ISREG(opened.st_mode) and opened.st_nlink == 1
                             and opened.st_uid == os.geteuid()
                             and stat.S_IMODE(opened.st_mode) in (0o400,0o600))
    from restore_storage import external_mount_id
    signature = external_payload_fd_signature(opened)
    mount = external_mount_id(cipher_fd)
    def check_cipher():
        revalidate_cipher(cipher_fd)
        external_payload_require(external_payload_fd_signature(os.fstat(cipher_fd)) == signature
                                 and external_mount_id(cipher_fd) == mount)

    def check():
        check_cipher()
        if check_output is not None:
            check_output()

    sha,size = _external_age_file_hash(cipher_fd,check,external_age_max_size(limits))
    external_payload_require((sha,size)==(ref['sha256'],ref['size']))
    # stdin consumes this pinned open file description, not a path. Preserve
    # caller's offset, and never let a child read from the start of an alias.
    offset = os.lseek(cipher_fd,0,os.SEEK_CUR)
    try:
        os.lseek(cipher_fd,0,os.SEEK_SET)
        check()
        key,key_fds = external_age_identity_argument(identity_file)
        process = subprocess.Popen(['age','-d','-i',key],stdin=cipher_fd,
                                   stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,bufsize=0,
                                   pass_fds=key_fds,start_new_session=True)
        try:
            def complete():
                _external_age_finish(process)
                check()
            return read_payload(_ExternalAgePipe(process.stdout,check),ref,check,complete)
        finally:
            _external_age_close(process)
    finally:
        os.lseek(cipher_fd,offset,os.SEEK_SET)



def decrypt_external_generation(cipher_fd, target_stage_fd, *, expected_ref, identity_file,
                                revalidate_cipher, revalidate_stage, limits):
    """Verify pinned offsite ciphertext and stream into an exclusive private stage.

    The caller must independently authenticate the expected ref and verify the
    selected generation, identity key and exclusively held root extents. No
    plaintext output is trusted until complete age process success. On failure,
    the payload reader removes only its owned staging blobs.
    """
    stage_check = external_payload_stage_guard(target_stage_fd,revalidate_stage)
    with os.scandir(target_stage_fd) as contents:
        external_payload_require(next(contents,None) is None)

    def read_payload(stream,ref,check,complete):
        return read_external_source_payload(
            stream,target_stage_fd,ref['index_sha256'],
            expected_source_key=ref['source_key'],expected_source_authority=ref['source_authority'],
            revalidate_stage=revalidate_stage,limits=limits,verify_complete=complete,
        )

    return _read_external_age_generation(
        cipher_fd,expected_ref=expected_ref,identity_file=identity_file,
        revalidate_cipher=revalidate_cipher,limits=limits,read_payload=read_payload,
        check_output=stage_check,
    )


def verify_external_generation_bytes(cipher_fd, *, expected_ref, identity_file,
                                     revalidate_cipher, limits):
    """Read back authenticated external ciphertext without plaintext staging.

    The caller independently authenticates the expected ref and qualifies the
    pinned ciphertext and identity key. This verifies the exact canonical index,
    every individual file digest and length, exact frame EOF, and successful
    native age completion, returning only the bounded manifest. No destination,
    plaintext package, or output authority is accepted by this entry point.
    """
    def read_payload(stream,ref,check,complete):
        return verify_external_source_payload(
            stream,ref['index_sha256'],expected_source_key=ref['source_key'],
            expected_source_authority=ref['source_authority'],check=check,
            verify_complete=complete,limits=limits,
        )

    return _read_external_age_generation(
        cipher_fd,expected_ref=expected_ref,identity_file=identity_file,
        revalidate_cipher=revalidate_cipher,limits=limits,read_payload=read_payload,
    )



ORDINARY_VERIFICATION_FORMAT = 'homecloud-ordinary-recovery-verification-v1'
ORDINARY_VERIFICATION_MAX = 256 * 1024
ORDINARY_GENERATION = re.compile(r'hc_[0-9]{8}T[0-9]{6}Z_[a-f0-9]{16}')
ORDINARY_APP_CIPHER_MAX = 32 * 1024**4
ORDINARY_SOURCE_FIELDS = ('key', 'filesystemUuid', 'filesystemRoot', 'filesystemType', 'inode', 'birthtimeNs')


def ordinary_external_source_authority(entry, *, qualify_identity):
    """Stable original-source evidence, never authority over a read/write path."""
    if type(entry) is not dict or not callable(qualify_identity):
        raise ValueError('ordinary external source identity unavailable')
    try:
        stable = {key:entry[key] for key in ORDINARY_SOURCE_FIELDS}
        if qualify_identity(stable.copy(), library=True) != stable:
            raise ValueError('ordinary external source identity differs from approval')
    except (KeyError, TypeError):
        raise ValueError('ordinary external source identity unavailable') from None
    data = json.dumps(stable,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')
    return hashlib.sha256(data).hexdigest()


def parse_ordinary_verification_receipt(raw, *, channel, project, generation, expected_source_authorities,
                                        expected_nfs=None):
    """Parse separately trusted operator-held evidence, never offsite claims.

    age authenticates ciphertext integrity but encrypting to a known recipient
    does not establish who captured a source. The root-owned expected receipt
    binds application ciphertext and selected original source sidecars.
    """
    from restore_storage import EXTERNAL_BYTES_LIMITS

    if (type(raw) is not bytes or not 1 <= len(raw) <= ORDINARY_VERIFICATION_MAX
            or type(generation) is not str or not ORDINARY_GENERATION.fullmatch(generation)
            or channel not in ('release','test') or type(project) is not str
            or not re.fullmatch(r'[a-z][a-z0-9-]{1,30}',project)
            or type(expected_source_authorities) is not dict or len(expected_source_authorities) > 16
            or not all(type(name) is str and EXTERNAL_PAYLOAD_KEY.fullmatch(name)
                       and type(value) is str and EXTERNAL_PAYLOAD_HASH.fullmatch(value)
                       for name,value in expected_source_authorities.items())):
        raise ValueError('invalid ordinary verification scope')

    def object_pairs(items):
        fields = {}
        for key,value in items:
            if key in fields: raise ValueError('duplicate ordinary verification field')
            fields[key] = value
        return fields

    try:
        record = json.loads(raw.decode('ascii'),object_pairs_hook=object_pairs)
    except (UnicodeError, RecursionError, ValueError):
        raise ValueError('invalid ordinary verification receipt') from None
    if (type(record) is not dict or set(record) != {
            'format','channel','capture_manifest_sha256','application_cipher','reference'}
            or record['format'] != ORDINARY_VERIFICATION_FORMAT or record['channel'] != channel
            or type(record['capture_manifest_sha256']) is not str
            or not EXTERNAL_PAYLOAD_HASH.fullmatch(record['capture_manifest_sha256'])):
        raise ValueError('ordinary verification differs from signed scope')
    cipher = record['application_cipher']
    if (type(cipher) is not dict or set(cipher) != {'size','sha256'}
            or type(cipher['size']) is not int or not 0 < cipher['size'] <= ORDINARY_APP_CIPHER_MAX
            or type(cipher['sha256']) is not str or not EXTERNAL_PAYLOAD_HASH.fullmatch(cipher['sha256'])):
        raise ValueError('unverified ordinary application ciphertext identity')
    ref = record['reference']
    application_reference_bytes(ref)
    if (ref['project'],ref['generation']) != (project,generation):
        raise ValueError('ordinary application generation differs from approved selection')
    observed = {}
    for item in ref['sources']:
        validate_external_age_ref(item,limits=EXTERNAL_BYTES_LIMITS)
        if not ORDINARY_GENERATION.fullmatch(item['generation']):
            raise ValueError('noncanonical ordinary source generation')
        observed[item['source_key']] = item['source_authority']
    if observed != expected_source_authorities:
        raise ValueError('ordinary external sources differ from approved original scope')
    if ordinary_reference_nfs(ref) != expected_nfs:
        raise ValueError('ordinary NFS references differ from signed original scope')
    if raw != json.dumps(record,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')+b'\n':
        raise ValueError('noncanonical ordinary verification receipt')
    return record


def load_ordinary_verification_receipt(environment, *, action, generation, expected_source_authorities,
                                       expected_nfs=None):
    """Accept an exact private receipt selected under both signed recovery locks."""
    from recovery_config import read_manual_ssd_recovery_intent
    import recovery_storage as storage

    if (action not in ('validate','restore') or type(generation) is not str
            or not ORDINARY_GENERATION.fullmatch(generation)):
        raise ValueError('explicit ordinary restore or validation receipt selection required')
    intent = read_manual_ssd_recovery_intent(environment,action=action,generation=generation)
    try:
        runtime, manifest = storage.verify_user_recovery_identity(environment,include_manifest=True)
        if (intent['action'],intent['generation'],intent['channel'],intent['project'],intent['manifest_sha256']) != (
                action,generation,runtime['UPDATE_CHANNEL'],runtime['COMPOSE_PROJECT_NAME'],manifest['manifest_sha256']):
            raise ValueError('ordinary receipt authority differs from signed installation')
        location = storage.RELEASE_MAINTENANCE_ROOT.parent / 'recovery-verified'
        storage.qualified_state_path(location)
        path = location / (generation + '.json')

        def read():
            return storage.read_user_recovery_file(path,0o600,storage.BACKUP_STATE_GID,ORDINARY_VERIFICATION_MAX)

        raw = read()
        record = parse_ordinary_verification_receipt(
            raw,channel=intent['channel'],project=intent['project'],generation=generation,
            expected_source_authorities=expected_source_authorities,expected_nfs=expected_nfs,
        )
        if read() != raw:
            raise ValueError('ordinary verification receipt changed')
        if storage.verify_user_recovery_identity(environment,include_manifest=True) != (runtime,manifest):
            raise ValueError('signed recovery identity changed during receipt validation')
        storage.verify_user_recovery_locks(environment)
        return record
    except (OSError, KeyError, TypeError, storage.StorageError):
        raise ValueError('ordinary verification receipt unavailable or unsafe') from None



def decrypt_ordinary_application_archive(cipher_fd, app_stage_fd, *, approved_receipt,
                                         identity_file, revalidate_cipher, revalidate_stage):
    """Stage an independently selected app artifact; never restore a live target.

    The caller obtained approved_receipt from the local operator-held intake
    and retains the private staging scope. A failure leaves any file staged
    after tar validation provisional, and must never admit restore.
    """
    from restore_storage import external_mount_id
    if (type(approved_receipt) is not dict or approved_receipt.get('format') != ORDINARY_VERIFICATION_FORMAT
            or not callable(revalidate_cipher) or cipher_fd == app_stage_fd):
        raise ValueError('ordinary application archive authority refused')
    expected = approved_receipt['reference']
    application_reference_bytes(expected)
    target = approved_receipt['application_cipher']
    if (type(target) is not dict or set(target) != {'size','sha256'}
            or type(target['size']) is not int or not 0 < target['size'] <= ORDINARY_APP_CIPHER_MAX
            or type(target['sha256']) is not str or not EXTERNAL_PAYLOAD_HASH.fullmatch(target['sha256'])):
        raise ValueError('ordinary application ciphertext authority refused')

    stage_check = external_payload_stage_guard(app_stage_fd,revalidate_stage)
    revalidate_cipher(cipher_fd)
    opened = os.fstat(cipher_fd)
    if (not stat.S_ISREG(opened.st_mode) or opened.st_nlink != 1
            or opened.st_uid != os.geteuid() or stat.S_IMODE(opened.st_mode) not in (0o400,0o600)):
        raise ValueError('ordinary application ciphertext is not a private regular file')
    signature = external_payload_fd_signature(opened)
    mount = external_mount_id(cipher_fd)

    def check():
        stage_check()
        revalidate_cipher(cipher_fd)
        if external_payload_fd_signature(os.fstat(cipher_fd)) != signature or external_mount_id(cipher_fd) != mount:
            raise ValueError('ordinary application ciphertext identity changed')

    check()
    with os.scandir(app_stage_fd) as contents:
        if next(contents,None) is not None:
            raise ValueError('ordinary application staging must be empty')
    if _external_age_file_hash(cipher_fd,check,target['size']) != (target['sha256'],target['size']):
        raise ValueError('ordinary application ciphertext differs from independent verification')

    stage_path = Path('/proc/self/fd') / str(app_stage_fd)
    offset = os.lseek(cipher_fd,0,os.SEEK_CUR)
    try:
        # App member validation requires seeking over the complete decrypted
        # tar. Keep the transient archive unnamed in the already pinned scope.
        with tempfile.TemporaryFile(dir=stage_path) as bundle:
            os.lseek(cipher_fd,0,os.SEEK_SET)
            check()
            key,key_fds = external_age_identity_argument(identity_file)
            process = subprocess.Popen(['age','-d','-i',key],stdin=cipher_fd,
                                       stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,bufsize=0,
                                       pass_fds=key_fds,start_new_session=True)
            try:
                read = _ExternalAgePipe(process.stdout,check).read
                size = 0
                while part := read(EXTERNAL_PAYLOAD_CHUNK):
                    size += len(part)
                    if size > target['size']:
                        raise ValueError('ordinary application plaintext exceeds ciphertext extent')
                    bundle.write(part)
                _external_age_finish(process)
                check()
            finally:
                _external_age_close(process)
            bundle.seek(0)
            with tarfile.open(fileobj=bundle,mode='r:') as archive:
                extract_application_members(archive,stage_path,expected=expected)
            check()
        return 4
    finally:
        os.lseek(cipher_fd,offset,os.SEEK_SET)



def open_ordinary_archive_file(stack, root_fd, parts, *, revalidate_root, terminal_directory=False):
    """Open permitted offsite constituents under the admitted mount, not paths from a tar."""
    from restore_storage import external_mount_id
    if (type(parts) is not tuple or not 1 <= len(parts) <= 4 or any(
            type(name) is not str or name in ('.','..')
            or not re.fullmatch(r'[A-Za-z0-9._-]{1,120}',name) for name in parts)):
        raise ValueError('invalid ordinary archive constituent')
    check_root = external_payload_stage_guard(root_fd,revalidate_root)
    root = os.fstat(root_fd)
    mount_id = external_mount_id(root_fd)
    nodes = []
    parent = root_fd
    for index,name in enumerate(parts):
        check_root()
        directory = terminal_directory or index < len(parts)-1
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | (
            os.O_DIRECTORY if directory else os.O_NONBLOCK)
        fd = os.open(name,flags,dir_fd=parent)
        stack.callback(os.close,fd)
        first = os.fstat(fd)
        if (first.st_dev != root.st_dev or first.st_uid != root.st_uid
                or external_mount_id(fd) != mount_id
                or (directory and not (stat.S_ISDIR(first.st_mode) and stat.S_IMODE(first.st_mode) == 0o700))
                or (not directory and not (stat.S_ISREG(first.st_mode) and first.st_nlink == 1
                                           and stat.S_IMODE(first.st_mode) in (0o400,0o600)))):
            raise ValueError('ordinary archive constituent differs from admitted offsite device')
        nodes.append((parent,name,fd,first))
        parent = fd

    def metadata(info):
        return info.st_dev,info.st_ino,info.st_mode,info.st_uid,info.st_gid

    def revalidate(observed):
        check_root()
        if observed != fd:
            raise ValueError('ordinary archive descriptor differs')
        for owner,name,node,first in nodes:
            if (metadata(os.fstat(node)) != metadata(first)
                    or metadata(os.stat(name,dir_fd=owner,follow_symlinks=False)) != metadata(first)
                    or external_mount_id(node) != mount_id):
                raise ValueError('ordinary archive path or mount changed')

    revalidate(fd)
    return fd,revalidate


def capture_ordinary_application_stage(stage_fd, *, capture_manifest_sha256, share_policy,
                                       postgres_version, migration_count, pg_dump_source,
                                       storage_tar_source, confirm_fence, revalidate_stage):
    """Build the four-file application stage from trusted gzip byte streams.

    A producer's EOF is not proof of process success; the coordinator must
    also confirm producer exit and hold the fence through publication. A
    failed stage is provisional and must be disposed of by its private owner.
    """
    from contextlib import ExitStack
    import gzip
    from recovery_config import validate_share_policy_snapshot
    from restore_storage import checked_archive_members

    if (type(capture_manifest_sha256) is not str or not EXTERNAL_PAYLOAD_HASH.fullmatch(capture_manifest_sha256)
            or type(postgres_version) is not str or not 1 <= len(postgres_version) <= 256
            or type(migration_count) is not int or not 0 <= migration_count <= 2**31 - 1
            or not callable(confirm_fence)
            or not all(callable(getattr(stream, 'read', None)) for stream in (pg_dump_source, storage_tar_source))):
        raise ValueError('invalid ordinary application capture authority')
    validate_share_policy_snapshot(share_policy)
    stage = external_payload_stage_guard(stage_fd, revalidate_stage)

    def guard(fd=None):
        if confirm_fence() is False:
            raise ValueError('ordinary application capture fence lost')
        stage(fd)

    guard()
    if os.listdir(stage_fd):
        raise ValueError('ordinary application capture staging must be empty')
    now = dt.datetime.now(dt.timezone.utc)
    timestamp = now.strftime('%Y%m%d_%H%M%S')
    backup_id = timestamp + '_' + uuid.uuid4().hex[:8]
    pg_name = 'homecloud_db_' + backup_id + '.sql.gz'
    storage_name = 'homecloud_storage_' + backup_id + '.tar.gz'
    meta_name = 'homecloud_' + backup_id + '.meta'

    with ExitStack() as stack:
        def new_file(name):
            guard()
            fd = os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                         0o600, dir_fd=stage_fd)
            stack.callback(os.close, fd)
            os.fchmod(fd, 0o600)
            initial = os.fstat(fd)

            def check():
                guard(fd)
                if (not os.path.samestat(initial, os.fstat(fd))
                        or not os.path.samestat(initial, os.stat(name,dir_fd=stage_fd,follow_symlinks=False))):
                    raise ValueError('ordinary application capture file changed')

            check()
            return fd, check

        def copy_source(name, source):
            fd, check = new_file(name)
            digest = hashlib.sha256()
            size = 0
            with os.fdopen(os.dup(fd),'wb') as output:
                while True:
                    check()
                    block = source.read(EXTERNAL_PAYLOAD_CHUNK)
                    if type(block) is not bytes or len(block) > EXTERNAL_PAYLOAD_CHUNK:
                        raise ValueError('ordinary application producer returned invalid bytes')
                    if not block:
                        break
                    size += len(block)
                    if size > ORDINARY_APP_CIPHER_MAX:
                        raise ValueError('ordinary application capture exceeds byte limit')
                    output.write(block)
                    digest.update(block)
                output.flush()
            if size == 0:
                raise ValueError('ordinary application producer returned no data')
            check()
            os.fsync(fd)
            return fd, check, digest.hexdigest(), size

        pg, pg_check, pg_hash, pg_size = copy_source(pg_name, pg_dump_source)
        storage, storage_check, storage_hash, storage_size = copy_source(storage_name, storage_tar_source)

        # The transport checksum alone is not evidence that either gzip ended
        # cleanly. Drain the checked gzip framing through EOF and bound expansion.
        def verify_gzip_end(stream, check):
            total = 0
            while block := stream.read(EXTERNAL_PAYLOAD_CHUNK):
                check()
                total += len(block)
                if total > ORDINARY_APP_CIPHER_MAX:
                    raise ValueError('ordinary application uncompressed payload exceeds byte limit')
            check()
            return total

        os.lseek(pg, 0, os.SEEK_SET)
        with os.fdopen(os.dup(pg),'rb') as raw, gzip.GzipFile(fileobj=raw) as unzipped:
            if verify_gzip_end(unzipped,pg_check) == 0:
                raise ValueError('ordinary application SQL gzip is empty')

        os.lseek(storage, 0, os.SEEK_SET)
        count = 0
        with os.fdopen(os.dup(storage),'rb') as raw, gzip.GzipFile(fileobj=raw) as unzipped:
            with tarfile.open(fileobj=unzipped, mode='r|') as archive:
                for member, _, _ in checked_archive_members(archive):
                    storage_check()
                    count += member.isfile()
                    if count > 2**31 - 1 or unzipped.tell() > ORDINARY_APP_CIPHER_MAX or member.size > ORDINARY_APP_CIPHER_MAX:
                        raise ValueError('ordinary application storage archive exceeds bounds')
            if unzipped.tell() + verify_gzip_end(unzipped,storage_check) > ORDINARY_APP_CIPHER_MAX:
                raise ValueError('ordinary application storage archive exceeds byte limit')

        meta = {'format_version':'2','share_policy':share_policy,'backup_id':backup_id,
                'timestamp':timestamp,'created_at':now.strftime('%Y-%m-%dT%H:%M:%SZ'),
                'db_dump':pg_name,'storage_archive':storage_name,'db_name':'homecloud','storage_path':'/storage',
                'db_dump_size':pg_size,'storage_archive_size':storage_size,'db_dump_sha256':pg_hash,
                'storage_archive_sha256':storage_hash,'storage_file_count':count,'retention_days':0,
                'app_version':'manifest:' + capture_manifest_sha256,'migration_count':migration_count,
                'postgresql_version':postgres_version,
                'recovery_scope':'legacy-storage-only; pending SSD uploads/finalization and file copies unsupported'}
        raw_meta = (json.dumps(meta,sort_keys=True,separators=(',', ':'),ensure_ascii=True) + '\n').encode('ascii')
        raw_sidecar = (hashlib.sha256(raw_meta).hexdigest() + '  ' + meta_name + '\n').encode('ascii')
        for name, raw in ((meta_name,raw_meta), (meta_name + '.sha256',raw_sidecar)):
            fd, check = new_file(name)
            with os.fdopen(os.dup(fd),'wb') as output:
                output.write(raw)
                output.flush()
            check()
            os.fsync(fd)
        pg_check()
        storage_check()
        def validate_stage_identity(observed):
            if observed != stage_fd:
                raise ValueError('ordinary application capture staging descriptor differs')
            guard()

        result = verify_ordinary_application_stage(
            stage_fd,capture_manifest_sha256=capture_manifest_sha256,
            revalidate_stage=validate_stage_identity,
        )
        guard()
        os.fsync(stage_fd)
        guard()
        return result


def lease_ordinary_application_stage(stack,stage_fd, *, capture_manifest_sha256, revalidate_stage):
    """Verify and hold the exact four read-only artifact FDs in the caller stack."""
    from itertools import islice
    from recovery_config import validate_share_policy_snapshot
    from restore_storage import checked_archive_members

    if type(capture_manifest_sha256) is not str or not EXTERNAL_PAYLOAD_HASH.fullmatch(capture_manifest_sha256):
        raise ValueError('ordinary capture manifest must be independently approved')
    guard = external_payload_stage_guard(stage_fd, revalidate_stage)

    def names():
        guard()
        with os.scandir(stage_fd) as entries:
            return {entry.name for entry in islice(entries, 5)}

    entries = names()
    app_legacy_names(entries, exact_generation=True)
    metadata_name = next(name for name in entries if name.endswith('.meta'))
    backup_id = metadata_name[len('homecloud_'):-len('.meta')]
    sidecar_name = metadata_name + '.sha256'
    artifacts = {'db_dump': 'homecloud_db_' + backup_id + '.sql.gz',
                 'storage_archive': 'homecloud_storage_' + backup_id + '.tar.gz'}
    schema = {'format_version', 'share_policy', 'backup_id', 'timestamp', 'created_at',
              'db_dump', 'storage_archive', 'db_name', 'storage_path', 'db_dump_size',
              'storage_archive_size', 'db_dump_sha256', 'storage_archive_sha256',
              'storage_file_count', 'retention_days', 'app_version', 'migration_count',
              'postgresql_version', 'recovery_scope'}

    def unique_object(items):
        result = dict(items)
        if len(result) != len(items):
            raise ValueError('duplicate ordinary application metadata')
        return result

    opened = {}

    def pin_artifact(fd, check_path, signature):
        check_path(fd)
        guard(fd)
        if external_payload_fd_signature(os.fstat(fd)) != signature:
            raise ValueError('ordinary application artifact changed during validation')

    for name in sorted(entries):
        fd, pin = open_ordinary_archive_file(
            stack, stage_fd, (name,), revalidate_root=revalidate_stage)
        guard(fd)
        signature = external_payload_fd_signature(os.fstat(fd))
        opened[name] = fd, lambda fd, pin=pin, signature=signature: pin_artifact(fd, pin, signature)

    def read_small(name, limit):
        fd, pin = opened[name]
        pin(fd)
        size = os.fstat(fd).st_size
        if not 0 < size <= limit:
            raise ValueError('invalid ordinary application metadata extent')
        data = os.pread(fd, size + 1, 0)
        pin(fd)
        if len(data) != size:
            raise ValueError('ordinary application metadata changed')
        return data

    raw = read_small(metadata_name, 16384)
    if read_small(sidecar_name, 256) != (hashlib.sha256(raw).hexdigest() + '  ' +
                                          metadata_name + '\n').encode('ascii'):
        raise ValueError('ordinary application metadata integrity mismatch')
    try:
        meta = json.loads(raw, object_pairs_hook=unique_object)
    except (ValueError, RecursionError):
        raise ValueError('invalid ordinary application metadata') from None
    if (type(meta) is not dict or set(meta) != schema or meta['format_version'] != '2'
            or meta['backup_id'] != backup_id or meta['timestamp'] != backup_id.rsplit('_', 1)[0]
            or meta['app_version'] != 'manifest:' + capture_manifest_sha256
            or meta['db_name'] != 'homecloud' or meta['storage_path'] != '/storage'
            or meta['recovery_scope'] != 'legacy-storage-only; pending SSD uploads/finalization and file copies unsupported'
            or not all(type(meta[k]) is int and 0 <= meta[k] <= 2**31 - 1
                       for k in ('storage_file_count', 'migration_count', 'retention_days'))
            or type(meta['postgresql_version']) is not str or not 1 <= len(meta['postgresql_version']) <= 256
            or type(meta['created_at']) is not str
            or not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z', meta['created_at'])):
        raise ValueError('ordinary application metadata authority mismatch')
    dt.datetime.strptime(meta['created_at'], '%Y-%m-%dT%H:%M:%SZ')
    validate_share_policy_snapshot(meta['share_policy'])

    for role, name in artifacts.items():
        checksum, size = meta[role + '_sha256'], meta[role + '_size']
        if (meta[role] != name or type(checksum) is not str or not EXTERNAL_PAYLOAD_HASH.fullmatch(checksum)
                or type(size) is not int or not 0 < size <= ORDINARY_APP_CIPHER_MAX):
            raise ValueError('ordinary application artifact authority mismatch')
        fd, pin = opened[name]
        if _external_age_file_hash(fd, lambda: pin(fd), size) != (checksum, size):
            raise ValueError('ordinary application artifact integrity mismatch')

    fd, pin = opened[artifacts['storage_archive']]
    count = 0
    with os.fdopen(os.dup(fd), 'rb') as stream:
        with tarfile.open(fileobj=stream, mode='r:gz') as archive:
            for member, _, _ in checked_archive_members(archive):
                pin(fd)
                count += member.isfile()
                if count > meta['storage_file_count']:
                    raise ValueError('ordinary application storage file count mismatch')
    if count != meta['storage_file_count'] or names() != entries:
        raise ValueError('ordinary application storage inventory mismatch')
    # The gzip tar scan used a duplicate sharing the file offset. The returned
    # artifact FDs must start at zero for caller-owned streaming.
    for fd,pin in opened.values():
        pin(fd)
        os.lseek(fd,0,os.SEEK_SET)

    def check_artifacts():
        if names() != entries:
            raise ValueError('ordinary application artifact inventory changed')
        for fd,pin in opened.values():
            pin(fd)

    check_artifacts()
    return meta,opened,check_artifacts


def verify_ordinary_application_stage(stage_fd, *, capture_manifest_sha256, revalidate_stage):
    """Compatibility: read-only verification with no retained file handles."""
    from contextlib import ExitStack
    with ExitStack() as stack:
        metadata,_,check = lease_ordinary_application_stage(
            stack,stage_fd,capture_manifest_sha256=capture_manifest_sha256,
            revalidate_stage=revalidate_stage,
        )
        check()
        return metadata



def publish_ordinary_external_generation(source_fd, offsite_fd, workspace_fd, *,
                                         source_key, source_authority, generation,
                                         recipients, identity_file, revalidate_source,
                                         revalidate_offsite, revalidate_stage, limits):
    """Encrypt an independently admitted stable snapshot and read it back offsite.

    The caller owns custody, exact approved mount and source identity, and
    separate durable receipt publication. This does not authorize an original
    live mount or expose a generation as successfully protected before readback.
    """
    from contextlib import ExitStack
    from restore_storage import capture_external_bytes

    if (type(source_key) is not str or not EXTERNAL_PAYLOAD_KEY.fullmatch(source_key)
            or type(source_authority) is not str or not EXTERNAL_PAYLOAD_HASH.fullmatch(source_authority)
            or type(generation) is not str or not ORDINARY_GENERATION.fullmatch(generation)
            or not callable(revalidate_source)):
        raise ValueError('invalid ordinary source archive generation selection')
    offsite = external_payload_stage_guard(offsite_fd,revalidate_offsite)
    local = external_payload_stage_guard(workspace_fd,revalidate_stage)
    revalidate_source(source_fd)
    inputs = [(os.fstat(fd).st_dev,os.fstat(fd).st_ino) for fd in (source_fd,offsite_fd,workspace_fd)]
    if len(set(inputs)) != len(inputs):
        raise ValueError('ordinary source/archive/staging extents overlap')
    workspace_root = Path('/proc/self/fd') / str(workspace_fd)
    with ExitStack() as stack:
        store_fd,store_pin = open_ordinary_archive_file(
            stack,offsite_fd,('external-v1',source_key),revalidate_root=revalidate_offsite,
            terminal_directory=True,
        )
        store_pin(store_fd)
        # mkdir is exclusive: even an empty or interrupted earlier generation
        # can never be silently replaced or resumed.
        os.mkdir(generation,mode=0o700,dir_fd=store_fd)
        os.fsync(store_fd)
        generation_fd,generation_pin = open_ordinary_archive_file(
            stack,offsite_fd,('external-v1',source_key,generation),
            revalidate_root=revalidate_offsite,terminal_directory=True,
        )
        out_pin = external_payload_stage_guard(generation_fd,generation_pin)
        with ExitStack() as capture:
            temp = Path(capture.enter_context(tempfile.TemporaryDirectory(
                dir=workspace_root,prefix='.external-capture-')))
            stage_fd,stage_pin = open_ordinary_archive_file(
                capture,workspace_fd,(temp.name,),revalidate_root=revalidate_stage,
                terminal_directory=True,
            )
            manifest = capture_external_bytes(
                source_fd,stage_fd,revalidate_source=revalidate_source,revalidate_stage=stage_pin,
                limits=limits,
            )
            revalidate_source(source_fd)
            ref = encrypt_external_generation(
                stage_fd,generation_fd,'source.age',source_key=source_key,
                source_authority=source_authority,generation=generation,manifest=manifest,
                recipients=recipients,revalidate_source=stage_pin,revalidate_output=generation_pin,
                limits=limits,
            )
        # Drop the captured plaintext before reading ciphertext back. Run age
        # over a fresh independently pinned private stage, never the source.
        local()
        offsite()
        revalidate_source(source_fd)
        with ExitStack() as readback:
            temp = Path(readback.enter_context(tempfile.TemporaryDirectory(
                dir=workspace_root,prefix='.external-readback-')))
            fresh,stage_pin = open_ordinary_archive_file(
                readback,workspace_fd,(temp.name,),revalidate_root=revalidate_stage,
                terminal_directory=True,
            )
            cipher,cipher_pin = open_ordinary_archive_file(
                readback,offsite_fd,('external-v1',source_key,generation,'source.age'),
                revalidate_root=revalidate_offsite,
            )
            verified = decrypt_external_generation(
                cipher,fresh,expected_ref=ref,identity_file=identity_file,
                revalidate_cipher=cipher_pin,revalidate_stage=stage_pin,limits=limits,
            )
            if verified != manifest:
                raise ValueError('offsite ordinary source archive readback differs')
            cipher_pin(cipher)
        out_pin()
        store_pin(store_fd)
        revalidate_source(source_fd)
        os.fsync(generation_fd)
        os.fsync(store_fd)
        offsite()
        local()
    return ref


def inspect_ordinary_ciphertexts(offsite_fd, workspace_fd, *, approved_receipt, identity_file,
                                 revalidate_offsite, revalidate_stage, limits, validated_stage=None):
    """Verify offsite-only ciphertexts in a disposable local stage.

    This is archive verification only, never an app schema or restore result.
    The local trusted receipt is independent of the selected offsite media.
    """
    from contextlib import ExitStack
    from restore_storage import external_mount_id
    if type(approved_receipt) is not dict or approved_receipt.get('format') != ORDINARY_VERIFICATION_FORMAT:
        raise ValueError('independent ordinary verification receipt required')
    expected = approved_receipt['reference']
    application_reference_bytes(expected)
    if not ORDINARY_GENERATION.fullmatch(expected['generation']):
        raise ValueError('noncanonical ordinary application generation')
    refs = [validate_external_age_ref(row,limits=limits) for row in expected['sources']]
    if any(not ORDINARY_GENERATION.fullmatch(row['generation']) for row in refs):
        raise ValueError('noncanonical ordinary external generation')
    offsite = external_payload_stage_guard(offsite_fd,revalidate_offsite)
    workspace = external_payload_stage_guard(workspace_fd,revalidate_stage)
    a,b = os.fstat(offsite_fd),os.fstat(workspace_fd)
    if (a.st_dev,a.st_ino) == (b.st_dev,b.st_ino):
        raise ValueError('ordinary verification workspace aliases offsite media')
    workspace_root = Path('/proc/self/fd') / str(workspace_fd)
    stage_mount = external_mount_id(workspace_fd)

    def verify(path, fn, *, application=False):
        native = application and validated_stage is not None
        offsite()
        workspace()
        with ExitStack() as stack:
            source_fd,source_pin = open_ordinary_archive_file(
                stack,offsite_fd,path,revalidate_root=revalidate_offsite)
            temp = Path(stack.enter_context(tempfile.TemporaryDirectory(
                dir=workspace_root,prefix='.ordinary-validate-' if native else '.verify_')))
            if native:
                temp = temp/'plain'
                temp.mkdir(mode=0o700)
            flat = os.open(temp,os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            stack.callback(os.close,flat)
            identity = os.fstat(flat)

            def stage_pin(fd):
                workspace()
                if fd != flat or external_mount_id(fd) != stage_mount:
                    raise ValueError('ordinary verification staging differs')
                visible,temp_identity = os.stat(temp,follow_symlinks=False),os.fstat(fd)
                if (visible.st_dev,visible.st_ino) != (temp_identity.st_dev,temp_identity.st_ino) or (
                        identity.st_dev,identity.st_ino) != (temp_identity.st_dev,temp_identity.st_ino):
                    raise ValueError('ordinary verification stage was replaced')

            result = fn(source_fd,flat,source_pin,stage_pin)
            source_pin(source_fd)
            stage_pin(flat)
            if native:
                if not callable(validated_stage):
                    raise ValueError('ordinary validation stage consumer unavailable')
                local = Path(os.readlink(workspace_root))
                validated_stage(local/temp.parent.name/temp.name)
                source_pin(source_fd)
                stage_pin(flat)
        offsite()
        workspace()
        return result

    with ExitStack() as source_lease:
        def verify_sources():
            _,revalidate = lease_selected_ordinary_source_artifacts(
                source_lease,offsite_fd,refs,identity=identity_file,
                revalidate_offsite=revalidate_offsite,limits=limits,
            )
            offsite()
            workspace()
            return revalidate
        if validated_stage is not None:
            check_sources = verify_sources()
        application_members = verify((expected['generation'],'backup.age'),
            lambda source,stage,source_pin,stage_pin:decrypt_ordinary_application_archive(
                source,stage,approved_receipt=approved_receipt,identity_file=identity_file,
                revalidate_cipher=source_pin,revalidate_stage=stage_pin,
            ),application=True)
        if validated_stage is None:
            check_sources = verify_sources()
        check_sources()
        return {'application_members':application_members,'verified_sources':len(refs),
                **ordinary_nfs_result(expected)}


def open_ordinary_inspection_root(stack, path, expected):
    from recovery_storage import ordinary_offsite_location
    from restore_storage import external_mount_id
    location = Path(path)
    fd = os.open(location,os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    stack.callback(os.close,fd)

    def verify(observed):
        info = os.fstat(fd)
        if observed != fd or (info.st_dev,info.st_ino,external_mount_id(fd)) != tuple(expected) or (
                list(ordinary_offsite_location(location,private=True)) != expected):
            raise ValueError('ordinary archive root changed after physical qualification')

    verify(fd)
    return fd,verify


def open_ordinary_inspection_key(stack, key_path):
    import recovery_storage as storage
    path = Path(key_path)
    storage.qualified_state_path(path.parent)
    fd = os.open(path,os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    stack.callback(os.close,fd)
    initial = os.fstat(fd)

    def verify():
        if (not stat.S_ISREG(initial.st_mode) or initial.st_nlink != 1
                or initial.st_uid != 0 or initial.st_gid != 0
                or stat.S_IMODE(initial.st_mode) not in (0o400,0o600)
                or not 1 <= initial.st_size <= 16*1024
                or external_payload_fd_signature(os.fstat(fd)) != external_payload_fd_signature(initial)
                or external_payload_fd_signature(path.lstat()) != external_payload_fd_signature(initial)
                or any(name in ('system.posix_acl_access','system.posix_acl_default')
                       for name in os.listxattr(fd))):
            raise ValueError('ordinary archive identity key changed or is unsafe')

    verify()
    return fd,verify



def native_ordinary_sql_stage(environment, generation, *, action='validate', receipt_sha256=None,
                              stage_directory_fd=None):
    """Replay only the verified ordinary app dump in the owned disposable database."""
    from contextlib import ExitStack
    import gzip
    from recovery_config import (check_share_policy_restore, read_ordinary_validation_stage,
                                 signed_recovery_source, user_docker_command)
    import recovery_storage as storage

    if (action not in ('validate','restore')
            or (action == 'validate' and (receipt_sha256 is not None or stage_directory_fd is not None))
            or (action == 'restore' and (type(receipt_sha256) is not str
                                        or not re.fullmatch(r'[0-9a-f]{64}',receipt_sha256)
                                        or type(stage_directory_fd) is not int or stage_directory_fd < 3))):
        raise ValueError('explicit ordinary SQL preflight authority required')
    authority = {'generation':generation,'action':action,'receipt_sha256':receipt_sha256,
                 'stage_directory_fd':stage_directory_fd}
    staged = read_ordinary_validation_stage(environment,**authority)
    runtime, manifest = storage.verify_user_recovery_identity(environment,include_manifest=True)
    root = storage.user_recovery_runtime_root(environment)
    def current_receipt():
        result = load_ordinary_verification_receipt(
            environment,action=action,generation=generation,
            expected_source_authorities=ordinary_inspection_authorities(staged,root,manifest),
            **ordinary_nfs_expectations(staged),
        )
        if action == 'restore' and hashlib.sha256(
                json.dumps(result,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')+b'\n'
                ).hexdigest() != receipt_sha256:
            raise ValueError('ordinary restore preflight receipt differs')
        return result

    receipt = current_receipt()
    path = Path(staged['configuration']['BACKUP_DIR'])
    after_signed = None

    def signed(relative):
        raw = signed_recovery_source(storage,root,manifest,relative)
        module = {'__name__':'homecloud_signed_ordinary_sql_replay','__file__':str(root/relative)}
        exec(compile(raw,str(root/relative),'exec'),module)
        return module

    with ExitStack() as stack:
        stage_fd = (os.dup(stage_directory_fd) if action == 'restore' else
                    os.open(path,os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC))
        stack.callback(os.close,stage_fd)
        stage_guard = root_stage_identity_guard(stage_fd,path)
        metadata = verify_ordinary_application_stage(
            stage_fd,capture_manifest_sha256=receipt['capture_manifest_sha256'],revalidate_stage=stage_guard,
        )
        project = runtime['COMPOSE_PROJECT_NAME']
        command = [*staged['compose_argv'],'--project-name',project]
        rendered = storage.query([*command,'config','--format','json'],True)
        if rendered.get('name') != project:
            raise ValueError('ordinary validation Compose project differs')
        docker = user_docker_command()
        current_backend = storage.query([*command,'ps','--all','-q','backend'])
        if not re.fullmatch(r'[a-f0-9]{64}',current_backend):
            raise ValueError('ordinary validation backend identity is ambiguous')
        service = rendered['services']['backend']
        backend = storage.only(storage.query([*docker,'inspect',current_backend],True),'ordinary backend')
        image = storage.only(storage.query([*docker,'image','inspect',service['image']],True),'ordinary backend image')
        labels = (backend.get('Config') or {}).get('Labels') or {}
        if (backend.get('Id') != current_backend or backend.get('Image') != image.get('Id')
                or labels.get('com.docker.compose.project') != project
                or labels.get('com.docker.compose.service') != 'backend'
                or str(labels.get('com.docker.compose.oneoff')).lower() != 'false'):
            raise ValueError('ordinary validation running backend differs')
        policy = storage.backend_share_policy(service,backend['Config'],image.get('Config') or {},
                                              environment=staged['configuration'])
        check_share_policy_restore(metadata,policy)
        data = Path('/proc/self/fd') / str(stage_fd) / metadata['db_dump']
        dump_fd = os.open(data,os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        stack.callback(os.close,dump_fd)
        file_before = external_payload_fd_signature(os.fstat(dump_fd))

        def dump_check():
            stage_guard(stage_fd)
            if (external_payload_fd_signature(os.fstat(dump_fd)) != file_before
                    or external_payload_fd_signature(data.lstat()) != file_before):
                raise ValueError('ordinary validation SQL stage changed')

        dump_check()
        guard_relative = 'scripts/recovery-pending.sql'
        guard = signed_recovery_source(storage,root,manifest,guard_relative)
        replay = signed('deploy/user/update-db-checkpoint.py')['validate_ordinary']
        check_history = signed('deploy/user/update-compatibility.py')['check_applied_migrations']
        bytes_unpacked = 0
        with os.fdopen(os.dup(dump_fd),'rb') as original, gzip.GzipFile(fileobj=original) as plain:
            while block := plain.read(EXTERNAL_PAYLOAD_CHUNK):
                bytes_unpacked += len(block)
                if bytes_unpacked > ORDINARY_APP_CIPHER_MAX:
                    raise ValueError('ordinary SQL volume exceeds validation capacity')
                dump_check()
        dump_check()
        os.lseek(dump_fd,0,os.SEEK_SET)
        replay(
            docker[-5:],rendered['services']['db']['image'],data,
            lambda rows:check_history(manifest,rows),database_bytes=bytes_unpacked,
            guard=guard,guard_sha256=manifest['source_files'][guard_relative],
            external_profile=staged['intent']['external'] is not None,
            **({'append_profile':True} if 'nfs_append_sources' in staged['plan'].get('manual_nfs_reference',{}) else {}),
            **({'management_restore':True} if action=='restore' and 'ExternalLibraryManagement1792834000000' in manifest.get('schema_migrations',[]) else {}),
        )
        dump_check()
        if read_ordinary_validation_stage(environment,**authority) != staged:
            raise ValueError('ordinary validation stage changed after database replay')
        if action == 'restore' and current_receipt() != receipt:
            raise ValueError('ordinary restore preflight receipt changed after SQL replay')
        after_signed = storage.verify_user_recovery_identity(environment,include_manifest=True)
    if after_signed != (runtime,manifest):
        raise ValueError('ordinary validation runtime changed after database replay')
    return {'format':'homecloud-ordinary-native-sql-replay-v1','generation':generation,
            'manifest_sha256':manifest['manifest_sha256'],'isolated_sql_replayed':True,
            **({'action':'restore','purpose':'isolated-sql-preflight','receipt_sha256':receipt_sha256}
               if action == 'restore' else {})}


def root_stage_identity_guard(fd, path):
    from restore_storage import external_mount_id
    before = os.fstat(fd)
    mounted = external_mount_id(fd)

    def verify(observed):
        info = os.fstat(fd)
        visible = path.lstat()
        if (observed != fd or external_mount_id(fd) != mounted
                or (info.st_dev,info.st_ino,info.st_mode) != (before.st_dev,before.st_ino,before.st_mode)
                or (visible.st_dev,visible.st_ino,visible.st_mode) != (before.st_dev,before.st_ino,before.st_mode)):
            raise ValueError('ordinary application stage identity changed')

    verify(fd)
    return verify


def ordinary_inspection_authorities(approved, root, manifest):
    from recovery_config import load_signed_recovery_preflight
    import recovery_storage as storage

    preflight = load_signed_recovery_preflight(storage,root,manifest)
    entries = approved['plan']['manual_external_entries']
    authorities = {entry['key']:ordinary_external_source_authority(
        entry,qualify_identity=preflight.get('_ext_identity')) for entry in entries}
    if (len(authorities) != len(entries)
            or bool(authorities or ordinary_nfs_expectations(approved)) != (approved['intent']['external'] is not None)):
        raise ValueError('ordinary inspection differs from enrolled sources')
    return authorities



def run_native_ordinary_sql_stage(environment, approved, plain, generation, signed_root, manifest_sha256, *,
                                  action='validate', receipt_sha256=None, stage_directory_fd=None):
    from recovery_config import seal_ordinary_validation_stage
    from recovery_storage import verify_user_recovery_locks

    with seal_ordinary_validation_stage(environment,approved,plain,generation=generation,action=action,
                                        receipt_sha256=receipt_sha256,stage_directory_fd=stage_directory_fd) as (child_env,stage_fd):
        args = (['validate-ordinary-restore-stage',generation,receipt_sha256,str(stage_directory_fd)] if action == 'restore'
                else ['validate-ordinary-stage',generation])
        locks = verify_user_recovery_locks(environment)
        inherited = (*locks,stage_fd)
        if action == 'restore':
            if stage_directory_fd in inherited:
                raise ValueError('ordinary restore preflight aliases worker descriptors')
            inherited = (*inherited,stage_directory_fd)
        outcome = subprocess.run(
            ['/usr/bin/python3','-B','-E','-s','-S',
             str(signed_root/'scripts/backup-production.py'),*args],
            env=child_env,cwd=str(signed_root),pass_fds=inherited,
            stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=24*3600,check=False,
        )
    if outcome.returncode or not 1 <= len(outcome.stdout) <= 4096:
        raise ValueError('ordinary isolated SQL validation refused')
    verified = {'format':'homecloud-ordinary-native-sql-replay-v1','generation':generation,
                'manifest_sha256':manifest_sha256,'isolated_sql_replayed':True,
                **({'action':'restore','purpose':'isolated-sql-preflight','receipt_sha256':receipt_sha256}
                   if action == 'restore' else {})}
    if (json.loads(outcome.stdout) != verified
            or outcome.stdout != (json.dumps(verified,sort_keys=True)+'\n').encode()):
        raise ValueError('ordinary isolated SQL validation receipt differs')


def inspect_ordinary_archive(environment, generation, *, validate_sql=False):
    """Signed read-only artifact inspection, with ephemeral private work only."""
    from contextlib import ExitStack
    from recovery_config import load_ordinary_ssd_recovery_config
    import recovery_storage as storage
    from restore_storage import EXTERNAL_BYTES_LIMITS

    if shutil.which('age') is None:
        raise ValueError('ordinary recovery age dependency unavailable')
    approved = load_ordinary_ssd_recovery_config(environment,action='validate',generation=generation)
    _runtime, manifest = storage.verify_user_recovery_identity(environment,include_manifest=True)
    root = storage.user_recovery_runtime_root(environment)
    authorities = ordinary_inspection_authorities(approved,root,manifest)
    receipt = load_ordinary_verification_receipt(environment,action='validate',generation=generation,
                                                 expected_source_authorities=authorities,**ordinary_nfs_expectations(approved))
    paths = approved['configuration']
    offsite = approved['offsite']
    with ExitStack() as stack:
        remote_fd,remote_pin = open_ordinary_inspection_root(
            stack,paths['BACKUP_OFFSITE_DIR'],offsite['offsite_identity'])
        stage_fd,stage_pin = open_ordinary_inspection_root(
            stack,paths['BACKUP_PRODUCTION_DIR'],offsite['local_identity'])
        key_fd,key_pin = open_ordinary_inspection_key(stack,paths['BACKUP_AGE_IDENTITY_FILE'])

        def verify_remote(fd):
            remote_pin(fd)
            key_pin()

        validator = None
        if validate_sql:
            def validator(plain):
                verify_remote(remote_fd)
                stage_pin(stage_fd)
                run_native_ordinary_sql_stage(environment,approved,plain,generation,root,manifest['manifest_sha256'])
                verify_remote(remote_fd)
                stage_pin(stage_fd)

        result = inspect_ordinary_ciphertexts(
            remote_fd,stage_fd,approved_receipt=receipt,identity_file=key_fd,
            revalidate_offsite=verify_remote,revalidate_stage=stage_pin,limits=EXTERNAL_BYTES_LIMITS,
            validated_stage=validator,
        )
        verify_remote(remote_fd)
        stage_pin(stage_fd)
    if (load_ordinary_ssd_recovery_config(environment,action='validate',generation=generation) != approved
            or load_ordinary_verification_receipt(environment,action='validate',generation=generation,
                                                   expected_source_authorities=authorities,**ordinary_nfs_expectations(approved)) != receipt):
        raise ValueError('ordinary archive inspection authority changed')
    return {'format':('homecloud-ordinary-archive-validation-v1' if validate_sql
                      else 'homecloud-ordinary-archive-inspection-v1'),
            'channel':approved['intent']['channel'],'manifest_sha256':manifest['manifest_sha256'],
            'generation':generation,'sql_validated':validate_sql,**result}



@contextmanager
def prepare_ordinary_application_restore(environment,generation):
    """Prepare a pinned, independently approved app restore without live writes.

    A successful yield means encrypted sidecars/app and exact staged artifact
    bytes were verified and the sealed, isolated SQL preflight succeeded on the
    same plain directory FD. The caller must call confirm at actual maintenance
    boundaries and use the exact read-only artifact FDs, not paths from metadata.
    This does not acquire live writer authority or select a live restore target.
    """
    from contextlib import ExitStack
    from recovery_config import load_ordinary_ssd_recovery_config
    import recovery_storage as storage
    from restore_storage import EXTERNAL_BYTES_LIMITS

    if shutil.which('age') is None:
        raise ValueError('ordinary recovery age dependency unavailable')
    approved = load_ordinary_ssd_recovery_config(environment,action='restore',generation=generation)
    runtime,manifest = storage.verify_user_recovery_identity(environment,include_manifest=True)
    root = storage.user_recovery_runtime_root(environment)
    intent = approved['intent']
    if (intent['action'],intent['generation'],intent['channel'],intent['project'],intent['manifest_sha256']) != (
            'restore',generation,runtime['UPDATE_CHANNEL'],runtime['COMPOSE_PROJECT_NAME'],manifest['manifest_sha256']):
        raise ValueError('ordinary restore preparation differs from signed authority')
    authorities = ordinary_inspection_authorities(approved,root,manifest)
    receipt = load_ordinary_verification_receipt(
        environment,action='restore',generation=generation,expected_source_authorities=authorities,**ordinary_nfs_expectations(approved),
    )

    def receipt_bytes(record):
        return json.dumps(record,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')+b'\n'

    raw_receipt = receipt_bytes(receipt)
    receipt_sha256 = hashlib.sha256(raw_receipt).hexdigest()
    receipt = parse_ordinary_verification_receipt(
        raw_receipt,channel=intent['channel'],project=intent['project'],
        generation=generation,expected_source_authorities=authorities,**ordinary_nfs_expectations(approved),
    )
    paths,offsite = approved['configuration'],approved['offsite']
    with ExitStack() as stack:
        remote_fd,remote_pin = open_ordinary_inspection_root(
            stack,paths['BACKUP_OFFSITE_DIR'],offsite['offsite_identity'])
        workspace_fd,workspace_pin = open_ordinary_inspection_root(
            stack,paths['BACKUP_PRODUCTION_DIR'],offsite['local_identity'])
        key_fd,key_pin = open_ordinary_inspection_key(stack,paths['BACKUP_AGE_IDENTITY_FILE'])
        a,b = os.fstat(remote_fd),os.fstat(workspace_fd)
        if (a.st_dev,a.st_ino) == (b.st_dev,b.st_ino):
            raise ValueError('ordinary restore workspace aliases offsite media')

        def verify_remote(fd):
            remote_pin(fd)
            key_pin()

        _,check_sources = lease_selected_ordinary_source_artifacts(
            stack,remote_fd,receipt['reference']['sources'],identity=key_fd,
            revalidate_offsite=verify_remote,limits=EXTERNAL_BYTES_LIMITS,
        )
        app_fd,app_pin = open_ordinary_archive_file(
            stack,remote_fd,(generation,'backup.age'),revalidate_root=verify_remote,
        )
        signature = external_payload_fd_signature(os.fstat(app_fd))

        def pin_application(observed):
            app_pin(observed)
            if observed != app_fd or external_payload_fd_signature(os.fstat(app_fd)) != signature:
                raise ValueError('ordinary restore application ciphertext changed')

        pin_application(app_fd)
        workspace_pin(workspace_fd)
        workspace_root = Path('/proc/self/fd') / str(workspace_fd)
        temp = Path(tempfile.mkdtemp(dir=workspace_root,prefix='.ordinary-validate-'))
        temp_fd,temp_pin = open_ordinary_archive_file(
            stack,workspace_fd,(temp.name,),revalidate_root=workspace_pin,terminal_directory=True,
        )
        plain_fd = None
        plain_pin = None
        check_artifacts = None
        try:
            temp_pin(temp_fd)
            os.mkdir('plain',mode=0o700,dir_fd=temp_fd)
            plain_fd,visible_pin = open_ordinary_archive_file(
                stack,workspace_fd,(temp.name,'plain'),revalidate_root=workspace_pin,terminal_directory=True,
            )
            plain = Path(paths['BACKUP_PRODUCTION_DIR']) / temp.name / 'plain'
            canonical_pin = root_stage_identity_guard(plain_fd,plain)

            def plain_pin(observed):
                visible_pin(observed)
                canonical_pin(observed)

            decrypt_ordinary_application_archive(
                app_fd,plain_fd,approved_receipt=receipt,identity_file=key_fd,
                revalidate_cipher=pin_application,revalidate_stage=plain_pin,
            )
            metadata,artifacts,check_artifacts = lease_ordinary_application_stage(
                stack,plain_fd,capture_manifest_sha256=receipt['capture_manifest_sha256'],
                revalidate_stage=plain_pin,
            )
            dump_fd,dump_pin = artifacts[metadata['db_dump']]
            archive_fd,archive_pin = artifacts[metadata['storage_archive']]

            def check_dump(observed=None):
                dump_pin(dump_fd if observed is None else observed)

            def check_archive(observed=None):
                archive_pin(archive_fd if observed is None else observed)

            def check_leases():
                check_sources()
                pin_application(app_fd)
                plain_pin(plain_fd)
                check_artifacts()

            def confirm():
                check_leases()
                current = load_ordinary_ssd_recovery_config(environment,action='restore',generation=generation)
                if (current != approved or storage.verify_user_recovery_identity(environment,include_manifest=True)
                        != (runtime,manifest) or storage.user_recovery_runtime_root(environment) != root
                        or ordinary_inspection_authorities(current,root,manifest) != authorities):
                    raise ValueError('ordinary restore preparation authority changed')
                again = load_ordinary_verification_receipt(
                    environment,action='restore',generation=generation,expected_source_authorities=authorities,**ordinary_nfs_expectations(approved),
                )
                if receipt_bytes(again) != raw_receipt:
                    raise ValueError('ordinary restore preparation receipt changed')
                storage.verify_user_recovery_locks(environment)
                check_leases()

            confirm()
            run_native_ordinary_sql_stage(
                environment,approved,plain,generation,root,manifest['manifest_sha256'],
                action='restore',receipt_sha256=receipt_sha256,stage_directory_fd=plain_fd,
            )
            confirm()
            yield {'approved':approved,'metadata':metadata,'receipt':receipt,'receipt_sha256':receipt_sha256,
                   'plain':plain,'stage_directory_fd':plain_fd,'dump_fd':dump_fd,'archive_fd':archive_fd,
                   'dump_path':Path('/proc/self/fd') / str(dump_fd),
                   'archive_path':Path('/proc/self/fd') / str(archive_fd),
                   'check_dump':check_dump,'check_archive':check_archive,
                   'check_artifacts':check_artifacts,'confirm':confirm}
        finally:
            # Remove only the owned private ephemeral stage. If its root or
            # exact verified inventory has changed, leave it for review rather
            # than deleting a replacement or unrelated file.
            temp_pin(temp_fd)
            if plain_fd is not None and plain_pin is not None:
                plain_pin(plain_fd)
                if check_artifacts is not None:
                    check_artifacts()
                shutil.rmtree(temp.name,dir_fd=workspace_fd)


ORDINARY_SOURCE_VERIFICATION_FORMAT = 'homecloud-ordinary-source-verification-v1'


def ordinary_source_receipt_bytes(record, *, limits):
    if (type(record) is not dict or set(record) != {
            'format','channel','project','capture_manifest_sha256','ref'}
            or record['format'] != ORDINARY_SOURCE_VERIFICATION_FORMAT
            or record['channel'] not in ('release','test') or type(record['project']) is not str
            or not re.fullmatch(r'[a-z][a-z0-9-]{1,30}',record['project'])
            or type(record['capture_manifest_sha256']) is not str
            or not EXTERNAL_PAYLOAD_HASH.fullmatch(record['capture_manifest_sha256'])):
        raise ValueError('invalid ordinary source verification receipt')
    ref = validate_external_age_ref(record['ref'],limits=limits)
    if not ORDINARY_GENERATION.fullmatch(ref['generation']):
        raise ValueError('noncanonical ordinary source receipt generation')
    return json.dumps(record,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')+b'\n'


def parse_ordinary_source_receipt(raw, *, channel, project, source_key, generation, source_authority, limits):
    if type(raw) is not bytes or not 1 <= len(raw) <= 4096:
        raise ValueError('invalid ordinary source verification receipt size')
    record = json.loads(raw.decode('ascii'))
    if ordinary_source_receipt_bytes(record,limits=limits) != raw:
        raise ValueError('noncanonical ordinary source verification receipt')
    ref = record['ref']
    if (record['channel'],record['project'],ref['source_key'],ref['generation'],ref['source_authority']) != (
            channel,project,source_key,generation,source_authority):
        raise ValueError('ordinary source receipt differs from approved source selection')
    return record


def store_ordinary_source_receipt(directory, record):
    """Append trusted receipts only after offsite readback, not in the archive."""
    from restore_storage import EXTERNAL_BYTES_LIMITS
    data = ordinary_source_receipt_bytes(record,limits=EXTERNAL_BYTES_LIMITS)
    if len(data) > 4096:
        raise ValueError('ordinary source receipt budget exceeded')
    store_ordinary_record(directory,record['ref']['generation'],data)


def store_ordinary_record(directory,generation,data,*,verify_before_commit=None):
    from recovery_storage import qualified_state_path
    if (type(generation) is not str or not ORDINARY_GENERATION.fullmatch(generation)
            or type(data) is not bytes or not 1 <= len(data) <= ORDINARY_VERIFICATION_MAX):
        raise ValueError('invalid ordinary archive receipt selection')
    qualified_state_path(directory)
    owner = os.open(directory,os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    check = None
    temporary = '.pending-' + uuid.uuid4().hex
    created = False
    try:
        check = root_stage_identity_guard(owner,directory)
        info = os.fstat(owner)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise ValueError('ordinary source receipt directory is not private')
        result = generation + '.json'
        fd = os.open(temporary,os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600,dir_fd=owner)
        created = True
        with os.fdopen(fd,'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
            check(owner)
            if (os.fstat(stream.fileno()).st_ino != os.stat(
                    temporary,dir_fd=owner,follow_symlinks=False).st_ino):
                raise ValueError('ordinary source receipt staging changed')
            if verify_before_commit is not None:
                verify_before_commit()
            os.link(temporary,result,src_dir_fd=owner,dst_dir_fd=owner,follow_symlinks=False)
        check(owner)
    finally:
        try:
            if created:
                check(owner)
                os.unlink(temporary,dir_fd=owner)
                os.fsync(owner)
        finally:
            os.close(owner)




def lease_ordinary_application_generation(lease_stack,application_fd,offsite_fd,workspace_fd, *,
                                          reference,channel,capture_manifest_sha256,
                                          recipients,identity_file,revalidate_application,
                                          revalidate_offsite,revalidate_stage,limits):
    """Publish and retain the actual verified readback FD through caller's receipt append.

    The caller owns lease_stack for the complete verification/receipt scope.
    Only the read-only, unchanged offsite ciphertext lease survives here;
    the owned writer and short-lived plaintext readback stage close normally.
    """
    from contextlib import ExitStack
    application_reference_bytes(reference)
    generation = reference['generation']
    if (channel not in ('release','test') or not ORDINARY_GENERATION.fullmatch(generation)
            or type(capture_manifest_sha256) is not str
            or not EXTERNAL_PAYLOAD_HASH.fullmatch(capture_manifest_sha256)):
        raise ValueError('ordinary application publication scope refused')
    refs = {row['source_key']:row['source_authority'] for row in reference['sources']}
    for row in reference['sources']:
        validate_external_age_ref(row,limits=limits)
    metadata = verify_ordinary_application_stage(
        application_fd,capture_manifest_sha256=capture_manifest_sha256,revalidate_stage=revalidate_application)
    local = external_payload_stage_guard(workspace_fd,revalidate_stage)
    original = external_payload_stage_guard(application_fd,revalidate_application)
    remote = external_payload_stage_guard(offsite_fd,revalidate_offsite)
    roots = [(os.fstat(fd).st_dev,os.fstat(fd).st_ino) for fd in (application_fd,offsite_fd,workspace_fd)]
    if len(set(roots)) != 3:
        raise ValueError('ordinary application capture/staging/offsite roots overlap')
    workspace_root = Path('/proc/self/fd') / str(workspace_fd)
    app = Path('/proc/self/fd') / str(application_fd)
    with os.scandir(application_fd) as contents:
        names = [entry.name for entry in contents]
    app_legacy_names(names,exact_generation=True)
    remote()
    os.mkdir(generation,mode=0o700,dir_fd=offsite_fd)
    os.fsync(offsite_fd)
    with ExitStack() as stack:
        output_dir,output_pin = open_ordinary_archive_file(
            stack,offsite_fd,(generation,),revalidate_root=revalidate_offsite,terminal_directory=True,
        )
        output_guard = external_payload_stage_guard(output_dir,output_pin)
        cipher = os.open('backup.age',os.O_RDWR|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,
                         0o600,dir_fd=output_dir)
        stack.callback(os.close,cipher)
        owned = os.fstat(cipher)

        def verify_cipher():
            remote()
            original()
            output_guard(cipher)
            visible = os.stat('backup.age',dir_fd=output_dir,follow_symlinks=False)
            if (owned.st_dev,owned.st_ino) != (visible.st_dev,visible.st_ino):
                raise ValueError('ordinary application ciphertext destination changed')

        recipient,key_fds = external_age_identity_argument(recipients)
        verify_cipher()
        process = subprocess.Popen(['age','-R',recipient],stdin=subprocess.PIPE,stdout=cipher,
                                   stderr=subprocess.DEVNULL,bufsize=0,pass_fds=key_fds,start_new_session=True)
        try:
            with tarfile.open(fileobj=_ExternalAgePipe(process.stdin,verify_cipher),
                              mode='w|',bufsize=EXTERNAL_PAYLOAD_CHUNK) as archive:
                write_application_members(archive,[app/name for name in names],reference=reference)
            process.stdin.close()
            _external_age_finish(process)
        finally:
            _external_age_close(process)
        verify_cipher()
        os.fsync(cipher)
        os.fsync(output_dir)
        sha,size = _external_age_file_hash(cipher,verify_cipher,ORDINARY_APP_CIPHER_MAX)
        written_signature = external_payload_fd_signature(os.fstat(cipher))
        record = {'format':ORDINARY_VERIFICATION_FORMAT,'channel':channel,
                  'capture_manifest_sha256':capture_manifest_sha256,'application_cipher':{'sha256':sha,'size':size},
                  'reference':reference}
        approved = parse_ordinary_verification_receipt(
            json.dumps(record,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()+b'\n',
            channel=channel,project=reference['project'],generation=generation,expected_source_authorities=refs,expected_nfs=ordinary_reference_nfs(reference),
        )
        with ExitStack() as readback:
            temp = Path(readback.enter_context(tempfile.TemporaryDirectory(
                dir=workspace_root,prefix='.ordinary-app-readback-')))
            stage,stage_pin = open_ordinary_archive_file(
                readback,workspace_fd,(temp.name,),revalidate_root=revalidate_stage,terminal_directory=True,
            )
            # Keep the actual read-only FD opened for age readback on the
            # caller's stack. Never reopen an artifact after proving its bytes.
            verified,verified_pin = open_ordinary_archive_file(
                lease_stack,offsite_fd,(generation,'backup.age'),revalidate_root=revalidate_offsite,
            )
            readback_signature = external_payload_fd_signature(os.fstat(verified))
            if readback_signature != written_signature:
                raise ValueError('ordinary application readback differs from owned ciphertext')

            def pin_application(observed):
                verified_pin(observed)
                if (observed != verified or
                        external_payload_fd_signature(os.fstat(verified)) != readback_signature):
                    raise ValueError('ordinary application ciphertext changed after publication')

            pin_application(verified)
            decrypt_ordinary_application_archive(
                verified,stage,approved_receipt=approved,identity_file=identity_file,
                revalidate_cipher=pin_application,revalidate_stage=stage_pin,
            )
            if verify_ordinary_application_stage(
                    stage,capture_manifest_sha256=capture_manifest_sha256,revalidate_stage=stage_pin) != metadata:
                raise ValueError('ordinary application offsite readback differs')
            pin_application(verified)
        verify_cipher()
        local()
        os.fsync(offsite_fd)
        pin_application(verified)

    def check_application():
        pin_application(verified)

    check_application()
    return approved,check_application


def publish_ordinary_application_generation(application_fd,offsite_fd,workspace_fd, *,
                                            reference,channel,capture_manifest_sha256,
                                            recipients,identity_file,revalidate_application,
                                            revalidate_offsite,revalidate_stage,limits):
    """Compatibility: verify publication for this call only, without a receipt."""
    from contextlib import ExitStack
    with ExitStack() as lease:
        approved,check = lease_ordinary_application_generation(
            lease,application_fd,offsite_fd,workspace_fd,reference=reference,channel=channel,
            capture_manifest_sha256=capture_manifest_sha256,recipients=recipients,
            identity_file=identity_file,revalidate_application=revalidate_application,
            revalidate_offsite=revalidate_offsite,revalidate_stage=revalidate_stage,limits=limits,
        )
        check()
        return approved


def prepare_ordinary_replacement_bytes(offsite_fd, workspace_fd, target_fd, *,
                                       approved_source_receipt, identity_file, revalidate_offsite,
                                       revalidate_stage,revalidate_target,limits,backend_access=False):
    """Populate only an independently approved empty replacement; never enroll."""
    from contextlib import ExitStack
    from restore_storage import RESTORE_UID, _ext_verify_backend_access, external_mount_id, restore_external_bytes

    ordinary_source_receipt_bytes(approved_source_receipt,limits=limits)
    ref = approved_source_receipt['ref']
    offsite = external_payload_stage_guard(offsite_fd,revalidate_offsite)
    local = external_payload_stage_guard(workspace_fd,revalidate_stage)
    if not callable(revalidate_target) or type(backend_access) is not bool:
        raise ValueError('ordinary replacement authority required')
    revalidate_target(target_fd)
    target = os.fstat(target_fd)
    mount = external_mount_id(target_fd)
    roots = [(os.fstat(fd).st_dev,os.fstat(fd).st_ino) for fd in (offsite_fd,workspace_fd,target_fd)]
    if (len(set(roots)) != 3 or not stat.S_ISDIR(target.st_mode)
            or target.st_uid != (RESTORE_UID if backend_access else os.geteuid()) or target.st_mode & 0o022):
        raise ValueError('ordinary replacement overlaps a protected extent')
    if backend_access:
        _ext_verify_backend_access(target_fd,directory=True)

    def check_target(fd):
        revalidate_target(fd)
        observed = os.fstat(fd)
        if (fd != target_fd or external_mount_id(fd) != mount
                or (observed.st_dev,observed.st_ino,observed.st_uid,observed.st_gid,observed.st_mode) != (
                    target.st_dev,target.st_ino,target.st_uid,target.st_gid,target.st_mode)):
            raise ValueError('ordinary replacement root changed')

    def require_empty():
        check_target(target_fd)
        with os.scandir(target_fd) as contents:
            if next(contents,None) is not None:
                raise ValueError('ordinary replacement must remain empty before writing')

    require_empty()
    workspace_root = Path('/proc/self/fd') / str(workspace_fd)
    with ExitStack() as stack:
        tmp = Path(stack.enter_context(tempfile.TemporaryDirectory(
            dir=workspace_root,prefix='.external-replacement-')))
        stage_fd,stage_pin = open_ordinary_archive_file(
            stack,workspace_fd,(tmp.name,),revalidate_root=revalidate_stage,terminal_directory=True,
        )
        cipher,cipher_pin = open_ordinary_archive_file(
            stack,offsite_fd,('external-v1',ref['source_key'],ref['generation'],'source.age'),
            revalidate_root=revalidate_offsite,
        )
        manifest = decrypt_external_generation(
            cipher,stage_fd,expected_ref=ref,identity_file=identity_file,
            revalidate_cipher=cipher_pin,revalidate_stage=stage_pin,limits=limits,
        )
        cipher_pin(cipher)
        offsite()
        local()
        require_empty()
        capacity = os.fstatvfs(target_fd)
        if capacity.f_frsize <= 0 or capacity.f_bavail < 0 or capacity.f_favail < 0:
            raise ValueError('ordinary replacement capacity unavailable')
        needed = sum(1 if row['kind'] == 'directory' else
                     (row['size'] + capacity.f_frsize - 1) // capacity.f_frsize
                     for row in manifest['entries'])
        if needed > capacity.f_bavail or len(manifest['entries']) > capacity.f_favail:
            raise ValueError('ordinary replacement capacity insufficient before copy')

        def guard(fd):
            check_target(fd)
            cipher_pin(cipher)

        restore_external_bytes(stage_fd,target_fd,manifest,
                               revalidate_stage=stage_pin,revalidate_target=guard,limits=limits,
                               backend_access=backend_access)
        guard(target_fd)
    check_target(target_fd)
    return {'enrolled':False,'source_generation':ref['generation'],
            'restored_file_count':sum(row['kind'] == 'file' for row in manifest['entries']),
            **({'backend_access_prepared':True} if backend_access else {})}


def export_ordinary_source_snapshot(environment, source_key):
    """Capture a separately approved offline source, not the live external tree."""
    from contextlib import ExitStack
    from recovery_config import load_ordinary_ssd_recovery_config, load_signed_recovery_preflight
    import recovery_storage as storage
    from restore_storage import EXTERNAL_BYTES_LIMITS

    if type(source_key) is not str or not EXTERNAL_PAYLOAD_KEY.fullmatch(source_key) or not shutil.which('age'):
        raise ValueError('ordinary source export selection refused')
    approved = load_ordinary_ssd_recovery_config(environment,action='backup',generation=None)
    runtime,manifest = storage.verify_user_recovery_identity(environment,include_manifest=True)
    root = storage.user_recovery_runtime_root(environment)
    source_authority = ordinary_inspection_authorities(approved,root,manifest).get(source_key)
    if source_authority is None:
        raise ValueError('ordinary source export requires an independently enrolled source')
    preflight = load_signed_recovery_preflight(storage,root,manifest)
    config_root = storage.RELEASE_MAINTENANCE_ROOT.parent
    approval_path = config_root / 'recovery-extents' / (source_key + '.source.json')

    def raw_approval():
        return storage.read_user_recovery_file(approval_path,0o600,storage.BACKUP_STATE_GID,16384)

    raw = raw_approval()
    extent = preflight['read_external_recovery_extent_approval'](approval_path)
    if ((extent['role'],extent['source_key'],extent['source_authority']) != ('source',source_key,source_authority)
            or raw_approval() != raw):
        raise ValueError('ordinary source extent differs from independent approval')
    paths = approved['configuration']
    offsite = approved['offsite']
    data = approved['plan']['manual_data_roots']
    protected = (Path('/'),root,config_root,storage.RELEASE_UPDATER_ROOT,
                 Path(paths['BACKUP_PRODUCTION_DIR']),Path(paths['BACKUP_OFFSITE_MOUNT']),
                 Path(paths['BACKUP_AGE_RECIPIENTS_FILE']).parent,Path(paths['BACKUP_AGE_IDENTITY_FILE']).parent,
                 *(Path(path) for path in data))
    protected_uuids = {row['filesystemUuid'] for row in approved['plan']['manual_external_entries']}
    protected_uuids.add(approved['plan']['upload_physical']['uuid'])
    receipt_directory = config_root / 'recovery-verified' / 'sources' / source_key
    storage.qualified_state_path(receipt_directory)
    generation = 'hc_' + dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '_' + uuid.uuid4().hex[:16]
    with ExitStack() as stack:
        source_fd,source_pin = stack.enter_context(preflight['qualify_external_recovery_extent'](
            extent,protected_paths=protected,protected_uuids=protected_uuids,
        ))

        def independent():
            disks = storage.ordinary_block_roots(os.fstat(source_fd).st_dev)
            occupied = set().union(*(storage.ordinary_block_roots(device) for device in {
                storage.ordinary_path_device(path) for path in protected
            }))
            if not disks or not disks.isdisjoint(occupied) or raw_approval() != raw:
                raise ValueError('ordinary recovery source shares a backing disk or approval changed')

        independent()
        remote_fd,remote_pin = open_ordinary_inspection_root(
            stack,paths['BACKUP_OFFSITE_DIR'],offsite['offsite_identity'])
        stage_fd,stage_pin = open_ordinary_inspection_root(
            stack,paths['BACKUP_PRODUCTION_DIR'],offsite['local_identity'])
        recipients,recipient_pin = open_ordinary_inspection_key(stack,paths['BACKUP_AGE_RECIPIENTS_FILE'])
        identity,identity_pin = open_ordinary_inspection_key(stack,paths['BACKUP_AGE_IDENTITY_FILE'])

        def verify_remote(fd):
            remote_pin(fd)
            recipient_pin()
            identity_pin()

        ref = publish_ordinary_external_generation(
            source_fd,remote_fd,stage_fd,source_key=source_key,source_authority=source_authority,
            generation=generation,recipients=recipients,identity_file=identity,
            revalidate_source=source_pin,revalidate_offsite=verify_remote,revalidate_stage=stage_pin,
            limits=EXTERNAL_BYTES_LIMITS,
        )
        independent()
        verify_remote(remote_fd)
        stage_pin(stage_fd)
    if (load_ordinary_ssd_recovery_config(environment,action='backup',generation=None) != approved
            or storage.verify_user_recovery_identity(environment,include_manifest=True) != (runtime,manifest)
            or raw_approval() != raw):
        raise ValueError('ordinary source export authority changed')
    record = {'format':ORDINARY_SOURCE_VERIFICATION_FORMAT,'channel':runtime['UPDATE_CHANNEL'],
              'project':runtime['COMPOSE_PROJECT_NAME'],'capture_manifest_sha256':manifest['manifest_sha256'],
              'ref':ref}
    store_ordinary_source_receipt(receipt_directory,record)
    return {'format':'homecloud-ordinary-source-export-v1','channel':record['channel'],
            'manifest_sha256':record['capture_manifest_sha256'],
            'source_key':source_key,'generation':generation,'offsite_verified':True}



def load_ordinary_capture_references(environment, approved, root, manifest, channel):
    """Select operator-held receipts for the exactly enrolled original sources."""
    import recovery_storage as storage
    from restore_storage import EXTERNAL_BYTES_LIMITS

    authorities = ordinary_inspection_authorities(approved,root,manifest)
    if not authorities:
        return []
    project = approved['intent']['project']
    base = storage.RELEASE_MAINTENANCE_ROOT.parent
    policy_path = base / 'recovery-source-selection.json'

    def read_selection():
        return storage.read_user_recovery_file(policy_path,0o600,storage.BACKUP_STATE_GID,16384)

    raw = read_selection()
    chosen = json.loads(raw)
    if (type(chosen) is not dict or set(chosen) != {'format','channel','project','source_generations'}
            or chosen['format'] != 'homecloud-ordinary-source-selection-v1'
            or (chosen['channel'],chosen['project']) != (channel,project)
            or type(chosen['source_generations']) is not dict
            or set(chosen['source_generations']) != set(authorities)
            or json.dumps(chosen,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()+b'\n' != raw):
        raise ValueError('ordinary application backup requires exact independent source selections')
    refs = []
    for key in sorted(authorities):
        generation = chosen['source_generations'][key]
        if type(generation) is not str or not ORDINARY_GENERATION.fullmatch(generation):
            raise ValueError('ordinary source generation selection is not canonical')
        receipt_path = base/'recovery-verified'/'sources'/key/(generation+'.json')
        source = storage.read_user_recovery_file(receipt_path,0o600,storage.BACKUP_STATE_GID,4096)
        result = parse_ordinary_source_receipt(
            source,channel=channel,project=project,source_key=key,generation=generation,
            source_authority=authorities[key],limits=EXTERNAL_BYTES_LIMITS,
        )
        refs.append(result['ref'])
    if read_selection() != raw:
        raise ValueError('ordinary application backup source selection changed')
    return refs


def lease_selected_ordinary_source_artifacts(stack,offsite_fd,refs,*,identity,
                                               revalidate_offsite,limits):
    """Authenticate selected ciphertexts and retain immutable read-only leases.

    The caller owns the stack through its complete verification/publication
    scope. A lease records the full ciphertext file signature before native-age
    verification and cheaply checks that exact inode and all visible path/mount
    constituents thereafter. It is not a permanent guarantee of offsite custody.
    """
    manifests,checks = {},[]
    for ref in refs:
        validated = validate_external_age_ref(ref,limits=limits)
        key,generation = validated['source_key'],validated['generation']
        if key in manifests or not ORDINARY_GENERATION.fullmatch(generation):
            raise ValueError('ordinary backup source selection differs')
        cipher,cipher_pin = open_ordinary_archive_file(
            stack,offsite_fd,('external-v1',key,generation,'source.age'),
            revalidate_root=revalidate_offsite,
        )
        expected = external_payload_fd_signature(os.fstat(cipher))

        def pinned_cipher(observed,*,fd=cipher,pin=cipher_pin,signature=expected):
            pin(observed)
            if observed != fd or external_payload_fd_signature(os.fstat(fd)) != signature:
                raise ValueError('ordinary selected source ciphertext changed')

        pinned_cipher(cipher)
        manifests[key] = verify_external_generation_bytes(
            cipher,expected_ref=validated,identity_file=identity,
            revalidate_cipher=pinned_cipher,limits=limits,
        )
        pinned_cipher(cipher)
        checks.append((cipher,pinned_cipher))

    def revalidate():
        revalidate_offsite(offsite_fd)
        for fd,check in checks:
            check(fd)

    revalidate()
    return manifests,revalidate


def verify_selected_ordinary_source_artifacts(offsite_fd,refs,*,identity,
                                               revalidate_offsite,limits):
    """Compatible short verification scope; retain only closed manifests."""
    from contextlib import ExitStack

    with ExitStack() as stack:
        manifests,revalidate = lease_selected_ordinary_source_artifacts(
            stack,offsite_fd,refs,identity=identity,
            revalidate_offsite=revalidate_offsite,limits=limits,
        )
        revalidate()
        return manifests


def verify_ordinary_live_source_cut(entries, paths, manifests, capture, *, limits):
    """Compare independently authenticated bytes under the *same* owned app fence."""
    from restore_storage import external_mount_id, verify_external_snapshot_bytes

    keys = [entry['key'] for entry in entries]
    if keys != sorted(set(keys)) or set(keys) != set(paths) or set(keys) != set(manifests):
        raise ValueError('ordinary backup source cut inventory differs')
    confirm,pulse = capture['confirm'],capture['pulse']
    confirm()
    for entry in entries:
        key = entry['key']
        path = Path(paths[key])
        want = (int(entry['device']),int(entry['inode']))
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC

        def identify(fd):
            info = os.fstat(fd)
            linux_inode = info.st_ino if info.st_ino < 2**63 else info.st_ino - 2**64
            return info.st_dev,linux_inode,external_mount_id(fd)

        # The path is from the exact current signed read-only overlay. The
        # sidecar never chooses a live path or an authority. The held fence
        # excludes every cooperating application writer and active container
        # bind; operator must keep non-container writers out of the cut.
        fd = os.open(path,flags)
        try:
            expected = identify(fd)
            if expected[:2] != want:
                raise ValueError('ordinary backup live source differs from signed identity')

            def pin(observed):
                pulse()
                visible = os.open(path,flags)
                try:
                    if observed != fd or identify(observed) != expected or identify(visible) != expected:
                        raise ValueError('ordinary backup live source changed during capture')
                finally:
                    os.close(visible)

            verify_external_snapshot_bytes(fd,manifests[key],revalidate_source=pin,limits=limits)
            confirm()
            pin(fd)
        finally:
            os.close(fd)


def capture_ordinary_application_products(stage_fd, capture, *, manifest_sha256,revalidate_stage,
                                          source_entries,source_paths,source_manifests,limits):
    """Read the exact protected DB and readonly bind through fixed signed pipes."""
    from contextlib import ExitStack
    from recovery_config import compose_command
    import recovery_storage as storage

    snapshot,confirm = capture['snapshot'],capture['confirm']
    verify_ordinary_live_source_cut(source_entries,source_paths,source_manifests,capture,limits=limits)
    confirm()
    db = [*compose_command(),'--project-name',snapshot['project'],'exec','-T','db']
    postgres = storage.query([*db,'psql','-X','-v','ON_ERROR_STOP=1','-qAt',
                              '-U','homecloud','-d','homecloud','-c','SHOW server_version'])
    count = storage.query([*db,'psql','-X','-v','ON_ERROR_STOP=1','-qAt',
                           '-U','homecloud','-d','homecloud','-c','SELECT count(*) FROM public.migrations'])
    if not re.fullmatch(r'[0-9]{1,6}',count):
        raise ValueError('ordinary capture migration count unavailable')
    dump = [*db,'pg_dump','-U','homecloud','-d','homecloud','--clean','--if-exists',
            '--exclude-table-data=public.viewer_capabilities', '--exclude-table-data=public.download_capabilities']
    tar = storage.storage_command(snapshot,'ro',snapshot['image_id'],
        ['tar','-czf','-','--exclude=./.tmp','--exclude=./.homecloud-storage-identity',
         '-C',snapshot['target'],'.'])
    confirm()
    with ExitStack() as stack:
        def spawn(arguments,stdin=subprocess.DEVNULL):
            process = subprocess.Popen(arguments,stdin=stdin,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                                       start_new_session=False,bufsize=0)

            def close():
                if process.stdout is not None:
                    process.stdout.close()
                if process.poll() is None:
                    process.kill()
                    process.wait(timeout=30)

            stack.callback(close)
            return process

        producer = spawn(dump)
        compressed = spawn(['/usr/bin/gzip','-c'],stdin=producer.stdout)
        producer.stdout.close()
        storage_pipe = spawn(tar)
        captured = capture_ordinary_application_stage(
            stage_fd,capture_manifest_sha256=manifest_sha256,share_policy=snapshot['share_policy'],
            postgres_version=postgres,migration_count=int(count),pg_dump_source=compressed.stdout,
            storage_tar_source=storage_pipe.stdout,confirm_fence=capture['pulse'],revalidate_stage=revalidate_stage,
        )
        if any(process.wait(timeout=30) != 0 for process in (compressed,producer,storage_pipe)):
            raise ValueError('ordinary application backup producer did not complete successfully')
    confirm()
    return captured


def run_ordinary_application_backup(environment):
    """Capture under owned fences, then publish an ordinary encrypted generation."""
    from contextlib import ExitStack
    from recovery_config import load_ordinary_ssd_recovery_config,signed_recovery_source
    import recovery_storage as storage
    from restore_storage import EXTERNAL_BYTES_LIMITS

    approved = load_ordinary_ssd_recovery_config(environment,action='backup',generation=None)
    runtime,manifest = storage.verify_user_recovery_identity(environment,include_manifest=True)
    root = storage.user_recovery_runtime_root(environment)
    signed_child = 'deploy/user/update-backup.py'
    raw = signed_recovery_source(storage,root,manifest,signed_child)
    transport = {'__name__':'homecloud_signed_ordinary_capture_transport',
                 '__file__':str(root/signed_child)}
    exec(compile(raw,str(root/signed_child),'exec'),transport)
    receive = transport['receive_ssd_drain_channel']
    links = load_ordinary_capture_references(environment,approved,root,manifest,runtime['UPDATE_CHANNEL'])
    paths,offsite = approved['configuration'],approved['offsite']
    receipt_directory = storage.RELEASE_MAINTENANCE_ROOT.parent/'recovery-verified'
    storage.qualified_state_path(receipt_directory)
    generation = 'hc_' + dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '_' + uuid.uuid4().hex[:16]
    nfs = approved['plan'].get('manual_nfs_reference')
    ref = {'format':APP_NFS_APPEND_REFERENCE_FORMAT if nfs is not None and 'nfs_append_sources' in nfs else APP_NFS_REFERENCE_FORMAT if nfs is not None else APP_EXTERNAL_REFERENCE_FORMAT,
           'generation':generation,'project':runtime['COMPOSE_PROJECT_NAME'],'sources':links,
           **(nfs or {})}
    application_reference_bytes(ref)
    with ExitStack() as stack:
        remote_fd,remote_pin = open_ordinary_inspection_root(
            stack,paths['BACKUP_OFFSITE_DIR'],offsite['offsite_identity'])
        stage_fd,stage_pin = open_ordinary_inspection_root(
            stack,paths['BACKUP_PRODUCTION_DIR'],offsite['local_identity'])
        recipients,recipient_pin = open_ordinary_inspection_key(stack,paths['BACKUP_AGE_RECIPIENTS_FILE'])
        identity,identity_pin = open_ordinary_inspection_key(stack,paths['BACKUP_AGE_IDENTITY_FILE'])

        def verify_remote(fd):
            remote_pin(fd)
            recipient_pin()
            identity_pin()

        sources,check_sources = lease_selected_ordinary_source_artifacts(
            stack,remote_fd,links,identity=identity,
            revalidate_offsite=verify_remote,limits=EXTERNAL_BYTES_LIMITS,
        )
        workspace = Path('/proc/self/fd') / str(stage_fd)
        temp = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=workspace,prefix='.app-capture-')))
        app_fd,app_pin = open_ordinary_archive_file(
            stack,stage_fd,(temp.name,),revalidate_root=stage_pin,terminal_directory=True)
        descriptors = storage.verify_user_recovery_locks(environment)
        # Native command selection remains process-local; none of these
        # transient values can enable legacy shell or checkpoint intake.
        os.environ.update(paths)
        check_sources()
        with receive(environment['HOMECLOUD_ORDINARY_DRAIN_FD'],descriptors,ack_timeout=120,
                     **({'append_recovery':True} if 'nfs_append_sources' in approved['plan'].get('manual_nfs_reference',{}) else {})) as handoff:
            with storage.ordinary_backup_window(environment,approved,drain_handoff=handoff) as capture:
                check_sources()
                capture_ordinary_application_products(
                    app_fd,capture,manifest_sha256=manifest['manifest_sha256'],revalidate_stage=app_pin,
                    source_entries=approved['plan']['manual_external_entries'],
                    source_paths=approved['plan']['manual_live_sources'],source_manifests=sources,
                    limits=EXTERNAL_BYTES_LIMITS,
                )
                check_sources()
        # The app is restored to its former healthy service set before age
        # and potentially lengthy offsite readback. Both host locks remain held.
        check_sources()
        verified,check_application = lease_ordinary_application_generation(
            stack,app_fd,remote_fd,stage_fd,reference=ref,channel=runtime['UPDATE_CHANNEL'],
            capture_manifest_sha256=manifest['manifest_sha256'],recipients=recipients,
            identity_file=identity,revalidate_application=app_pin,revalidate_offsite=verify_remote,
            revalidate_stage=stage_pin,limits=EXTERNAL_BYTES_LIMITS,
        )
        def check_publication():
            check_sources()
            check_application()

        verify_remote(remote_fd)
        stage_pin(stage_fd)
        check_publication()
        if (load_ordinary_ssd_recovery_config(environment,action='backup',generation=None) != approved
                or storage.verify_user_recovery_identity(environment,include_manifest=True) != (runtime,manifest)
                or load_ordinary_capture_references(environment,approved,root,manifest,runtime['UPDATE_CHANNEL']) != links):
            raise ValueError('ordinary app backup authority changed')
        check_publication()
        store_ordinary_record(
            receipt_directory,generation,
            json.dumps(verified,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode()+b'\n',
            verify_before_commit=check_publication,
        )
    return {'format':'homecloud-ordinary-archive-backup-v1','channel':runtime['UPDATE_CHANNEL'],
            'manifest_sha256':manifest['manifest_sha256'],'generation':generation,
            'verified_sources':len(links),'source_cut_verified':True,'offsite_verified':True,
            **ordinary_nfs_result(ref)}


def verify_ordinary_replayed_database(window,environment,approved,container_id):
    """Prove the live replay has the same current migration set already tested in isolation."""
    import recovery_storage as storage
    from recovery_config import signed_recovery_source

    observed = window['confirm']()
    if (observed['services']['db']['Id'] != container_id
            or not re.fullmatch(r'[a-f0-9]{64}',container_id)):
        raise ValueError('ordinary replay database identity changed')
    _, manifest = storage.verify_user_recovery_identity(environment,include_manifest=True)
    root = storage.user_recovery_runtime_root(environment)
    relative = 'deploy/user/update-compatibility.py'
    source = signed_recovery_source(storage,root,manifest,relative)
    signed = {'__name__':'homecloud_signed_ordinary_live_replay_checks','__file__':str(root/relative)}
    exec(compile(source,str(root/relative),'exec'),signed)
    listing = storage.query([*storage.docker_command(),'exec',container_id,'psql',
                             '-X','-v','ON_ERROR_STOP=1','-w','-qAt','-U','homecloud','-d','homecloud',
                             '-c','SELECT "timestamp", name FROM public.migrations ORDER BY id'])
    if len(listing) > 1024*1024:
        raise ValueError('ordinary live migration history is too large')
    signed['check_applied_migrations'](manifest,[line.split('|') for line in listing.splitlines()])
    storage.check_ordinary_backup_pending(window['snapshot'],approved,environment)
    window['confirm']()


def run_ordinary_application_restore(environment,generation):
    """Restore ordinary app data in place; keep the independently approved libraries and journal."""
    from recovery_config import signed_recovery_source
    import recovery_storage as storage
    import restore_maintenance as maintenance

    with prepare_ordinary_application_restore(environment,generation) as prepared:
        approved,metadata = prepared['approved'],prepared['metadata']
        runtime,manifest = storage.verify_user_recovery_identity(environment,include_manifest=True)
        root = storage.user_recovery_runtime_root(environment)
        relative = 'deploy/user/update-backup.py'
        source = signed_recovery_source(storage,root,manifest,relative)
        transport = {'__name__':'homecloud_signed_ordinary_restore_transport','__file__':str(root/relative)}
        exec(compile(source,str(root/relative),'exec'),transport)
        descriptors = storage.verify_user_recovery_locks(environment)
        os.environ.update(approved['configuration'])
        with transport['receive_ssd_drain_channel'](
            environment['HOMECLOUD_ORDINARY_DRAIN_FD'],descriptors,ack_timeout=120,
            **({'append_recovery':True} if 'nfs_append_sources' in approved['plan'].get('manual_nfs_reference',{}) else {}),
        ) as drain:
            with maintenance.ordinary_restore_writer_window(
                environment,approved,generation=generation,
                archive_sha256=prepared['receipt']['application_cipher']['sha256'],
                drain_handoff=drain,confirm_archive=prepared['confirm'],
            ) as window:
                args = maintenance.ordinary_restore_window_args(window)
                prepared['check_archive'](prepared['archive_fd'])
                window['confirm']()
                maintenance.stage_storage(
                    *args,None,metadata['storage_archive_sha256'],metadata['storage_file_count'],
                    archive_descriptor=prepared['archive_fd'],
                )

                def live_database(cid):
                    verify_ordinary_replayed_database(window,environment,approved,cid)

                window['confirm']()
                maintenance.replay_ordinary_restore_database(
                    window,metadata,prepared['dump_fd'],verify_dump=prepared['check_dump'],
                    verify_current_database=live_database,max_sql_bytes=ORDINARY_APP_CIPHER_MAX,
                )
                prepared['check_archive'](prepared['archive_fd'])
                window['confirm']()
                maintenance.switch_storage(
                    *args,None,metadata['storage_archive_sha256'],metadata['storage_file_count'],
                )
                maintenance.finish_ordinary_restore_data(
                    window,approved,verify_current_database=live_database,
                )
        prepared['confirm']()
        return {'format':'homecloud-ordinary-archive-restore-v1','channel':runtime['UPDATE_CHANNEL'],
                'manifest_sha256':manifest['manifest_sha256'],'generation':generation,
                'restored':True,'guest_registry_rewritten':False,
                'external_reindex_required':bool(prepared['receipt']['reference']['sources']
                                                or ordinary_reference_nfs(prepared['receipt']['reference'])),
                'verified_sources':len(prepared['receipt']['reference']['sources']),
                **ordinary_nfs_result(prepared['receipt']['reference'])}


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
        elif sys.argv[1:] == ['backup-ordinary-application']:
            os.umask(0o077)
            print(json.dumps(run_ordinary_application_backup(os.environ),sort_keys=True))
        elif sys.argv[1:2] == ['restore-ordinary-application'] and len(sys.argv) == 3:
            os.umask(0o077)
            print(json.dumps(run_ordinary_application_restore(os.environ,sys.argv[2]),sort_keys=True))
        elif sys.argv[1:2] == ['export-ordinary-source'] and len(sys.argv) == 3:
            os.umask(0o077)
            print(json.dumps(export_ordinary_source_snapshot(os.environ,sys.argv[2]),sort_keys=True))
        elif sys.argv[1:2] == ['validate-ordinary-stage'] and len(sys.argv) == 3:
            os.umask(0o077)
            print(json.dumps(native_ordinary_sql_stage(os.environ,sys.argv[2]),sort_keys=True))
        elif sys.argv[1:2] == ['validate-ordinary-restore-stage'] and len(sys.argv) == 5:
            os.umask(0o077)
            print(json.dumps(native_ordinary_sql_stage(os.environ,sys.argv[2],action='restore',
                                                       receipt_sha256=sys.argv[3],stage_directory_fd=int(sys.argv[4])),sort_keys=True))
        elif sys.argv[1:2] in (['inspect-ordinary-archive'],['validate-ordinary-archive']) and len(sys.argv) == 3:
            os.umask(0o077)
            print(json.dumps(inspect_ordinary_archive(
                os.environ,sys.argv[2],validate_sql=sys.argv[1] == 'validate-ordinary-archive'
            ),sort_keys=True))
        elif sys.argv[1:] == ['probe-manual-ssd-admission']:
            print(json.dumps(probe_manual_ssd_admission(os.environ),sort_keys=True))
        else:
            main()
    except Exception:
        event('backup_production_failed',stage=stage)
        sys.exit({'configuration':2,'legacy_backup':10,'archive':11,'metadata':12,'encryption':13,'offsite_replication':14,'offsite_verification':15,'decryption':16,'archive_validation':17,'legacy_restore':18}.get(stage,1))
