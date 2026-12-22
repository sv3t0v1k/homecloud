import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('replacement_fixture', Path(__file__).with_name('replacement-fixture.py'))
fixture = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fixture)
NONCE = '123456789abc'

class ReplacementFixtureTests(unittest.TestCase):
    def test_loss_boot_never_attaches_old_disk_and_has_no_egress(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            for role in fixture.ROLES:
                path = root / (role + '.raw')
                path.write_bytes(b'fake qemu argument file')
                path.chmod(0o600)
            initial = fixture.qemu_args(root, NONCE, 'capture')
            recovery = fixture.qemu_args(root, NONCE, 'replace')
            self.assertIn(f'file={root}/oldsource.raw', ' '.join(initial))
            self.assertNotIn(f'file={root}/oldsource.raw', ' '.join(recovery))
            self.assertIn(f'file={root}/newsource.raw', ' '.join(recovery))
            self.assertIn('user,id=out,ipv6=off,restrict=on', recovery)
            self.assertNotIn('hostfwd', ' '.join(recovery))

    def test_refuses_alias_or_unbound_product_command(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            for role in fixture.ROLES:
                (root / (role + '.raw')).write_bytes(b'fixture')
                (root / (role + '.raw')).chmod(0o600)
            (root/'newsource.raw').unlink()
            os.link(root/'oldsource.raw',root/'newsource.raw')
            with self.assertRaises(ValueError):
                fixture.qemu_args(root, NONCE, 'replace')
        claim = fixture.ReplacementBinding(NONCE,'release','a'*64,'hc_20261222T010203Z_1234567890abcdef','source-1')
        with self.assertRaises(ValueError):
            fixture.replacement_argv(claim, fixture_id=NONCE, signed_channel='test',
                                     signed_manifest='a'*64, absent_old_extent=True)
        with self.assertRaises(ValueError):
            fixture.replacement_argv(claim, fixture_id=NONCE, signed_channel='release',
                                     signed_manifest='a'*64, absent_old_extent=False)
        self.assertEqual(fixture.replacement_argv(claim, fixture_id=NONCE, signed_channel='release',
                                      signed_manifest='a'*64, absent_old_extent=True),
                         ['/usr/local/sbin/homecloud-user-update','recovery-replace',
                          'hc_20261222T010203Z_1234567890abcdef','source-1'])

    def test_persistent_target_is_exact_and_second_boot_is_sealed(self):
        uuid = '11223344-2233-4455-6677-8899aabbccdd'
        row = ' '.join(fixture.persistent_mount_fields('source-1',uuid,'ext4'))
        fixture.require_persistent_mount(row + '\n','source-1',uuid,'ext4')
        for wrong in (row + '\n' + row, row.replace(' rw ', ' rw,bind '),
                      row.replace(' ext4 ', ' xfs '), row.replace('/source-1','/wrong')):
            with self.subTest(wrong=wrong), self.assertRaises(ValueError):
                fixture.require_persistent_mount(wrong,'source-1',uuid,'ext4')
        self.assertIn('ConditionPathExists=/etc/hc-fixture-replacement-second-boot.json',
                      fixture.SECOND_BOOT_UNIT)
        self.assertIn('ExecStart=/usr/bin/python3 -IB /opt/hc-fixture/replacement-second-boot.py',
                      fixture.SECOND_BOOT_UNIT)

if __name__ == '__main__':
    unittest.main()
