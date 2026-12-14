"""Offline volume checks with synthetic findmnt, lsblk and stat responses."""
import importlib.util
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('upload_ssd', Path(__file__).with_name('upload_ssd.py'))
ssd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ssd)
p = ssd.preflight
installer_spec = importlib.util.spec_from_file_location(
    'generate', Path(__file__).resolve().parents[1] / 'user/generate.py')
installer = importlib.util.module_from_spec(installer_spec)
installer_spec.loader.exec_module(installer)


def disk(name):
    root = '/srv/' + name
    return dict(mount=root, data=root + '/homecloud-' + name, uuid='uuid-' + name,
                serial='serial-' + name, min_free_bytes=4096, min_free_inodes=10)


class VolumeTests(unittest.TestCase):
    def setUp(self):
        self.inventory = dict(ssd=disk('db'), hdd=disk('data'), postgres_uid=70, postgres_gid=70)
        self.volume = disk('upload')
        self.rows = {'/srv/' + name: dict(target='/srv/' + name, source='/dev/' + name, uuid='uuid-' + name,
                                         fstype='ext4', options='rw,noatime', fsroot='/')
                     for name in ('db', 'data', 'upload')}
        self.targets = list(self.rows)
        self.binding_changes = {}
        self.devices = {'/srv/db': '0:1', '/srv/data': '0:2', '/srv/upload': '0:3'}
        self.rotational = '0'
        self.device = 'upload'
        self.st_dev = 3
        self.mode = 0o700
        self.uid = 1001
        self.parent_mode = 0o755
        self.exists = False

    def findmnt(self, *args):
        if '--list' in args:
            result = [{'target': path} for path in self.targets]
            columns = args[args.index('--output') + 1]
            if 'MAJ:MIN' in columns.split(','):
                for row in result:
                    target = row['target']
                    row.update(self.rows.get(target, {}))
                    row['maj:min'] = self.devices.get(target, '0:4')
                    if target == '/srv/upload':
                        row.update(self.binding_changes)
            return json.dumps({'filesystems': result})
        target = args[args.index('--target') + 1]
        root = '/'.join(target.split('/')[:3])
        return json.dumps({'filesystems': [self.rows[root]]})

    def command(self, tool, *args):
        self.assertEqual(tool, 'lsblk')
        if '--nodeps' in args:
            return self.rotational
        name = Path(args[-1]).name
        device = self.device if name == 'upload' else name
        return json.dumps({'blockdevices': [dict(type='disk', path='/dev/' + device, serial='serial-' + device)]})

    def metadata(self, path, **kwargs):
        if path.name == '.homecloud-storage-identity':
            return SimpleNamespace(st_mode=0o100600, st_dev=3, st_ino=42)
        if str(path) == self.volume['data'] and not self.exists:
            raise FileNotFoundError
        dev = {'db': 1, 'data': 2, 'upload': self.st_dev}.get(path.parts[2] if len(path.parts) > 2 else '')
        if path.name.startswith('homecloud-'):
            uid, gid = (70, 70) if dev == 1 else (self.uid, 65533)
            return SimpleNamespace(st_uid=uid, st_gid=gid, st_dev=dev, st_mode=0o40000 | self.mode)
        return SimpleNamespace(st_uid=0, st_gid=0, st_dev=dev, st_mode=0o40000 | self.parent_mode)

    def check(self, prepared=False, plan=None):
        usage = SimpleNamespace(f_bavail=1, f_frsize=4096, f_favail=10)
        with patch.object(p, 'ordinary_directory', side_effect=Path), \
                patch.object(p, 'host_findmnt', side_effect=self.findmnt), \
                patch.object(p, 'command', side_effect=self.command), \
                patch.object(p.os, 'statvfs', return_value=usage), \
                patch.object(Path, 'lstat', autospec=True, side_effect=self.metadata), \
                patch.object(Path, 'stat', autospec=True, side_effect=self.metadata):
            if plan is not None:
                options = [str(self.volume[key]) for key in
                           ('mount', 'uuid', 'serial', 'min_free_bytes', 'min_free_inodes')]
                return installer.assess_upload_disk(p, self.inventory, plan, options)
            return ssd.check_volume(self.inventory, self.volume, prepared)

    def test_install_checks_volume_before_data_directories_exist(self):
        plan = dict(dirs={}, files={}, tls=dict(cert='/opt/tls/crt', key='/opt/tls/key'))
        with patch.object(p.os.path, 'samefile', return_value=True) as host, \
                patch.object(p, 'check_data_directory') as existing, \
                patch.object(p.os, 'open', side_effect=AssertionError), \
                patch.object(p.sys, 'stderr', new_callable=io.StringIO) as output:
            binding = self.check(plan=plan)
            self.assertEqual(binding['mount_source'], '/dev/upload')
            self.assertEqual(binding['filesystem_type'], 'ext4')
            self.assertEqual(binding['filesystem_root'], '/homecloud-upload')
            host.assert_called_once_with('/proc/self/ns/mnt', '/proc/1/ns/mnt')
            existing.assert_not_called()
            self.assertIn('4096 байт и 10 inode', output.getvalue())
            self.assertNotIn('выключенным', output.getvalue())
            self.assertNotIn('включённым', output.getvalue())
            for changes in (dict(serial='other'), dict(uuid='uuid-db'), dict(min_free_bytes=4097),
                            dict(min_free_inodes=0)):
                with self.subTest(changes=changes), patch.dict(self.volume, changes), self.assertRaises(p.Refusal):
                    self.check(plan=plan)
            with patch.object(self, 'exists', True), self.assertRaises(p.Refusal):
                self.check(plan=plan)
            with patch.dict(plan['dirs'], {'/srv/upload/.runtime': None}), self.assertRaises(installer.Refusal):
                self.check(plan=plan)
            host.return_value = False
            with self.assertRaises(installer.Refusal):
                self.check(plan=plan)

    def test_existing_installation_and_fresh_volume(self):
        for fs in ('ext4', 'xfs'):
            self.rows['/srv/upload']['fstype'] = fs
            self.assertEqual(self.check(), dict(host_directory='/srv/upload/homecloud-upload',
                                                container_path='/ssd', filesystem_root='/homecloud-upload',
                                                mount_source='/dev/upload', filesystem_type=fs, prepared=False))
        self.device = 'db'
        self.volume['serial'] = 'serial-db'
        self.assertFalse(self.check()['prepared'])
        self.device = 'data'
        self.volume['serial'] = 'serial-data'
        with self.assertRaises(p.Refusal):
            self.check()

    def test_refuses_untrusted_mount_or_missing_capacity(self):
        for changes in (dict(serial='other'), dict(uuid='uuid-db'), dict(uuid='other'),
                        dict(min_free_bytes=4097), dict(min_free_inodes=11),
                        dict(identity_mode='system-root-lvm')):
            with self.subTest(changes=changes), patch.dict(self.volume, changes), self.assertRaises(p.Refusal):
                self.check()
        for changes in (dict(target='/'), dict(options='ro'), dict(fstype='tmpfs'),
                        dict(fsroot='/subdir'), dict(source='server:/share')):
            with self.subTest(changes=changes), patch.dict(self.rows['/srv/upload'], changes), self.assertRaises(p.Refusal):
                self.check()
        for changes in (dict(st_dev=1), dict(st_dev=2), dict(device='data'), dict(rotational='1'),
                        dict(rotational=''), dict(parent_mode=0o777), dict(exists=True),
                        dict(targets=self.targets + ['/srv/upload']),
                        dict(targets=self.targets + ['/srv/upload/hidden'])):
            with self.subTest(changes=changes), patch.dict(vars(self), changes), self.assertRaises(p.Refusal):
                self.check()

    def test_refuses_alias_mount_and_changed_device(self):
        self.targets.append('/srv/other')
        self.assertFalse(self.check()['prepared'])
        for changes in ({'/srv/other': '0:3'}, {'/srv/upload': '0:5'}):
            with self.subTest(changes=changes), patch.dict(self.devices, changes), self.assertRaises(p.Refusal):
                self.check()

    def test_refuses_changed_binding_after_disk_admission(self):
        for changes in (
            dict(source='/dev/other'),
            dict(fstype='xfs'),
            dict(uuid='other-uuid'),
            dict(fsroot='/other'),
            dict(options='ro'),
        ):
            with self.subTest(changes=changes):
                with patch.dict(self.binding_changes, changes):
                    with self.assertRaises(p.Refusal):
                        self.check()

    def test_marker_and_owner_required_for_prepared_mode(self):
        self.exists = True
        marker = dict(st_uid=1001, st_gid=65533, st_dev=3, st_ino=42, st_nlink=1, st_mode=0o100600)

        def verify(content=ssd.MARKER, **changes):
            with patch.object(ssd.os, 'open', return_value=42) as opened, \
                    patch.object(ssd.os, 'fdopen', return_value=io.BytesIO(content)), \
                    patch.object(ssd.os, 'fstat', return_value=SimpleNamespace(**{**marker, **changes})):
                result = self.check(prepared=True)
                opened.assert_called_once_with(Path(self.volume['data']) / '.homecloud-storage-identity',
                                               ssd.os.O_RDONLY | ssd.os.O_NOFOLLOW | ssd.os.O_NONBLOCK)
                return result

        self.assertTrue(verify()['prepared'])
        for changes in (dict(st_nlink=2), dict(st_dev=1), dict(st_ino=8), dict(st_mode=0o100644),
                        dict(st_uid=0), dict(content=ssd.MARKER + b'x')):
            with self.subTest(changes=changes), self.assertRaises(p.Refusal):
                verify(**changes)
        self.mode = 0o755
        with self.assertRaises(p.Refusal):
            verify()


if __name__ == '__main__':
    unittest.main()
