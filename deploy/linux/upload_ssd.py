#!/usr/bin/env python3
"""Read-only assessment of a dedicated upload filesystem on an installed Linux host.

Run with python3 -IB. The default checks a future directory. --prepared
checks an existing one. Neither mode mounts, enrolls or enables storage.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import platform
import stat
import subprocess
import sys

if __name__ == '__main__':
    sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('preflight', Path(__file__).with_name('preflight.py'))
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)
require = preflight.require

INVENTORY = Path('/etc/homecloud/host-disks.json')
DIRECTORY = 'homecloud-upload'
MARKER = b'{"version":1,"storageLocationId":"99ca4521-b94d-4d54-94a8-7c207af52202","machineKey":"ssd-upload-workspace","mountKey":"ssd-upload-storage"}\n'


def check_marker(data):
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
                and handle.read(len(MARKER) + 1) == MARKER, 'Некорректный маркер SSD')


def check_volume(inventory, disk, prepared=False):
    """Report a snapshot only. A container must independently validate its own mountinfo."""
    require(preflight.check_inventory_layout(inventory) == '/etc/homecloud'
            and 'project_root' not in inventory, 'Нужна обычная установка HomeCloud')
    require(disk.get('identity_mode', 'dedicated') == 'dedicated', 'Требуется отдельный том')
    db, storage = inventory['ssd'], inventory['hdd']
    root = preflight.ordinary_directory(disk['mount'])
    data = root / DIRECTORY
    for path in (root, *root.parents):
        meta = path.lstat()
        require(meta.st_uid == 0 and not meta.st_mode & 0o022, 'Ненадёжный родитель каталога SSD')
    require(len({db['uuid'], storage['uuid'], disk['uuid']}) == 3, 'Повторный UUID')
    db_device = preflight.check_disk(db, 'db')
    storage_device = preflight.check_disk(storage, 'backend')
    device = preflight.check_disk(disk, 'upload')
    require(storage_device not in (device, db_device), 'Диск постоянного хранилища занят')
    # A distinct partition on the DB SSD is allowed, but never its filesystem.
    for existing, uid, gid in ((db, inventory['postgres_uid'], inventory['postgres_gid']),
                               (storage, 1001, 65533)):
        preflight.check_data_directory(existing['data'], existing, uid, gid)
        path = Path(existing['data'])
        require(root != path and root not in path.parents and path not in root.parents,
                'Пересечение с данными установки')
        require(root.stat().st_dev != path.stat().st_dev, 'Общая файловая система')
    rota = preflight.command('lsblk', '--nodeps', '--noheadings', '--output', 'ROTA', device)
    require(rota == '0', 'Нужен диск с ROTA=0')
    targets = json.loads(preflight.host_findmnt('--json', '--list', '--output', 'TARGET'))['filesystems']
    paths = [Path(row['target']) for row in targets]
    require(paths.count(root) == 1 and not any(root in path.parents for path in paths),
            'Повторное или вложенное монтирование')
    if prepared:
        preflight.check_data_directory(str(data), disk, 1001, 65533)
        check_marker(data)
    else:
        try:
            data.lstat()
        except FileNotFoundError:
            pass
        else:
            raise preflight.Refusal('Каталог уже существует, используйте --prepared')
    return {'host_directory': str(data), 'container_path': '/ssd',
            'filesystem_root': '/' + DIRECTORY, 'prepared': prepared}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('mount', 'uuid', 'serial'):
        parser.add_argument('--' + name, required=True)
    parser.add_argument('--min-free-bytes', required=True, type=int)
    parser.add_argument('--min-free-inodes', required=True, type=int)
    parser.add_argument('--prepared', action='store_true')
    args = parser.parse_args()
    require(platform.system() == 'Linux' and platform.machine() == 'x86_64'
            and os.geteuid() == 0 and os.path.samefile('/proc/self/ns/mnt', '/proc/1/ns/mnt'),
            'Нужен root в host mount namespace Linux amd64')
    os.environ['PATH'] = '/usr/sbin:/usr/bin:/sbin:/bin'
    meta = INVENTORY.lstat()
    require(INVENTORY.resolve(strict=True) == INVENTORY and stat.S_ISREG(meta.st_mode)
            and meta.st_uid == 0 and stat.S_IMODE(meta.st_mode) == 0o600
            and meta.st_nlink == 1, 'Небезопасный host-disks.json')
    parent = INVENTORY.parent.stat()
    require(parent.st_uid == 0 and stat.S_IMODE(parent.st_mode) == 0o700,
            'Небезопасный каталог конфигурации')
    inventory = json.loads(INVENTORY.read_text())
    disk = vars(args).copy()
    prepared = disk.pop('prepared')
    print(json.dumps(check_volume(inventory, disk, prepared), ensure_ascii=False))
    print('Проверен только том хоста. Привязка в контейнере и активация не проверены.')


if __name__ == '__main__':
    try:
        main()
    except preflight.Refusal as error:
        sys.exit('STOP: ' + str(error))
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        sys.exit('STOP: ошибка проверки тома или конфигурации')
