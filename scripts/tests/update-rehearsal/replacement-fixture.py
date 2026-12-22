#!/usr/bin/env python3
"""Inactive adapter for the disposable signed replacement rehearsal.

No runner, device formatting, product import, workflow dispatch or live host
target is exposed here. The signed guest supervisor must supply boot/disk and
release proof before using the fixed product argv.
"""
import errno
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
from typing import NamedTuple

HERE = Path(__file__).resolve().parent
ROLES = {
    # Old and replacement are mutually exclusive across the two VM boots.
    'oldsource': 'O', 'newsource': 'N', 'wrongsource': 'W',
    'journal': 'J', 'offsite': 'F', 'snapshot': 'C',
}
_PHASES = {
    'capture': ('oldsource', 'snapshot', 'journal', 'offsite'),
    'replace': ('newsource', 'wrongsource', 'journal', 'offsite'),
    'resume': ('newsource', 'wrongsource', 'journal', 'offsite'),
}


# A guest may report only fixed operation codes, never an exception message,
# path, failed command, HTTP body, token, or any of the fixture's secrets.
CAPTURE_STAGES = frozenset({
    'CAPTURE_GUARD', 'CAPTURE_INITIAL_ADMISSION', 'CAPTURE_MOUNTS',
    'CAPTURE_SOURCE_PROFILE', 'CAPTURE_ACTIVATE', 'CAPTURE_PROFILE_READBACK',
    'CAPTURE_ENROLLED_ADMISSION', 'CAPTURE_API_LOGIN', 'CAPTURE_API_QUOTA', 'CAPTURE_API_INTERNAL',
    'CAPTURE_API_LIBRARY', 'CAPTURE_API_LINKS', 'CAPTURE_API_GUEST_READ',
    'CAPTURE_API_GUEST_DEPOSIT', 'CAPTURE_SNAPSHOT', 'CAPTURE_BACKUP_POLICY',
    'CAPTURE_EXPORT_SOURCE', 'CAPTURE_VERIFY_SOURCE', 'CAPTURE_BACKUP_APP',
    'CAPTURE_VERIFY_BACKUP', 'CAPTURE_POST_BACKUP_FILES', 'CAPTURE_INSPECT',
    'CAPTURE_VALIDATE', 'CAPTURE_RESTORE', 'CAPTURE_RESTORE_CONTINUITY',
    'CAPTURE_RESTORE_REINDEX', 'CAPTURE_RESTORE_REPLAY', 'CAPTURE_PERSIST',
    'CAPTURE_RECEIPT',
})
CAPTURE_STOP_STAGES = CAPTURE_STAGES | {
    'GUARD', 'TRACE_CAPABILITY', 'INSTALL', 'NATIVE_MOVE_SMOKE',
    'CAPTURE', 'NEXT_BOOT',
}


# Only compile-time checks and reasons may cross the private guest proof port.
RESUME_CHECKS = {
    'COLD_GUARD': frozenset({
        'COLD_IMPORT','COLD_GUEST','COLD_SIGNED_INSTALL','COLD_BOOT_ID','COLD_PRIOR_MIXED',
        'COLD_PRIOR_APPROVAL','COLD_REQUEST','COLD_JOURNAL_IDENTITY','COLD_JOURNAL_HISTORY',
        'COLD_JOURNAL_MARKER','COLD_JOURNAL_EPOCH','COLD_FENCE_INODE','COLD_FENCE_TAG',
        'COLD_FENCE_CONTENT','COLD_FENCE_STABILITY','COLD_MIXED_PAIR','COLD_DISK_TOPOLOGY',
        'COLD_FSTAB','COLD_BOOT_UNIT_NAME','COLD_BOOT_UNIT_FILE','COLD_BOOT_UNIT_LINK',
        'COLD_BOOT_UNIT_FRAGMENT','COLD_BOOT_UNIT_STATE','COLD_PRIVATE_STAGE',
        'COLD_PRIVATE_TARGET','COLD_STAGING_ABSENT','COLD_TARGET_MOUNT','COLD_TARGET_ROOT',
        'COLD_TARGET_BYTES','COLD_REGISTRY_MOUNT','COLD_REGISTRY_BYTES','COLD_DB_READY',
        'COLD_ROLE_IDS','COLD_ROLE_INVENTORY','COLD_RUNNING_ROLES','COLD_ROLE_STATES',
        'COLD_CURRENT_MOUNT','COLD_CURRENT_PROOF',
    }),
    'ROLL_FORWARD': frozenset({'ROLL_FORWARD_WORKER','ROLL_FORWARD_MOUNT','ROLL_FORWARD_BYTES','ROLL_FORWARD_REGISTRY'}),
    'REPEAT': frozenset({'REPEAT_WORKER','REPEAT_SIGNED','REPEAT_MOUNT','REPEAT_BYTES','REPEAT_REGISTRY','REPEAT_FSTAB'}),
    'LIVE_API': frozenset({'LIVE_API_LOAD','LIVE_API_CHECKS','LIVE_API_PROOF'}),
}
RESUME_PREDICATES = {
    'replacement fixture requires disposable guest root':'NOT_DISPOSABLE_ROOT',
    'not the disposable signed replacement guest':'GUEST_IDENTITY_MISMATCH',
    'unsafe replacement fixture authority file':'AUTHORITY_FILE_UNSAFE',
    'replacement fixture authority file changed':'AUTHORITY_FILE_CHANGED',
    'unsafe replacement fixture directory':'AUTHORITY_DIRECTORY_UNSAFE',
    'duplicate replacement fixture metadata':'DUPLICATE_METADATA',
    'replacement fixture trust media not read-only':'TRUST_MEDIA_MISMATCH',
    'disposable replacement signed installation differs':'SIGNED_INSTALL_MISMATCH',
    'third boot has no exact prior mixed proof':'PRIOR_MIXED_PROOF_MISMATCH',
    'mixed proof is not bound to independently approved request':'PRIOR_APPROVAL_MISMATCH',
    'replacement request changed across boot':'REQUEST_CHANGED',
    'replacement pending journal or prior mount epoch changed':'PENDING_JOURNAL_MISMATCH',
    'replacement writer inhibitor changed across boot':'WRITER_INHIBITOR_MISMATCH',
    'cold boot did not retain the actual mixed configuration':'MIXED_PAIR_MISMATCH',
    'old fixture disk still visible':'OLD_DISK_PRESENT',
    'fixture block identity does not match signed isolation plan':'BLOCK_IDENTITY_MISMATCH',
    'invalid persistent replacement identity':'PERSISTENT_IDENTITY_INVALID',
    'replacement fixture persistent mount differs or is ambiguous':'PERSISTENT_MOUNT_MISMATCH',
    'invalid fixture source key':'SOURCE_KEY_INVALID',
    'unexpected private boundary paths':'BOUNDARY_PATH_MISMATCH',
    'unexpected generated target mount unit':'MOUNT_UNIT_NAME_MISMATCH',
    'persistent target does not have the exact active boot ordering':'BOOT_ORDERING_MISMATCH',
    'third-boot boundary not private':'BOUNDARY_NOT_PRIVATE',
    'replacement staging unexpectedly mounted on cold boot':'STAGING_MOUNTED',
    'fixture mount identity differs':'MOUNT_IDENTITY_MISMATCH',
    'cold final mount is not the previously validated physical filesystem root':'FINAL_ROOT_CHANGED',
    'replacement file inventory differs':'FILE_INVENTORY_CHANGED',
    'unsafe synthetic fixture file':'FILE_METADATA_UNSAFE',
    'synthetic fixture bytes changed':'FILE_BYTES_CHANGED',
    'signed disposable database did not become healthy':'DB_UNHEALTHY',
    'durable signed role identities differ':'ROLE_IDS_MISMATCH',
    'replacement application writers auto-started or role identities differ':'UNEXPECTED_RUNNING_ROLE',
    'replacement role state differs across cold boot':'ROLE_STATE_MISMATCH',
    'third boot retained no independent current physical mount proof':'CURRENT_MOUNT_PROOF_MISMATCH',
    'native replacement terminal receipt differs':'TERMINAL_RECEIPT_MISMATCH',
    'replacement resume remounted the verified cold-boot extent':'ROLLED_FORWARD_MOUNT_CHANGED',
    'repeat terminal proof differs':'REPEAT_RECEIPT_CHANGED',
    'repeat replaced the qualified mount':'REPEAT_MOUNT_CHANGED',
    'disposable exact candidate scope differs':'CANDIDATE_SCOPE_MISMATCH',
    'replacement API proof did not complete':'API_PROOF_INCOMPLETE',
}
_RESUME_DOCKER = ('/usr/bin/docker','--config','/etc/homecloud/docker','--host','unix:///var/run/docker.sock')
_RESUME_COMMANDS = {
    ('/usr/bin/systemd-detect-virt','--vm'):'VIRT',
    ('/usr/bin/findmnt','--json'):'FINDMNT_REPORT',
    ('/usr/bin/findmnt','--mountpoint'):'FINDMNT_MOUNTPOINT',
    ('/usr/bin/findmnt','-n'):'FINDMNT_PRIVATE',
    ('/usr/bin/mount','-t','iso9660'):'MOUNT_TRUST_MEDIA',
    ('/usr/bin/python3','-IB','/mnt/hc-tools/bootstrap.py','verify-local'):'SIGNED_VERIFY_LOCAL',
    ('/usr/bin/lsblk',):'LSBLK',
    ('/usr/bin/systemd-escape','--path','--suffix=mount'):'SYSTEMD_ESCAPE',
    ('/usr/bin/systemctl','show','--property=FragmentPath','--value'):'SYSTEMCTL_FRAGMENT',
    ('/usr/bin/systemctl','is-active'):'SYSTEMCTL_ACTIVE',
    (*_RESUME_DOCKER,'ps'):'DOCKER_INVENTORY',
    (*_RESUME_DOCKER,'container','inspect'):'DOCKER_INSPECT',
    ('/usr/local/sbin/homecloud-user-update','recovery-replace'):'SIGNED_REPLACE',
}
_RESUME_CMD_NAMES = frozenset(_RESUME_COMMANDS.values()) | {'UNKNOWN'}
_RESUME_ERRNOS = frozenset({
    'EACCES','EPERM','ENOENT','ENODEV','ENXIO','ESTALE','EINVAL','EEXIST','ENOTDIR',
    'EISDIR','EIO','EBUSY','ELOOP','ENOSPC','EROFS','EINTR','EAGAIN','ENODATA',
    'ENOTSUP','EOPNOTSUPP','ETIMEDOUT','EMFILE','ENFILE','UNKNOWN',
})
_RESUME_EXIT_REASONS = frozenset('COMMAND_'+name for name in _RESUME_CMD_NAMES)
_RESUME_NONEXIT_REASONS = (frozenset(RESUME_PREDICATES.values())
    | {'VALUE_ERROR','KEY_ERROR','TYPE_ERROR','UNICODE_ERROR','JSON_ERROR','OTHER','COMMAND_EXIT_UNKNOWN'}
    | {'TIMEOUT_'+name for name in _RESUME_CMD_NAMES}
    | {'OS_'+name for name in _RESUME_ERRNOS})


def _resume_command(argv):
    if type(argv) in (tuple,list):
        for prefix, code in _RESUME_COMMANDS.items():
            if tuple(argv[:len(prefix)]) == prefix:
                return code
    return 'UNKNOWN'


def _resume_exit_valid(code):
    return type(code) is int and -128 <= code <= 255 and code != 0


def resume_failure(check, error):
    detail = {'check':check,'reason':'OTHER'}
    if isinstance(error, subprocess.CalledProcessError):
        if _resume_exit_valid(error.returncode):
            detail.update(reason='COMMAND_'+_resume_command(error.cmd),exit=error.returncode)
        else:
            detail['reason'] = 'COMMAND_EXIT_UNKNOWN'
    elif isinstance(error, subprocess.TimeoutExpired):
        detail['reason'] = 'TIMEOUT_'+_resume_command(error.cmd)
    elif isinstance(error, OSError):
        code = errno.errorcode.get(error.errno,'UNKNOWN')
        detail['reason'] = 'OS_'+(code if code in _RESUME_ERRNOS else 'UNKNOWN')
    elif isinstance(error, (ValueError,RuntimeError)):
        message = error.args[0] if len(error.args) == 1 and type(error.args[0]) is str else None
        fallback = ('UNICODE_ERROR' if isinstance(error,UnicodeError) else
                    'JSON_ERROR' if isinstance(error,json.JSONDecodeError) else 'VALUE_ERROR')
        detail['reason'] = RESUME_PREDICATES.get(message,fallback)
    elif isinstance(error, KeyError):
        detail['reason'] = 'KEY_ERROR'
    elif isinstance(error, TypeError):
        detail['reason'] = 'TYPE_ERROR'
    return detail


def valid_resume_failure(stage, detail):
    if (type(detail) is not dict or type(detail.get('check')) is not str
            or detail['check'] not in RESUME_CHECKS.get(stage,())
            or type(detail.get('reason')) is not str):
        return False
    if detail['reason'] in _RESUME_EXIT_REASONS:
        return set(detail) == {'check','reason','exit'} and _resume_exit_valid(detail['exit'])
    return set(detail) == {'check','reason'} and detail['reason'] in _RESUME_NONEXIT_REASONS


class ReplacementBinding(NamedTuple):
    fixture_id: str
    channel: str
    manifest: str
    generation: str
    source_key: str


def need(ok, reason):
    if not ok:
        raise ValueError(reason)


def _matches(expression, text):
    return type(text) is str and re.fullmatch(expression, text) is not None


def replacement_argv(binding, *, fixture_id, signed_channel, signed_manifest, absent_old_extent):
    """Call only after independently proving these values in the disposable guest."""
    need(type(binding) is ReplacementBinding
         and _matches(r'[a-f0-9]{12}', binding.fixture_id)
         and binding.channel in ('test', 'release')
         and _matches(r'[a-f0-9]{64}', binding.manifest)
         and _matches(r'hc_[0-9]{8}T[0-9]{6}Z_[a-f0-9]{16}', binding.generation)
         and _matches(r'[a-z0-9][a-z0-9-]{0,62}', binding.source_key),
         'invalid signed replacement fixture binding')
    need((fixture_id, signed_channel, signed_manifest) ==
         (binding.fixture_id, binding.channel, binding.manifest)
         and absent_old_extent is True,
         'replacement fixture does not match signed installation or old disk is visible')
    return ['/usr/local/sbin/homecloud-user-update', 'recovery-replace',
            binding.generation, binding.source_key]


def qemu_args(workspace, nonce, phase):
    """Compose the existing KVM topology without attaching old source on restore."""
    need(type(phase) is str and phase in _PHASES and _matches(r'[a-f0-9]{12}', nonce),
         'invalid replacement fixture boot phase')
    root = Path(workspace)
    need(root.is_absolute() and root.resolve(strict=True) == root
         and _matches(r'/[a-zA-Z0-9._/-]+', str(root)),
         'replacement VM must use a private canonical fixture directory')
    info = root.lstat()
    need(stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
         and stat.S_IMODE(info.st_mode) == 0o700, 'replacement VM workspace not private')

    chosen = _PHASES[phase]
    seen = set()
    for role in chosen:
        path = root / (role + '.raw')
        disk = path.lstat()
        key = (disk.st_dev, disk.st_ino)
        need(stat.S_ISREG(disk.st_mode) and disk.st_nlink == 1
             and disk.st_uid == info.st_uid and stat.S_IMODE(disk.st_mode) == 0o600
             and key not in seen, 'replacement fixture disk is not an exclusive private image')
        seen.add(key)

    spec = importlib.util.spec_from_file_location('replacement_fixture_host', HERE / 'host-only.py')
    host = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(host)
    argv = host.qemu(root, nonce)
    argv[argv.index('-m') + 1] = '8192'
    if phase != 'capture':
        argv[argv.index('-netdev') + 1] = 'user,id=out,ipv6=off,restrict=on'
    for role in chosen:
        argv.extend([
            '-drive', f'if=none,id={role},format=raw,file={root}/{role}.raw',
            '-device', f'scsi-hd,bus=scsi.0,drive={role},rotation_rate=1,serial=HC{nonce}{ROLES[role]}',
        ])
    return argv

SECOND_BOOT_UNIT = """[Unit]
Description=HomeCloud disposable replacement rehearsal only
After=local-fs.target docker.service
Requires=docker.service
ConditionPathExists=/etc/hc-fixture-replacement-first-boot.json

[Service]
Type=oneshot
User=root
Group=root
UMask=0077
ExecStart=/usr/bin/python3 -IB /opt/hc-fixture/replacement-second-boot.py
ExecStartPost=/usr/bin/systemctl --no-block poweroff
TimeoutStartSec=24h
StandardOutput=null
StandardError=journal

[Install]
WantedBy=multi-user.target
"""


def canonical_record(value):
    import json
    return (json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True) + '\n').encode('ascii')


def _root_file(path, mode, limit, *, gid=0):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC), 'rb') as handle:
        initial = os.fstat(handle.fileno())
        need(stat.S_ISREG(initial.st_mode) and initial.st_uid == 0 and initial.st_gid == gid
             and initial.st_nlink == 1 and stat.S_IMODE(initial.st_mode) == mode
             and 0 < initial.st_size <= limit, 'unsafe replacement fixture authority file')
        data = handle.read(limit + 1)
        need(len(data) == initial.st_size and os.path.samestat(initial, path.lstat()),
             'replacement fixture authority file changed')
        return data


def _root_directory(path):
    for item in (path, *path.parents):
        info = item.lstat()
        need(stat.S_ISDIR(info.st_mode) and info.st_uid == info.st_gid == 0 and not info.st_mode & 0o022,
             'unsafe replacement fixture directory')


def _closed_json(raw):
    import json

    def unique(items):
        result = dict(items)
        need(len(items) == len(result), 'duplicate replacement fixture metadata')
        return result

    return json.loads(raw, object_pairs_hook=unique)


def _guest_disposable_guard(binding):
    import subprocess
    need(os.geteuid() == 0, 'replacement fixture requires disposable guest root')
    plan = _closed_json(_root_file(Path('/etc/hc-fixture.json'), 0o600, 16384))
    host = 'hc-ui-update-' + binding.fixture_id
    need(plan.get('id') == binding.fixture_id and plan.get('host') == host
         and plan.get('ssd') is True
         and Path('/proc/sys/kernel/hostname').read_text().strip() == host
         and Path('/sys/class/dmi/id/product_serial').read_text().strip() == 'hc-' + binding.fixture_id
         and subprocess.check_output(['/usr/bin/systemd-detect-virt', '--vm'], text=True).strip() in ('kvm', 'qemu'),
         'not the disposable signed replacement guest')


def _staged_mount_identity(key, nonce):
    import datetime
    import subprocess
    staging = Path('/mnt/homecloud-replacement') / key
    target = Path('/mnt/homecloud-external') / key
    _root_directory(staging.parent)
    _root_directory(target)
    need(not any(target.iterdir()), 'replacement fixture target must be vacant')
    info = staging.lstat()
    need(stat.S_ISDIR(info.st_mode) and (info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)) ==
         (1001, 65533, 0o700) and not any(staging.iterdir()), 'replacement fixture staging root not empty/private')
    raw = subprocess.check_output(['/usr/bin/findmnt', '--json', '--mountpoint', str(staging),
                                   '--output', 'TARGET,SOURCE,FSTYPE,FSROOT,UUID,OPTIONS'])
    mounted, = _closed_json(raw)['filesystems']
    need(mounted['target'] == str(staging) and mounted['fsroot'] == '/'
         and mounted['fstype'] in ('ext4', 'xfs') and 'rw' in mounted['options'].split(',')
         and _matches(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', mounted['uuid'])
         and _matches(r'/dev/[A-Za-z0-9_-]+', mounted['source']),
         'replacement fixture requires a full local rw filesystem')
    block, = _closed_json(subprocess.check_output(
        ['/usr/bin/lsblk', '-dJ', '-o', 'TYPE,SERIAL,UUID', mounted['source']]))['blockdevices']
    need((block['type'], block['serial'], block['uuid']) ==
         ('disk', 'HC' + nonce + 'N', mounted['uuid']),
         'replacement fixture staged disk has an unexpected serial')
    birth = subprocess.check_output(['/usr/bin/stat', '-c', '%w', '--', str(staging)], text=True).strip()
    match = re.fullmatch(r'(.{19})\.([0-9]{9}) ([+-][0-9]{4})', birth)
    need(match is not None, 'replacement fixture lacks nanosecond directory birth time')
    base = datetime.datetime.strptime(match[1] + ' ' + match[3], '%Y-%m-%d %H:%M:%S %z')
    inode = info.st_ino if info.st_ino < 2**63 else info.st_ino - 2**64
    need(os.path.samestat(info, staging.lstat()), 'replacement fixture mount was replaced')
    return {'filesystemUuid':mounted['uuid'], 'filesystemType':mounted['fstype'], 'filesystemRoot':'/',
            'inode':str(inode),'birthtimeNs':str(int(base.timestamp()) * 10**9 + int(match[2]))}


def persistent_mount_fields(key, uuid, filesystem):
    need(_matches(r'[a-z0-9][a-z0-9-]{0,62}', key)
         and _matches(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', uuid)
         and filesystem in ('ext4','xfs'), 'invalid persistent replacement identity')
    return ('UUID=' + uuid, '/mnt/homecloud-external/' + key, filesystem, 'rw', '0', '0')


def require_persistent_mount(raw, key, uuid, filesystem):
    """Prove the target's unique ordinary rw fstab row; never mount or edit it."""
    expected = persistent_mount_fields(key, uuid, filesystem)
    rows = [line.partition('#')[0].split() for line in raw.splitlines()]
    matching = [r for r in rows if len(r) >= 2 and (r[0] == expected[0] or r[1] == expected[1])]
    need(len(matching) == 1 and len(matching[0]) == 6 and tuple(matching[0][:3]) == expected[:3]
         and set(matching[0][3].split(',')) in ({'rw'}, {'rw','defaults'})
         and all(_matches(r'[0-9]', field) for field in matching[0][4:]),
         'replacement fixture persistent mount differs or is ambiguous')


def write_guest_replacement_request(binding, *, signed_channel, signed_manifest, absent_old_extent):
    """Prepare actual private stock request after verified guest admission.

    Does not mount, invoke the worker, enable systemd or overwrite an approval.
    The existing signed guest harness supplies independently verified identity
    and physical absence proof; product performs its own independent checks.
    """
    import hashlib
    import secrets

    replacement_argv(binding, fixture_id=binding.fixture_id, signed_channel=signed_channel,
                     signed_manifest=signed_manifest, absent_old_extent=absent_old_extent)
    _guest_disposable_guard(binding)
    etc = Path('/etc/homecloud')
    _root_directory(etc)
    runtime = _root_file(etc/'runtime.env', 0o600, 65536)
    project_rows = [line.split(b'=', 1)[1] for line in runtime.splitlines()
                    if line.startswith(b'COMPOSE_PROJECT_NAME=')]
    need(len(project_rows) == 1, 'replacement fixture runtime project unavailable')
    project = project_rows[0].decode('ascii')
    need(_matches(r'[a-z][a-z0-9-]{1,30}', project)
         and [line for line in runtime.splitlines() if line.startswith(b'UPDATE_CHANNEL=')] ==
             [('UPDATE_CHANNEL=' + binding.channel).encode('ascii')],
         'replacement fixture runtime identity differs')
    old = _root_file(etc/'external-libraries.json', 0o600, 16384)
    overlay = _root_file(etc/'external-libraries.compose.json', 0o600, 32768)
    receipt_path = etc/'recovery-verified'/'sources'/binding.source_key/(binding.generation + '.json')
    _root_directory(receipt_path.parent)
    source_receipt = _root_file(receipt_path, 0o600, 16384)
    desired = _closed_json(old)
    selected, = [row for row in desired['sources'] if row.get('key') == binding.source_key]
    replacement = _staged_mount_identity(binding.source_key, binding.fixture_id)
    need(set(selected) == set(replacement) | {'key'}
         and selected['filesystemUuid'] != replacement['filesystemUuid'],
         'replacement fixture attempted to reuse source identity')
    fstab = _root_file(Path('/etc/fstab'), 0o644, 65536).decode('utf-8')
    require_persistent_mount(fstab,binding.source_key,replacement['filesystemUuid'],replacement['filesystemType'])
    selected.update(replacement)
    desired_bytes = canonical_record(desired)
    sha = lambda data: hashlib.sha256(data).hexdigest()
    request = canonical_record({
        'format':'homecloud-replacement-request-v1', 'attempt':secrets.token_hex(16),
        'channel':binding.channel,'project':project,'manifest_sha256':binding.manifest,
        'runtime_sha256':sha(runtime),'generation':binding.generation,'source_key':binding.source_key,
        'old_profile_sha256':sha(old),'old_overlay_sha256':sha(overlay),
        'desired_profile_sha256':sha(desired_bytes),'source_receipt_sha256':sha(source_receipt),
    })
    plans = etc/'replacement-plans'
    plans.mkdir(mode=0o700,exist_ok=True)
    _root_directory(plans)
    destination = plans/binding.source_key
    destination.mkdir(mode=0o700)
    for name,payload in (('previous-profile.json',old),('previous-overlay.json',overlay),
                         ('desired-profile.json',desired_bytes),('request.json',request)):
        fd = os.open(destination/name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_CLOEXEC,0o600)
        with os.fdopen(fd,'wb') as output:
            output.write(payload)
            output.flush()
            os.fsync(output.fileno())
    for directory in (destination,plans,etc):
        fd = os.open(directory,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    return destination/'request.json'
