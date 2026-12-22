#!/usr/bin/env python3
"""Private mount ordering and native third-boot evidence, disposable KVM only."""
import hashlib
import os
from pathlib import Path
import runpy
import stat

HERE = Path(__file__).resolve().parent
second = runpy.run_path(str(HERE/'replacement-second-boot.py'))
fixture = second['fixture']
need = fixture.need
SYSTEMD = Path('/etc/systemd/system')
UNIT = 'hc-fixture-replacement-private.service'
ETC = Path('/etc/homecloud')
MIXED = second['MIXED']
BOOT = Path('/proc/sys/kernel/random/boot_id')
PHASES = ('ARMED', 'FENCED', 'COPYING', 'VERIFIED_BYTES', 'MOVING',
          'VERIFIED_MOUNT', 'PUBLISHING')


def boot_paths(key):
    need(fixture._matches(r'[a-z0-9][a-z0-9-]{0,62}', key), 'invalid fixture source key')
    return Path('/mnt/homecloud-replacement')/key, Path('/mnt/homecloud-external')/key


def boot_unit(stage, final, mount):
    need((stage, final) == boot_paths(final.name), 'unexpected private boundary paths')
    # systemd-escape --path maps literal hyphens to \\x2d and slashes to hyphens.
    expected = str(final).strip('/').replace('-', r'\x2d').replace('/', '-') + '.mount'
    need(mount == expected, 'unexpected generated target mount unit')
    actions = ''.join(
        f'ExecStart=/usr/bin/mount --bind {path} {path}\n'
        f'ExecStart=/usr/bin/mount --make-private {path}\n'
        for path in (stage.parent, final.parent)
    )
    return (f'[Unit]\nDescription=Disposable replacement boot mount boundaries\n'
            f'DefaultDependencies=no\nAfter=systemd-remount-fs.service\n'
            f'Before={mount} local-fs.target shutdown.target\nConflicts=shutdown.target\n'
            f'[Service]\nType=oneshot\nRemainAfterExit=yes\n{actions}'
            f'[Install]\nRequiredBy={mount}\n').encode('ascii')


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def install_private_boot_order(stage, final):
    # Runs only on the already-fenced second boot; no reload or start on this boot.
    data, binding = second['load_proof'](fixture._root_file(second['PROOF'],0o600,16384))
    fixture._guest_disposable_guard(binding)
    second['require_signed_install'](data)
    need((stage, final) == boot_paths(data['source_key']), 'unexpected disposable paths')
    fixture._root_directory(SYSTEMD)
    for path in (stage.parent, final.parent):
        fixture._root_directory(path)
        private_parent(path)
    mount = second['output']('/usr/bin/systemd-escape','--path','--suffix=mount',str(final)).decode('ascii').strip()
    unit = SYSTEMD/UNIT
    requirements = SYSTEMD/(mount+'.requires')
    if not os.path.lexists(requirements):
        requirements.mkdir(mode=0o755)
    fixture._root_directory(requirements)
    fd = os.open(unit, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644)
    with os.fdopen(fd, 'wb') as handle:
        os.fchmod(handle.fileno(),0o644)
        handle.write(boot_unit(stage,final,mount))
        handle.flush()
        os.fsync(handle.fileno())
    (requirements/UNIT).symlink_to('../'+UNIT)
    sync_directory(requirements)
    sync_directory(SYSTEMD)


def load_mixed(raw, data, approved_bytes, boot, *, progress=lambda _: None):
    progress('COLD_PRIOR_MIXED')
    value = fixture._closed_json(raw)
    need(type(value) is dict and set(value) == {'format','boot_id','fixture_id','manifest',
         'request_sha256','new_profile_sha256','old_overlay_sha256','marker','stage_mount_id'}
         and raw == fixture.canonical_record(value)
         and value['format'] == 'homecloud-replacement-mixed-v1'
         and value['fixture_id'] == data['fixture_id'] and value['manifest'] == data['manifest']
         and value['old_overlay_sha256'] == data['old_overlay_sha256']
         and fixture._matches(second['UUID'], value['boot_id']) and fixture._matches(second['UUID'], boot)
         and len({boot,value['boot_id'],data['boot_id']}) == 3
         and value['request_sha256'] == hashlib.sha256(approved_bytes).hexdigest()
         and type(value['marker']) is list and len(value['marker']) == 2
         and all(type(item) is int and item > 0 for item in value['marker'])
         and type(value['stage_mount_id']) is int and value['stage_mount_id'] > 0,
         'third boot has no exact prior mixed proof')
    progress('COLD_PRIOR_APPROVAL')
    approval = fixture._closed_json(approved_bytes)
    need(approved_bytes == fixture.canonical_record(approval)
         and approval['format'] == 'homecloud-replacement-request-v1'
         and (approval['channel'],approval['project'],approval['manifest_sha256'],
              approval['generation'],approval['source_key'],approval['old_overlay_sha256'])
         == (data['channel'],data['project'],data['manifest'],data['generation'],data['source_key'],data['old_overlay_sha256'])
         and fixture._matches(second['HEX64'],value['new_profile_sha256'])
         and value['new_profile_sha256'] == approval['desired_profile_sha256']
         and value['new_profile_sha256'] != data['old_profile_sha256'],
         'mixed proof is not bound to independently approved request')
    return value


def private_parent(path):
    out = second['output']('/usr/bin/findmnt','-n','-o','TARGET,PROPAGATION','--mountpoint',str(path))
    need(out.decode('ascii').split() == [str(path),'private'], 'third-boot boundary not private')


def verify_stopped_roles(project, ids, *, progress):
    progress('COLD_ROLE_IDS')
    docker = ('/usr/bin/docker','--config','/etc/homecloud/docker','--host','unix:///var/run/docker.sock')
    need(type(ids) is dict and {'db','backend','frontend','ingress'} <= set(ids)
         and set(ids) <= {'db','backend','frontend','ingress','preview-worker'}
         and all(fixture._matches(second['HEX64'],v) for v in ids.values())
         and len(set(ids.values())) == len(ids), 'durable signed role identities differ')
    args = ('--filter','label=com.docker.compose.project='+project)
    progress('COLD_ROLE_INVENTORY')
    all_ids = second['output'](*docker,'ps','--all','--quiet','--no-trunc',*args).decode('ascii').splitlines()
    need(len(all_ids) == len(ids) and set(all_ids) == set(ids.values()),
         'replacement application writers auto-started or role identities differ')
    progress('COLD_RUNNING_ROLES')
    running = second['output'](*docker,'ps','--quiet','--no-trunc',*args).decode('ascii').splitlines()
    need(running == [ids['db']], 'replacement application writers auto-started or role identities differ')
    progress('COLD_ROLE_STATES')
    for role, cid in ids.items():
        state = fixture._closed_json(second['output'](*docker,'container','inspect','--format','{{json .State}}',cid))
        need(state['Paused'] is False and state['Restarting'] is False and state['Dead'] is False
             and (state['Running'] is True and state['Status'] == 'running' and state['Health']['Status'] == 'healthy'
                  if role == 'db' else state['Running'] is False and state['Pid'] == 0
                  and state['Status'] in ('created','exited')), 'replacement role state differs across cold boot')


def verify_cold_boot(data, *, approved_bytes, progress):
    progress('COLD_GUEST')
    binding = fixture.ReplacementBinding(*(data[k] for k in (
        'fixture_id','channel','manifest','generation','source_key')))
    fixture._guest_disposable_guard(binding)
    progress('COLD_SIGNED_INSTALL')
    second['require_signed_install'](data)
    progress('COLD_BOOT_ID')
    boot = BOOT.read_text().strip()
    progress('COLD_PRIOR_MIXED')
    mixed = load_mixed(fixture._root_file(MIXED,0o600,16384),data,approved_bytes,boot,progress=progress)
    stage, final = boot_paths(data['source_key'])
    progress('COLD_REQUEST')
    request = ETC/'replacement-plans'/data['source_key']/'request.json'
    fixture._root_directory(request.parent)
    need(fixture._root_file(request,0o600,16384) == approved_bytes,'replacement request changed across boot')
    progress('COLD_JOURNAL_IDENTITY')
    maintenance = ETC/'maintenance'
    fixture._root_directory(maintenance)
    journal = fixture._closed_json(fixture._root_file(maintenance/'replacement.pending.json',0o600,65536))
    need(type(journal) is dict and journal['format'] == 'homecloud-replacement-operation-v1'
         and journal['request_sha256'] == mixed['request_sha256'],
         'replacement pending journal or prior mount epoch changed')
    progress('COLD_JOURNAL_HISTORY')
    need(tuple(row['phase'] for row in journal['history']) == PHASES,
         'replacement pending journal or prior mount epoch changed')
    progress('COLD_JOURNAL_MARKER')
    need(journal['history'][1]['proof']['marker'] == mixed['marker'],
         'replacement pending journal or prior mount epoch changed')
    progress('COLD_JOURNAL_EPOCH')
    need(journal['mount_epochs'] == [{'boot_id':mixed['boot_id'],'descriptor':journal['binding']['target']}]
         and journal['binding']['boot_id'] == mixed['boot_id']
         and journal['binding']['target']['mount_id'] == mixed['stage_mount_id'],
         'replacement pending journal or prior mount epoch changed')
    progress('COLD_FENCE_INODE')
    marker = maintenance/'maintenance.inhibit'
    marker_before = marker.lstat()
    need(stat.S_ISREG(marker_before.st_mode) and marker_before.st_uid == marker_before.st_gid == 0
         and stat.S_IMODE(marker_before.st_mode) == 0o600 and marker_before.st_nlink == 1
         and [marker_before.st_dev,marker_before.st_ino] == mixed['marker'],
         'replacement writer inhibitor changed across boot')
    progress('COLD_FENCE_TAG')
    need(os.getxattr(marker,'user.homecloud.replacement-operation',follow_symlinks=False)
         == mixed['request_sha256'].encode('ascii'), 'replacement writer inhibitor changed across boot')
    progress('COLD_FENCE_CONTENT')
    need(fixture._root_file(marker,0o600,128) == b'homecloud-maintenance-v1\n',
         'replacement writer inhibitor changed across boot')
    progress('COLD_FENCE_STABILITY')
    need(os.path.samestat(marker_before,marker.lstat()), 'replacement writer inhibitor changed across boot')
    progress('COLD_MIXED_PAIR')
    for name,key,limit in (('external-libraries.json','new_profile_sha256',16384),
                           ('external-libraries.compose.json','old_overlay_sha256',32768)):
        need(hashlib.sha256(fixture._root_file(ETC/name,0o600,limit)).hexdigest() == mixed[key],
             'cold boot did not retain the actual mixed configuration')
    progress('COLD_DISK_TOPOLOGY')
    second['block_devices'](data)
    progress('COLD_FSTAB')
    fixture.require_persistent_mount(fixture._root_file(Path('/etc/fstab'),0o644,65536).decode(),
                                     data['source_key'],data['target_uuid'],data['filesystem'])
    progress('COLD_BOOT_UNIT_NAME')
    mount_unit = second['output']('/usr/bin/systemd-escape','--path','--suffix=mount',str(final)).decode('ascii').strip()
    progress('COLD_BOOT_UNIT_FILE')
    need(fixture._root_file(SYSTEMD/UNIT,0o644,8192) == boot_unit(stage,final,mount_unit),
         'persistent target does not have the exact active boot ordering')
    progress('COLD_BOOT_UNIT_LINK')
    need(os.readlink(SYSTEMD/(mount_unit+'.requires')/UNIT) == '../'+UNIT,
         'persistent target does not have the exact active boot ordering')
    progress('COLD_BOOT_UNIT_FRAGMENT')
    need(second['output']('/usr/bin/systemctl','show','--property=FragmentPath','--value',mount_unit).strip()
         == f'/run/systemd/generator/{mount_unit}'.encode('ascii'),
         'persistent target does not have the exact active boot ordering')
    progress('COLD_BOOT_UNIT_STATE')
    need(second['output']('/usr/bin/systemctl','is-active',UNIT,mount_unit).splitlines() == [b'active',b'active'],
         'persistent target does not have the exact active boot ordering')
    for path, probe in ((stage.parent,'COLD_PRIVATE_STAGE'),(final.parent,'COLD_PRIVATE_TARGET')):
        progress(probe)
        private_parent(path)
    progress('COLD_STAGING_ABSENT')
    need(second['command']('/usr/bin/findmnt','--mountpoint',str(stage),check=False).returncode == 1,
         'replacement staging unexpectedly mounted on cold boot')
    progress('COLD_TARGET_MOUNT')
    final_id = second['observed_mount'](final,data['target_uuid'],data['filesystem'])
    progress('COLD_TARGET_ROOT')
    actual = final.stat()
    inode = actual.st_ino if actual.st_ino < 2**63 else actual.st_ino - 2**64
    old_descriptor = journal['binding']['target']
    need((str(actual.st_dev),str(inode)) == (old_descriptor['device'],old_descriptor['inode']),
         'cold final mount is not the previously validated physical filesystem root')
    progress('COLD_TARGET_BYTES')
    second['sha_tree_files'](final,data['external_files'],exact=True)
    progress('COLD_REGISTRY_MOUNT')
    second['observed_mount'](second['REGISTRY'],data['registry_uuid'])
    progress('COLD_REGISTRY_BYTES')
    second['sha_tree_files'](second['REGISTRY'],data['registry_markers'],exact=False)
    progress('COLD_DB_READY')
    second['wait_database'](data['project'])
    verify_stopped_roles(data['project'],journal['binding']['role_ids'],progress=progress)
    return {'previous_boot_id':mixed['boot_id'],'boot_id':boot,'mount_id':final_id}
