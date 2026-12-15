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
MARKER = preflight.UPLOAD_MARKER


def check_volume(inventory, disk, prepared=False):
    """Report a snapshot only. A container must independently validate its own mountinfo."""
    binding = preflight.check_upload_mount(inventory, disk)
    data = Path(binding['host_directory'])
    for existing, uid, gid in ((inventory['ssd'], inventory['postgres_uid'], inventory['postgres_gid']),
                               (inventory['hdd'], 1001, 65533)):
        preflight.check_data_directory(existing['data'], existing, uid, gid)
        require(data.parent.stat().st_dev != Path(existing['data']).stat().st_dev,
                'Общая файловая система')
    if prepared:
        preflight.check_data_directory(str(data), disk, 1001, 65533)
        preflight.check_upload_marker(data)
    else:
        try:
            data.lstat()
        except FileNotFoundError:
            pass
        else:
            raise preflight.Refusal(
                'Каталог буфера загрузок уже существует')
    return {**binding, 'prepared': prepared}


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
