#!/usr/bin/env python3
"""D3: только чтение host/config; не создаёт каталоги, не монтирует и не запускает API."""
import argparse
from contextlib import contextmanager
import datetime
import importlib.util
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import stat
import subprocess
import sys


UPLOAD_DIRECTORY = 'homecloud-upload'
UPLOAD_MARKER = (
    b'{"version":1,'
    b'"storageLocationId":"99ca4521-b94d-4d54-94a8-7c207af52202",'
    b'"machineKey":"ssd-upload-workspace",'
    b'"mountKey":"ssd-upload-storage"}\n'
)


class Refusal(Exception):
    pass


def require(condition, message):
    if not condition:
        raise Refusal(message)


def command(*args):
    result = subprocess.run(args, capture_output=True, text=True, timeout=45)
    # stderr/config может содержать секреты: наружу только название операции.
    require(result.returncode == 0, 'Не прошла операция: ' + args[0])
    return result.stdout.strip()


def host_findmnt(*args):
    # systemd's ProtectSystem/ReadWritePaths creates private bind mounts.
    # Read PID 1's mount table so the disk checks inspect the actual host.
    return command('findmnt', '--task', '1', *args)


def ordinary_directory(value):
    p = Path(value)
    require(p.is_absolute() and str(p.resolve(strict=True)) == value and p.is_dir(),
            'Каталог отсутствует, не canonical либо содержит symlink')
    return p


def check_inventory_layout(inventory):
    config_dir = inventory.get('config_dir', '/etc/homecloud')
    # Project layout (self-contained checkout на паре дисков) включается только
    # явным project_root/custom config_dir; system-root сам по себе — нет.
    if 'project_root' in inventory or config_dir != '/etc/homecloud':
        project = ordinary_directory(inventory['project_root'])
        require(Path.cwd().resolve() == project, 'Запускать из canonical project_root')
        config = ordinary_directory(config_dir)
        require(project in config.parents, 'Config directory должен быть внутри project_root')
        meta = config.stat()
        require((meta.st_uid, meta.st_gid, stat.S_IMODE(meta.st_mode)) == (0, 0, 0o700),
                'Config directory обязан быть root:root 0700')
        for disk in ('ssd', 'hdd'):
            data = ordinary_directory(inventory[disk]['data'])
            require(project in data.parents and config != data and config not in data.parents,
                    'Data directory должен быть внутри project_root вне config_dir')
            require(isinstance(inventory[disk].get('wwn'), str) and inventory[disk]['wwn'],
                    'Project layout требует WWN обоих физических дисков')
        require(project in ordinary_directory(inventory['hdd']['mount']).parents,
                'HDD mount должен находиться внутри project_root')
    return config_dir


def docker_command_prefix(inventory, user_installer=False):
    if user_installer:
        require('project_root' not in inventory
                and inventory.get('config_dir', '/etc/homecloud')
                == '/etc/homecloud',
                'User installer cannot use project TEST layout')
        return ['docker', '--config', '/etc/homecloud/docker',
                '--host', 'unix:///var/run/docker.sock']
    if 'project_root' in inventory:
        # Same daemon as project wrapper; root's default context may differ.
        return ['docker', '--config', '/etc/homecloud-test/docker', '--host', 'unix:///var/run/docker.sock']
    endpoint = command('docker', 'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')
    require(endpoint.startswith('unix:///'), 'Remote Docker context запрещён')
    return ['docker']


def check_disk(spec, role=None, *, return_binding=False):
    root = ordinary_directory(spec['mount'])
    mode = spec.get('identity_mode', 'dedicated')
    require(mode in ('dedicated', 'system-root-lvm'), 'Неизвестный disk identity mode')
    system_root = mode == 'system-root-lvm'
    require(not system_root or (role == 'db' and str(root) == '/'),
            'system-root-lvm разрешён только для БД на /')
    require(str(root) != '/' or system_root, 'Системный root запрещён как диск данных')
    record = json.loads(host_findmnt('--json', '--target', str(root),
                                '--output', 'TARGET,SOURCE,FSTYPE,UUID,OPTIONS,FSROOT'))['filesystems']
    require(len(record) == 1, 'Неоднозначный mount')
    record = record[0]
    require(record['target'] == str(root), 'Диск не смонтирован в exact mountpoint')
    require(record['uuid'] == spec['uuid'] and spec['uuid'] and
            not spec['uuid'].startswith('ЗАПОЛНИТЬ'), 'UUID диска не совпадает')
    require(record['fstype'] in ('ext4', 'xfs') and 'rw' in record['options'].split(','),
            'Нужен writable ext4/xfs; другие FS требуют отдельной квалификации')
    require(record['fsroot'] == '/' and (not system_root or record['fstype'] == 'ext4'),
            'Нужен полный filesystem root; system-root-lvm требует ext4')
    source = record['source']
    require(source.startswith('/dev/') and '[' not in source, 'Необычный/bind source запрещён')
    # --inverse: раздел -> физический parent; поддерживаем только один обычный диск.
    devices = json.loads(command('lsblk', '--json', '--tree', '--inverse', '--paths',
                                '--output', 'PATH,TYPE,SERIAL,TRAN,ROTA,WWN', source))['blockdevices']
    if system_root:
        # Только одна линейная цепочка: root LV -> partition -> SATA SSD.
        chain = devices
        for kind in ('lvm', 'part', 'disk'):
            require(len(chain) == 1 and chain[0]['type'] == kind,
                    'Нужна single lvm->part->disk ancestry без RAID/crypt/multiple PV')
            node = chain[0]
            chain = node.get('children', [])
        require(not chain and node.get('tran') == 'sata' and node.get('rota') in (False, 0),
                'Root LV должен принадлежать одному SATA SSD')
    disks = []
    def visit(nodes):
        for node in nodes:
            require(node['type'] in (('lvm', 'part', 'disk') if system_root else ('part', 'disk')),
                    'LVM/RAID/crypt требуют отдельной схемы')
            if node['type'] == 'disk':
                disks.append(node)
            visit(node.get('children', []))
    visit(devices)
    require(len(disks) == 1 and spec['serial'] and
            (disks[0].get('serial') or '').strip() == spec['serial'], 'Serial physical disk не совпадает')
    if 'wwn' in spec:
        require(isinstance(spec['wwn'], str) and spec['wwn'] and
                (disks[0].get('wwn') or '').strip().lower() == spec['wwn'].lower(),
                'WWN physical disk не совпадает')
    usage = os.statvfs(root)
    require(type(spec['min_free_bytes']) is int and spec['min_free_bytes'] > 0 and
            usage.f_bavail * usage.f_frsize >= spec['min_free_bytes'], 'Недостаточно места/нет capacity budget')
    require(type(spec['min_free_inodes']) is int and spec['min_free_inodes'] > 0 and
            usage.f_favail >= spec['min_free_inodes'], 'Недостаточно inodes')
    if return_binding:
        return {
            'physical_device': disks[0]['path'],
            'mount_source': source,
            'filesystem_type': record['fstype'],
        }
    return disks[0]['path']


def check_upload_mount(inventory, disk):
    """Shared by the signed installer and the standalone installed-host check."""
    require(check_inventory_layout(inventory) == '/etc/homecloud'
                      and 'project_root' not in inventory, 'Нужна обычная установка HomeCloud')
    require(disk.get('identity_mode', 'dedicated') == 'dedicated', 'Требуется отдельный том')
    db, storage = inventory['ssd'], inventory['hdd']
    root = ordinary_directory(disk['mount'])
    for path in (root, *root.parents):
        meta = path.lstat()
        require(meta.st_uid == 0 and not meta.st_mode & 0o022, 'Ненадёжный родитель каталога SSD')
    require(len({db['uuid'], storage['uuid'], disk['uuid']}) == 3, 'Повторный UUID')
    db_device = check_disk(db, 'db')
    storage_device = check_disk(storage, 'backend')
    binding = check_disk(
        disk, 'upload', return_binding=True)
    device = binding['physical_device']
    source = binding['mount_source']
    require(re.fullmatch(r'/dev/[A-Za-z0-9_-]+', source),
            'Неканонический источник монтирования SSD')
    require(storage_device not in (device, db_device), 'Диск постоянного хранилища занят')
    # A distinct partition on the DB SSD is allowed, but never its filesystem.
    for existing in (db, storage):
        path = Path(existing['data'])
        require(root != path and root not in path.parents and path not in root.parents,
                          'Пересечение с данными установки')
        require(root.stat().st_dev != Path(existing['mount']).stat().st_dev, 'Общая файловая система')
    rota = command('lsblk', '--nodeps', '--noheadings', '--output', 'ROTA', device)
    require(rota == '0', 'Нужен диск с ROTA=0')
    targets = json.loads(host_findmnt(
        '--json', '--list', '--output',
        'TARGET,MAJ:MIN,SOURCE,FSTYPE,UUID,FSROOT,OPTIONS'
    ))['filesystems']
    paths = [Path(row['target']) for row in targets]
    dev = root.stat().st_dev
    identity = f'{os.major(dev)}:{os.minor(dev)}'
    mounts = [Path(row['target']) for row in targets if row['maj:min'] == identity]
    require(mounts == [root] and paths.count(root) == 1
                      and not any(root in path.parents for path in paths),
                      'Повторное или вложенное монтирование')
    current = next(row for row in targets
                   if Path(row['target']) == root)
    require(current['source'] == source
            and current['fstype'] == binding['filesystem_type']
            and current['uuid'] == disk['uuid']
            and current['fsroot'] == '/'
            and 'rw' in current['options'].split(','),
            'Привязка SSD изменилась во время проверки')

    return {
        'host_directory': str(root / UPLOAD_DIRECTORY),
        'container_path': '/ssd',
        'mount_source': source,
        'filesystem_root': '/' + UPLOAD_DIRECTORY,
        'filesystem_type': binding['filesystem_type'],
    }


def upload_configuration(disk):
    """Render the optional SSD contract from an admitted inventory entry."""
    require(type(disk) is dict and set(disk) == {
        'mount', 'uuid', 'serial', 'min_free_bytes',
        'min_free_inodes', 'data', 'mount_source',
        'filesystem_type',
    }, 'Неполная конфигурация SSD')

    mount = disk['mount']
    require(isinstance(mount, str)
            and re.fullmatch(r'/[A-Za-z0-9_./-]+', mount)
            and str(Path(mount)) == mount
            and not mount.startswith('//')
            and not mount.endswith('/')
            and '..' not in mount,
            'Неканонический mountpoint SSD')

    data = mount + '/' + UPLOAD_DIRECTORY
    require(disk['data'] == data, 'Некорректный каталог SSD')

    require(isinstance(disk['uuid'], str)
            and re.fullmatch(r'[A-Za-z0-9-]+', disk['uuid']),
            'Некорректный UUID SSD')

    require(isinstance(disk['serial'], str)
            and disk['serial']
            and not any(ch.isspace() or ord(ch) < 32
                        or ord(ch) == 127 for ch in disk['serial']),
            'Некорректный serial SSD')

    for key in ('min_free_bytes', 'min_free_inodes'):
        require(type(disk[key]) is int and disk[key] > 0,
                'Некорректный резерв SSD')

    source = disk['mount_source']
    fs_type = disk['filesystem_type']

    require(isinstance(source, str)
            and re.fullmatch(r'/dev/[A-Za-z0-9_-]+', source),
            'Некорректный источник SSD')

    require(fs_type in ('ext4', 'xfs'),
            'Некорректная файловая система SSD')

    gate = ' '.join((
        'upload', disk['uuid'], mount, data,
        '1001', '65533', source, fs_type,
    )) + '\n'

    override = {
        'services': {
            'backend': {
                'environment': {
                    'UPLOAD_SSD_ENABLED': 'true',
                    'UPLOAD_SSD_RECOVERY_MODE': 'manual',
                    'UPLOAD_SSD_PATH': '/ssd',
                    'UPLOAD_SSD_MOUNT_SOURCE': source,
                    'UPLOAD_SSD_MOUNT_ROOT': '/' + UPLOAD_DIRECTORY,
                    'UPLOAD_SSD_FS_TYPE': fs_type,
                },
                'volumes': [
                    {
                        'type': 'bind',
                        'source': data,
                        'target': '/ssd',
                        'read_only': False,
                        'bind': {'create_host_path': False},
                    },
                    {
                        'type': 'bind',
                        'source': '/etc/homecloud/startup-upload.gate',
                        'target': '/run/homecloud/startup-upload.gate',
                        'read_only': True,
                        'bind': {'create_host_path': False},
                    },
                ],
            },
        },
    }

    return override, gate

def check_data_directory(value, disk, uid, gid):
    p = ordinary_directory(value)
    require(p != Path(disk['mount']) and Path(disk['mount']) in p.parents,
            'Data directory должен быть дочерним каталогом диска')
    record = json.loads(host_findmnt('--json', '--target', str(p),
                                '--output', 'TARGET,UUID'))['filesystems']
    require(len(record) == 1 and record[0]['target'] == disk['mount'] and
            record[0]['uuid'] == disk['uuid'], 'Data directory на другом/nested mount')
    # --list включает file mounts и mounts ниже PGDATA, например pg_wal на root FS.
    targets = json.loads(host_findmnt('--json', '--list', '--output', 'TARGET'))['filesystems']
    require(not any(p in Path(row['target']).parents for row in targets),
            'Nested mount внутри data directory запрещён')
    meta = p.stat()
    require((meta.st_uid, meta.st_gid, stat.S_IMODE(meta.st_mode)) == (uid, gid, 0o700),
            'Owner/mode data directory не совпадают с service UID/GID и 0700')


def check_upload_marker(data):
    marker = data / '.homecloud-storage-identity'
    before = marker.lstat()
    require(stat.S_ISREG(before.st_mode), 'Требуется обычный файл маркера SSD')
    fd = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as handle:
        meta = os.fstat(fd)
        require(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1
                and os.path.samestat(before, meta)
                and meta.st_dev == data.stat().st_dev
                and (meta.st_uid, meta.st_gid, stat.S_IMODE(meta.st_mode)) == (1001, 65533, 0o600)
                and handle.read(len(UPLOAD_MARKER) + 1) == UPLOAD_MARKER, 'Некорректный маркер SSD')


def check_maintenance_directory(value):
    maintenance = ordinary_directory(value)
    for parent in reversed(maintenance.parents):
        parent_info = parent.lstat()
        require(stat.S_ISDIR(parent_info.st_mode) and
                parent_info.st_uid == 0 and
                not parent_info.st_mode & 0o022 and
                not os.listxattr(parent, follow_symlinks=False),
                'Небезопасный родитель maintenance directory')
    info = maintenance.stat()
    require(info.st_uid == 0 and info.st_gid == 0 and
            stat.S_IMODE(info.st_mode) == 0o711 and
            not os.listxattr(maintenance, follow_symlinks=False),
            'Неверный owner/mode maintenance directory')


def check_update_directory(source, mode):
    path = ordinary_directory(source)
    for parent in reversed(path.parents):
        parent_info = parent.lstat()
        require(stat.S_ISDIR(parent_info.st_mode) and parent_info.st_uid == 0 and
                not parent_info.st_mode & 0o022 and
                not os.listxattr(parent, follow_symlinks=False),
                'Небезопасный родитель update directory')
    info = path.stat()
    require(info.st_uid == 0 and info.st_gid == 65533 and
            stat.S_IMODE(info.st_mode) == mode and
            not os.listxattr(path, follow_symlinks=False),
            'Неверный владелец или права update directory')


def upload_contract(inventory):
    if 'upload' not in inventory:
        return None
    require(check_inventory_layout(inventory) == '/etc/homecloud'
            and 'project_root' not in inventory,
            'SSD требует обычную установку HomeCloud')
    disk = inventory['upload']
    override, gate = upload_configuration(disk)
    require(len({inventory['ssd']['uuid'], inventory['hdd']['uuid'],
                 disk['uuid']}) == 3, 'Повторный UUID SSD')
    return override['services']['backend'], gate


def read_upload_artifact(path, mode):
    require(path.is_absolute() and path.resolve(strict=True) == path,
            'Неканонический SSD artifact')
    before = path.lstat()
    require(stat.S_ISREG(before.st_mode), 'Требуется обычный SSD artifact')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as handle:
        meta = os.fstat(fd)
        require(stat.S_ISREG(meta.st_mode) and os.path.samestat(before, meta)
                and meta.st_nlink == 1
                and (meta.st_uid, meta.st_gid, stat.S_IMODE(meta.st_mode))
                    == (0, 0, mode)
                and meta.st_size <= 16384
                and not os.listxattr(fd), 'Небезопасный SSD artifact')
        raw = handle.read(16385)
        after = os.fstat(fd)
        require(len(raw) == meta.st_size and len(raw) <= 16384
                and os.path.samestat(meta, path.lstat())
                and (meta.st_size, meta.st_mtime_ns, meta.st_ctime_ns)
                    == (after.st_size, after.st_mtime_ns, after.st_ctime_ns),
                'SSD artifact изменился или превышает предел')
        return raw


def check_upload_config_directory(config_dir):
    directory = ordinary_directory(config_dir)
    meta = directory.stat()
    require((meta.st_uid, meta.st_gid, stat.S_IMODE(meta.st_mode))
            == (0, 0, 0o700)
            and not os.listxattr(directory, follow_symlinks=False),
            'Небезопасный SSD config directory')
    for parent in directory.parents:
        info = parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0
                and not info.st_mode & 0o022
                and not os.listxattr(parent, follow_symlinks=False),
                'Небезопасный родитель SSD config directory')


def check_upload_artifacts(inventory, config_dir):
    root = Path(config_dir)
    override_path = root / 'upload-ssd.compose.json'
    gate_path = root / 'startup-upload.gate'
    contract = upload_contract(inventory)
    if contract is None:
        for path in (override_path, gate_path):
            try:
                path.lstat()
            except FileNotFoundError:
                continue
            raise Refusal('SSD OFF: обнаружен лишний artifact')
        return None
    check_upload_config_directory(config_dir)
    backend, gate = contract
    expected = (json.dumps({'services': {'backend': backend}}, indent=2)
                + '\n').encode('utf-8')
    require(read_upload_artifact(override_path, 0o600) == expected,
            'SSD override не совпадает с inventory')
    require(read_upload_artifact(gate_path, 0o644) == gate.encode('ascii'),
            'SSD startup gate не совпадает с inventory')
    return override_path


def check_prepared_upload(inventory):
    if 'upload' not in inventory:
        return
    upload_contract(inventory)
    disk = inventory['upload']
    binding = check_upload_mount(inventory, disk)
    require(binding == {
        'host_directory': disk['data'],
        'container_path': '/ssd',
        'mount_source': disk['mount_source'],
        'filesystem_root': '/' + UPLOAD_DIRECTORY,
        'filesystem_type': disk['filesystem_type'],
    }, 'Фактическая привязка SSD отличается от inventory')
    check_data_directory(disk['data'], disk, 1001, 65533)
    check_upload_marker(Path(disk['data']))


def check_config(config, inventory):
    config_dir = check_inventory_layout(inventory)
    services = config['services']
    require(config.get('name') not in (None, '', 'homecloud-preview'),
            'Нужен отдельный production project, не Mac preview')
    for name in ('db', 'backend', 'frontend', 'ingress'):
        require(services[name].get('restart') == 'unless-stopped', 'Неверная production restart policy')
        require(not services[name].get('container_name'), 'Fixed container_name запрещён')
    if 'preview-worker' in services:
        import runpy
        preview = runpy.run_path(str(Path(__file__).parents[1] / 'user/update-compatibility.py'))
        try:
            preview['without_preview'](config)
        except ValueError:
            raise Refusal('Неверная граница preview-worker')
    backend = services['backend']
    env = backend['environment']
    contract = upload_contract(inventory)
    upload_mounts = {}
    if contract is None:
        require(env.get('UPLOAD_SSD_ENABLED') == 'false'
                and env.get('UPLOAD_SSD_RECOVERY_MODE') == 'manual',
                'SSD должен оставаться OFF/manual')
        expected_ssd_env = {'UPLOAD_SSD_ENABLED': 'false',
                            'UPLOAD_SSD_RECOVERY_MODE': 'manual'}
    else:
        expected_upload, _ = contract
        expected_ssd_env = expected_upload['environment']
        upload_mounts = {m['target']: m for m in expected_upload['volumes']}
    require({k: v for k, v in env.items() if k.startswith('UPLOAD_SSD_')}
            == expected_ssd_env, 'SSD environment не совпадает с inventory')

    reserved_targets = ('/ssd', '/run/homecloud/startup-upload.gate')
    for service_name, service in services.items():
        if service_name == 'backend':
            continue
        require(not any(k.startswith('UPLOAD_SSD_')
                        for k in service.get('environment', {})),
                'SSD environment разрешён только backend')
        for mount in service.get('volumes', []):
            destination = Path(mount['target'])
            require(not any(destination == Path(target)
                            or Path(target) in destination.parents
                            for target in reserved_targets),
                    'SSD mount разрешён только backend')
            if contract is not None and mount.get('type') == 'bind':
                origin = Path(os.path.normpath(mount['source']))
                protected = (Path(inventory['upload']['mount']),
                             Path(config_dir) / 'startup-upload.gate',
                             Path(config_dir) / 'upload-ssd.compose.json')
                require(not any(origin == path or origin in path.parents
                                or path in origin.parents for path in protected),
                        'SSD source доступен другому сервису')
        if contract is not None:
            require(not service.get('volumes_from'),
                    'SSD volumes_from запрещён')
    require(env.get('STORAGE_PATH') == '/storage' and env.get('NODE_ENV') == 'production',
            'Некорректный storage root/NODE_ENV')
    require(backend.get('user') == '1001:65533', 'Требуется backend UID/GID 1001:65533')
    test_channel = env.get('UPDATE_CHANNEL') == 'test'
    bridge = env.get('UPDATE_INSTALL_BRIDGE_ENABLED') == 'true'
    test_updates = test_channel and bridge
    release_updates = env.get('UPDATE_CHANNEL') == 'release' and bridge
    if bridge:
        require(env.get('UPDATE_CHANNEL') in ('release', 'test'),
                'Update bridge требует явный канал release|test')
    if test_channel:
        require(env.get('UPDATE_INSTALL_BRIDGE_ENABLED') in ('true', 'false'),
                'Неверный TEST update flag')
    # Legacy project TEST uses the operator metadata/candidate
    # protocol. User-installer TEST uses the signed lock protocol.
    legacy_test = test_updates and 'project_root' in inventory
    signed_updates = release_updates or (
        test_updates and not legacy_test
    )

    if bridge:
        require(
            env.get('UPDATE_REQUEST_INBOX')
                == '/run/homecloud-update/inbox' and
            env.get('UPDATE_STATUS_FILE')
                == '/run/homecloud-update/status/current.json',
            'Неверная общая update boundary',
        )

    if legacy_test:
        require(
            'UPDATE_INSTALLED_LOCK_PATH' not in env and
            env.get('UPDATE_INSTALLED_METADATA_PATH')
                == '/run/homecloud-update/status/installed.json' and
            env.get('UPDATE_TEST_CANDIDATE_PATH')
                == '/run/homecloud-update/status/available.json' and
            env.get('UPDATE_GITHUB_TOKEN') == '' and
            env.get('UPDATE_GITHUB_USER') == '',
            'Неверная legacy TEST update boundary',
        )

    if signed_updates:
        require(
            env.get('UPDATE_INSTALLED_LOCK_PATH')
                == '/run/homecloud-update/status/installed-lock.json' and
            bool(env.get('UPDATE_RELEASE_PUBLIC_KEY')) and
            'UPDATE_INSTALLED_METADATA_PATH' not in env and
            'UPDATE_TEST_CANDIDATE_PATH' not in env and
            env.get('UPDATE_GITHUB_TOKEN', '') == '' and
            env.get('UPDATE_GITHUB_USER', '') == '',
            'Неверная signed update boundary',
        )

    for name, target, source in (
        ('backend', '/storage', inventory['hdd']['data']),
        ('db', '/var/lib/postgresql/data', inventory['ssd']['data']),
    ):
        mounts = services[name]['volumes']
        by_target = {mount['target']: mount for mount in mounts}
        extra = {
            '/run/homecloud-update/inbox': ('/var/lib/homecloud-update/inbox', False, 0o770),
            '/run/homecloud-update/status': ('/var/lib/homecloud-update/status', True, 0o750),
        } if name == 'backend' and (test_updates or release_updates) else {}
        optional = upload_mounts if name == 'backend' else {}
        require(len(mounts) == len(optional) + 6 + (1 if name == 'backend' else 0) + len(extra) + (1 if name == 'backend' and 'preview-worker' in services else 0) and len(by_target) == len(mounts) and target in by_target,
                'Неверное число уникальных mount targets')
        data_mount = by_target[target]
        require(data_mount['type'] == 'bind' and data_mount['source'] == source and
                not data_mount.get('read_only', False) and
                data_mount.get('bind', {}).get('create_host_path') is False,
                'Не совпадает SSD/HDD bind mapping')
        require(services[name].get('entrypoint') == ['sh', '/run/homecloud/startup-gate.sh', name],
                'Writer обязан проходить startup gate')
        require(services[name].get('command') == ({'db': ['postgres'], 'backend': ['node', 'dist/main.js']}[name]),
                'Нужна явная штатная команда после override entrypoint')
        expected = {
            '/run/homecloud/startup-gate.sh': str(Path(__file__).with_name('startup-gate.sh').resolve()),
            '/run/homecloud/startup.gate': config_dir + '/startup-' + name + '.gate',
            '/run/homecloud/host-mountinfo': '/proc/1/mountinfo',
            '/run/homecloud/dev': '/dev',
            '/run/homecloud/volume-marker': str(Path(source).parent / ('.homecloud-' + name)),
        }
        if name == 'backend':
            expected['/run/homecloud/maintenance'] = config_dir + '/maintenance'
        require(set(by_target) == set(expected) | {target} | set(extra) | set(optional) | ({'/run/homecloud-preview'} if name == 'backend' and 'preview-worker' in services else set()), 'Неверный набор gate mounts')
        for upload_target, expected_upload_mount in optional.items():
            actual_upload_mount = dict(by_target[upload_target])
            actual_upload_mount.setdefault('read_only', False)
            require(actual_upload_mount == expected_upload_mount,
                    'SSD bind отличается от квалифицированного')
        for gate_target in expected:
            mount = by_target[gate_target]
            require(mount['type'] == 'bind' and
                    os.path.normpath(mount['source']) == expected[mount['target']] and
                    mount.get('read_only') is True and
                    mount.get('bind', {}).get('create_host_path') is False,
                    'Gate mount обязан быть exact readonly без создания source')
        if name == 'backend':
            check_maintenance_directory(config_dir + '/maintenance')
        for extra_target, (source, read_only, mode) in extra.items():
            mount = by_target[extra_target]
            require(mount['type'] == 'bind' and mount['source'] == source and
                    mount.get('read_only', False) is read_only and
                    mount.get('bind', {}).get('create_host_path') is False,
                    'Update mount отличается от квалифицированного')
            check_update_directory(source, mode)
        require(not services[name].get('privileged') and not services[name].get('cap_add') and
                not services[name].get('devices'), 'Gate не требует privileged/devices/cap_add')
    for network in config.get('networks', {}).values():
        require(not network.get('external') and
                str(network.get('name', '')).startswith(config['name'] + '_'),
                'Нужны только project-scoped networks')
    require(not services['frontend'].get('ports') and not backend.get('ports') and
            not services['db'].get('ports'), 'Внутренние ports не должны публиковаться')
    for name in ('backend', 'frontend'):
        image = services[name]['image']
        require((':' in image.rsplit('/', 1)[-1] or '@sha256:' in image) and
                not image.endswith((':dev', ':latest')), 'Нужен отдельный target release tag/digest')
    limits = {'backend': 4 * 1024**3, 'db': 1024**3, 'frontend': 256 * 1024**2, 'ingress': 128 * 1024**2}
    for name, ceiling in limits.items():
        require(0 < int(services[name].get('mem_limit', 0)) <= ceiling, 'Неверный RAM ceiling')


def check_postgres_layout(value):
    pgdata = Path(value)
    require(not (pgdata / 'pg_wal').is_symlink(), 'External pg_wal layout не поддерживается')
    tablespaces = pgdata / 'pg_tblspc'
    require(not tablespaces.is_symlink() and
            (not tablespaces.exists() or not any(tablespaces.iterdir())),
            'External PostgreSQL tablespaces не поддерживаются')


def startup_gate_bytes(role, disk, uid, gid, *, upload_uuid=None):
    # Строгий line format читается без source/eval и на host, и внутри контейнера.
    values = (role, disk['uuid'], disk['mount'], disk['data'], str(uid), str(gid))
    mode = disk.get('identity_mode', 'dedicated')
    require(mode in ('dedicated', 'system-root-lvm') and
            (mode != 'system-root-lvm' or role == 'db'), 'Неверный gate identity mode')
    if upload_uuid is not None:
        require(role == 'backend' and mode == 'dedicated'
                and type(upload_uuid) is str
                and re.fullmatch(r'[A-Za-z0-9-]+', upload_uuid)
                and upload_uuid != disk['uuid'], 'Неверная SSD startup authority')
        values += ('dedicated-upload-on', upload_uuid)
    elif mode != 'dedicated':
        values += (mode,)
    require(all(value and not any(c.isspace() for c in value) for value in values),
            'Пробелы в gate identity/path не поддерживаются')
    return (' '.join(values) + '\n').encode('utf-8')


def check_gate_files(role, disk, uid, gid, config_dir='/etc/homecloud', *, upload_uuid=None):
    expected = startup_gate_bytes(role, disk, uid, gid, upload_uuid=upload_uuid)
    gate = Path(config_dir) / ('startup-' + role + '.gate')
    marker = Path(disk['data']).parent / ('.homecloud-' + role)
    for path, owner, mode in ((gate, (0, 0), 0o644), (marker, (uid, gid), 0o400)):
        require(path.resolve(strict=True) == path and path.is_file(), 'Gate/marker не canonical file')
        meta = path.stat()
        require((meta.st_uid, meta.st_gid, stat.S_IMODE(meta.st_mode)) == (*owner, mode),
                'Неверный owner/mode gate/marker')
    actual = (read_upload_artifact(gate, 0o644) if upload_uuid is not None
              else gate.read_bytes())
    require(actual == expected, 'Gate не совпадает с inventory')
    require(marker.read_text() == f'homecloud-v1 {role} {disk["uuid"]}\n', 'Marker не совпадает с inventory')
    record = json.loads(host_findmnt('--json', '--target', str(marker),
                                '--output', 'TARGET,UUID'))['filesystems']
    require(len(record) == 1 and record[0]['target'] == disk['mount'] and
            record[0]['uuid'] == disk['uuid'], 'Marker не на ожидаемом диске')


def check_legacy_systemd(inventory, legacy_systemd):
    require(not legacy_systemd or 'upload' not in inventory,
            'SSD ON: legacy systemd unit не поддерживается')


# External library host profile v1 (part of the existing signed preflight).
_EXT_KEY = re.compile(r"[a-z0-9][a-z0-9-]{0,62}")
_EXT_UUID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
_EXT_BASE = Path("/mnt/homecloud-external")
_EXT_REGISTRY = Path("/mnt/homecloud-guest-registry")


def _ext_decode(value):
    return re.sub(r"\\(040|011|012|134)", lambda match: chr(int(match.group(1), 8)), value)


def _ext_legacy_mount(path, mountinfo):
    items = []
    for line in mountinfo.splitlines():
        left, right = line.split(" - ", 1)
        fields, fs = left.split(), right.split()
        items.append((_ext_decode(fields[4]), _ext_decode(fields[3]), fs[0], _ext_decode(fs[1]), fields[5].split(","), fs[2].split(",")))
    point = str(path)
    matches = [item for item in items if item[0] == point]
    if len(matches) != 1 or any(item[0].startswith(point + "/") for item in items):
        raise ValueError("A single mount without child mounts is required")
    _, fsroot, kind, source, options, super_options = matches[0]
    if kind not in ("ext4", "xfs") or not source.startswith("/dev/"):
        raise ValueError("Only a local ext4 or XFS mount can be enrolled")
    return fsroot, source, kind, "ro" in options or "ro" in super_options


def _ext_birthday_ns(value):
    match = re.fullmatch(r"(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))? ([+-]\d{4})", value.strip())
    if not match:
        raise ValueError("The kernel did not provide a precise creation timestamp")
    base = datetime.datetime.strptime(match[1] + " " + match[3], "%Y-%m-%d %H:%M:%S %z")
    return int(base.timestamp()) * 1_000_000_000 + int((match[2] or "").ljust(9, "0"))


def _ext_legacy_command(command):
    return subprocess.run(command, env={**os.environ, "LC_ALL": "C"}, check=True,
                          capture_output=True, text=True, timeout=8).stdout.strip()


def _ext_bind(source, target, read_only):
    return {"type": "bind", "source": str(source), "target": target,
            "read_only": read_only, "bind": {"create_host_path": False}}


def plan_external_libraries(sources, writers, mountinfo=None, registry_uuid=None):
    if not 1 <= len(sources) <= 16 or len(writers) != len(set(writers)):
        raise ValueError("Invalid source or writer count")
    entries, mounts, used = [], [], set()
    mountinfo = mountinfo if mountinfo is not None else Path("/proc/self/mountinfo").read_text()
    for spec in sources:
        key, mark, expected_uuid = spec.partition("=")
        if mark != "=" or not _EXT_KEY.fullmatch(key) or not _EXT_UUID.fullmatch(expected_uuid) or key in used:
            raise ValueError("Expected distinct key=filesystem-UUID entries")
        used.add(key)
        path = _EXT_BASE / key
        metadata = path.lstat()
        if path.resolve(strict=True) != path or not stat.S_ISDIR(metadata.st_mode):
            raise ValueError("Expected a canonical operator mount directory")
        fsroot, source, kind, readonly = _ext_legacy_mount(path, mountinfo)
        uuid = _ext_legacy_command(["findmnt", "--noheadings", "--output", "UUID", "--mountpoint", str(path)])
        if uuid.casefold() != expected_uuid.casefold():
            raise ValueError("Mounted filesystem UUID differs from approval")
        if key in writers and readonly:
            raise ValueError("Requested writer is on a read-only mount")
        inode = metadata.st_ino if metadata.st_ino < 2**63 else metadata.st_ino - 2**64
        birth = _ext_birthday_ns(_ext_legacy_command(["stat", "--format", "%w", "--", str(path)]))
        if (path.stat().st_dev, path.stat().st_ino) != (metadata.st_dev, metadata.st_ino):
            raise ValueError("Mount changed during enrollment")
        root = "/external-libraries/" + key
        entries.append(dict(key=key, root=root, source=source, filesystemRoot=fsroot,
                            filesystemType=kind, filesystemUuid=uuid.lower(), device=str(metadata.st_dev),
                            inode=str(inode), birthtimeNs=str(birth)))
        mounts.append(_ext_bind(path, root, True))
        if key in writers:
            mounts.append(_ext_bind(path, "/external-deposits/" + key, False))
    if not set(writers) <= used:
        raise ValueError("Writer key was not enrolled")
    environment = {
        "HOMECLOUD_EXTERNAL_LIBRARY_SOURCES": json.dumps(entries, separators=(",", ":"), ensure_ascii=True),
        "HOMECLOUD_EXTERNAL_LIBRARY_WRITERS": ",".join(sorted(writers)),
    }
    if registry_uuid is not None:
        if not _EXT_UUID.fullmatch(registry_uuid):
            raise ValueError("An exact registry filesystem UUID is required")
        metadata = _EXT_REGISTRY.lstat()
        if (_EXT_REGISTRY.resolve(strict=True) != _EXT_REGISTRY or not stat.S_ISDIR(metadata.st_mode)
                or stat.S_IMODE(metadata.st_mode) != 0o700 or metadata.st_uid != 1001):
            raise ValueError("Expected private registry filesystem owned by backend uid 1001")
        fsroot, _, _, readonly = _ext_legacy_mount(_EXT_REGISTRY, mountinfo)
        if readonly or fsroot != "/" or any(entry["device"] == str(metadata.st_dev) for entry in entries):
            raise ValueError("Guest registry needs its own writable local filesystem")
        actual = _ext_legacy_command(["findmnt", "--noheadings", "--output", "UUID", "--mountpoint", str(_EXT_REGISTRY)])
        if actual.casefold() != registry_uuid.casefold():
            raise ValueError("Guest registry filesystem UUID differs from approval")
        birth = _ext_birthday_ns(_ext_legacy_command(["stat", "--format", "%w", "--", str(_EXT_REGISTRY)]))
        current = _EXT_REGISTRY.stat()
        if (current.st_dev, current.st_ino) != (metadata.st_dev, metadata.st_ino) or birth <= 0:
            raise ValueError("Guest registry changed during enrollment")
        environment["HOMECLOUD_EXTERNAL_LINK_REGISTRY"] = json.dumps({
            "device": str(metadata.st_dev), "inode": str(metadata.st_ino), "birthtimeNs": str(birth),
        }, separators=(",", ":"))
        mounts.append(_ext_bind(_EXT_REGISTRY, "/external-link-registry", False))
    return {"services": {"backend": {"environment": environment, "volumes": mounts}}}



# Signed host qualification. The disposable CLI below is not an enrollment
# authority and its output is never accepted by the update worker.
_EXT_PROFILE_MAX = 16 * 1024
_EXT_SOURCE_FIELDS = {"filesystemUuid", "filesystemRoot", "filesystemType", "inode", "birthtimeNs"}


def _ext_canonical_path(value, *, root=False):
    if (not isinstance(value, str) or not value.startswith("/") or value.startswith("//")
            or value != os.path.normpath(value) or (value == "/" and not root)
            or any(ord(char) < 32 or ord(char) == 127 or 0xD800 <= ord(char) <= 0xDFFF
                   or char == "\\" for char in value)):
        raise ValueError("Noncanonical external library path")
    return Path(value)


def _ext_open(path, *, profile=False):
    """Anchor every component; only the terminal mount may be user-owned."""
    path = _ext_canonical_path(str(path))
    directory = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open("/", directory)
    try:
        for index, name in enumerate(path.parts[1:]):
            parent = os.fstat(fd)
            if parent.st_uid != 0 or parent.st_mode & 0o022:
                raise ValueError("Untrusted external library path ancestry")
            last = index == len(path.parts) - 2
            flags = (os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
                     if last and profile else directory)
            child = os.open(name, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def _ext_profile_stat(info):
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o7022
            or info.st_nlink != 1 or not 1 <= info.st_size <= _EXT_PROFILE_MAX):
        raise ValueError("Untrusted external library profile")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _ext_read_profile(path):
    try:
        fd = _ext_open(path, profile=True)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as stream:
        original = _ext_profile_stat(os.fstat(fd))
        raw = stream.read(_EXT_PROFILE_MAX + 1)
        if len(raw) != original[2] or _ext_profile_stat(os.fstat(fd)) != original:
            raise ValueError("External library profile changed while reading")
        current = _ext_open(path, profile=True)
        try:
            if _ext_profile_stat(os.fstat(current)) != original:
                raise ValueError("External library profile replaced while reading")
        finally:
            os.close(current)
    return raw


def _ext_json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate external library profile field")
        result[key] = value
    return result


def _ext_identity(record, *, library=True):
    fields = _EXT_SOURCE_FIELDS | ({"key"} if library else set())
    if not isinstance(record, dict) or set(record) != fields:
        raise ValueError("Invalid external library identity fields")
    if library and (not isinstance(record["key"], str) or not _EXT_KEY.fullmatch(record["key"])):
        raise ValueError("Invalid external library key")
    uuid = record["filesystemUuid"]
    if not isinstance(uuid, str) or not _EXT_UUID.fullmatch(uuid) or uuid != uuid.lower():
        raise ValueError("Expected a canonical filesystem UUID")
    if (not isinstance(record["filesystemRoot"], str)
            or len(record["filesystemRoot"]) > 255
            or record["filesystemType"] not in ("ext4", "xfs")):
        raise ValueError("Invalid local filesystem identity")
    _ext_canonical_path(record["filesystemRoot"], root=True)
    if not library and record["filesystemRoot"] != "/":
        raise ValueError("Guest registry must be the filesystem root")
    for field, low, high, pattern in (
            ("inode", -2**63, 2**63 - 1, r"-?[1-9][0-9]{0,18}"),
            ("birthtimeNs", 1, 2**63 - 1, r"[1-9][0-9]{0,18}")):
        value = record[field]
        if not isinstance(value, str) or not re.fullmatch(pattern, value) or not low <= int(value) <= high:
            raise ValueError("Expected a canonical bounded directory identity")
    if not library and int(record["inode"]) < 1:
        raise ValueError("Invalid guest registry inode")
    return record


def _ext_parse_profile(raw):
    try:
        parsed = json.loads(raw.decode("utf-8"), object_pairs_hook=_ext_json_object)
    except (UnicodeError, RecursionError, ValueError):
        raise ValueError("Invalid external library profile JSON") from None
    if (not isinstance(parsed, dict) or set(parsed) != {"version", "sources", "writers", "guestRegistry"}
            or type(parsed["version"]) is not int or parsed["version"] != 1
            or not isinstance(parsed["sources"], list) or not 1 <= len(parsed["sources"]) <= 16
            or not isinstance(parsed["writers"], list) or len(parsed["writers"]) > 16):
        raise ValueError("Invalid external library profile shape")
    sources = {}
    for raw_source in parsed["sources"]:
        source = _ext_identity(raw_source)
        if source["key"] in sources:
            raise ValueError("Duplicate external library key")
        sources[source["key"]] = source
    writers = set()
    for key in parsed["writers"]:
        if not isinstance(key, str) or key not in sources or key in writers:
            raise ValueError("Writer must be a distinct approved library key")
        writers.add(key)
    registry = parsed["guestRegistry"]
    if registry is not None:
        registry = _ext_identity(registry, library=False)
    uuids = [item["filesystemUuid"] for item in sources.values()]
    if registry is not None:
        uuids.append(registry["filesystemUuid"])
    if len(set(uuids)) != len(uuids):
        raise ValueError("External libraries and registry require independent UUIDs")
    return sources, writers, registry


def plan_external_recovery_replacement(old_profile, desired_profile, *, key,
                                       expected_old_profile_sha256, expected_original_source_sha256):
    """Compare separately authorized declarations without mounting the old disk.

    Read-only input to a future cutover, not permission to change approvals,
    publish an overlay, or stop/start a writer. Actual live registry and every
    non-target source, and the fresh target backing extent, still require
    independent signed physical qualification under both operation locks.
    """
    if (type(key) is not str or not _EXT_KEY.fullmatch(key)
            or not all(type(raw) is bytes and 0 < len(raw) <= 16384
                       for raw in (old_profile,desired_profile))
            or not all(type(digest) is str and re.fullmatch(r"[a-f0-9]{64}",digest)
                       for digest in (expected_old_profile_sha256,expected_original_source_sha256))):
        raise ValueError("Invalid replacement profile selection")
    prior = hashlib.sha256(old_profile).hexdigest()
    desired = hashlib.sha256(desired_profile).hexdigest()
    if prior != expected_old_profile_sha256 or prior == desired:
        raise ValueError("Replacement is not bound to the exact historical approval")

    original,writers,registry = _ext_parse_profile(old_profile)
    proposed,next_writers,next_registry = _ext_parse_profile(desired_profile)
    if (key not in original or set(original) != set(proposed)
            or writers != next_writers or registry != next_registry
            or any(original[name] != proposed[name] for name in original if name != key)):
        raise ValueError("Replacement changes unrelated libraries, writers or guest registry")
    old,new = original[key].copy(),proposed[key].copy()
    old_identity = json.dumps(old,sort_keys=True,separators=(",",":"),ensure_ascii=True).encode("ascii")
    if hashlib.sha256(old_identity).hexdigest() != expected_original_source_sha256:
        raise ValueError("Replacement differs from selected independent source backup")
    if old["filesystemUuid"] == new["filesystemUuid"] or new["filesystemRoot"] != "/":
        raise ValueError("Replacement requires a distinct full filesystem")
    del old["key"]
    del new["key"]
    return {"source_key":key,"old_profile_sha256":prior,"desired_profile_sha256":desired,
            "old_source":old,"new_source":new}


def _ext_mountinfo():
    return Path("/proc/self/mountinfo").read_text(encoding="utf-8", errors="surrogateescape")


def _ext_mount(path, mountinfo):
    fsroot, source, kind, readonly = _ext_legacy_mount(path, mountinfo)
    if (len(source) > 255 or not re.fullmatch(r"/dev/[A-Za-z0-9_./+-]+", source)
            or _ext_canonical_path(source) == Path("/dev")):
        raise ValueError("Invalid external library block-device name")
    _ext_canonical_path(fsroot, root=True)
    for line in mountinfo.splitlines():
        fields = line.split(" - ", 1)[0].split()
        if _ext_decode(fields[4]) == str(path):
            dev = re.fullmatch(r"([0-9]+):([0-9]+)", fields[2])
            if not dev:
                raise ValueError("Unable to identify external library block device")
            return int(fields[0]), os.makedev(int(dev[1]), int(dev[2])), fsroot, kind, source, readonly
    raise ValueError("External library mount missing")


def _ext_command(args, *, pass_fds=()):
    return subprocess.run(args, env={"LC_ALL": "C", "TZ": "UTC", "PATH": "/usr/sbin:/usr/bin"},
                          check=True, capture_output=True, text=True, timeout=8,
                          pass_fds=pass_fds).stdout


def _ext_uuid_devices():
    rows = json.loads(_ext_command(["/usr/bin/lsblk", "--json", "--list",
                                    "--output", "MAJ:MIN,UUID"]))["blockdevices"]
    result = {}
    for row in rows:
        uuid = row["uuid"]
        if uuid is None or not _EXT_UUID.fullmatch(uuid):
            continue
        major, minor = row["maj:min"].split(":")
        result.setdefault(uuid.lower(), set()).add(os.makedev(int(major), int(minor)))
    return result


def _ext_mount_fd_info(fd, mount):
    info = os.fstat(fd)
    ids = re.findall(r"^mnt_id:\s*([0-9]+)$",
                     Path(f"/proc/self/fdinfo/{fd}").read_text(), re.MULTILINE)
    source = os.stat(mount[4])
    if (not stat.S_ISDIR(info.st_mode) or ids != [str(mount[0])] or info.st_dev != mount[1]
            or not stat.S_ISBLK(source.st_mode) or source.st_rdev != info.st_dev):
        raise ValueError("External library mount descriptor does not match the device")
    return info


def _ext_observe(path, mount, *, registry=False):
    fd = _ext_open(path)
    try:
        info = _ext_mount_fd_info(fd, mount)
        if registry and (stat.S_IMODE(info.st_mode) != 0o700 or info.st_uid != 1001):
            raise ValueError("Expected private guest registry owned by backend uid 1001")
        birth = _ext_birthday_ns(_ext_command(
            ["/usr/bin/stat", "-L", "--format", "%w", "--", f"/proc/self/fd/{fd}"],
            pass_fds=(fd,)))
        inode = info.st_ino if info.st_ino < 2**63 else info.st_ino - 2**64
        if inode == 0 or birth < 1:
            raise ValueError("External library filesystem lacks a persistent directory identity")
        return info.st_dev, inode, birth
    finally:
        os.close(fd)


def _ext_protected_devices(paths):
    devices = {os.stat("/").st_dev}
    for path in paths:
        current = path
        while True:
            try:
                devices.add(current.stat().st_dev)
                break
            except FileNotFoundError:
                if current == current.parent:
                    raise
                current = current.parent
    return devices


def qualify_external_profile(profile, *, protected_paths=()):
    """Derive a deterministic backend-only Compose override or None when absent.

    Inputs are host-local operator approvals. Call under the deployment lock;
    never pass a received Compose override nor cached observation to this API.
    """
    profile = _ext_canonical_path(str(profile))
    raw = _ext_read_profile(profile)
    if raw is None:
        return None
    return _ext_qualify_external_profile(profile,raw,protected_paths)


def _ext_qualify_external_profile(profile, raw, protected_paths, *, staged_target=None):
    sources, writers, registry = _ext_parse_profile(raw)
    protected = tuple(_ext_canonical_path(str(path), root=True) for path in protected_paths)
    protected += tuple(path.resolve() for path in protected) + (profile,)
    devices = _ext_protected_devices(protected)
    mountinfo = _ext_mountinfo()
    uuid_devices = _ext_uuid_devices()
    observations = []
    entries, mounts, environment = [], [], {}

    def qualify(path, identity, *, writable, registry=False):
        for other in protected:
            if other != Path("/") and (path == other or path in other.parents or other in path.parents):
                raise ValueError("External library overlaps an internal deployment path")
        mount = _ext_mount(path, mountinfo)
        _, device, fsroot, kind, source, readonly = mount
        if (device in devices or uuid_devices.get(identity["filesystemUuid"]) != {device}
                or fsroot != identity["filesystemRoot"] or kind != identity["filesystemType"]
                or (writable and readonly)):
            raise ValueError("Mounted external library differs from the independent approval")
        observed = _ext_observe(path, mount, registry=registry)
        if observed != (device, int(identity["inode"]), int(identity["birthtimeNs"])):
            raise ValueError("Mounted external library directory identity differs from approval")
        devices.add(device)
        observations.append((path, mount, registry, observed))
        return observed, source

    for key, identity in sorted(sources.items()):
        host = _EXT_BASE / key
        root = "/external-libraries/" + key
        observed_path = staged_target[1] if staged_target is not None and key == staged_target[0] else host
        (device, inode, birth), source = qualify(observed_path, identity, writable=key in writers)
        entries.append(dict(key=key, root=root, source=source,
                            filesystemRoot=identity["filesystemRoot"],
                            filesystemType=identity["filesystemType"],
                            filesystemUuid=identity["filesystemUuid"],
                            device=str(device), inode=str(inode), birthtimeNs=str(birth)))
        mounts.append(_ext_bind(host, root, True))
        if key in writers:
            mounts.append(_ext_bind(host, "/external-deposits/" + key, False))

    serialized = json.dumps(entries, separators=(",", ":"), ensure_ascii=True)
    if len(serialized) > 16 * 1024:
        raise ValueError("External library enrollment exceeds the backend budget")
    environment["HOMECLOUD_EXTERNAL_LIBRARY_SOURCES"] = serialized
    environment["HOMECLOUD_EXTERNAL_LIBRARY_WRITERS"] = ",".join(sorted(writers))
    if registry is not None:
        (device, inode, birth), _ = qualify(_EXT_REGISTRY, registry, writable=True, registry=True)
        environment["HOMECLOUD_EXTERNAL_LINK_REGISTRY"] = json.dumps(
            dict(device=str(device), inode=str(inode), birthtimeNs=str(birth)), separators=(",", ":"))
        mounts.append(_ext_bind(_EXT_REGISTRY, "/external-link-registry", False))

    current = _ext_mountinfo()
    current_uuids = _ext_uuid_devices()
    approved_uuids = [item["filesystemUuid"] for item in sources.values()]
    if registry is not None:
        approved_uuids.append(registry["filesystemUuid"])
    if any(current_uuids.get(uuid) != uuid_devices[uuid] for uuid in approved_uuids):
        raise ValueError("External library UUID mapping changed during qualification")
    for path, mount, registry_flag, known in observations:
        if _ext_mount(path, current) != mount or _ext_observe(path, mount, registry=registry_flag) != known:
            raise ValueError("External library mount changed during qualification")
    if _ext_read_profile(profile) != raw:
        raise ValueError("External library approval changed during qualification")
    return {"services": {"backend": {"environment": environment, "volumes": mounts}}}




# Additive NFS RO host profile v2. Keep the v1 file, renderer and its exact
# authority bytes unchanged when no NFS profile is present.
EXTERNAL_NFS_PROFILE_PROTOCOL = "external-nfs-readonly-v2"
_EXT_NFS_FIELDS = {"version", "kind", "key", "server", "exportPath", "filesystemRoot",
                   "minor", "security", "rootHandleSha256", "markerSha256"}
_EXT_NFS_ENV = "HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES"
_EXT_NFS_PROBE_LOCK = "external-nfs-probe.lock"


def _ext_nfs_path(value):
    return (type(value) is str and len(value) <= 255
            and re.fullmatch(r"/(?:[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*)?", value)
            and not any(part in (".", "..") for part in value.split("/")))


def _ext_nfs_source(raw):
    import ipaddress
    if (type(raw) is not dict or set(raw) != _EXT_NFS_FIELDS
            or type(raw["version"]) is not int or raw["version"] != 2
            or raw["kind"] != "nfs4-readonly" or type(raw["minor"]) is not int or raw["minor"] != 2
            or raw["security"] != "sys" or type(raw["key"]) is not str or not _EXT_KEY.fullmatch(raw["key"])
            or type(raw["server"]) is not str or not _ext_nfs_path(raw["exportPath"])
            or not _ext_nfs_path(raw["filesystemRoot"])
            or any(type(raw[field]) is not str or not re.fullmatch(r"[a-f0-9]{64}", raw[field])
                   for field in ("rootHandleSha256", "markerSha256"))):
        raise ValueError("Invalid NFS read-only profile source")
    try:
        address = ipaddress.IPv4Address(raw["server"])
    except ipaddress.AddressValueError:
        raise ValueError("Expected a canonical NFS IPv4 endpoint") from None
    if str(address) != raw["server"] or address.packed[0] in (0, 127) or address.packed[0] >= 224:
        raise ValueError("Expected an operator-enrolled NFS unicast endpoint")
    return dict(raw)


def _ext_parse_nfs_profile(raw):
    if type(raw) is not bytes or not 1 <= len(raw) <= _EXT_PROFILE_MAX:
        raise ValueError("Invalid NFS profile size")
    try:
        parsed = json.loads(raw.decode("utf-8"), object_pairs_hook=_ext_json_object)
    except (UnicodeError, RecursionError, ValueError):
        raise ValueError("Invalid NFS read-only profile JSON") from None
    if (type(parsed) is not dict or set(parsed) != {"version", "sources"}
            or type(parsed["version"]) is not int or parsed["version"] != 2
            or type(parsed["sources"]) is not list or not 1 <= len(parsed["sources"]) <= 16):
        raise ValueError("Invalid NFS read-only profile shape")
    sources = {}
    for value in parsed["sources"]:
        item = _ext_nfs_source(value)
        if item["key"] in sources:
            raise ValueError("Duplicate NFS library key")
        for prior in sources.values():
            if item["markerSha256"] == prior["markerSha256"]:
                raise ValueError("Duplicate NFS source marker")
            if item["server"] == prior["server"]:
                a, b = item["exportPath"], prior["exportPath"]
                if (a == b or a.startswith(b.rstrip("/")+"/") or b.startswith(a.rstrip("/")+"/")
                        or item["rootHandleSha256"] == prior["rootHandleSha256"]):
                    raise ValueError("Overlapping NFS server exports")
        sources[item["key"]] = item
    return sources


def _ext_nfs_options(text):
    result = {}
    for token in text.split(","):
        key, sep, value = token.partition("=")
        if not key or key in result or (sep and not value):
            raise ValueError("Ambiguous NFS mount options")
        result[key] = value if sep else True
    return result


def _ext_nfs_mount_contract(wrapper, source, mountinfo, *, base, vfs_mode, super_mode):
    """Only the LOCAL kernel mount table; no remote stat/open here."""
    wrapper = _ext_canonical_path(str(wrapper))
    if wrapper != base / source["key"] or type(mountinfo) is not str or len(mountinfo.encode("utf-8","surrogateescape")) > 256*1024:
        raise ValueError("Invalid NFS wrapper mount context")
    export = wrapper / "export"
    ancestors = set()
    observed = None
    for line in mountinfo.splitlines():
        left, right = line.split(" - ", 1)
        fields, fs = left.split(), right.split()
        if len(fields) < 6 or len(fs) != 3:
            raise ValueError("Invalid mount table")
        point = Path(_ext_decode(fields[4]))
        if point == wrapper or point in wrapper.parents:
            # Never open even a wrapper whose ancestry became network backed.
            if (point in ancestors or fs[0] not in ("ext4", "xfs")
                    or not _ext_decode(fs[1]).startswith("/dev/")):
                raise ValueError("NFS wrapper must have local, unstacked ancestry")
            ancestors.add(point)
        elif wrapper in point.parents:
            if point != export or observed is not None:
                raise ValueError("NFS wrapper includes an unexpected or stacked child mount")
            mount, superblock = _ext_nfs_options(fields[5]), _ext_nfs_options(fs[2])
            if (fs[0] != "nfs4" or _ext_decode(fs[1]) != source["server"] + ":" + source["exportPath"]
                    or _ext_decode(fields[3]) != source["filesystemRoot"]
                    or any(mount.get(flag) is not True for flag in (vfs_mode,"nosuid","nodev","noexec"))
                    or ("rw" if vfs_mode == "ro" else "ro") in mount
                    or superblock.get(super_mode) is not True
                    or ("rw" if super_mode == "ro" else "ro") in superblock or superblock.get("hard") is not True
                    or superblock.get("vers") != "4.2" or superblock.get("proto") != "tcp"
                    or superblock.get("sec") != "sys" or superblock.get("addr") != source["server"]
                    or superblock.get("lookupcache") != "none"
                    or any(flag in mount or flag in superblock for flag in ("soft","softerr","softreval","nocto"))):
                raise ValueError("NFS mount does not match the read-only approval")
            dev = re.fullmatch(r"(0|[1-9][0-9]{0,9}):(0|[1-9][0-9]{0,9})", fields[2])
            if (not dev or not re.fullmatch(r"[1-9][0-9]{0,19}", fields[0]) or int(fields[0]) >= 2**64
                    or any(int(part) >= 2**32 for part in dev.groups())):
                raise ValueError("Invalid NFS runtime mount identity")
            observed = {"mountId": fields[0], "devMajor": dev[1], "devMinor": dev[2]}
    if Path("/") not in ancestors:
        raise ValueError("NFS wrapper root mount unavailable")
    # Absence is an offline source, not permission to read the underlay.
    return observed


def _ext_nfs_mount(wrapper, source, mountinfo):
    return _ext_nfs_mount_contract(wrapper, source, mountinfo, base=_EXT_BASE,
                                   vfs_mode="ro", super_mode="ro")


# The Python program is embedded in the signed preflight bytes (not executed
# from a mutable path). The only inherited descriptor is a root-owned local
# lock. It cannot be released by a parent timeout while a hard NFS wait lives.
_EXT_NFS_PROBE_COMMON = r'''
import ctypes as C
import hashlib
import json
import os
import stat
import struct
import sys

libc=C.CDLL(None,use_errno=True)
libc.syscall.restype=C.c_long
AT_EMPTY_PATH=0x1000
AT_STATX_FORCE_SYNC=0x2000
MASK=0x12c7
SAFE=0x08|0x04|0x02 # BENEATH, NO_SYMLINKS, NO_MAGICLINKS
NO_XDEV=0x01

class Times(C.Structure):
    _fields_=[('sec',C.c_int64),('nsec',C.c_uint32),('_reserved',C.c_int32)]
class Statx(C.Structure):
    _fields_=[('mask',C.c_uint32),('blksize',C.c_uint32),('attributes',C.c_uint64),
              ('nlink',C.c_uint32),('uid',C.c_uint32),('gid',C.c_uint32),('mode',C.c_uint16),('_pad',C.c_uint16),
              ('ino',C.c_uint64),('size',C.c_uint64),('blocks',C.c_uint64),('attributes_mask',C.c_uint64),
              ('atime',Times),('btime',Times),('ctime',Times),('mtime',Times),
              ('rdev_major',C.c_uint32),('rdev_minor',C.c_uint32),('dev_major',C.c_uint32),('dev_minor',C.c_uint32),
              ('mnt_id',C.c_uint64),('_align',C.c_uint32*2),('_spare',C.c_uint64*12)]
class Handle(C.Structure):
    _fields_=[('length',C.c_uint32),('type',C.c_int32),('bytes',C.c_ubyte*128)]
class OpenHow(C.Structure):
    _fields_=[('flags',C.c_uint64),('mode',C.c_uint64),('resolve',C.c_uint64)]


def require(ok):
    if not ok: raise ValueError('NFS proof refused')

def check_privilege():
    require(os.getuid()==os.geteuid()==1001 and os.getgid()==os.getegid()==65533 and not os.getgroups())
    require(libc.prctl(38,1,0,0,0)==0) # PR_SET_NO_NEW_PRIVS
    with open('/proc/self/status',encoding='ascii') as f:
        fields=dict(line.split(':',1) for line in f if ':' in line)
    require(all(int(fields[name].strip(),16)==0 for name in ('CapEff','CapPrm','CapAmb'))
            and fields['NoNewPrivs'].strip()=='1')

def fs_type(fd):
    buffer=C.create_string_buffer(256)
    require(libc.fstatfs(fd,C.byref(buffer))==0)
    return C.c_long.from_buffer(buffer).value

def wrapper_fd(path):
    # This entire walk is in the bounded subprocess, even if a concurrent
    # privileged mount change makes a formerly local path network-backed.
    flags=os.O_PATH|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC
    fd=os.open('/',flags)
    try:
        for part in path.split('/')[1:]:
            before=os.fstat(fd)
            require(before.st_uid==0 and not before.st_mode&0o022 and stat.S_ISDIR(before.st_mode))
            child=os.open(part,flags,dir_fd=fd)
            os.close(fd);fd=child
        info=os.fstat(fd)
        require(info.st_uid==0 and not info.st_mode&0o022 and stat.S_ISDIR(info.st_mode)
                and fs_type(fd) in (0xef53,0x58465342)) # ext4/XFS local wrapper
        listed=os.open('.',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=fd)
        try:
            again=os.fstat(listed)
            require((again.st_dev,again.st_ino)==(info.st_dev,info.st_ino) and os.listdir(listed)==['export'])
        finally:os.close(listed)
        return fd
    except BaseException:
        os.close(fd);raise

def safe_open(fd,key,flags,resolve):
    require(os.uname().machine in ('x86_64','aarch64'))
    how=OpenHow(flags,0,resolve)
    result=libc.syscall(437,fd,key.encode('utf-8'),C.byref(how),C.c_size_t(C.sizeof(how)))
    require(result>=0);return int(result)

def snapshot(fd,kind,expected):
    require(C.sizeof(Statx)==256 and Statx.mnt_id.offset==144 and C.sizeof(Handle)==136)
    require(fs_type(fd)==0x6969 and os.fstatvfs(fd).f_flag&os.ST_RDONLY)
    value=Statx()
    require(libc.statx(fd,C.c_char_p(b''),AT_EMPTY_PATH|AT_STATX_FORCE_SYNC,MASK,C.byref(value))==0 and value.mask&MASK==MASK)
    require((stat.S_ISDIR(value.mode) if kind=='directory' else stat.S_ISREG(value.mode) and value.nlink==1))
    require({'mountId':str(value.mnt_id),'devMajor':str(value.dev_major),'devMinor':str(value.dev_minor)}==expected)
    h=Handle(length=128);mount=C.c_int()
    require(libc.name_to_handle_at(fd,C.c_char_p(b''),C.byref(h),C.byref(mount),AT_EMPTY_PATH)==0
            and 1<=h.length<=128 and mount.value>0 and mount.value==value.mnt_id)
    handle=hashlib.sha256(b'nfs-fh-v1\0'+struct.pack('>i',h.type)+bytes(h.bytes[:h.length])).hexdigest()
    return (handle,value.size,value.mode,value.nlink,value.mtime.sec,value.mtime.nsec,value.ctime.sec,value.ctime.nsec)

def marker_proof(root,source,expected):
    anchor=safe_open(root,'.homecloud-nfs-source',os.O_PATH|os.O_CLOEXEC,SAFE|NO_XDEV)
    try:
        marker_before=snapshot(anchor,'file',expected)
        require(1<=marker_before[1]<=128)
        proc=os.open('/proc/self/fd',os.O_RDONLY|os.O_DIRECTORY|os.O_CLOEXEC)
        try:
            require(fs_type(proc)==0x9fa0) # PROC_SUPER_MAGIC
            marker=os.open(str(anchor),os.O_RDONLY|os.O_NONBLOCK|os.O_CLOEXEC,dir_fd=proc)
            try:
                require(snapshot(marker,'file',expected)==marker_before)
                data=os.pread(marker,marker_before[1],0)
                require(len(data)==marker_before[1] and hashlib.sha256(data).hexdigest()==source['markerSha256']
                        and snapshot(marker,'file',expected)==marker_before)
                return marker_before
            finally:os.close(marker)
        finally:os.close(proc)
    finally:os.close(anchor)

def physical_probe(wrapper,source,expected,*,observe=False):
    root=safe_open(wrapper,'export',os.O_RDONLY|os.O_DIRECTORY|os.O_CLOEXEC,SAFE)
    try:
        before=snapshot(root,'directory',expected)
        require(observe or before[0]==source['rootHandleSha256'])
        marker_before=marker_proof(root,source,expected)
        # Do not accept unchanged bytes of a now-hidden marker descriptor.
        require(marker_proof(root,source,expected)==marker_before)
        visible=safe_open(root,'.homecloud-nfs-source',os.O_PATH|os.O_CLOEXEC,SAFE|NO_XDEV)
        try:require(snapshot(visible,'file',expected)==marker_before)
        finally:os.close(visible)
        require(snapshot(root,'directory',expected)[0]==before[0])
        return before[0],marker_before
    finally:os.close(root)

def wrapper_signature(fd):
    info=os.fstat(fd)
    with open('/proc/self/fdinfo/'+str(fd),encoding='ascii') as f:
        ids=[line.split(':',1)[1].strip() for line in f if line.startswith('mnt_id:')]
    require(len(ids)==1 and ids[0].isdigit() and int(ids[0])>0)
    return info.st_dev,info.st_ino,info.st_mode,ids[0]

def main():
    check_privilege()
    request=json.loads(sys.argv[1])
    path=request['wrapper']
    wrapper=wrapper_fd(path)
    try:
        authority=wrapper_signature(wrapper)
        expected=request['physicalMount']
        observe=request.get('observe',False)
        require(type(observe) is bool and (not observe or expected is not None
                and request['source']['rootHandleSha256']=='0'*64))
        def prove(fd):
            if observe:return physical_probe(fd,request['source'],expected,observe=True)
            return physical_probe(fd,request['source'],expected)
        proof=prove(wrapper) if expected is not None else None
        # A mount table may retain a hidden lower row after ancestor shadowing.
        # Re-open the absolute wrapper, not just the previously held descriptor.
        fresh=wrapper_fd(path)
        try:
            require(wrapper_signature(fresh)==authority)
            if expected is not None:
                require(prove(fresh)==proof)
        finally:os.close(fresh)
        visible=wrapper_fd(path)
        try:
            require(wrapper_signature(visible)==authority)
            if expected is not None:
                root=safe_open(visible,'export',os.O_RDONLY|os.O_DIRECTORY|os.O_CLOEXEC,SAFE)
                try:require(snapshot(root,'directory',expected)[0]==proof[0])
                finally:os.close(root)
        finally:os.close(visible)
    finally:os.close(wrapper)
    sys.stdout.write(('NFS_OBSERVATION '+proof[0] if observe else 'NFS_PROBE_OK')+'\n')

'''
_EXT_NFS_PROBE_PROGRAM=_EXT_NFS_PROBE_COMMON+r'''try:main()
except Exception:sys.exit(2)
'''
# Same signed bounded child, FD/wrapper helpers and interprocess host lock;
# v3 adds paired VFS modes and enrollment-only private capability proof.
_EXT_APPEND_PROBE_COMMON=_EXT_NFS_PROBE_COMMON+r'''
import contextlib
import errno

APPEND_MASK=0x12df # type,mode,nlink,UID,GID,size,mtime,ctime,mount_id

def append_snapshot(fd,kind,expected,reader):
    require(C.sizeof(Statx)==256 and Statx.mnt_id.offset==144 and C.sizeof(Handle)==136)
    require(fs_type(fd)==0x6969 and bool(os.fstatvfs(fd).f_flag&os.ST_RDONLY)==reader)
    value=Statx()
    require(libc.statx(fd,C.c_char_p(b''),AT_EMPTY_PATH|AT_STATX_FORCE_SYNC,APPEND_MASK,C.byref(value))==0
            and value.mask&APPEND_MASK==APPEND_MASK)
    require(stat.S_ISDIR(value.mode) if kind=='directory' else stat.S_ISREG(value.mode) and value.nlink>=1)
    require({'mountId':str(value.mnt_id),'devMajor':str(value.dev_major),'devMinor':str(value.dev_minor)}==expected)
    h=Handle(length=128);mount=C.c_int()
    require(libc.name_to_handle_at(fd,C.c_char_p(b''),C.byref(h),C.byref(mount),AT_EMPTY_PATH)==0
            and 1<=h.length<=128 and mount.value>0 and mount.value==value.mnt_id)
    handle=hashlib.sha256(b'nfs-fh-v1\0'+struct.pack('>i',h.type)+bytes(h.bytes[:h.length])).hexdigest()
    return (handle,value.size,value.mode,value.nlink,value.uid,value.gid,value.mtime.sec,value.mtime.nsec,value.ctime.sec,value.ctime.nsec)

def append_marker(root,source,expected,reader):
    anchor=safe_open(root,'.homecloud-nfs-source',os.O_PATH|os.O_CLOEXEC,SAFE|NO_XDEV)
    with contextlib.ExitStack() as stack:
        stack.callback(os.close,anchor)
        m=append_snapshot(anchor,'file',expected,reader)
        require(m[0]==source['markerHandleSha256'] and m[3]==1 and 1<=m[1]<=128)
        proc=os.open('/proc/self/fd',os.O_RDONLY|os.O_DIRECTORY|os.O_CLOEXEC);stack.callback(os.close,proc)
        require(fs_type(proc)==0x9fa0)
        fd=os.open(str(anchor),os.O_RDONLY|os.O_NONBLOCK|os.O_CLOEXEC,dir_fd=proc);stack.callback(os.close,fd)
        require(append_snapshot(fd,'file',expected,reader)==m)
        data=os.pread(fd,m[1],0)
        require(len(data)==m[1] and hashlib.sha256(data).hexdigest()==source['markerSha256']
                and append_snapshot(fd,'file',expected,reader)==m)
        return m

def append_directory(root,name,fh,expected,reader,private):
    fd=safe_open(root,name,os.O_RDONLY|os.O_DIRECTORY|os.O_CLOEXEC,SAFE|NO_XDEV)
    try:
        s=append_snapshot(fd,'directory',expected,reader)
        require(s[0]==fh and s[4:6]==(1001,65533))
        require(stat.S_IMODE(s[2])==0o700 if private else not (s[2]&0o022))
        return fd
    except BaseException:os.close(fd);raise

def append_capability_probe(stage,target,expected):
    # Explicit enrollment only. Scratch objects exclusively in PRIVATE service
    # staging, never a user final path. Lost/ambiguous ownership leaves scratch
    # quarantined and enrollment refuses; absolutely no rename fallback.
    token=os.urandom(16).hex()
    a,b,c=['hc-probe-'+token+suffix for suffix in ('-a','-b','-c')]
    original=b'homecloud append qualification '+token.encode('ascii')
    sentinel=b'non-clobber sentinel '+token.encode('ascii')
    def create(name,data):
        how=OpenHow(os.O_RDWR|os.O_CREAT|os.O_EXCL|os.O_CLOEXEC,0o600,SAFE|NO_XDEV)
        fd=libc.syscall(437,stage,name.encode('ascii'),C.byref(how),C.c_size_t(C.sizeof(how)))
        require(fd>=0);fd=int(fd)
        try:
            require(os.write(fd,data)==len(data));os.fsync(fd)
            s=append_snapshot(fd,'file',expected,False)
            require(s[1]==len(data) and s[3]==1 and s[4:6]==(1001,65533) and stat.S_IMODE(s[2])==0o600
                    and os.pread(fd,len(data),0)==data)
            return fd,s[0]
        except BaseException:os.close(fd);raise
    with contextlib.ExitStack() as stack:
        first,fh=create(a,original);stack.callback(os.close,first)
        other,other_fh=create(c,sentinel);stack.callback(os.close,other)
        require(fh!=other_fh)
        os.fsync(stage);os.fsync(target)
        proc=os.open('/proc/self/fd',os.O_RDONLY|os.O_DIRECTORY|os.O_CLOEXEC);stack.callback(os.close,proc)
        require(fs_type(proc)==0x9fa0)
        require(libc.linkat(proc,str(first).encode('ascii'),stage,b.encode('ascii'),0x400)==0)
        require(libc.linkat(proc,str(first).encode('ascii'),stage,c.encode('ascii'),0x400)<0 and C.get_errno()==errno.EEXIST)
        os.fsync(first);os.fsync(stage)
        for name,expected_fh,data,nlink in ((a,fh,original,2),(b,fh,original,2),(c,other_fh,sentinel,1)):
            fd=safe_open(stage,name,os.O_RDONLY|os.O_CLOEXEC,SAFE|NO_XDEV)
            try:
                s=append_snapshot(fd,'file',expected,False)
                require(s[0]==expected_fh and s[1]==len(data) and s[3]==nlink
                        and s[4:6]==(1001,65533) and stat.S_IMODE(s[2])==0o600
                        and os.pread(fd,len(data),0)==data and append_snapshot(fd,'file',expected,False)==s)
            finally:os.close(fd)
    # All DATA descriptors closed before unlink (NFS silly-rename).
    for name,expected_fh,nlink,size in ((b,fh,2,len(original)),(a,fh,1,len(original)),(c,other_fh,1,len(sentinel))):
        fd=safe_open(stage,name,os.O_PATH|os.O_CLOEXEC,SAFE|NO_XDEV)
        try:
            s=append_snapshot(fd,'file',expected,False)
            require(s[0]==expected_fh and s[1]==size and s[3]==nlink and s[4:6]==(1001,65533)
                    and stat.S_IMODE(s[2])==0o600)
            os.unlink(name,dir_fd=stage)
        finally:os.close(fd)
        os.fsync(stage)
    # Only verified ENOENT after cleanup; no directory traversal or broad scan.
    for name in (a,b,c):
        how=OpenHow(os.O_PATH|os.O_CLOEXEC,0,SAFE|NO_XDEV)
        fd=libc.syscall(437,stage,name.encode('ascii'),C.byref(how),C.c_size_t(C.sizeof(how)))
        if fd>=0:os.close(int(fd));require(False)
        require(C.get_errno()==errno.ENOENT)

def append_physical_probe(wrapper,source,expected,reader,capability=False):
    require(not capability or not reader)
    with contextlib.ExitStack() as stack:
        def own(fd):stack.callback(os.close,fd);return fd
        root=own(safe_open(wrapper,'export',os.O_RDONLY|os.O_DIRECTORY|os.O_CLOEXEC,SAFE))
        require(append_snapshot(root,'directory',expected,reader)[0]==source['rootHandleSha256'])
        marker=append_marker(root,source,expected,reader)
        stage=own(append_directory(root,'.homecloud-nfs-staging',source['stagingHandleSha256'],expected,reader,True))
        target=own(append_directory(root,source['uploadDirectory'],source['uploadHandleSha256'],expected,reader,False))
        if capability:append_capability_probe(stage,target,expected)
        require(append_marker(root,source,expected,reader)==marker)
        visible=own(safe_open(root,'.homecloud-nfs-source',os.O_PATH|os.O_CLOEXEC,SAFE|NO_XDEV))
        require(append_snapshot(visible,'file',expected,reader)==marker)
        own(append_directory(root,'.homecloud-nfs-staging',source['stagingHandleSha256'],expected,reader,True))
        own(append_directory(root,source['uploadDirectory'],source['uploadHandleSha256'],expected,reader,False))
        require(append_snapshot(root,'directory',expected,reader)[0]==source['rootHandleSha256'])
        return (source['rootHandleSha256'],marker[0],source['stagingHandleSha256'],source['uploadHandleSha256'])

def append_ipc_fd(path):
    # IPC is a fixed local service transport, never an export and never
    # an authority to remove a stale socket from a still-live generation.
    require(path=='/run/homecloud-nfs-append/transport')
    flags=os.O_PATH|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC
    fd=os.open('/',flags)
    try:
        for part in path.split('/')[1:]:
            before=os.fstat(fd)
            require(before.st_uid==0 and not before.st_mode&0o022 and stat.S_ISDIR(before.st_mode))
            child=os.open(part,flags,dir_fd=fd);os.close(fd);fd=child
        info=os.fstat(fd)
        require(stat.S_ISDIR(info.st_mode) and info.st_uid==1001 and info.st_gid==65533
                and stat.S_IMODE(info.st_mode)==0o700 and fs_type(fd) in (0x01021994,0xef53,0x58465342))
        return fd
    except BaseException:os.close(fd);raise

def append_main():
    check_privilege()
    request=json.loads(sys.argv[1])
    paths=(request['writerWrapper'],request['readerWrapper'],request['ipc'])
    expected=request['physicalMounts'];source=request['source']
    def opened(stack):
        fds=[]
        for path,opener in zip(paths,(wrapper_fd,wrapper_fd,append_ipc_fd)):
            fd=opener(path);stack.callback(os.close,fd);fds.append(fd)
        return tuple(fds)
    def prove(fds,capability=False):
        if expected is None:return None
        a=append_physical_probe(fds[0],source,expected['writer'],False,capability=capability)
        b=append_physical_probe(fds[1],source,expected['reader'],True)
        require(a==b)
        return a
    with contextlib.ExitStack() as stack:
        fds=opened(stack);authority=tuple(wrapper_signature(fd) for fd in fds)
        proof=prove(fds,capability=expected is not None)
        with contextlib.ExitStack() as fresh:
            current=opened(fresh)
            require(tuple(wrapper_signature(fd) for fd in current)==authority and prove(current)==proof)
        with contextlib.ExitStack() as fresh:
            visible=opened(fresh)
            require(tuple(wrapper_signature(fd) for fd in visible)==authority)
            if expected is not None:
                for fd,role in ((visible[0],'writer'),(visible[1],'reader')):
                    root=safe_open(fd,'export',os.O_RDONLY|os.O_DIRECTORY|os.O_CLOEXEC,SAFE)
                    try:require(append_snapshot(root,'directory',expected[role],role=='reader')[0]==proof[0])
                    finally:os.close(root)
    sys.stdout.write('NFS_APPEND_PROBE_OK\n')

'''
_EXT_APPEND_PROBE_PROGRAM=_EXT_APPEND_PROBE_COMMON+r'''try:append_main()
except Exception:sys.exit(2)
'''

# An explicit pending-profile observation is read-only. Derive candidate
# opaque handles, compare both independent mounted projections and repeat
# the exact fresh authority checks. No capability scratch or profile write.
_EXT_APPEND_OBSERVE_PROGRAM=_EXT_APPEND_PROBE_COMMON+r'''
def append_observe_main():
    check_privilege()
    request=json.loads(sys.argv[1]);source=dict(request['source']);expected=request['physicalMounts']
    names=(('rootHandleSha256','export','directory'),('markerHandleSha256','.homecloud-nfs-source','file'),
           ('stagingHandleSha256','.homecloud-nfs-staging','directory'),('uploadHandleSha256',source['uploadDirectory'],'directory'))
    require(all(source[field]==str(i)*64 for i,(field,_,_) in enumerate(names))
            and expected['writer'] is not None and expected['reader'] is not None)
    paths=(request['writerWrapper'],request['readerWrapper'],request['ipc'])
    def opened(stack):
        fds=[]
        for path,opener in zip(paths,(wrapper_fd,wrapper_fd,append_ipc_fd)):
            fd=opener(path);stack.callback(os.close,fd);fds.append(fd)
        return tuple(fds)
    def prove(fds):
        a=append_physical_probe(fds[0],source,expected['writer'],False)
        b=append_physical_probe(fds[1],source,expected['reader'],True)
        require(a==b);return a
    with contextlib.ExitStack() as stack:
        fds=opened(stack);authority=tuple(wrapper_signature(fd) for fd in fds)
        root=safe_open(fds[0],'export',os.O_RDONLY|os.O_DIRECTORY|os.O_CLOEXEC,SAFE);stack.callback(os.close,root)
        hashes={names[0][0]:append_snapshot(root,'directory',expected['writer'],False)[0]}
        for field,name,kind in names[1:]:
            fd=safe_open(root,name,os.O_PATH|os.O_CLOEXEC,SAFE|NO_XDEV);stack.callback(os.close,fd)
            hashes[field]=append_snapshot(fd,kind,expected['writer'],False)[0]
        require(len(set(hashes.values()))==4 and not any(value in {str(i)*64 for i in range(4)} for value in hashes.values()))
        source.update(hashes)
        # Verifies known marker SHA-256, exact directory permissions and FH,
        # without calling append_capability_probe (default capability=False).
        proof=prove(fds)
        with contextlib.ExitStack() as fresh:
            current=opened(fresh)
            require(tuple(wrapper_signature(fd) for fd in current)==authority and prove(current)==proof)
        with contextlib.ExitStack() as fresh:
            visible=opened(fresh)
            require(tuple(wrapper_signature(fd) for fd in visible)==authority)
            for fd,role in ((visible[0],'writer'),(visible[1],'reader')):
                current_root=safe_open(fd,'export',os.O_RDONLY|os.O_DIRECTORY|os.O_CLOEXEC,SAFE)
                try:require(append_snapshot(current_root,'directory',expected[role],role=='reader')[0]==proof[0])
                finally:os.close(current_root)
    sys.stdout.write('NFS_APPEND_OBSERVATION '+json.dumps(hashes,sort_keys=True,separators=(',',':'))+'\n')

try:append_observe_main()
except Exception:sys.exit(2)
'''


# This proof is deliberately separate from ordinary v3 enrollment and
# offline qualification. Only an explicit, stopped-stack activation caller
# may request it. All writes happen in private staging, not the upload target.
_EXT_CAPTURE_PROBE_PROGRAM=_EXT_APPEND_PROBE_COMMON+r'''
CAPTURE_PROBE_SIZE=8*1024*1024
CAPTURE_SPACE_FLOOR=64*1024*1024

def capture_allocated(fd,expected,reader,handle):
    observed=append_snapshot(fd,'file',expected,reader)
    require(observed[0]==handle and observed[1]==CAPTURE_PROBE_SIZE
            and observed[3]==1 and observed[4:6]==(1001,65533)
            and stat.S_IMODE(observed[2])==0o600)
    value=Statx();mask=APPEND_MASK|0x400 # STATX_BLOCKS
    require(libc.statx(fd,C.c_char_p(b''),AT_EMPTY_PATH|AT_STATX_FORCE_SYNC,mask,C.byref(value))==0
            and value.mask&mask==mask and value.size==CAPTURE_PROBE_SIZE
            and value.blocks>=(CAPTURE_PROBE_SIZE+511)//512)
    require(append_snapshot(fd,'file',expected,reader)==observed)
    return observed

def capture_probe(w,r,expected):
    name='hc-capture-probe-'+os.urandom(16).hex()
    space=os.fstatvfs(w)
    require(space.f_frsize>0 and space.f_bavail >= (CAPTURE_PROBE_SIZE+CAPTURE_SPACE_FLOOR+space.f_frsize-1)//space.f_frsize)
    how=OpenHow(os.O_RDWR|os.O_CREAT|os.O_EXCL|os.O_CLOEXEC,0o600,SAFE|NO_XDEV)
    fd=libc.syscall(437,w,name.encode('ascii'),C.byref(how),C.c_size_t(C.sizeof(how)))
    require(fd>=0);fd=int(fd)
    handle=None
    try:
        initial=append_snapshot(fd,'file',expected['writer'],False)
        require(initial[1]==0 and initial[3]==1 and initial[4:6]==(1001,65533) and stat.S_IMODE(initial[2])==0o600)
        handle=initial[0]
        # libc.fallocate is the exact native syscall wrapper; unlike
        # posix_fallocate it does not emulate allocation with zero writes.
        libc.fallocate.argtypes=[C.c_int,C.c_int,C.c_int64,C.c_int64]
        require(libc.fallocate(fd,0,0,CAPTURE_PROBE_SIZE)==0)
        os.fsync(fd);capture_allocated(fd,expected['writer'],False,handle)
        first,last=os.urandom(4096),os.urandom(4096)
        require(os.pwrite(fd,first,0)==len(first)
                and os.pwrite(fd,last,CAPTURE_PROBE_SIZE-len(last))==len(last))
        os.fsync(fd);os.fsync(w)
        wanted=hashlib.sha256(first+b'\0'*(CAPTURE_PROBE_SIZE-len(first)-len(last))+last).digest()
        expected_snapshot=capture_allocated(fd,expected['writer'],False,handle)
        # See exactly the same file via the independent read-only VFS
        # projection, not the writer descriptor or a client-side file path.
        read=safe_open(r,name,os.O_RDONLY|os.O_CLOEXEC,SAFE|NO_XDEV)
        try:
            require(capture_allocated(read,expected['reader'],True,handle)==expected_snapshot)
            digest=hashlib.sha256()
            for offset in range(0,CAPTURE_PROBE_SIZE,1024*1024):
                data=os.pread(read,1024*1024,offset);require(len(data)==1024*1024);digest.update(data)
            require(digest.digest()==wanted and capture_allocated(read,expected['reader'],True,handle)==expected_snapshot)
        finally:os.close(read)
        require(capture_allocated(fd,expected['writer'],False,handle)==expected_snapshot)
    finally:
        os.close(fd)
        # Close all data FDs before cleanup. If identity cannot be proved
        # leave the scratch quarantined and refuse capability. Never scan.
        if handle is not None:
            anchor=safe_open(w,name,os.O_PATH|os.O_CLOEXEC,SAFE|NO_XDEV)
            try:
                current=append_snapshot(anchor,'file',expected['writer'],False)
                require(current[0]==handle and 0<=current[1]<=CAPTURE_PROBE_SIZE and current[3]==1
                        and current[4:6]==(1001,65533) and stat.S_IMODE(current[2])==0o600)
                os.unlink(name,dir_fd=w)
            finally:os.close(anchor)
            os.fsync(w)
            for stage in (w,r):
                how=OpenHow(os.O_PATH|os.O_CLOEXEC,0,SAFE|NO_XDEV)
                visible=libc.syscall(437,stage,name.encode('ascii'),C.byref(how),C.c_size_t(C.sizeof(how)))
                if visible>=0:os.close(int(visible));require(False)
                require(C.get_errno()==errno.ENOENT)

def capture_main():
    check_privilege()
    request=json.loads(sys.argv[1]);source=request['source'];expected=request['physicalMounts']
    require(expected['writer'] is not None and expected['reader'] is not None)
    paths=(request['writerWrapper'],request['readerWrapper'],request['ipc'])
    def opened(stack):
        fds=[]
        for path,opener in zip(paths,(wrapper_fd,wrapper_fd,append_ipc_fd)):
            fd=opener(path);stack.callback(os.close,fd);fds.append(fd)
        return tuple(fds)
    def prove(fds):
        a=append_physical_probe(fds[0],source,expected['writer'],False)
        b=append_physical_probe(fds[1],source,expected['reader'],True)
        require(a==b);return a
    with contextlib.ExitStack() as stack:
        fds=opened(stack);authority=tuple(wrapper_signature(fd) for fd in fds);proof=prove(fds)
        with contextlib.ExitStack() as scratch:
            stages=[]
            for fd,role in ((fds[0],'writer'),(fds[1],'reader')):
                reader=role=='reader'
                root=safe_open(fd,'export',os.O_RDONLY|os.O_DIRECTORY|os.O_CLOEXEC,SAFE);scratch.callback(os.close,root)
                require(append_snapshot(root,'directory',expected[role],reader)[0]==proof[0])
                append_marker(root,source,expected[role],reader)
                stage=append_directory(root,'.homecloud-nfs-staging',source['stagingHandleSha256'],expected[role],reader,True)
                scratch.callback(os.close,stage);stages.append(stage)
            capture_probe(*stages,expected)
        with contextlib.ExitStack() as fresh:
            current=opened(fresh)
            require(tuple(wrapper_signature(fd) for fd in current)==authority and prove(current)==proof)
        with contextlib.ExitStack() as fresh:
            visible=opened(fresh)
            require(tuple(wrapper_signature(fd) for fd in visible)==authority)
            for fd,role in ((visible[0],'writer'),(visible[1],'reader')):
                root=safe_open(fd,'export',os.O_RDONLY|os.O_DIRECTORY|os.O_CLOEXEC,SAFE)
                try:require(append_snapshot(root,'directory',expected[role],role=='reader')[0]==proof[0])
                finally:os.close(root)
    sys.stdout.write('NFS_CAPTURE_PROBE_OK\n')

try:capture_main()
except Exception:sys.exit(2)
'''


def _ext_locked_nfs_child(lock_path, program, request):
    import fcntl
    lock_marker = b"homecloud-nfs-probe-v1\n"
    lock_path = _ext_canonical_path(str(lock_path))
    if lock_path.name != _EXT_NFS_PROBE_LOCK:
        raise ValueError("Invalid NFS probe lock path")
    fd = _ext_open(lock_path, profile=True)
    try:
        def signature(item):
            if (not stat.S_ISREG(item.st_mode) or stat.S_IMODE(item.st_mode) != 0o600
                    or item.st_uid != 0 or item.st_gid != 0 or item.st_nlink != 1
                    or item.st_size != len(lock_marker)):
                raise ValueError("Invalid root-owned NFS probe lock")
            return item.st_dev,item.st_ino
        before = signature(os.fstat(fd))
        if os.read(fd,len(lock_marker)+1) != lock_marker:
            raise ValueError("Invalid NFS probe lock marker")
        try:
            fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("NFS host probe busy") from None
        current = _ext_open(lock_path, profile=True)
        try:
            if signature(os.fstat(current)) != before:
                raise ValueError("NFS probe lock replaced")
        finally:
            os.close(current)
        request = json.dumps(request, separators=(",",":"),ensure_ascii=True)
        child = subprocess.Popen(['/usr/bin/python3','-I','-S','-B','-c',program,request],
                                 env={'PATH':'/usr/bin:/bin','LANG':'C','LC_ALL':'C'},
                                 stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                                 user=1001,group=65533,extra_groups=(),pass_fds=(fd,))
        try:
            output,_ = child.communicate(timeout=3.0)
        except subprocess.TimeoutExpired:
            # Never communicate/wait again after kill: hard NFS may retain a
            # D-state child. Its inherited flock pins admission across calls.
            try:child.kill()
            except ProcessLookupError:pass
            if child.stdout is not None:child.stdout.close()
            raise ValueError("NFS host probe deadline") from None
        return output,child.returncode
    finally:
        os.close(fd)


def _ext_nfs_probe(wrapper, source, lock_path, *, physical_mount=None, observe=False):
    wrapper = _ext_canonical_path(str(wrapper))
    source = _ext_nfs_source(source)
    if type(observe) is not bool or observe and (physical_mount is None or source['rootHandleSha256'] != '0'*64):
        raise ValueError("Invalid NFS observation context")
    if wrapper != _EXT_BASE/source["key"]:
        raise ValueError("Invalid NFS probe authority")
    output,code=_ext_locked_nfs_child(lock_path,_EXT_NFS_PROBE_PROGRAM,{"wrapper":str(wrapper),"source":source,
                                         "physicalMount":physical_mount,"observe":observe})
    if observe and code == 0:
        matched=re.fullmatch(rb"NFS_OBSERVATION ([a-f0-9]{64})\n",output)
        if matched and matched[1] != b"0"*64:
            return matched[1].decode("ascii")
    if code != 0 or observe or output != b"NFS_PROBE_OK\n":
        raise ValueError("NFS host probe refused")


def observe_nfs_source(pending_profile, key):
    """Read-only operator observation; never create or modify any approval."""
    if os.geteuid() != 0 or platform.system() != 'Linux':
        raise ValueError("NFS observation requires local root Linux")
    profile=_ext_canonical_path(str(pending_profile))
    if profile.name != 'external-libraries-nfs.pending.json':
        raise ValueError("NFS observation requires the pending profile")
    raw=_ext_read_profile(profile)
    sources=_ext_parse_nfs_profile(raw)
    if type(key) is not str or key not in sources or sources[key]['rootHandleSha256'] != '0'*64:
        raise ValueError("NFS observation requires one explicit unapproved source")
    source=sources[key]
    wrapper=_EXT_BASE/key
    mount=_ext_nfs_mount(wrapper, source, _ext_mountinfo())
    digest=_ext_nfs_probe(wrapper, source, profile.parent/_EXT_NFS_PROBE_LOCK,
                          physical_mount=mount, observe=True)
    if (_ext_nfs_mount(wrapper,source,_ext_mountinfo()) != mount or _ext_read_profile(profile) != raw):
        raise ValueError("NFS observation authority changed")
    return digest


def qualify_external_sources(local_profile, nfs_profile, *, protected_paths=(), enrollment=False):
    """Signed combined projection; NFS-offline is deterministic and never read."""
    local_profile = _ext_canonical_path(str(local_profile))
    nfs_profile = _ext_canonical_path(str(nfs_profile))
    if local_profile.parent != nfs_profile.parent:
        raise ValueError("External profile authorities are not co-located")
    nfs_raw = _ext_read_profile(nfs_profile)
    if nfs_raw is None:
        return qualify_external_profile(local_profile, protected_paths=protected_paths)
    profiles = _ext_parse_nfs_profile(nfs_raw)
    local_raw = _ext_read_profile(local_profile)
    if local_raw is None:
        local_sources = {}
        backend = {"environment":{"HOMECLOUD_EXTERNAL_LIBRARY_SOURCES":"[]",
                                  "HOMECLOUD_EXTERNAL_LIBRARY_WRITERS":""},"volumes":[]}
    else:
        local_sources, _, _ = _ext_parse_profile(local_raw)
        plan = qualify_external_profile(local_profile, protected_paths=protected_paths)
        if plan is None:
            raise ValueError("Local external approval disappeared")
        backend = {"environment":dict(plan["services"]["backend"]["environment"]),
                   "volumes":list(plan["services"]["backend"]["volumes"])}
    if set(local_sources) & set(profiles) or len(local_sources)+len(profiles)>16:
        raise ValueError("Local/NFS profile keys or capacity overlap")
    protected = tuple(_ext_canonical_path(str(path), root=True) for path in protected_paths) + (local_profile,nfs_profile)
    mountinfo = _ext_mountinfo()
    observations = []
    for key in sorted(profiles):
        source = profiles[key]
        wrapper = _EXT_BASE / key
        if any(other != Path("/") and (wrapper == other or wrapper in other.parents or other in wrapper.parents)
               for other in protected):
            raise ValueError("NFS wrapper overlaps an internal deployment path")
        observed = _ext_nfs_mount(wrapper, source, mountinfo)
        if enrollment and observed is None:
            raise ValueError("NFS enrollment requires the approved export mounted")
        # Ordinary runtime qualification asks the bounded child to inspect only
        # the local wrapper. A physical NFS proof is required at enrollment,
        # then freshly for each read in the backend child, never under SQL locks.
        _ext_nfs_probe(wrapper, source, nfs_profile.parent/_EXT_NFS_PROBE_LOCK,
                       physical_mount=observed if enrollment else None)
        observations.append((wrapper, source, observed))
        backend["volumes"].append(_ext_bind(wrapper, "/external-libraries/"+key, True))
    current = _ext_mountinfo()
    if (any(_ext_nfs_mount(wrapper, source, current) != observed for wrapper,source,observed in observations)
            or _ext_read_profile(local_profile) != local_raw or _ext_read_profile(nfs_profile) != nfs_raw):
        raise ValueError("NFS mount or profile changed during qualification")
    serialized = json.dumps([profiles[key] for key in sorted(profiles)], sort_keys=True,separators=(",",":"),ensure_ascii=True)
    if len(serialized)>16*1024:
        raise ValueError("NFS profile exceeds backend budget")
    backend["environment"][_EXT_NFS_ENV] = serialized
    return {"services":{"backend":backend}}



# Additive append-only v3 planner. Not registered with the previous updater
# or Compose activation. Local v1 and NFS RO v2 retain their existing plans.
EXTERNAL_NFS_APPEND_PROFILE_PROTOCOL = "external-nfs-appendonly-v3"
_EXT_APPEND_BASE = Path("/mnt/homecloud-external-rw")
_EXT_APPEND_READ_BASE = Path("/mnt/homecloud-external-append-read")
_EXT_APPEND_IPC = Path("/run/homecloud-nfs-append/transport")
_EXT_APPEND_READER_ENV = "HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_SOURCES"
_EXT_APPEND_WRITER_ENV = "HOMECLOUD_NFS_APPEND_WRITER_SOURCES"
_EXT_APPEND_FIELDS = ("version","kind","key","server","exportPath","filesystemRoot",
    "minor","security","rootHandleSha256","markerHandleSha256","markerSha256",
    "stagingHandleSha256","uploadDirectory","uploadHandleSha256")
_EXT_APPEND_HANDLES = ("rootHandleSha256","markerHandleSha256","stagingHandleSha256","uploadHandleSha256")


def _ext_append_name(value):
    if (type(value) is not str or not value or value in (".","..",".homecloud-nfs-source",".homecloud-nfs-staging")
            or "/" in value or chr(92) in value
            or any(ord(char)<32 or ord(char)==127 for char in value)):
        raise ValueError("Invalid NFS append upload directory")
    try:
        if len(value.encode("utf-8"))>255:
            raise ValueError("Invalid NFS append upload directory length")
    except UnicodeError:
        raise ValueError("Invalid NFS append directory encoding") from None
    return value


def _ext_append_source(raw):
    # Reuse the exact NFSv4.2 endpoint/key/export validator without allowing
    # a v3 source to be projected into the existing v2 reader registry.
    if (type(raw) is not dict or set(raw)!=set(_EXT_APPEND_FIELDS)
            or type(raw["version"]) is not int or raw["version"]!=3
            or raw["kind"]!="nfs4-appendonly"
            or any(type(raw[field]) is not str or not re.fullmatch(r"[a-f0-9]{64}",raw[field])
                   for field in _EXT_APPEND_HANDLES+("markerSha256",))
            or len({raw[field] for field in _EXT_APPEND_HANDLES})!=4):
        raise ValueError("Invalid NFS append-only profile source")
    common={key:raw[key] for key in _EXT_NFS_FIELDS}
    common["version"],common["kind"]=2,"nfs4-readonly"
    _ext_nfs_source(common)
    _ext_append_name(raw["uploadDirectory"])
    return dict(raw)


def _ext_parse_append_profile(raw):
    if type(raw) is not bytes or not 1<=len(raw)<=_EXT_PROFILE_MAX:
        raise ValueError("Invalid NFS append profile size")
    try:parsed=json.loads(raw.decode("utf-8"),object_pairs_hook=_ext_json_object)
    except (UnicodeError,RecursionError,ValueError):
        raise ValueError("Invalid NFS append profile JSON") from None
    # First writable contract intentionally supports one explicitly selected
    # isolated export; server-side sync/durability requires operator attestation,
    # never inferred just from the client's successful mount or fsync.
    if (type(parsed) is not dict or set(parsed)!={"version","sources","serverDurability","exportIsolation"}
            or type(parsed["version"]) is not int or parsed["version"]!=3
            or parsed["serverDurability"]!="operator-confirmed-sync"
            or parsed["exportIsolation"]!="operator-confirmed-no-alias"
            or type(parsed["sources"]) is not list or len(parsed["sources"])!=1):
        raise ValueError("Invalid NFS append-only profile shape or durability approval")
    source=_ext_append_source(parsed["sources"][0])
    return {source["key"]:source}



# Administrative NAS enrollment contract. A web request is untrusted;
# the root-owned operator policy is checked independently by the host.
# This layer only parses data; it never creates, mounts or probes a path.
NAS_ENROLLMENT_FORMAT = "homecloud-nas-enrollment-v1"
_NAS_ENROLLMENT_MAX = 4096
_NAS_ENROLLMENT_BOOKEND = re.compile(
    r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}"
)
_NAS_ENROLLMENT_PROBE_FIELDS = {
    "format", "action", "requestId", "mode", "sourceKey",
    "server", "exportPath", "markerSha256",
}
_NAS_ENROLLMENT_APPEND_FIELDS = {
    "uploadDirectory", "serverDurability", "exportIsolation",
}
_NAS_ENROLLMENT_RECEIPT_FIELDS = {
    "format", "action", "requestId", "receiptSha256",
}


def _nas_enrollment_object(raw):
    if type(raw) is not bytes or not 1 <= len(raw) <= _NAS_ENROLLMENT_MAX:
        raise ValueError("Invalid NAS enrollment payload size")
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=_ext_json_object)
    except (UnicodeError, RecursionError, ValueError):
        raise ValueError("Invalid NAS enrollment JSON") from None
    if type(value) is not dict:
        raise ValueError("Invalid NAS enrollment object")
    return value


def _nas_enrollment_digest(value):
    return (type(value) is str and re.fullmatch(r"[a-f0-9]{64}", value)
            and value != "0" * 64)


def _nas_enrollment_private_server(value):
    import ipaddress
    if type(value) is not str:
        raise ValueError("Expected a canonical private NAS IPv4 address")
    try:
        addr = ipaddress.IPv4Address(value)
    except ipaddress.AddressValueError:
        raise ValueError("Expected a canonical private NAS IPv4 address") from None
    a, b = addr.packed[:2]
    # Explicit RFC1918; ipaddress.is_private includes additional IANA ranges.
    if str(addr) != value or not (a == 10 or (a == 172 and 16 <= b <= 31)
                                 or (a == 192 and b == 168)):
        raise ValueError("Expected a canonical private NAS IPv4 address")
    return value


def parse_nas_enrollment_policy(raw):
    """Parse independent operator configuration (file ownership checked by caller)."""
    value = _nas_enrollment_object(raw)
    if (set(value) != {"version", "allowedServers"}
            or type(value["version"]) is not int or value["version"] != 1
            or type(value["allowedServers"]) is not list
            or not 1 <= len(value["allowedServers"]) <= 16):
        raise ValueError("Invalid NAS enrollment operator policy")
    servers = [_nas_enrollment_private_server(addr) for addr in value["allowedServers"]]
    if len(set(servers)) != len(servers):
        raise ValueError("Duplicate NAS enrollment operator endpoint")
    return frozenset(servers)


def parse_nas_enrollment_request(raw):
    """Parse one exact probe or receipt action without deriving mount arguments."""
    value = _nas_enrollment_object(raw)
    if (value.get("format") != NAS_ENROLLMENT_FORMAT
            or type(value.get("requestId")) is not str
            or not _NAS_ENROLLMENT_BOOKEND.fullmatch(value["requestId"])):
        raise ValueError("Invalid NAS enrollment request identity")
    action = value.get("action")
    if action in ("activate", "cancel"):
        if (set(value) != _NAS_ENROLLMENT_RECEIPT_FIELDS
                or not _nas_enrollment_digest(value["receiptSha256"])):
            raise ValueError("Expected exact NAS enrollment receipt")
        return value
    if action != "probe":
        raise ValueError("Unknown NAS enrollment action")
    mode = value.get("mode")
    if mode not in ("read-only", "append-only"):
        raise ValueError("Unknown NAS enrollment access mode")
    fields = _NAS_ENROLLMENT_PROBE_FIELDS | (
        _NAS_ENROLLMENT_APPEND_FIELDS if mode == "append-only" else set()
    )
    if (set(value) != fields
            or type(value["sourceKey"]) is not str
            or not _EXT_KEY.fullmatch(value["sourceKey"])
            or not _ext_nfs_path(value["exportPath"])
            or not _nas_enrollment_digest(value["markerSha256"])):
        raise ValueError("Invalid NAS enrollment probe")
    _nas_enrollment_private_server(value["server"])
    if mode == "append-only":
        if (value["serverDurability"] != "operator-confirmed-sync"
                or value["exportIsolation"] != "operator-confirmed-no-alias"):
            raise ValueError("Missing NFS append operator attestation")
        _ext_append_name(value["uploadDirectory"])
    return value


def authorize_nas_enrollment_probe(request, allowed_servers):
    """The host must reparse request bytes and the policy on every admission."""
    if (type(request) is not dict or request.get("action") != "probe"
            or type(allowed_servers) is not frozenset
            or request.get("server") not in allowed_servers):
        raise ValueError("NAS address is not approved by the host operator")
    # Keep this callable safe for independent callers, not just the inbox reader.
    parsed = parse_nas_enrollment_request(
        json.dumps(request, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    )
    if parsed["server"] not in allowed_servers:
        raise ValueError("NAS address is not approved by the host operator")
    return parsed


def _nas_probe_request(request):
    if type(request) is not dict:
        raise ValueError("Invalid NAS enrollment probe")
    parsed = parse_nas_enrollment_request(
        json.dumps(request, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    )
    if parsed["action"] != "probe":
        raise ValueError("NAS enrollment requires a probe request")
    return parsed


def nas_enrollment_mount_plan(request):
    """Fixed host paths and options; this function never mounts anything."""
    source = _nas_probe_request(request)
    key = source["sourceKey"]
    common = "hard,vers=4.2,proto=tcp,sec=sys,lookupcache=none,nosuid,nodev,noexec,_netdev,nofail"
    what = source["server"] + ":" + source["exportPath"]
    if source["mode"] == "read-only":
        return [{"where": str(_EXT_BASE / key / "export"), "what": what,
                 "type": "nfs", "options": "ro," + common}]
    writer = str(_EXT_APPEND_BASE / key / "export")
    reader = str(_EXT_APPEND_READ_BASE / key / "export")
    return [{"where": writer, "what": what, "type": "nfs", "options": "rw," + common},
            {"where": reader, "what": writer, "type": "none",
             "options": "bind,ro,nosuid,nodev,noexec,_netdev,nofail"}]


def nas_enrollment_units(request):
    """Render exact mount units for the already validated, fixed path plan.

    PID1, not the updater's private mount namespace, performs the mounts.
    No command, user-defined option, shell or arbitrary systemd property.
    """
    units = []
    for plan in nas_enrollment_mount_plan(request):
        path = plan["where"]
        if not re.fullmatch(r"/[a-zA-Z0-9_/-]+", path):
            raise ValueError("Invalid NAS mount unit path")
        # systemd-escape --path: hyphens within a component are escaped,
        # slashes delimit components. Other characters are restricted above.
        name = path[1:].replace("-", r"\x2d").replace("/", "-") + ".mount"
        dependency = ""
        if units:
            dependency = "Requires=" + units[0]["name"] + "\nAfter=" + units[0]["name"] + "\n"
        content = ("[Unit]\nDescription=HomeCloud verified external NAS mount\n"
                   "After=network-online.target\nWants=network-online.target\nBefore=docker.service\n" + dependency
                   + "\n[Mount]\nWhat=" + plan["what"] + "\nWhere=" + path
                   + "\nType=" + plan["type"] + "\nOptions=" + plan["options"]
                   + "\nTimeoutSec=15s\n\n[Install]\nWantedBy=remote-fs.target\n")
        units.append({"name": name, "content": content, "where": path})
    return units


def _nas_enrollment_observation_source(request, filesystem_root):
    request = _nas_probe_request(request)
    source = {"version": 2, "kind": "nfs4-readonly", "key": request["sourceKey"],
              "server": request["server"], "exportPath": request["exportPath"],
              "filesystemRoot": filesystem_root, "minor": 2, "security": "sys",
              "markerSha256": request["markerSha256"], "rootHandleSha256": "0" * 64}
    if request["mode"] == "append-only":
        source.update(version=3, kind="nfs4-appendonly", uploadDirectory=request["uploadDirectory"])
        source.update({field: str(i)*64 for i, field in enumerate(_EXT_APPEND_HANDLES)})
        return _ext_append_source(source)
    return _ext_nfs_source(source)


def nas_enrollment_empty_mounts(request, mountinfo):
    """Before any mkdir or mount, prove the intended wrappers have local ancestry."""
    request = _nas_probe_request(request)
    source = _nas_enrollment_observation_source(request, "/")
    if request["mode"] == "append-only":
        pair = _ext_append_mount_pair(source, mountinfo)
        if pair != {"writer": None, "reader": None}:
            raise ValueError("NAS mount point is already occupied")
    elif _ext_nfs_mount(_EXT_BASE/source["key"], source, mountinfo) is not None:
        raise ValueError("NAS mount point is already occupied")


def nas_enrollment_partial_mount_identity(request, mountinfo):
    """Derive FSROOT and verify existing strict physical mount contracts."""
    request = _nas_probe_request(request)
    paths = [plan["where"] for plan in nas_enrollment_mount_plan(request)]
    if type(mountinfo) is not str or len(mountinfo.encode("utf-8", "surrogateescape")) > 256*1024:
        raise ValueError("Invalid NAS mount table")
    roots = {}
    for line in mountinfo.splitlines():
        left, right = line.split(" - ", 1)
        fields, fs = left.split(), right.split()
        if len(fields) < 6 or len(fs) != 3:
            raise ValueError("Invalid NAS mount table")
        point = _ext_decode(fields[4])
        if point in paths:
            root = _ext_decode(fields[3])
            if point in roots or not _ext_nfs_path(root):
                raise ValueError("Invalid NAS physical mount root")
            roots[point] = root
    if len(set(roots.values())) > 1:
        raise ValueError("NAS physical mount roots differ")
    root = next(iter(roots.values()), "/")
    source = _nas_enrollment_observation_source(request, root)
    if request["mode"] == "append-only":
        pair = _ext_append_mount_pair(source, mountinfo)
        mounts = [pair["writer"], pair["reader"]]
    else:
        mounts = [_ext_nfs_mount(_EXT_BASE/source["key"], source, mountinfo)]
    return root, mounts



def nas_enrollment_mount_identity(request, mountinfo):
    root, mounts = nas_enrollment_partial_mount_identity(request, mountinfo)
    if any(mount is None for mount in mounts):
        raise ValueError("NAS physical mount unavailable")
    return root, mounts

def observe_nas_enrollment(request, *, local_raw, nfs_raw, append_raw):
    """Use the existing bounded identity probe, without publishing any profile."""
    if os.geteuid() != 0 or platform.system() != "Linux":
        raise ValueError("NAS observation requires local root Linux")
    request = _nas_probe_request(request)
    nas_enrollment_precheck(request, local_raw=local_raw, nfs_raw=nfs_raw, append_raw=append_raw)
    table = _ext_mountinfo()
    config_mounts = _ext_append_observation_config_mounts(table)
    root, mounts = nas_enrollment_mount_identity(request, table)
    source = _nas_enrollment_observation_source(request, root)
    key = request["sourceKey"]
    if request["mode"] == "append-only":
        pair = dict(zip(("writer", "reader"), mounts))
        handles = _observe_append_handles(source, pair)
    else:
        handles = {"rootHandleSha256": _ext_nfs_probe(_EXT_BASE/key, source,
                   _EXT_APPEND_OBSERVATION_LOCK, physical_mount=mounts[0], observe=True)}
    current = _ext_mountinfo()
    if (_ext_append_observation_config_mounts(current) != config_mounts
            or nas_enrollment_mount_identity(request, current) != (root, mounts)):
        raise ValueError("NAS mount authority changed during observation")
    profile = nas_enrollment_profile(request, root, handles, local_raw=local_raw,
                                     nfs_raw=nfs_raw, append_raw=append_raw)
    return profile, mounts


def nas_enrollment_precheck(request, *, local_raw, nfs_raw, append_raw):
    """Refuse collisions before any physical mount; preserve current enrollment limits."""
    source = _nas_probe_request(request)
    local = _ext_parse_profile(local_raw)[0] if local_raw is not None else {}
    nfs = _ext_parse_nfs_profile(nfs_raw) if nfs_raw is not None else {}
    if append_raw is not None:
        _ext_parse_append_profile(append_raw)
        # Existing signed v2 and v3 enrollment entrypoints deliberately refuse
        # changing an active append approval. Do not silently relax them.
        raise ValueError("Active NFS append authority requires its own enrollment procedure")
    if (source["sourceKey"] in local or source["sourceKey"] in nfs
            or len(local) + len(nfs) >= 16):
        raise ValueError("NAS enrollment key or capacity conflicts with existing libraries")
    for previous in nfs.values():
        if source["markerSha256"] == previous["markerSha256"]:
            raise ValueError("NAS marker already approved")
        if source["server"] == previous["server"]:
            a, b = source["exportPath"], previous["exportPath"]
            if (source["mode"] == "append-only" or a == b
                    or a.startswith(b.rstrip("/") + "/") or b.startswith(a.rstrip("/") + "/")):
                raise ValueError("NAS export overlaps an existing approval")
    return nfs


def nas_enrollment_profile(request, filesystem_root, handles, *, local_raw, nfs_raw, append_raw):
    """Build the exact pending profile from independently observed, non-placeholder handles."""
    source = _nas_probe_request(request)
    old = nas_enrollment_precheck(source, local_raw=local_raw, nfs_raw=nfs_raw,
                                  append_raw=append_raw)
    if not _ext_nfs_path(filesystem_root) or type(handles) is not dict:
        raise ValueError("Invalid observed NAS filesystem root or handles")
    common = {
        "version": 2, "kind": "nfs4-readonly", "key": source["sourceKey"],
        "server": source["server"], "exportPath": source["exportPath"],
        "filesystemRoot": filesystem_root, "minor": 2, "security": "sys",
        "markerSha256": source["markerSha256"],
    }
    append = source["mode"] == "append-only"
    fields = set(_EXT_APPEND_HANDLES) if append else {"rootHandleSha256"}
    if (set(handles) != fields
            or any(not _nas_enrollment_digest(value) for value in handles.values())
            or (append and (len(set(handles.values())) != 4
                            or any(value in {str(i)*64 for i in range(4)}
                                   for value in handles.values())))):
        raise ValueError("NAS enrollment requires observed non-placeholder handles")
    common.update(handles)
    if append:
        common.update(version=3, kind="nfs4-appendonly",
                      uploadDirectory=source["uploadDirectory"])
        value = {"version": 3, "sources": [common],
                 "serverDurability": source["serverDurability"],
                 "exportIsolation": source["exportIsolation"]}
    else:
        value = {"version": 2, "sources": [*old.values(), common]}
    payload = (json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True) + "\n").encode("ascii")
    if append:
        _ext_parse_append_profile(payload)
        for previous in old.values():
            if common["rootHandleSha256"] == previous["rootHandleSha256"]:
                raise ValueError("Observed NAS handle aliases existing approval")
    else:
        parsed = _ext_parse_nfs_profile(payload)
        if any(parsed[key] != previous for key, previous in old.items()):
            raise ValueError("Existing NAS approval would change")
    return payload


def nas_enrollment_receipt(request, *, manifest_sha256, policy_sha256, authorities,
                           profile_sha256, mount_ids):
    """Domain-separated confirmation, not trust in client-supplied receipts."""
    request = _nas_probe_request(request)
    if (not all(_nas_enrollment_digest(d) for d in (manifest_sha256, policy_sha256, profile_sha256))
            or type(authorities) is not dict or set(authorities) != {"local", "nfs", "append", "overlay"}
            or any(d is not None and not _nas_enrollment_digest(d) for d in authorities.values())
            or type(mount_ids) is not list
            or len(mount_ids) != (2 if request["mode"] == "append-only" else 1)):
        raise ValueError("Invalid NAS enrollment receipt authority")
    for mount in mount_ids:
        if (type(mount) is not dict or set(mount) != {"mountId", "devMajor", "devMinor"}
                or type(mount["mountId"]) is not str or not re.fullmatch(r"[1-9][0-9]{0,19}", mount["mountId"])
                or int(mount["mountId"]) >= 2**64
                or any(type(mount[k]) is not str or not re.fullmatch(r"(0|[1-9][0-9]{0,9})", mount[k])
                       or int(mount[k]) >= 2**32 for k in ("devMajor", "devMinor"))):
            raise ValueError("Invalid NAS enrollment receipt mount")
    if len(mount_ids) == 2:
        a, b = mount_ids
        if a["mountId"] == b["mountId"] or any(a[k] != b[k] for k in ("devMajor", "devMinor")):
            raise ValueError("NAS append receipt requires separate VFS mounts on one device")
    canonical = json.dumps(["homecloud-nas-enrollment-receipt-v1", request, manifest_sha256,
                            policy_sha256, authorities, profile_sha256, mount_ids],
                           sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("ascii")
    return hashlib.sha256(canonical).hexdigest()


def _ext_append_identity(raw):
    source=_ext_append_source(raw)
    payload=["nfs-append-v1"]+[source[field] for field in _EXT_APPEND_FIELDS]+[".homecloud-nfs-staging",1001,65533]
    return "nfs-append-v1:"+hashlib.sha256(json.dumps(payload,separators=(",",":"),ensure_ascii=False).encode("utf-8")).hexdigest()


def _ext_append_mount_pair(raw,mountinfo):
    source=_ext_append_source(raw)
    writer=_ext_nfs_mount_contract(_EXT_APPEND_BASE/source["key"],source,mountinfo,
                                   base=_EXT_APPEND_BASE,vfs_mode="rw",super_mode="rw")
    reader=_ext_nfs_mount_contract(_EXT_APPEND_READ_BASE/source["key"],source,mountinfo,
                                   base=_EXT_APPEND_READ_BASE,vfs_mode="ro",super_mode="rw")
    if writer is not None and reader is not None and (writer["mountId"]==reader["mountId"]
            or writer["devMajor"]!=reader["devMajor"] or writer["devMinor"]!=reader["devMinor"]):
        raise ValueError("NFS append writer and read projection must share one export device with separate VFS mounts")
    return {"writer":writer,"reader":reader}


def _ext_append_probe(source,lock_path,*,physical_mounts=None):
    source=_ext_append_source(source)
    if physical_mounts is not None:
        if type(physical_mounts) is not dict or set(physical_mounts)!={"writer","reader"}:
            raise ValueError("Invalid NFS append mount pair")
        for mount in physical_mounts.values():
            if (type(mount) is not dict or set(mount)!={"mountId","devMajor","devMinor"}
                    or type(mount["mountId"]) is not str or not re.fullmatch(r"[1-9][0-9]{0,19}",mount["mountId"])
                    or int(mount["mountId"])>=2**64
                    or any(type(mount[field]) is not str or not re.fullmatch(r"(0|[1-9][0-9]{0,9})",mount[field])
                           or int(mount[field])>=2**32 for field in ("devMajor","devMinor"))):
                raise ValueError("Invalid NFS append runtime mount")
        w,r=physical_mounts["writer"],physical_mounts["reader"]
        if w["mountId"]==r["mountId"] or w["devMajor"]!=r["devMajor"] or w["devMinor"]!=r["devMinor"]:
            raise ValueError("Invalid NFS append runtime pair")
    output,code=_ext_locked_nfs_child(lock_path,_EXT_APPEND_PROBE_PROGRAM,{
        "writerWrapper":str(_EXT_APPEND_BASE/source["key"]),"readerWrapper":str(_EXT_APPEND_READ_BASE/source["key"]),
        "ipc":str(_EXT_APPEND_IPC),"source":source,"physicalMounts":physical_mounts})
    if code!=0 or output!=b"NFS_APPEND_PROBE_OK\n":
        raise ValueError("NFS append host probe refused")



_EXT_APPEND_OBSERVATION_PROFILE=Path('/etc/homecloud/external-libraries-nfs-append.pending.json')
_EXT_APPEND_OBSERVATION_LOCK=Path('/etc/homecloud/external-nfs-probe.lock')


def _ext_append_observation_config_mounts(mountinfo, *, additional_profiles=()):
    # Before reading either path, prove their fixed operator authority is on
    # unstacked local storage. No alternate profile/lock or file bind: the
    # same bounded child lease must survive a hard NFS deadline for all calls.
    if type(mountinfo) is not str or len(mountinfo.encode('utf-8','surrogateescape'))>256*1024:
        raise ValueError("Invalid NFS append observation mount table")
    parent=_EXT_APPEND_OBSERVATION_PROFILE.parent;seen={}
    for line in mountinfo.splitlines():
        left,right=line.split(' - ',1);fields,fs=left.split(),right.split()
        if len(fields)<6 or len(fs)!=3:raise ValueError("Invalid NFS append observation mount table")
        point=Path(_ext_decode(fields[4]))
        if point in (_EXT_APPEND_OBSERVATION_PROFILE,_EXT_APPEND_OBSERVATION_LOCK,*additional_profiles):
            raise ValueError("NFS append observation profile and lock must not be separate mounts")
        if point==parent or point in parent.parents:
            if point in seen or fs[0] not in ('ext4','xfs') or not _ext_decode(fs[1]).startswith('/dev/'):
                raise ValueError("NFS append observation requires unstacked local root config")
            seen[point]=line
    if Path('/') not in seen:raise ValueError("NFS append observation root mount unavailable")
    return seen


def _observe_append_handles(source, pair):
    key = source["key"]
    placeholders = {field: str(i)*64 for i, field in enumerate(_EXT_APPEND_HANDLES)}
    output,code=_ext_locked_nfs_child(_EXT_APPEND_OBSERVATION_LOCK,_EXT_APPEND_OBSERVE_PROGRAM,{
        "writerWrapper":str(_EXT_APPEND_BASE/key),"readerWrapper":str(_EXT_APPEND_READ_BASE/key),
        "ipc":str(_EXT_APPEND_IPC),"source":source,"physicalMounts":pair})
    prefix=b'NFS_APPEND_OBSERVATION '
    try:
        if code!=0 or not output.startswith(prefix) or not output.endswith(b'\n') or len(output)>1024:raise ValueError()
        result=json.loads(output[len(prefix):-1].decode('ascii'),object_pairs_hook=_ext_json_object)
        if (type(result) is not dict or set(result)!=set(placeholders) or len(set(result.values()))!=4
                or any(type(v) is not str or not re.fullmatch(r'[a-f0-9]{64}',v) or v in placeholders.values() for v in result.values())
                or output!=prefix+json.dumps(result,sort_keys=True,separators=(',',':')).encode('ascii')+b'\n'):
            raise ValueError()
    except (ValueError,TypeError,UnicodeError,RecursionError):
        raise ValueError("NFS append observation refused") from None
    return result


def observe_nfs_append_source(pending_profile,key):
    """Explicit read-only candidate handles; never approve or write a profile."""
    if os.geteuid()!=0 or platform.system()!='Linux':
        raise ValueError("NFS append observation requires local root Linux")
    profile=_ext_canonical_path(str(pending_profile))
    if profile!=_EXT_APPEND_OBSERVATION_PROFILE:
        raise ValueError("NFS append observation requires fixed root pending approval")
    config_mounts=_ext_append_observation_config_mounts(_ext_mountinfo())
    raw=_ext_read_profile(profile);sources=_ext_parse_append_profile(raw)
    placeholders={field:str(i)*64 for i,field in enumerate(_EXT_APPEND_HANDLES)}
    if type(key) is not str or key not in sources or any(sources[key][field]!=value for field,value in placeholders.items()):
        raise ValueError("NFS append observation requires explicit placeholder handles")
    source=sources[key];current=_ext_mountinfo()
    if _ext_append_observation_config_mounts(current)!=config_mounts:raise ValueError("NFS append observation config mounts changed")
    pair=_ext_append_mount_pair(source,current)
    if pair['writer'] is None or pair['reader'] is None:
        raise ValueError("NFS append observation requires both live mounts")
    result = _observe_append_handles(source, pair)
    current=_ext_mountinfo()
    if (_ext_append_observation_config_mounts(current)!=config_mounts or _ext_append_mount_pair(source,current)!=pair
            or _ext_read_profile(profile)!=raw):
        raise ValueError("NFS append observation authority changed")
    return result


EXTERNAL_NFS_CAPTURE_PROFILE_PROTOCOL = 'external-nfs-resumable-capture-v1'
_EXT_CAPTURE_PROFILE=Path('/etc/homecloud/external-libraries-nfs-append.json')

def observe_nfs_capture_capability(append_profile,key):
    """Explicit local proof only; does not activate or write an approval."""
    if os.geteuid()!=0 or platform.system()!='Linux':
        raise ValueError("NFS capture capability requires local root Linux")
    profile=_ext_canonical_path(str(append_profile))
    if profile!=_EXT_CAPTURE_PROFILE:
        raise ValueError("NFS capture requires fixed active append approval")
    def config_mounts(table):
        return _ext_append_observation_config_mounts(table,additional_profiles=(profile,))
    before=config_mounts(_ext_mountinfo())
    raw=_ext_read_profile(profile);sources=_ext_parse_append_profile(raw)
    if type(key) is not str or key not in sources:
        raise ValueError("NFS capture source is not approved")
    source=sources[key];current=_ext_mountinfo()
    if config_mounts(current)!=before:
        raise ValueError("NFS capture configuration mounts changed")
    pair=_ext_append_mount_pair(source,current)
    if pair['writer'] is None or pair['reader'] is None:
        raise ValueError("NFS capture requires both live mounts")
    output,code=_ext_locked_nfs_child(_EXT_APPEND_OBSERVATION_LOCK,_EXT_CAPTURE_PROBE_PROGRAM,{
        "writerWrapper":str(_EXT_APPEND_BASE/key),"readerWrapper":str(_EXT_APPEND_READ_BASE/key),
        "ipc":str(_EXT_APPEND_IPC),"source":source,"physicalMounts":pair})
    if code!=0 or output!=b"NFS_CAPTURE_PROBE_OK\n":
        raise ValueError("NFS native capture capability refused")
    current=_ext_mountinfo()
    if (config_mounts(current)!=before or _ext_append_mount_pair(source,current)!=pair or _ext_read_profile(profile)!=raw):
        raise ValueError("NFS capture authority changed")
    return {"format":"homecloud-nfs-capture-capability-v1","profileSha256":hashlib.sha256(raw).hexdigest(),
            "sourceIdentity":_ext_append_identity(source),"allocation":"native-fallocate-statx-v1"}


def project_qualified_capture_envelope(plan,append_raw,capability_raw):
    """Pure projection of an independently read, root-owned capability receipt.

    This does not read or publish an approval. The signed activation caller
    must authenticate the receipt, stopped writer and prior overlay, and bind
    both raw profile and receipt to the new authority before using this plan.
    """
    import copy
    source=next(iter(_ext_parse_append_profile(append_raw).values()))
    expected={"format":"homecloud-nfs-capture-capability-v1","profileSha256":hashlib.sha256(append_raw).hexdigest(),
              "sourceIdentity":_ext_append_identity(source),"allocation":"native-fallocate-statx-v1"}
    canonical=(json.dumps(expected,sort_keys=True,separators=(',',':'),ensure_ascii=True)+'\n').encode('ascii')
    if type(capability_raw) is not bytes or capability_raw!=canonical:
        raise ValueError("Invalid NFS capture capability receipt")
    serialized=json.dumps([source],sort_keys=True,separators=(',',':'),ensure_ascii=True)
    reader_key="HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_CAPTURE_SOURCES"
    writer_key="HOMECLOUD_NFS_APPEND_CAPTURE_WRITER_SOURCES"
    if (type(plan) is not dict or set(plan)!={"services"} or type(plan["services"]) is not dict
            or set(plan["services"])!={"backend","nfs-append-writer"}):
        raise ValueError("Invalid paired append plan")
    roles=plan["services"]
    for role,existing in (("backend",_EXT_APPEND_READER_ENV),("nfs-append-writer",_EXT_APPEND_WRITER_ENV)):
        service=roles[role]
        env=service.get("environment") if type(service) is dict else None
        if type(env) is not dict or env.get(existing)!=serialized or reader_key in env or writer_key in env:
            raise ValueError("NFS capture plan is not the exact unmodified append pair")
    descriptor={"protocol":"append-resumable-v1","sourceIdentity":expected["sourceIdentity"],
                **{field:source[field] for field in _EXT_APPEND_HANDLES+("markerSha256",)}}
    value=json.dumps([descriptor],sort_keys=True,separators=(',',':'),ensure_ascii=True)
    projected=copy.deepcopy(plan)
    projected["services"]["backend"]["environment"][reader_key]=value
    projected["services"]["nfs-append-writer"]["environment"][writer_key]=value
    return projected


def qualify_external_append_sources(local_profile,nfs_profile,append_profile,*,protected_paths=(),enrollment=False):
    """Draft combined signed projection; no mount, activation or service start."""
    local_profile=_ext_canonical_path(str(local_profile))
    nfs_profile=_ext_canonical_path(str(nfs_profile))
    append_profile=_ext_canonical_path(str(append_profile))
    expected="external-libraries-nfs-append.pending.json" if enrollment else "external-libraries-nfs-append.json"
    if (local_profile.parent!=append_profile.parent or nfs_profile.parent!=append_profile.parent
            or append_profile.name!=expected or type(enrollment) is not bool):
        raise ValueError("Invalid NFS append profile authority")
    append_raw=_ext_read_profile(append_profile)
    if append_raw is None:
        if enrollment:raise ValueError("NFS append pending approval missing")
        return qualify_external_sources(local_profile,nfs_profile,protected_paths=protected_paths)
    profiles=_ext_parse_append_profile(append_raw)
    source=next(iter(profiles.values()))
    local_raw,nfs_raw=_ext_read_profile(local_profile),_ext_read_profile(nfs_profile)
    local_sources=_ext_parse_profile(local_raw)[0] if local_raw is not None else {}
    nfs_sources=_ext_parse_nfs_profile(nfs_raw) if nfs_raw is not None else {}
    key=source["key"]
    if key in local_sources or key in nfs_sources or len(local_sources)+len(nfs_sources)+1>16:
        raise ValueError("NFS append source key/capacity overlaps existing libraries")
    for previous in nfs_sources.values():
        # NFSv4 pseudo-export names are not authoritative directory topology.
        # Distinct lexical paths on one endpoint can alias ancestor/child;
        # the older RO reader knows nothing about the v3 private stage.
        # Initial v3 forbids same-server coexistence entirely. Different
        # endpoints are also operator-attested independent (IP aliases are
        # not reliably inferable by a client).
        if (source["markerSha256"]==previous["markerSha256"]
                or source["rootHandleSha256"]==previous["rootHandleSha256"]
                or source["server"]==previous["server"]):
            raise ValueError("Writable NFS requires an independent server from existing RO NFS")
    legacy=qualify_external_sources(local_profile,nfs_profile,protected_paths=protected_paths)
    backend={"environment":{"HOMECLOUD_EXTERNAL_LIBRARY_SOURCES":"[]","HOMECLOUD_EXTERNAL_LIBRARY_WRITERS":""},
             "volumes":[]} if legacy is None else {
                 "environment":dict(legacy["services"]["backend"]["environment"]),
                 "volumes":list(legacy["services"]["backend"]["volumes"])}
    protected=tuple(_ext_canonical_path(str(path),root=True) for path in protected_paths)+(local_profile,nfs_profile,append_profile)
    for wrapper in (_EXT_APPEND_BASE/key,_EXT_APPEND_READ_BASE/key,_EXT_APPEND_IPC):
        if any(other!=Path("/") and (wrapper==other or wrapper in other.parents or other in wrapper.parents)
               for other in protected):
            raise ValueError("NFS append wrapper overlaps an internal deployment path")
    mountinfo=_ext_mountinfo()
    pair=_ext_append_mount_pair(source,mountinfo)
    ro_mounts={name:_ext_nfs_mount(_EXT_BASE/name,previous,mountinfo)
               for name,previous in nfs_sources.items()}
    if enrollment and (pair["writer"] is None or pair["reader"] is None or any(value is None for value in ro_mounts.values())):
        raise ValueError("NFS append enrollment requires live paired export and independent existing RO mounts")
    for previous in ro_mounts.values():
        if previous is not None and any(mount is not None and (mount["devMajor"],mount["devMinor"])==
                (previous["devMajor"],previous["devMinor"]) for mount in pair.values()):
            raise ValueError("Writable NFS and existing RO mount runtime device overlap")
    _ext_append_probe(source,append_profile.parent/_EXT_NFS_PROBE_LOCK,physical_mounts=pair if enrollment else None)
    current=_ext_mountinfo()
    if (_ext_append_mount_pair(source,current)!=pair
            or any(_ext_nfs_mount(_EXT_BASE/name,previous,current)!=ro_mounts[name]
                   for name,previous in nfs_sources.items())
            or _ext_read_profile(append_profile)!=append_raw
            or _ext_read_profile(local_profile)!=local_raw or _ext_read_profile(nfs_profile)!=nfs_raw):
        raise ValueError("NFS append profile or mounts changed during qualification")
    serialized=json.dumps([source],sort_keys=True,separators=(",",":"),ensure_ascii=True)
    backend["environment"][_EXT_APPEND_READER_ENV]=serialized
    backend["environment"]["HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_UPLOAD_ENABLED"]="1"
    backend["volumes"] += [_ext_bind(_EXT_APPEND_READ_BASE/key,"/external-libraries-append/"+key,True),
                           _ext_bind(_EXT_APPEND_IPC,"/run/homecloud-nfs-append",True)]
    writer={"image":"${RELEASE_BACKEND_IMAGE}",
            "entrypoint":["/usr/local/bin/node","/app/dist/external-libraries/nfs-append/nfs-append-writer-entry.js"],
            "command":[],"user":"1001:65533","network_mode":"none","read_only":True,
            "cap_drop":["ALL"],"security_opt":["no-new-privileges:true"],"restart":"unless-stopped",
            "platform":"linux/amd64","init":True,"cpus":1.0,"mem_limit":"256m","memswap_limit":"256m","pids_limit":32,
            "healthcheck":{"test":["CMD","/usr/local/bin/node","/app/dist/external-libraries/nfs-append/nfs-append-writer-health.js"],"interval":"5s","timeout":"3s","retries":5},
            "environment":{_EXT_APPEND_WRITER_ENV:serialized},
            "volumes":[_ext_bind(_EXT_APPEND_BASE/key,"/external-libraries-rw/"+key,False),
                       _ext_bind(_EXT_APPEND_IPC,"/run/homecloud-nfs-append",False)]}
    return {"services":{"backend":backend,"nfs-append-writer":writer}}

def qualify_external_replacement_prospective(desired_path, *, old_profile, desired_profile, old_binding,
        plan, expected_original_source_sha256, approval, target_fd, revalidate_target, protected_paths):
    """Read-only prospective override. Never a published or active runtime binding.

    Observe the selected freshly approved filesystem at its pinned separate
    staging mount only; every other enrolled source and the independent registry
    is fully requalified by the same signed ordinary profile implementation.
    The returned bind paths remain the canonical final paths.
    """
    canonical = lambda obj: json.dumps(obj,sort_keys=True,separators=(",",":"),ensure_ascii=True).encode("ascii")
    digest = lambda raw: hashlib.sha256(raw).hexdigest()
    try:
        key = plan["source_key"]
        desired_path = _ext_canonical_path(str(desired_path))
        if (desired_path != _EXT_REPLACEMENT_CONFIG/"replacement-plans"/key/"desired-profile.json"
                or plan_external_recovery_replacement(old_profile,desired_profile,key=key,
                    expected_old_profile_sha256=plan["old_profile_sha256"],
                    expected_original_source_sha256=expected_original_source_sha256) != plan
                or not callable(revalidate_target) or type(target_fd) is not int or target_fd < 3):
            raise ValueError("Invalid prospective replacement scope")
        old_overlay = old_binding["payload"]
        old = json.loads(old_overlay,object_pairs_hook=_ext_json_object)
        if (old_overlay != canonical(old)+b"\n"
                or old_binding["path"] != str(_EXT_REPLACEMENT_CONFIG/"external-libraries.compose.json")
                or old_binding["sha256"] != digest(old_overlay)
                or old_binding["authority_sha256"] != digest(canonical({
                    "profile_sha256":digest(old_profile),"overlay_sha256":digest(old_overlay)}))
                or old_binding["backend"] != old["services"]["backend"]
                or old_binding["ssd"]["mode"] != "on"):
            raise ValueError("Prospective historical worker authority differs")
        staging,identity = _ext_recovery_approval(approval)
        if (approval["role"] != "replacement" or approval["source_key"] != key
                or approval["source_authority"] != expected_original_source_sha256 or identity != plan["new_source"]
                or staging == _EXT_BASE or staging in _EXT_BASE.parents or _EXT_BASE in staging.parents):
            raise ValueError("Prospective replacement extent differs")
        if _ext_read_profile(desired_path) != desired_profile:
            raise ValueError("Prospective desired approval changed")
        if revalidate_target(target_fd) is False:
            raise ValueError("Prospective replacement descriptor changed")
        mount = _ext_recovery_mount(staging,_ext_mountinfo(),readonly=False)
        fd_state = _ext_recovery_fd_state(target_fd,mount)
        known = (mount[1],int(identity["inode"]),int(identity["birthtimeNs"]))
        if (fd_state[:2] != known[:2] or _ext_recovery_vfs_readonly(target_fd)
                or _ext_observe(staging,mount) != known):
            raise ValueError("Prospective replacement physical identity differs")
        new = _ext_qualify_external_profile(desired_path,desired_profile,protected_paths,
                                            staged_target=(key,staging))
        if revalidate_target(target_fd) is False:
            raise ValueError("Prospective replacement descriptor changed")
        if (_ext_recovery_mount(staging,_ext_mountinfo(),readonly=False) != mount
                or _ext_recovery_fd_state(target_fd,mount) != fd_state
                or _ext_observe(staging,mount) != known
                or _ext_read_profile(desired_path) != desired_profile):
            raise ValueError("Prospective replacement mount changed during qualification")
        # No unrelated overlay drift: all sibling identities, registry, writer
        # privileges and fixed bind mount paths must exactly match old authority.
        def without_selected(rendered):
            backend = rendered["services"]["backend"]
            env = dict(backend["environment"])
            raw = json.loads(env.pop("HOMECLOUD_EXTERNAL_LIBRARY_SOURCES"),object_pairs_hook=_ext_json_object)
            entries = {entry["key"]:entry for entry in raw}
            if len(entries) != len(raw) or key not in entries:
                raise ValueError("Prospective replacement lacks selected source")
            selected = entries.pop(key)
            return {"backend":{**backend,"environment":env},"siblings":entries},selected
        old_rest,old_selected = without_selected(old)
        new_rest,new_selected = without_selected(new)
        if old_rest != new_rest or old_selected == new_selected:
            raise ValueError("Prospective replacement changed retained authority")
        payload = canonical(new)+b"\n"
        if not 0 < len(payload) <= 32768:
            raise ValueError("Prospective signed overlay too large")
        return {"path":old_binding["path"],"sha256":digest(payload),"authority_sha256":digest(canonical({
                    "profile_sha256":digest(desired_profile),"overlay_sha256":digest(payload)})),
                "backend":new["services"]["backend"],"payload":payload,"ssd":old_binding["ssd"]}
    except (OSError,ValueError,TypeError,KeyError,AttributeError) as error:
        raise ValueError("Prospective external replacement authority refused") from None


# Dedicated replacement publication, reached only by an already admitted
# signed worker/controller. Ordinary enrolment and update paths never call it.
_EXT_REPLACEMENT_CONFIG = Path("/etc/homecloud")
_EXT_REPLACEMENT_OWNER = (0,0)


@contextmanager
def _ext_replacement_directory(path):
    anchor = _ext_open(path)
    try:
        fd = os.open(".",os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,dir_fd=anchor)
        try:
            def verify():
                info = os.fstat(fd)
                visible = _ext_open(path)
                try:
                    if (not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o700
                            or (info.st_uid,info.st_gid) != _EXT_REPLACEMENT_OWNER
                            or os.listxattr(fd)
                            or not os.path.samestat(info,os.fstat(visible))):
                        raise ValueError("Unsafe replacement authority directory")
                finally:
                    os.close(visible)
            verify()
            yield fd,verify
        finally:
            os.close(fd)
    finally:
        os.close(anchor)


def _ext_replacement_read(directory_fd, name, limit, *, optional=False):
    try:
        fd = os.open(name,os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,dir_fd=directory_fd)
    except FileNotFoundError:
        if optional:
            return None
        raise
    try:
        def identity(info):
            return (info.st_dev,info.st_ino,info.st_mode,info.st_uid,info.st_gid,info.st_nlink,
                    info.st_size,info.st_mtime_ns,info.st_ctime_ns)
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600
                or (info.st_uid,info.st_gid) != _EXT_REPLACEMENT_OWNER or info.st_nlink != 1
                or not 1 <= info.st_size <= limit or os.listxattr(fd)):
            raise ValueError("Unsafe replacement authority file")
        with os.fdopen(os.dup(fd),"rb") as stream:
            raw = stream.read(limit+1)
        if (len(raw) != info.st_size or identity(info) != identity(os.fstat(fd))
                or identity(info) != identity(os.stat(name,dir_fd=directory_fd,follow_symlinks=False))):
            raise ValueError("Replacement authority file changed")
        return raw,(info.st_dev,info.st_ino)
    finally:
        os.close(fd)


def _ext_replacement_exchange(directory_fd, active, staged, old, new, limit, verify):
    """Atomic exchange preserving the exact old file until independently rechecked.

    A linked O_TMPFILE is either completely durable or absent even if the
    process dies during writing. The operation-specific exchange name may
    hold only the exact old or new payload depending on the committed state.
    """
    import ctypes
    libc = ctypes.CDLL(None,use_errno=True)
    if not hasattr(os,"O_TMPFILE") or not hasattr(libc,"renameat2") or not hasattr(libc,"linkat"):
        raise ValueError("Atomic replacement authority exchange unavailable")
    verify()
    selected = _ext_replacement_read(directory_fd,active,limit)
    prepared = _ext_replacement_read(directory_fd,staged,limit,optional=True)
    if selected[0] == new:
        if prepared is not None and prepared[0] != old:
            raise ValueError("Unexpected retained replacement exchange file")
        return
    if selected[0] != old or (prepared is not None and prepared[0] != new):
        raise ValueError("Unknown replacement authority state")
    if prepared is None:
        fd = os.open(".",os.O_TMPFILE | os.O_RDWR | os.O_CLOEXEC,0o600,dir_fd=directory_fd)
        try:
            os.fchown(fd,*_EXT_REPLACEMENT_OWNER)
            os.fchmod(fd,0o600)
            with os.fdopen(os.dup(fd),"wb") as stream:
                stream.write(new)
                stream.flush()
                os.fsync(stream.fileno())
            verify()
            # No clobber: linkat fails if the operation-specific name exists.
            if libc.linkat(-100,os.fsencode(f"/proc/self/fd/{fd}"),
                           directory_fd,os.fsencode(staged),0x400) != 0:
                raise ValueError("Cannot durably prepare replacement authority exchange")
            os.fsync(directory_fd)
        finally:
            os.close(fd)
        prepared = _ext_replacement_read(directory_fd,staged,limit)
    verify()
    if (_ext_replacement_read(directory_fd,active,limit) != selected
            or _ext_replacement_read(directory_fd,staged,limit) != prepared):
        raise ValueError("Replacement authority changed before exchange")
    # Both locked exact files must exist. Never rename over a missing target.
    if libc.renameat2(directory_fd,os.fsencode(staged),directory_fd,os.fsencode(active),2) != 0:
        raise ValueError("Atomic replacement authority exchange refused")
    os.fsync(directory_fd)
    if (_ext_replacement_read(directory_fd,active,limit) != prepared
            or _ext_replacement_read(directory_fd,staged,limit) != selected):
        raise ValueError("Replacement authority differs after exchange")
    verify()


def publish_external_replacement_authority(directory, *, old_profile, desired_profile, old_binding,
        plan, expected_original_source_sha256, operation, expected_new_binding, protected_paths,
        verify_owned_cutover, verify_final_mount, record_publication):
    """Publish only an exact qualified replacement, never trust offsite/journal alone.

    The signed caller must retain both operation locks, independently authorize
    the selected backup and exact old binding before MOVE, persist its operation
    identity, inhibit all writers, and re-establish custody and verified bytes
    after a crash. Callbacks *must* reprove those facts, not return cached
    assertions. No Docker action, mount, reindex or grant is performed here.
    """
    if (sys.platform != "linux" or Path(directory) != _EXT_REPLACEMENT_CONFIG
            or os.geteuid() != _EXT_REPLACEMENT_OWNER[0]
            or type(operation) is not str or not re.fullmatch(r"[a-f0-9]{64}",operation)
            or not all(callable(proof) for proof in (verify_owned_cutover,verify_final_mount,record_publication))
            or type(plan) is not dict or type(old_binding) is not dict or type(expected_new_binding) is not dict
            or not isinstance(protected_paths,(tuple,list,set,frozenset)) or not protected_paths):
        raise ValueError("Missing signed replacement publication scope")
    root = Path(directory)
    canonical = lambda obj: json.dumps(obj,sort_keys=True,separators=(",",":"),ensure_ascii=True).encode("ascii")
    digest = lambda raw: hashlib.sha256(raw).hexdigest()
    def binding(profile,overlay,backend):
        authority = {"profile_sha256":digest(profile),"overlay_sha256":digest(overlay)}
        return {"path":str(root/"external-libraries.compose.json"),"sha256":authority["overlay_sha256"],
                "authority_sha256":digest(canonical(authority)),"backend":backend,"payload":overlay,
                "ssd":old_binding["ssd"]}
    try:
        key = plan["source_key"]
        if plan_external_recovery_replacement(old_profile,desired_profile,key=key,
                expected_old_profile_sha256=plan["old_profile_sha256"],
                expected_original_source_sha256=expected_original_source_sha256) != plan:
            raise ValueError("Replacement publication plan changed")
        desired = canonical(json.loads(desired_profile,object_pairs_hook=_ext_json_object))
        if desired_profile not in (desired,desired+b"\n"):
            raise ValueError("Replacement desired profile is not canonical")
        old_overlay = old_binding["payload"]
        old_render = json.loads(old_overlay,object_pairs_hook=_ext_json_object)
        if (type(old_overlay) is not bytes or not 0 < len(old_overlay) <= 32768
                or old_overlay != canonical(old_render)+b"\n"
                or set(old_render) != {"services"} or set(old_render["services"]) != {"backend"}
                or old_binding["ssd"]["mode"] != "on"
                or old_binding != binding(old_profile,old_overlay,old_render["services"]["backend"])):
            raise ValueError("Replacement old overlay differs from saved worker authority")
        plan_path = root/"replacement-plans"/key
        with _ext_replacement_directory(root) as (active_fd,check_active), \
                _ext_replacement_directory(plan_path) as (plan_fd,check_plan):
            def proof():
                if verify_owned_cutover() is False or verify_final_mount() is False:
                    raise ValueError("Replacement publication ownership or mount proof refused")
                check_active()
                check_plan()
                for name,expected,limit in (("previous-profile.json",old_profile,16384),
                       ("previous-overlay.json",old_overlay,32768),("desired-profile.json",desired_profile,16384)):
                    if _ext_replacement_read(plan_fd,name,limit)[0] != expected:
                        raise ValueError("Replacement rooted approval bytes changed")
            proof()
            def derive():
                rendered = qualify_external_profile(plan_path/"desired-profile.json",protected_paths=protected_paths)
                if (type(rendered) is not dict or set(rendered) != {"services"}
                        or set(rendered["services"]) != {"backend"}
                        or type(rendered["services"]["backend"]) is not dict):
                    raise ValueError("Replacement final signed overlay unavailable")
                payload = canonical(rendered)+b"\n"
                if not 0 < len(payload) <= 32768:
                    raise ValueError("Replacement signed overlay too large")
                return binding(desired_profile,payload,rendered["services"]["backend"])
            wanted = derive()
            if wanted != expected_new_binding:
                raise ValueError("Replacement final signed authority differs from pinned prospective binding")
            new_overlay = wanted["payload"]
            if new_overlay == old_overlay:
                raise ValueError("Replacement final overlay did not change")
            names = ("external-libraries.json","external-libraries.compose.json")
            stale = (old_profile,old_overlay)
            fresh = (desired_profile,new_overlay)
            limits = (16384,32768)
            staged = tuple(f".external-replacement-{operation}-{role}.exchange" for role in ("profile","overlay"))
            def check_pair():
                proof()
                if derive() != wanted or expected_new_binding != wanted:
                    raise ValueError("Replacement final signed physical authority changed")
                proof()
                pair = tuple(_ext_replacement_read(active_fd,name,limit)[0] for name,limit in zip(names,limits))
                if pair not in (stale,(fresh[0],stale[1]),fresh):
                    raise ValueError("Unknown replacement authority pair")
                # A retained exchange file must match this operation's exact state.
                for i,(name,limit) in enumerate(zip(staged,limits)):
                    item = _ext_replacement_read(active_fd,name,limit,optional=True)
                    if item is not None and item[0] != (fresh[i] if pair[i] == stale[i] else stale[i]):
                        raise ValueError("Unexpected replacement exchange artifact")
                return pair
            def record(phase,pair):
                if check_pair() != pair:
                    raise ValueError("Replacement publication changed before journal")
                evidence = {"profile_sha256":digest(pair[0]),"overlay_sha256":digest(pair[1])}
                record_publication(phase,evidence)
                if check_pair() != pair:
                    raise ValueError("Replacement publication changed after journal")
            pair = check_pair()
            if pair[0] == stale[0]:
                _ext_replacement_exchange(active_fd,names[0],staged[0],stale[0],fresh[0],limits[0],check_pair)
                pair = check_pair()
            # Idempotent receipt reconciliation covers death after exchange and
            # before its marker; caller enforces monotonic journal phase.
            if pair != fresh:
                record("PROFILE_PUBLISHED",(fresh[0],stale[1]))
                _ext_replacement_exchange(active_fd,names[1],staged[1],stale[1],fresh[1],limits[1],check_pair)
            record("OVERLAY_VERIFIED",fresh)
            for i,(name,limit) in enumerate(zip(staged,limits)):
                check_pair()
                item = _ext_replacement_read(active_fd,name,limit,optional=True)
                if item is not None:
                    if item[0] != stale[i] or _ext_replacement_read(active_fd,name,limit) != item:
                        raise ValueError("Replacement retained exchange identity changed")
                    os.unlink(name,dir_fd=active_fd)
                    os.fsync(active_fd)
            if check_pair() != fresh:
                raise ValueError("Replacement completed authority changed")
            if qualify_external_profile(root/names[0],protected_paths=protected_paths) != {
                    "services":{"backend":wanted["backend"]}}:
                raise ValueError("Replacement active signed authority differs")
            proof()
            return wanted
    except (OSError,KeyError,TypeError,AttributeError) as error:
        raise ValueError("Replacement authority publication refused") from None


def _ext_recovery_approval(record):
    """Closed root-local operator approval, not recovered archive metadata."""
    if (type(record) is not dict or set(record) != {
            "version", "role", "path", "source_key", "source_authority", "identity"}
            or type(record["version"]) is not int or record["version"] != 1
            or record["role"] not in ("source", "replacement")
            or type(record["source_key"]) is not str or not _EXT_KEY.fullmatch(record["source_key"])
            or type(record["source_authority"]) is not str
            or not re.fullmatch(r"[a-f0-9]{64}", record["source_authority"])):
        raise ValueError("Invalid external recovery extent approval")
    path = _ext_canonical_path(record["path"])
    if len(os.fsencode(path)) > 4096:
        raise ValueError("External recovery extent path exceeds the Linux path budget")
    identity = _ext_identity(record["identity"], library=False).copy()
    if identity["filesystemRoot"] != "/":
        raise ValueError("External recovery requires the full filesystem root")
    return path, identity


def read_external_recovery_extent_approval(path):
    """Read an existing root-owned bounded local approval; never create one."""
    raw = _ext_read_profile(_ext_canonical_path(str(path)))
    if raw is None:
        raise ValueError("Missing external recovery extent approval")
    try:
        record = json.loads(raw.decode("utf-8"), object_pairs_hook=_ext_json_object)
    except (UnicodeError, RecursionError, ValueError):
        raise ValueError("Invalid external recovery extent approval JSON") from None
    _ext_recovery_approval(record)
    return record


def _ext_recovery_mount(path, mountinfo, *, readonly):
    """A single full local mount, with both mount and superblock flags exact."""
    mount = _ext_mount(path, mountinfo)
    if mount[2] != "/" or mount[5] != readonly:
        raise ValueError("External recovery requires a separate complete filesystem")
    want, reject = ("ro", "rw") if readonly else ("rw", "ro")
    aliases = []
    for line in mountinfo.splitlines():
        left, right = line.split(" - ", 1)
        fields, fs = left.split(), right.split()
        match = re.fullmatch(r"([0-9]+):([0-9]+)", fields[2])
        if match is None:
            raise ValueError("Invalid mount device inventory")
        if os.makedev(int(match[1]), int(match[2])) != mount[1]:
            continue
        aliases.append(_ext_decode(fields[4]))
        if aliases[-1] == str(path):
            for options in (fields[5].split(","), fs[2].split(",")):
                if want not in options or reject in options:
                    raise ValueError("External recovery filesystem and mount modes differ")
    if aliases != [str(path)]:
        raise ValueError("External recovery block device has a mount alias")
    return mount


def _ext_recovery_block_readonly(device):
    # Kernel block-layer flag, not Docker bind permissions. Missing sysfs
    # authority is a refusal, not evidence that the disk is read-only.
    path = Path("/sys/dev/block") / f"{os.major(device)}:{os.minor(device)}" / "ro"
    value = path.read_text(encoding="ascii").strip()
    if value not in ("0", "1"):
        raise ValueError("Unable to determine external block readability")
    return value == "1"


def _ext_recovery_vfs_readonly(fd):
    return bool(os.fstatvfs(fd).f_flag & os.ST_RDONLY)


def _ext_recovery_fd_state(fd, mount):
    info = _ext_mount_fd_info(fd, mount)
    inode = info.st_ino if info.st_ino < 2**63 else info.st_ino - 2**64
    return info.st_dev, inode, info.st_uid, info.st_gid, info.st_mode


@contextmanager
def qualify_external_recovery_extent(approval, *, protected_paths, protected_uuids):
    """Hold a read-capable directory descriptor and a revalidation callback.

    The signed coordinator must independently authenticate the root-local
    approval, bind its historical source_authority/source_key to the selected
    recovery scope, hold the operation/writer fences, and prove a stable
    independent snapshot/offline source or exclusively controlled replacement.
    This observes the Linux host mount namespace and block flags. It cannot
    prove physical custody, backing-device isolation or other namespaces.

    Emptiness is checked before yielding a replacement descriptor. The yielded
    callback verifies identity/mount/permissions, not emptiness after owned
    files are written. No device or directory is mounted, changed, or enrolled.
    """
    path, approved = _ext_recovery_approval(approval)
    readonly = approval["role"] == "source"
    if (not isinstance(protected_paths, (tuple, list, set, frozenset)) or not protected_paths
            or not isinstance(protected_uuids, (tuple, list, set, frozenset)) or not protected_uuids
            or not all(type(uuid) is str and _EXT_UUID.fullmatch(uuid) and uuid == uuid.lower()
                       for uuid in protected_uuids)):
        raise ValueError("Missing protected external recovery identities")
    protected = tuple(_ext_canonical_path(str(p), root=True) for p in protected_paths)
    protected += (_EXT_BASE, _EXT_REGISTRY)
    protected += tuple(p.resolve() for p in protected)
    for other in protected:
        if other != Path("/") and (path == other or path in other.parents or other in path.parents):
            raise ValueError("External recovery overlaps a protected deployment path")
    protected_uuids = frozenset(protected_uuids)
    uuid = approved["filesystemUuid"]
    if uuid in protected_uuids:
        raise ValueError("External recovery UUID was previously protected")
    mount = _ext_recovery_mount(path, _ext_mountinfo(), readonly=readonly)
    device = mount[1]
    if (mount[3] != approved["filesystemType"] or device in _ext_protected_devices(protected)
            or _ext_recovery_block_readonly(device) != readonly):
        raise ValueError("External recovery block device differs from approval")
    known = (device, int(approved["inode"]), int(approved["birthtimeNs"]))

    def persistent():
        mapping = _ext_uuid_devices()
        if (mapping.get(uuid) != {device}
                or any(device in mapping.get(other, ()) for other in protected_uuids)
                or _ext_observe(path, mount) != known):
            raise ValueError("External recovery persistent identity differs from approval")

    persistent()
    anchor = _ext_open(path)
    try:
        fd = os.open(".", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                     dir_fd=anchor)
    finally:
        os.close(anchor)
    try:
        expected = _ext_recovery_fd_state(fd, mount)
        if expected[:2] != known[:2]:
            raise ValueError("External recovery opened descriptor differs from approval")

        def revalidate(checked_fd):
            if (checked_fd != fd or _ext_recovery_mount(path, _ext_mountinfo(), readonly=readonly) != mount
                    or device in _ext_protected_devices(protected)
                    or _ext_recovery_block_readonly(device) != readonly
                    or _ext_recovery_vfs_readonly(fd) != readonly
                    or _ext_recovery_fd_state(fd, mount) != expected):
                raise ValueError("External recovery descriptor or block authority changed")
            visible = _ext_open(path)
            try:
                if _ext_recovery_fd_state(visible, mount) != expected:
                    raise ValueError("External recovery visible root changed")
            finally:
                os.close(visible)

        revalidate(fd)
        if not readonly:
            # Even ext4 lost+found needs separate preparation; the signed
            # copy helper is append-only and accepts no pre-existing files.
            with os.scandir(fd) as entries:
                if next(entries, None) is not None:
                    raise ValueError("External recovery replacement must be empty")
        revalidate(fd)
        yield fd, revalidate
        revalidate(fd)
        persistent()
        revalidate(fd)
    finally:
        os.close(fd)


_EXT_REPLACEMENT_UID = 1001
_EXT_REPLACEMENT_GID = 65533
_EXT_PLACEHOLDER_UID = 0


def _ext_move_no_posix_acl(fd):
    return not {"system.posix_acl_access","system.posix_acl_default"}.intersection(os.listxattr(fd))


def _ext_move_backend_root(fd):
    info = os.fstat(fd)
    if ((info.st_uid,info.st_gid,stat.S_IMODE(info.st_mode))
            != (_EXT_REPLACEMENT_UID,_EXT_REPLACEMENT_GID,0o700)
            or not stat.S_ISDIR(info.st_mode) or not _ext_move_no_posix_acl(fd)):
        raise ValueError("Replacement root lacks explicit backend ownership/access")


def _ext_move_vacant(path,mountinfo,device,*,expected_fd=None):
    """Observe an existing, canonical, empty unmounted host placeholder."""
    for line in mountinfo.splitlines():
        fields = line.split(" - ",1)[0].split()
        mounted = Path(_ext_decode(fields[4]))
        if mounted == path or path in mounted.parents:
            raise ValueError("Replacement move placeholder still has a mount")
    anchor = _ext_open(path)
    try:
        fd = os.open(".",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=anchor)
    finally:
        os.close(anchor)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != _EXT_PLACEHOLDER_UID
                or info.st_mode & 0o022 or info.st_dev == device or not _ext_move_no_posix_acl(fd)):
            raise ValueError("Replacement move placeholder is not independently safe")
        with os.scandir(fd) as entries:
            if next(entries,None) is not None:
                raise ValueError("Replacement move placeholder must be empty")
        visible = _ext_open(path)
        try:
            def identity(stat_info):
                return stat_info.st_dev,stat_info.st_ino,stat_info.st_uid,stat_info.st_gid,stat_info.st_mode
            if (identity(os.fstat(visible)) != identity(info) or identity(os.fstat(fd)) != identity(info)
                    or (expected_fd is not None and (identity(os.fstat(expected_fd)) != identity(info)
                        or _ext_move_mount_id(expected_fd) != _ext_move_mount_id(fd)))):
                raise ValueError("Replacement move placeholder was replaced")
        finally:
            os.close(visible)
    finally:
        os.close(fd)


def _ext_move_scope(approval,protected_paths,protected_uuids):
    staging,identity = _ext_recovery_approval(approval)
    if (approval["role"] != "replacement"
            or not isinstance(protected_paths,(tuple,list,set,frozenset)) or not protected_paths
            or not isinstance(protected_uuids,(tuple,list,set,frozenset)) or not protected_uuids
            or not all(type(uuid) is str and _EXT_UUID.fullmatch(uuid) and uuid == uuid.lower()
                       for uuid in protected_uuids)):
        raise ValueError("Missing replacement mount-move authority")
    key = approval["source_key"]
    final = _EXT_BASE / key
    protected = tuple(_ext_canonical_path(str(path),root=True) for path in protected_paths) + (_EXT_REGISTRY,)
    protected += tuple(path.resolve() for path in protected)
    for candidate in (staging,final):
        for other in protected:
            if other != Path("/") and (candidate == other or candidate in other.parents or other in candidate.parents):
                raise ValueError("Replacement move overlaps a retained role")
    if (staging == _EXT_BASE or staging in _EXT_BASE.parents or _EXT_BASE in staging.parents
            or staging == final or staging in final.parents or final in staging.parents):
        raise ValueError("Replacement staging path is not a distinct extent")
    protected_uuids = frozenset(protected_uuids)
    if identity["filesystemUuid"] in protected_uuids:
        raise ValueError("Replacement UUID is protected")
    # Include the parent device of the fixed enrollment namespace even
    # though its one exact final child is the intended destination.
    return staging,final,identity,protected+(_EXT_BASE,),protected_uuids


def _ext_move_physical(path,mount,identity,protected_devices,protected_uuids):
    device = mount[1]
    mapping = _ext_uuid_devices()
    known = (device,int(identity["inode"]),int(identity["birthtimeNs"]))
    if (mount[3] != identity["filesystemType"] or device in _ext_protected_devices(protected_devices)
            or mapping.get(identity["filesystemUuid"]) != {device}
            or any(device in mapping.get(other,()) for other in protected_uuids)
            or _ext_recovery_block_readonly(device)
            or _ext_observe(path,mount) != known):
        raise ValueError("Replacement move persistent physical identity differs")


@contextmanager
def pin_external_replacement_mount_move(approval,target_fd,*,revalidate_target,
                                         protected_paths,protected_uuids):
    """Read-only proof of an independently authorized same-mount MOVE.

    Enter while the already qualified replacement still occupies its separate
    staging mount and its original guard is valid. Keep this duplicate FD and
    its context through the caller's separately admitted operation. The old
    extent context must finish while its staging pathname is still valid. This
    helper never mounts, moves, remounts, prepares or enrolls a filesystem.

    verify_final() accepts only the fixed canonical source-key enrollment path,
    actual same retained FD/mount ID/device/inode/birthtime and explicit backend
    access on the root. Both placeholders must be proven vacant in the respective
    before/after state. The caller must fence other writers, prove the complete
    copied tree's exact bytes/access, authenticate the approval and independently
    qualify all retained roles and registry; this is not physical custody proof
    across other mount namespaces or backing devices.
    """
    import fcntl

    staging,final,identity,protected_devices,protected_uuids = _ext_move_scope(
        approval,protected_paths,protected_uuids)
    if type(target_fd) is not int or target_fd < 3 or not callable(revalidate_target):
        raise ValueError("Missing replacement mount-move authority")
    flags = fcntl.fcntl(target_fd,fcntl.F_GETFL)
    if flags & os.O_PATH or flags & os.O_ACCMODE != os.O_RDONLY:
        raise ValueError("Replacement move requires an already opened readable directory FD")
    key = approval["source_key"]
    if revalidate_target(target_fd) is False:
        raise ValueError("Replacement staging authority changed")
    before = _ext_mountinfo()
    mount = _ext_recovery_mount(staging,before,readonly=False)
    device = mount[1]
    if mount[3] != identity["filesystemType"]:
        raise ValueError("Replacement mount filesystem differs from approval")
    known = (device,int(identity["inode"]),int(identity["birthtimeNs"]))

    def physical(path,current_mount):
        _ext_move_physical(path,current_mount,identity,protected_devices,protected_uuids)

    physical(staging,mount)
    expected = _ext_recovery_fd_state(target_fd,mount)
    if expected[:2] != known[:2] or _ext_recovery_vfs_readonly(target_fd):
        raise ValueError("Replacement staging descriptor differs")
    _ext_move_backend_root(target_fd)
    _ext_move_vacant(final,before,device)
    if revalidate_target(target_fd) is False:
        raise ValueError("Replacement staging authority changed")
    retained = os.dup(target_fd)
    closed = False
    try:
        if _ext_recovery_fd_state(retained,mount) != expected:
            raise ValueError("Retained replacement staging descriptor differs")
        _ext_move_backend_root(retained)
        current = _ext_mountinfo()
        if _ext_recovery_mount(staging,current,readonly=False) != mount:
            raise ValueError("Replacement staging mount changed before retention")
        _ext_move_vacant(final,current,device)
        physical(staging,mount)

        def verify_final():
            if closed:
                raise ValueError("Replacement move proof is closed")
            current = _ext_mountinfo()
            # _ext_recovery_mount refuses alternate same-device aliases,
            # subtree/bind roots and nested mounts in the host namespace.
            final_mount = _ext_recovery_mount(final,current,readonly=False)
            if final_mount != mount:
                raise ValueError("Replacement does not retain the exact approved mount")
            _ext_move_vacant(staging,current,device)
            physical(final,final_mount)
            if (_ext_recovery_fd_state(retained,final_mount) != expected
                    or _ext_recovery_vfs_readonly(retained)):
                raise ValueError("Retained replacement descriptor differs at final mount")
            _ext_move_backend_root(retained)
            visible = _ext_open(final)
            try:
                if _ext_recovery_fd_state(visible,final_mount) != expected:
                    raise ValueError("Visible final replacement root differs from retained descriptor")
            finally:
                os.close(visible)
            latest = _ext_mountinfo()
            if _ext_recovery_mount(final,latest,readonly=False) != mount:
                raise ValueError("Replacement final mount changed during proof")
            _ext_move_vacant(staging,latest,device)
            physical(final,mount)
            if _ext_recovery_fd_state(retained,mount) != expected or _ext_recovery_vfs_readonly(retained):
                raise ValueError("Retained replacement descriptor changed during proof")
            _ext_move_backend_root(retained)
            return {"path":str(final),"source_key":key,"identity":identity.copy(),
                    "new_descriptor":{"device":str(device),"inode":str(known[1]),"mount_id":mount[0]}}

        yield retained,verify_final
    finally:
        closed = True
        os.close(retained)


def _ext_move_mount_id(fd):
    ids = re.findall(r"^mnt_id:\s*([0-9]+)$",
                     Path(f"/proc/self/fdinfo/{fd}").read_text(), re.MULTILINE)
    if len(ids) != 1 or int(ids[0]) < 1:
        raise ValueError("Replacement MOVE descriptor lacks mount identity")
    return int(ids[0])


def _ext_move_private_boundaries(mountinfo,source_id,source_path,destination_id,destination_path):
    """Only nearest relevant private boundaries matter, not remote ancestors."""
    records = {}
    for line in mountinfo.splitlines():
        fields = line.split(" - ",1)[0].split()
        if len(fields) < 6 or not fields[0].isdigit() or not fields[1].isdigit():
            raise ValueError("Invalid replacement MOVE mount inventory")
        mount_id = int(fields[0])
        if mount_id in records:
            raise ValueError("Duplicate replacement MOVE mount identity")
        records[mount_id] = (int(fields[1]),Path(_ext_decode(fields[4])),fields[6:])
    source = records.get(source_id)
    destination = records.get(destination_id)
    if source is None or destination is None or source[1] != source_path:
        raise ValueError("Replacement MOVE source/destination mount identity missing")
    parent = records.get(source[0])
    if (parent is None or parent[1] not in source_path.parents
            or destination[1] not in destination_path.parents
            or sum(item[1] == parent[1] for item in records.values()) != 1
            or sum(item[1] == destination[1] for item in records.values()) != 1
            or any(item[1] in destination_path.parents and destination[1] in item[1].parents
                   for item in records.values())
            or any(item[1] in source_path.parents and parent[1] in item[1].parents
                   for item in records.values())):
        raise ValueError("Replacement MOVE does not have exact nearest mount boundaries")
    if any(row[2] for row in (source,parent,destination)):
        raise ValueError("Replacement MOVE propagation or nonprivate boundary refused")


def _ext_move_boot_id():
    value = Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()
    if not _EXT_UUID.fullmatch(value) or value != value.lower():
        raise ValueError("Replacement MOVE boot identity unavailable")
    return value


def _ext_linux_move_mount(source_fd,destination_fd):
    """Linux amd64 FD-only non-cloning, non-recursive native MOVE. No fallback."""
    import ctypes
    import fcntl
    if sys.platform != "linux" or platform.machine() != "x86_64" or os.geteuid() != 0:
        raise ValueError("Replacement MOVE requires Linux amd64 root authority")
    caps = re.findall(r"^CapEff:\s*([0-9a-fA-F]+)$",
                      Path("/proc/self/status").read_text(),re.MULTILINE)
    if len(caps) != 1 or not int(caps[0],16) & (1 << 21):
        raise ValueError("Replacement MOVE requires native CAP_SYS_ADMIN")
    if (source_fd == destination_fd or min(source_fd,destination_fd) < 3
            or not all(stat.S_ISDIR(os.fstat(fd).st_mode) for fd in (source_fd,destination_fd))):
        raise ValueError("Replacement MOVE requires distinct pinned directory FDs")
    source_flags = fcntl.fcntl(source_fd,fcntl.F_GETFL)
    destination_flags = fcntl.fcntl(destination_fd,fcntl.F_GETFL)
    if (source_flags & os.O_PATH or source_flags & os.O_ACCMODE != os.O_RDONLY
            or not destination_flags & os.O_PATH):
        raise ValueError("Replacement MOVE requires retained readable source and O_PATH destination")
    libc = ctypes.CDLL(None,use_errno=True)
    libc.syscall.restype = ctypes.c_long
    # Linux x86_64 SYS_move_mount, MOVE_MOUNT_F_EMPTY_PATH |
    # MOVE_MOUNT_T_EMPTY_PATH. Never open_tree(CLONE), MS_MOVE, or pathname fallback.
    result = libc.syscall(ctypes.c_long(429),ctypes.c_int(source_fd),ctypes.c_char_p(b""),
                          ctypes.c_int(destination_fd),ctypes.c_char_p(b""),ctypes.c_uint(0x44))
    if result != 0:
        error = ctypes.get_errno()
        raise OSError(error,os.strerror(error))


@contextmanager
def pin_native_external_replacement_mount_move(approval,target_fd,*,revalidate_target,
                                                protected_paths,protected_uuids,revalidate_move_authority):
    """One explicit native MOVE of the same retained full mount.

    The caller must implement the separately signed replacement-specific
    stopped-writer/inhibitor proof and hold all operation locks. A callback
    cannot be omitted, and the same attempt may never retry after move_once
    fails. This helper does not create mountpoints, alter propagation, publish
    profiles or start services. verify_final is read-only diagnostic evidence
    even if the post-MOVE authority check failed; never automatic success.
    """
    if not callable(revalidate_move_authority):
        raise ValueError("Replacement MOVE writer authority unavailable")
    staging,final,identity,protected_devices,protected_uuids = _ext_move_scope(
        approval,protected_paths,protected_uuids)
    with pin_external_replacement_mount_move(
            approval,target_fd,revalidate_target=revalidate_target,
            protected_paths=protected_paths,protected_uuids=protected_uuids,
        ) as (source,readback):
        before = _ext_mountinfo()
        mount = _ext_recovery_mount(staging,before,readonly=False)
        device = mount[1]
        known = (device,int(identity["inode"]),int(identity["birthtimeNs"]))
        state = _ext_recovery_fd_state(source,mount)
        boot = _ext_move_boot_id()
        destination = _ext_open(final)
        closed = attempted = False
        try:
            target_mount = _ext_move_mount_id(destination)
            target_info = os.fstat(destination)

            def prove_authority():
                if revalidate_move_authority() is False:
                    raise ValueError("Replacement MOVE writer inhibition changed")

            def check_origin():
                if closed or _ext_move_boot_id() != boot:
                    raise ValueError("Replacement MOVE origin lease closed or changed boot")
                current = _ext_mountinfo()
                if _ext_recovery_mount(staging,current,readonly=False) != mount:
                    raise ValueError("Replacement MOVE source changed")
                _ext_move_private_boundaries(current,mount[0],staging,target_mount,final)
                _ext_move_vacant(final,current,device,expected_fd=destination)
                if (os.fstat(destination).st_dev,os.fstat(destination).st_ino,
                    _ext_move_mount_id(destination)) != (target_info.st_dev,target_info.st_ino,target_mount):
                    raise ValueError("Replacement MOVE destination changed")
                _ext_move_physical(staging,mount,identity,protected_devices,protected_uuids)
                if (_ext_recovery_fd_state(source,mount) != state or state[:2] != known[:2]
                        or _ext_recovery_vfs_readonly(source)):
                    raise ValueError("Replacement MOVE retained source differs")
                visible = _ext_open(staging)
                try:
                    if _ext_recovery_fd_state(visible,mount) != state:
                        raise ValueError("Replacement MOVE staging root differs")
                finally:
                    os.close(visible)
                _ext_move_backend_root(source)

            def verify_final():
                if closed or _ext_move_boot_id() != boot:
                    raise ValueError("Replacement MOVE final lease closed or changed boot")
                evidence = readback()
                current = _ext_mountinfo()
                # Final source and its nearest parent remain private after MOVE.
                _ext_move_private_final_boundary(current,mount[0],final)
                return {**evidence,"boot_id":boot}

            def move_once():
                nonlocal attempted
                if attempted or closed:
                    raise ValueError("Replacement MOVE attempt already consumed")
                attempted = True
                prove_authority()
                check_origin()
                prove_authority()
                # Final short descriptor/mount checks after independent writer
                # proof. Avoid an lsblk/stat subprocess window before syscall.
                current = _ext_mountinfo()
                if _ext_recovery_mount(staging,current,readonly=False) != mount:
                    raise ValueError("Replacement MOVE source changed immediately before syscall")
                _ext_move_private_boundaries(current,mount[0],staging,target_mount,final)
                _ext_move_vacant(final,current,device,expected_fd=destination)
                if _ext_recovery_fd_state(source,mount) != state or _ext_recovery_vfs_readonly(source):
                    raise ValueError("Replacement MOVE descriptor changed immediately before syscall")
                _ext_move_backend_root(source)
                _ext_linux_move_mount(source,destination)
                result = verify_final()
                prove_authority()
                result = verify_final()
                return result

            check_origin()
            yield source,move_once,verify_final
        finally:
            closed = True
            os.close(destination)


def _ext_move_private_final_boundary(mountinfo,mount_id,final):
    rows = {}
    for line in mountinfo.splitlines():
        fields = line.split(" - ",1)[0].split()
        if len(fields) < 6 or not fields[0].isdigit() or not fields[1].isdigit() or int(fields[0]) in rows:
            raise ValueError("Invalid final replacement mount inventory")
        rows[int(fields[0])] = (int(fields[1]),Path(_ext_decode(fields[4])),fields[6:])
    source = rows.get(mount_id)
    parent = rows.get(source[0]) if source else None
    if (source is None or source[1] != final or parent is None or parent[1] not in final.parents
            or sum(item[1] == parent[1] for item in rows.values()) != 1
            or any(item[1] in final.parents and parent[1] in item[1].parents for item in rows.values())
            or source[2] or parent[2]):
        raise ValueError("Replacement final mount boundary is not private")


@contextmanager
def _reopen_external_replacement_mount(approval,*,recorded_descriptor,recorded_boot_id,phase,
                                       revalidate_resume,protected_paths,protected_uuids,location):
    """Explicit read-only recovery observation; never move, resume or authorize writes.

    A recorded non-PREPARED phase is independently selected by the controller.
    A fresh mount ID is permitted only with an explicitly approved post-reboot
    observation of the exact approved UUID/device/inode/birthtime. Even this
    proof cannot advance a historical journal or imply completed publication.
    """
    allowed = (("FENCED","COPYING","VERIFIED_BYTES","MOVING") if location == "staging" else
               ("MOVING","VERIFIED_MOUNT","PUBLISHING","VERIFIED_PROFILE","QUARANTINING",
                "QUARANTINED","PREPARING_START","START_READY","ACTIVATION_AUTHORIZED","ACTIVE","COMPLETE"))
    if (location not in ("staging","final") or phase not in allowed
            or type(recorded_descriptor) is not dict or set(recorded_descriptor) != {"device","inode","mount_id"}
            or type(recorded_descriptor["device"]) is not str
            or re.fullmatch(r"[1-9][0-9]{0,19}",recorded_descriptor["device"]) is None
            or type(recorded_descriptor["inode"]) is not str
            or type(recorded_descriptor["mount_id"]) is not int or recorded_descriptor["mount_id"] < 1
            or type(recorded_boot_id) is not str or not _EXT_UUID.fullmatch(recorded_boot_id)
            or recorded_boot_id != recorded_boot_id.lower() or not callable(revalidate_resume)):
        raise ValueError("Replacement read-only reopening requires exact independent phase authority")
    staging,final,identity,protected_devices,protected_uuids = _ext_move_scope(
        approval,protected_paths,protected_uuids)
    key = approval["source_key"]
    path,placeholder = (staging,final) if location == "staging" else (final,staging)
    boot = _ext_move_boot_id()
    before = _ext_mountinfo()
    mount = _ext_recovery_mount(path,before,readonly=False)
    descriptor = {"device":str(mount[1]),"inode":identity["inode"],"mount_id":mount[0]}
    if (descriptor["device"] != recorded_descriptor["device"]
            or descriptor["inode"] != recorded_descriptor["inode"]
            or (boot == recorded_boot_id and descriptor["mount_id"] != recorded_descriptor["mount_id"])):
        raise ValueError("Replacement read-only reopening differs from recorded identity")
    _ext_move_private_final_boundary(before,mount[0],path)
    request = {"format":"homecloud-replacement-"+location+"-readonly-reopen-v1","phase":phase,
               "approval":json.loads(json.dumps(approval)),"recorded_descriptor":recorded_descriptor.copy(),
               "new_descriptor":descriptor.copy(),"recorded_boot_id":recorded_boot_id,"boot_id":boot}

    def authority():
        if revalidate_resume(json.loads(json.dumps(request))) is False:
            raise ValueError("Replacement read-only reopen authority refused")

    authority()
    _ext_move_vacant(placeholder,before,mount[1])
    _ext_move_physical(path,mount,identity,protected_devices,protected_uuids)
    anchor = _ext_open(path)
    try:
        fd = os.open(".",os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW|os.O_CLOEXEC,dir_fd=anchor)
    finally:
        os.close(anchor)
    closed = False
    try:
        expected = _ext_recovery_fd_state(fd,mount)

        def verify_final():
            if closed or _ext_move_boot_id() != boot:
                raise ValueError("Replacement read-only reopening scope closed or changed boot")
            authority()
            current = _ext_mountinfo()
            if _ext_recovery_mount(path,current,readonly=False) != mount:
                raise ValueError("Replacement read-only reopening mount changed")
            _ext_move_private_final_boundary(current,mount[0],path)
            _ext_move_vacant(placeholder,current,mount[1])
            _ext_move_physical(path,mount,identity,protected_devices,protected_uuids)
            if (_ext_recovery_fd_state(fd,mount) != expected or expected[:2] != (
                    mount[1],int(identity["inode"])) or _ext_recovery_vfs_readonly(fd)):
                raise ValueError("Replacement read-only reopened descriptor differs")
            _ext_move_backend_root(fd)
            visible = _ext_open(path)
            try:
                if _ext_recovery_fd_state(visible,mount) != expected:
                    raise ValueError("Replacement read-only visible descriptor changed")
            finally:
                os.close(visible)
            authority()
            latest = _ext_mountinfo()
            if (_ext_recovery_mount(path,latest,readonly=False) != mount
                    or _ext_recovery_fd_state(fd,mount) != expected
                    or _ext_recovery_vfs_readonly(fd) or _ext_recovery_block_readonly(mount[1])):
                raise ValueError("Replacement read-only reopening changed during proof")
            _ext_move_private_final_boundary(latest,mount[0],path)
            _ext_move_vacant(placeholder,latest,mount[1])
            _ext_move_backend_root(fd)
            return {"path":str(path),"source_key":key,"identity":identity.copy(),
                    "new_descriptor":descriptor.copy(),"boot_id":boot,"recorded_boot_id":recorded_boot_id,
                    "phase":phase,"location":location,"mode":"read-only-reopen"}

        verify_final()
        yield fd,verify_final
    finally:
        closed = True
        os.close(fd)



@contextmanager
def reopen_external_replacement_final_mount(approval,*,recorded_descriptor,recorded_boot_id,phase,
                                            revalidate_resume,protected_paths,protected_uuids):
    """Observe only a previously moved replacement at MOVING or later."""
    with _reopen_external_replacement_mount(
            approval,recorded_descriptor=recorded_descriptor,recorded_boot_id=recorded_boot_id,
            phase=phase,revalidate_resume=revalidate_resume,protected_paths=protected_paths,
            protected_uuids=protected_uuids,location="final",
        ) as proof:
        yield proof


@contextmanager
def reopen_external_replacement_staging_mount(approval,*,recorded_descriptor,recorded_boot_id,phase,
                                              revalidate_resume,protected_paths,protected_uuids):
    """Observe a recorded stopped-writer staging extent, even if filled.

    This is not initial admission and grants no copy/append authority. Only the
    independently verified manifest or a still empty target may be used by the
    controller; partial/unverified content must retain the existing fence.
    """
    with _reopen_external_replacement_mount(
            approval,recorded_descriptor=recorded_descriptor,recorded_boot_id=recorded_boot_id,
            phase=phase,revalidate_resume=revalidate_resume,protected_paths=protected_paths,
            protected_uuids=protected_uuids,location="staging",
        ) as proof:
        yield proof


def external_profile_cli():
    parser = argparse.ArgumentParser(description="Qualify HomeCloud external library disks without changing them.")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--profile", metavar="PATH", help="qualify an existing signed-update host profile")
    mode.add_argument("--source", action="append", metavar="KEY=UUID",
                      help="legacy disposable TEST inspection, not a signed-update enrollment")
    parser.add_argument("--writer", action="append", default=[], metavar="KEY")
    parser.add_argument("--guest-registry", metavar="FILESYSTEM-UUID")
    args = parser.parse_args()
    try:
        if args.profile is not None:
            if args.writer or args.guest_registry is not None:
                parser.error("--profile does not accept disposable TEST options")
            result = qualify_external_profile(args.profile)
        else:
            result = plan_external_libraries(args.source, args.writer, registry_uuid=args.guest_registry)
        print(json.dumps(result, indent=2))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"External library plan rejected: {type(error).__name__}", file=sys.stderr)
        return 2
    return 0




def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--inventory', default='/etc/homecloud/host-disks.json')
    parser.add_argument('--env-file', default='/etc/homecloud/runtime.env')
    parser.add_argument('--updates',
                        help='release update bridge override (docker-compose.production-updates.yml)')
    parser.add_argument('--user-installer', action='store_true',
                        help='use dedicated user installer Docker authority')
    parser.add_argument('--legacy-systemd', action='store_true',
                        help='optional legacy systemd unit; SSD ON is not supported by this unit')
    args = parser.parse_args()
    require(platform.system() == 'Linux' and platform.machine() == 'x86_64',
            'D3 рассчитан на native Linux amd64; Desktop/эмуляция не подходят')
    require(os.geteuid() == 0, 'Запускать локально через sudo на Linux daemon host')
    env_file = Path(args.env_file)
    meta = env_file.stat()
    require(env_file.is_absolute() and env_file.resolve() == env_file and meta.st_uid == 0 and
            stat.S_IMODE(meta.st_mode) == 0o600, 'runtime.env обязан быть canonical root:0600')
    inventory_file = Path(args.inventory)
    meta = inventory_file.stat()
    require(inventory_file.is_absolute() and inventory_file.resolve() == inventory_file and
            meta.st_uid == 0 and stat.S_IMODE(meta.st_mode) == 0o600,
            'Inventory обязан быть canonical root:0600')
    inventory = json.loads(inventory_file.read_text())
    config_dir = check_inventory_layout(inventory)
    check_legacy_systemd(inventory, args.legacy_systemd)
    require(inventory_file.parent == Path(config_dir) and env_file.parent == Path(config_dir),
            'Inventory/runtime.env обязаны находиться в validated config_dir')
    # Приоритет shell environment способен подменить значения --env-file. Отказ до config.
    reserved = ('COMPOSE_', 'DOCKER_', 'RELEASE_', 'DB_', 'JWT_', 'UPLOAD_', 'MAX_',
                'SSD_', 'HDD_', 'PUBLIC_', 'TLS_', 'ACME_', 'BACKEND_', 'FRONTEND_',
                'INGRESS_', 'REDIS_', 'STORAGE_', 'HTTP_', 'METRICS_')
    require(not any(key.startswith(reserved) for key in os.environ), 'Очистите override environment через env -i')
    upload_override = check_upload_artifacts(inventory, config_dir)
    check_prepared_upload(inventory)

    docker_prefix = docker_command_prefix(
        inventory, user_installer=args.user_installer)
    info = json.loads(command(*docker_prefix, 'info', '--format', '{{json .}}'))
    require(info['OSType'] == 'linux' and info['Architecture'] in ('x86_64', 'amd64') and
            'desktop' not in info.get('OperatingSystem', '').lower() and
            not any('rootless' in x or 'userns' in x for x in info.get('SecurityOptions', [])),
            'Нужен local native rootful Linux Docker без userns remap')
    memory = {line.split(':')[0]: int(line.split()[1]) * 1024
              for line in Path('/proc/meminfo').read_text().splitlines() if line.startswith(('MemTotal:', 'MemAvailable:'))}
    require(memory['MemTotal'] >= 7 * 1024**3 and memory['MemAvailable'] >= 2 * 1024**3,
            'Требуются установленная RAM 8 GiB и >=2 GiB доступно перед стартом')
    compose_args = [*docker_prefix, 'compose', '--env-file', str(env_file),
                    '-f', 'docker-compose.yml', '-f', 'docker-compose.production.yml']
    if args.updates:
        updates = Path(args.updates)
        require(updates.is_absolute() and updates.resolve() == updates and updates.is_file(),
                'Update override обязан быть canonical file')
        compose_args += ['-f', str(updates)]
    if 'project_root' in inventory:
        compose_args += ['-f', 'docker-compose.project-test.yml']
        spec = importlib.util.spec_from_file_location(
            'test_compose_profile', Path(__file__).with_name('test-compose-profile.py'))
        profile = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(profile)
        if profile.enabled():
            compose_args += ['-f', 'docker-compose.project-test-updates.yml']
    if upload_override is not None:
        compose_args += ['-f', str(upload_override)]
    config = json.loads(command(*compose_args, 'config', '--format', 'json'))
    check_config(config, inventory)
    ssd_device = check_disk(inventory['ssd'], 'db')
    hdd_device = check_disk(inventory['hdd'], 'backend')
    require(ssd_device != hdd_device and inventory['ssd']['uuid'] != inventory['hdd']['uuid'],
            'SSD/HDD должны быть разными physical disks/filesystems')
    # Оператор заранее сверяет id postgres внутри exact image без data mounts.
    pg_uid, pg_gid = inventory['postgres_uid'], inventory['postgres_gid']
    require(type(pg_uid) is int and type(pg_gid) is int and pg_uid > 0 and pg_gid > 0,
            'Нужны подтверждённые PostgreSQL UID/GID')
    check_data_directory(inventory['ssd']['data'], inventory['ssd'], pg_uid, pg_gid)
    check_postgres_layout(inventory['ssd']['data'])
    check_data_directory(inventory['hdd']['data'], inventory['hdd'], 1001, 65533)
    check_data_directory(str(Path(inventory['hdd']['data']) / '.tmp'), inventory['hdd'], 1001, 65533)
    check_gate_files('db', inventory['ssd'], pg_uid, pg_gid, config_dir)
    check_gate_files('backend', inventory['hdd'], 1001, 65533, config_dir,
                     upload_uuid=inventory['upload']['uuid'] if 'upload' in inventory else None)
    for name in ('db', 'backend', 'frontend', 'ingress'):
        image = config['services'][name]['image']
        result = json.loads(command(*docker_prefix, 'image', 'inspect', image, '--format', '{{json .}}'))
        require(result['Os'] == 'linux' and result['Architecture'] == 'amd64', 'Image не linux/amd64')
    print('PASS: host mounts/UUID/serial, bind mapping, owner/mode, SSD {}, RAM floor, local amd64 images'.format(
        'ON' if upload_override is not None else 'OFF'))
    print('Не квалифицирует logical storage marker/SQL journals/native syscalls/health/TLS/backup/physical outages.')


if __name__ == '__main__':
    try:
        main()
    except (Refusal, OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        # Не выводить exception/path/content env; детали refusal не содержат secrets.
        exc = sys.exc_info()[1]
        print('STOP: ' + (str(exc) if isinstance(exc, Refusal) else 'Некорректные входы/ошибка host check'), file=sys.stderr)
        sys.exit(1)
