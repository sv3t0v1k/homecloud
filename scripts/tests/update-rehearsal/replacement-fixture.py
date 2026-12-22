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
    'journal': 'J', 'offsite': 'F',
}
_PHASES = {
    'capture': ('oldsource', 'journal', 'offsite'),
    'replace': ('newsource', 'wrongsource', 'journal', 'offsite'),
    'resume': ('newsource', 'wrongsource', 'journal', 'offsite'),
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
