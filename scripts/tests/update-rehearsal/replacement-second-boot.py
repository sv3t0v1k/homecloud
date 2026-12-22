#!/usr/bin/env python3
"""Second boot of the fixed signed, disposable HomeCloud replacement fixture."""
import hashlib
import importlib.util
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location('fixture', HERE/'replacement-fixture.py')
fixture = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fixture)
PROOF = Path('/etc/hc-fixture-replacement-first-boot.json')
DISKS = Path('/etc/hc-replacement-disks.json')
REGISTRY = Path('/mnt/homecloud-guest-registry')
TOOLS = Path('/mnt/hc-tools')
WORKER = '/usr/local/sbin/homecloud-user-update'
PHASE = 'GUARD'
HEX64 = r'[a-f0-9]{64}'
UUID = r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'


def command(*argv, timeout=180, check=True):
    return subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, timeout=timeout, check=check,
                          env={'PATH':'/usr/sbin:/usr/bin:/sbin:/bin','HOME':'/root','LANG':'C.UTF-8'})


def output(*argv):
    return command(*argv).stdout


def load_proof(raw):
    data = fixture._closed_json(raw)
    fields = {'format','fixture_id','channel','manifest','generation','source_key','project',
              'boot_id','old_uuid','registry_uuid','offsite_uuid','snapshot_uuid',
              'source_receipt_sha256','old_profile_sha256','old_overlay_sha256',
              'app_generation','app_receipt_sha256','external_files','registry_markers','internal_canary'}
    fixture.need(type(data) is dict and set(data) == fields
                 and data['format'] == 'homecloud-replacement-first-boot-v1'
                 and raw == fixture.canonical_record(data), 'second boot proof is not canonical')
    binding = fixture.ReplacementBinding(*(data[k] for k in (
        'fixture_id','channel','manifest','generation','source_key')))
    fixture.replacement_argv(binding, fixture_id=binding.fixture_id, signed_channel=binding.channel,
                             signed_manifest=binding.manifest, absent_old_extent=True)
    uuids = [data[k] for k in ('old_uuid','registry_uuid','offsite_uuid','snapshot_uuid')]
    fixture.need(all(fixture._matches(UUID,x) for x in uuids) and len(set(uuids)) == 4
                 and fixture._matches(UUID,data['boot_id'])
                 and fixture._matches(r'[a-z][a-z0-9-]{1,30}',data['project'])
                 and all(fixture._matches(HEX64,data[key]) for key in (
                     'source_receipt_sha256','old_profile_sha256','old_overlay_sha256','app_receipt_sha256'))
                 and fixture._matches(r'hc_[0-9]{8}T[0-9]{6}Z_[a-f0-9]{16}',data['app_generation'])
                 and type(data['internal_canary']) is dict,
                 'invalid disposable disk proof')
    canary = data['internal_canary']
    fixture.need(set(canary) == {'id','name','sha256','size'} and fixture._matches(UUID,canary['id'])
                 and fixture._matches(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}',canary['name'])
                 and fixture._matches(HEX64,canary['sha256'])
                 and type(canary['size']) is int and 0 < canary['size'] <= 1024*1024,
                 'invalid synthetic internal canary proof')
    for key in ('external_files','registry_markers'):
        items = data[key]
        fixture.need(type(items) is dict and 1 <= len(items) <= 16
                     and all(fixture._matches(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}',k)
                             and fixture._matches(HEX64,v) for k,v in items.items()),
                     'unexpected synthetic file proof')
    fixture.need(any(k.startswith('u-') for k in data['registry_markers'])
                 and any(k.startswith('r-') for k in data['registry_markers']),
                 'registry proof lacks independent reservation and revocation')
    return data,binding


def sha_tree_files(root, expected, *, exact):
    fd = os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC)
    try:
        if exact:
            fixture.need(set(os.listdir(fd)) == set(expected), 'replacement file inventory differs')
        result = {}
        for name in sorted(expected):
            item = os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK|os.O_CLOEXEC,dir_fd=fd)
            with os.fdopen(item,'rb') as handle:
                info = os.fstat(handle.fileno())
                fixture.need(stat.S_ISREG(info.st_mode) and info.st_nlink == 1
                             and 0 <= info.st_size <= 16*1024**2,'unsafe synthetic fixture file')
                result[name] = hashlib.sha256(handle.read(info.st_size+1)).hexdigest()
        fixture.need(result == expected,'synthetic fixture bytes changed')
    finally:
        os.close(fd)


def block_devices(data):
    block = fixture._closed_json(output('/usr/bin/lsblk','-dpJ','-o','PATH,TYPE,SERIAL,FSTYPE,UUID'))['blockdevices']
    fixture.need(not any(row['uuid'] in (data['old_uuid'],data['snapshot_uuid']) or
                         row['serial'] in ('HC'+data['fixture_id']+'O','HC'+data['fixture_id']+'C') for row in block),
                 'old fixture disk still visible')
    found = {}
    for which,suffix in (('target','N'),('wrong','W')):
        item, = [row for row in block if row['uuid'] == data[which+'_uuid']]
        fixture.need(item['type'] == 'disk' and item['serial'] == 'HC'+data['fixture_id']+suffix
                     and item['fstype'] == data['filesystem']
                     and fixture._matches(r'/dev/[A-Za-z0-9_-]+',item['path']),
                     'fixture block identity does not match signed isolation plan')
        found[which] = item['path']
    return found


def observed_mount(path, uuid, filesystem=None):
    info, = fixture._closed_json(output('/usr/bin/findmnt','--json','--mountpoint',str(path),
                         '--output','TARGET,UUID,FSTYPE,FSROOT,ID,OPTIONS'))['filesystems']
    fixture.need(info['target'] == str(path) and info['uuid'] == uuid and info['fsroot'] == '/'
                 and (filesystem is None or info['fstype'] == filesystem)
                 and 'rw' in info['options'].split(',') and int(info['id']) > 0,
                 'fixture mount identity differs')
    return int(info['id'])


def install_fstab(data):
    fields = fixture.persistent_mount_fields(data['source_key'],data['target_uuid'],data['filesystem'])
    path = Path('/etc/fstab')
    raw = fixture._root_file(path,0o644,65536)
    try:
        fixture.require_persistent_mount(raw.decode(),data['source_key'],data['target_uuid'],data['filesystem'])
        return
    except ValueError:
        pass
    parsed = [line.partition(b'#')[0].split() for line in raw.splitlines()]
    fixture.need(not any(len(row) >= 2 and (row[0].decode() == fields[0] or row[1].decode() == fields[1])
                         for row in parsed),'fixture fstab has competing entry')
    with os.fdopen(os.open(path,os.O_RDWR|os.O_NOFOLLOW|os.O_CLOEXEC),'r+b') as handle:
        fixture.need(handle.read(65537) == raw,'fixture fstab changed')
        tail = (b'' if raw.endswith(b'\n') else b'\n') + (' '.join(fields)+'\n').encode('ascii')
        handle.write(tail)
        handle.flush()
        os.fsync(handle.fileno())
    fixture.require_persistent_mount(fixture._root_file(path,0o644,65536).decode(),
                                     data['source_key'],data['target_uuid'],data['filesystem'])


def require_signed_install(data):
    repo = Path('/opt') / ('hc-ui-update-' + data['fixture_id']) / 'repo'
    # The boot medium supplies the pinned verifier; never import product code
    # from the guest disk before this external trust-anchor verification.
    if command('/usr/bin/findmnt','--mountpoint',str(TOOLS),check=False).returncode:
        TOOLS.mkdir(mode=0o755,exist_ok=True)
        command('/usr/bin/mount','-t','iso9660','-o','ro,nosuid,nodev,noexec',
                'LABEL=HCUITOOLS',str(TOOLS))
    mount, = fixture._closed_json(output('/usr/bin/findmnt','--json','--mountpoint',str(TOOLS),
                                           '--output','TARGET,LABEL,FSTYPE,OPTIONS'))['filesystems']
    fixture.need(mount['target'] == str(TOOLS) and mount['label'] == 'HCUITOOLS'
                 and mount['fstype'] == 'iso9660' and 'ro' in mount['options'].split(','),
                 'replacement fixture trust media not read-only')
    command('/usr/bin/python3','-IB',str(TOOLS/'bootstrap.py'),'verify-local',
            '--repo-dir',str(repo),'--channel',data['channel'])
    lock = (repo/'.homecloud-release/release-lock.json').read_bytes()
    installed = fixture._root_file(Path('/var/lib/homecloud-update/status/installed-lock.json'),0o640,2*1024**2,gid=65533)
    fixture.need(lock == installed and fixture._closed_json(lock)['manifest_sha256'] == data['manifest'],
                 'disposable replacement signed installation differs')


def verify_terminal(raw, data):
    expected = {'format':'homecloud-external-replacement-v1','channel':data['channel'],
                'project':data['project'],'manifest_sha256':data['manifest'],
                'generation':data['generation'],'source_key':data['source_key'],
                'replaced':True,'external_reindex_required':True,'guest_registry_rewritten':False}
    result = fixture._closed_json(raw)
    fixture.need(type(result) is dict and result == expected and
                 all(type(result[key]) is bool for key in (
                     'replaced','external_reindex_required','guest_registry_rewritten')),
                 'native replacement terminal receipt differs')
    return result


def emit(event):
    with open('/dev/virtio-ports/hc.status','wb',buffering=0) as report:
        report.write(fixture.canonical_record(event))


def main():
    global PHASE
    fixture.need(stat.S_ISCHR(Path('/dev/virtio-ports/hc.status').stat().st_mode),
                 'replacement fixture has no private evidence port')
    raw = fixture._root_file(PROOF,0o600,16384)
    data,binding = load_proof(raw)
    fixture._guest_disposable_guard(binding)
    boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    fixture.need(fixture._matches(UUID,boot) and boot != data['boot_id'],'not the next KVM boot')
    PHASE = 'SIGNED'
    require_signed_install(data)
    disk_plan = fixture._closed_json(fixture._root_file(DISKS,0o600,16384))
    fixture.need(type(disk_plan) is dict and set(disk_plan) ==
                 {'oldsource','newsource','wrongsource','journal','offsite','snapshot'}
                 and all(fixture._matches(UUID,uuid) for uuid in disk_plan.values())
                 and len(set(disk_plan.values())) == 6
                 and tuple(disk_plan[k] for k in ('oldsource','journal','offsite','snapshot')) ==
                     tuple(data[k] for k in ('old_uuid','registry_uuid','offsite_uuid','snapshot_uuid')),
                 'replacement second boot disk plan differs')
    data.update(target_uuid=disk_plan['newsource'],wrong_uuid=disk_plan['wrongsource'],filesystem='ext4')
    disks = block_devices(data)
    etc = Path('/etc/homecloud')
    for path, key, limit in (
        (etc/'external-libraries.json','old_profile_sha256',16384),
        (etc/'external-libraries.compose.json','old_overlay_sha256',32768),
        (etc/'recovery-verified'/'sources'/data['source_key']/(data['generation']+'.json'),
         'source_receipt_sha256',16384),
        (etc/'recovery-verified'/(data['app_generation']+'.json'),'app_receipt_sha256',128*1024),
    ):
        fixture._root_directory(path.parent)
        fixture.need(hashlib.sha256(fixture._root_file(path,0o600,limit)).hexdigest() == data[key],
                     'capture authority changed across boot')
    observed_mount(REGISTRY,data['registry_uuid'])
    sha_tree_files(REGISTRY,data['registry_markers'],exact=False)
    stage = Path('/mnt/homecloud-replacement')/data['source_key']
    target = Path('/mnt/homecloud-external')/data['source_key']
    for path in (stage,target):
        fixture._root_directory(path.parent)
        fixture.need(command('/usr/bin/findmnt','--mountpoint',str(path),check=False).returncode == 1,
                     'unexpected startup mount already active')
        path.mkdir(mode=0o700,exist_ok=True)
        fixture._root_directory(path)
        fixture.need(not any(path.iterdir()),'replacement fixture mountpoint not vacant')
    install_fstab(data)
    worker = fixture.replacement_argv(binding,fixture_id=data['fixture_id'],signed_channel=data['channel'],
                                      signed_manifest=data['manifest'],absent_old_extent=True)
    PHASE = 'ARM'
    command('/usr/bin/mount','-o','rw',disks['target'],str(stage))
    initial_id = observed_mount(stage,data['target_uuid'],data['filesystem'])
    temporary = stage.lstat()
    fixture.need((temporary.st_uid,temporary.st_gid,stat.S_IMODE(temporary.st_mode)) ==
                 (1001,65533,0o700) and not any(stage.iterdir()),
                 'fresh replacement fixture extent not independently prepared as empty/private')
    approval = fixture.write_guest_replacement_request(binding,signed_channel=data['channel'],
                                                        signed_manifest=data['manifest'],absent_old_extent=True)
    approved_bytes = fixture._root_file(approval,0o600,16384)
    command('/usr/bin/umount',str(stage))
    PHASE = 'WRONG_EXTENT'
    command('/usr/bin/mount','-o','rw',disks['wrong'],str(stage))
    wrong_id = observed_mount(stage,data['wrong_uuid'],data['filesystem'])
    fixture.need(not any(stage.iterdir()),'negative fixture extent not empty')
    rejected = command(*worker,timeout=900,check=False)
    fixture.need(rejected.returncode != 0 and not any(stage.iterdir())
                 and not any(target.iterdir()) and observed_mount(stage,data['wrong_uuid'],data['filesystem']) == wrong_id
                 and fixture._root_file(approval,0o600,16384) == approved_bytes,
                 'wrong replacement extent did not fail before writes')
    sha_tree_files(REGISTRY,data['registry_markers'],exact=False)
    command('/usr/bin/umount',str(stage))
    PHASE = 'REPLACE'
    command('/usr/bin/mount','-o','rw',disks['target'],str(stage))
    staged_id = observed_mount(stage,data['target_uuid'],data['filesystem'])
    fixture.need(staged_id != wrong_id and initial_id != wrong_id and not any(stage.iterdir()),
                 'replacement target or independent mount has changed')
    result = verify_terminal(output_with_timeout(worker),data)
    final_mount = observed_mount(target,data['target_uuid'],data['filesystem'])
    fixture.need(final_mount == staged_id,'replacement did not move the validated mount')
    sha_tree_files(target,data['external_files'],exact=True)
    sha_tree_files(REGISTRY,data['registry_markers'],exact=False)
    PHASE = 'REPEAT'
    # Idempotent replay either returns the exact verified terminal receipt or
    # declines a completed attempt without changing independently read state.
    repeated = command(*worker,timeout=900,check=False)
    if repeated.returncode == 0:
        fixture.need(verify_terminal(repeated.stdout,data) == result,'repeat identity differs')
    require_signed_install(data)
    fixture.need(observed_mount(target,data['target_uuid'],data['filesystem']) == final_mount,
                 'repeat replaced the qualified mount')
    sha_tree_files(target,data['external_files'],exact=True)
    sha_tree_files(REGISTRY,data['registry_markers'],exact=False)
    fixture.require_persistent_mount(fixture._root_file(Path('/etc/fstab'),0o644,65536).decode(),
                                     data['source_key'],data['target_uuid'],data['filesystem'])
    emit({'phase':'REPLACEMENT_BYTES_VERIFIED','fixture_id':data['fixture_id'],
          'manifest_sha256':data['manifest'],'channel':data['channel'],'files':len(data['external_files']),
          'registry_markers':len(data['registry_markers']),'repeat_terminal':repeated.returncode == 0})


def output_with_timeout(argv):
    return command(*argv,timeout=15*3600).stdout


if __name__ == '__main__':
    try:
        main()
    except Exception:
        try:
            emit({'phase':'STOP','stage':PHASE})
        except Exception:
            pass
        sys.exit(1)
