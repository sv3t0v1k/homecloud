#!/usr/bin/env python3
"""Inactive adapter for the disposable signed replacement rehearsal.

No runner, device formatting, product import, workflow dispatch or live host
target is exposed here. The signed guest supervisor must supply boot/disk and
release proof before using the fixed product argv.
"""
import importlib.util
import os
from pathlib import Path
import re
import stat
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
