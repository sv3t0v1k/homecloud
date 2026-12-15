#!/usr/bin/env python3
"""Admission fixtures: metadata/device/mountinfo подменены, Docker API не используется."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


class GateTests(unittest.TestCase):
    def setUp(self):
        self.role = 'backend'
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.runroot = self.root / 'run'
        self.runroot.mkdir()
        self.maintenance = self.runroot / 'maintenance'
        self.maintenance.mkdir(mode=0o711)
        self.maintenance.chmod(0o711)
        self.data = self.root / 'data'
        self.data.mkdir()
        (self.data / '.tmp').mkdir()
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.dev = self.runroot / 'dev'
        (self.dev / 'disk/by-uuid').mkdir(parents=True)
        (self.dev / 'sda1').touch()
        (self.dev / 'disk/by-uuid/real-uuid').symlink_to('../../sda1')
        self.config = self.runroot / 'startup.gate'
        self.config.write_text('backend real-uuid /srv/hdd /srv/hdd/storage 1001 65533\n')
        self.marker = self.runroot / 'volume-marker'
        self.marker.write_text('homecloud-v1 backend real-uuid\n')
        self.host = self.runroot / 'host-mountinfo'
        self.host.write_text('1 0 8:1 / /srv/hdd rw shared:1 - ext4 /dev/sda1 rw\n')
        self.mounts = self.root / 'mountinfo'
        self.mounts.write_text(f'2 0 8:1 /storage {self.data} rw - ext4 /dev/sda1 rw\n'
                              f'3 0 8:1 /.homecloud-backend {self.marker} ro - ext4 /dev/sda1 rw\n'
                              f'4 0 8:1 /maintenance {self.maintenance} ro - ext4 /dev/sda1 rw\n')
        self.metadata = {str(self.config): '0:0:644', str(self.marker): '1001:65533:400',
                         str(self.data): '1001:65533:700', str(self.data / '.tmp'): '1001:65533:700',
                         str(self.maintenance): '0:0:711'}
        # stat rdev/owner подменены; -b заменён на -e только в fixture-копии.
        stat = self.bin / 'stat'
        stat.write_text('#!/usr/bin/env python3\nimport json,os,sys\n'
                        'm=json.loads(os.environ["FIXTURE_METADATA"])\n'
                        'print(m.get(sys.argv[-1]+":"+sys.argv[-2],'
                        '{"%t":"8","%T":"1"}.get(sys.argv[-2],m.get(sys.argv[-1],"bad"))))\n')
        stat.chmod(0o755)
        self.proof = self.root / 'writer-proof'
        self.writer = self.root / 'writer'
        self.writer.write_text('#!/bin/sh\nprintf "%s\\n" "$@" > "' + str(self.proof) + '"\n')
        self.writer.chmod(0o755)
        script = Path(__file__).with_name('startup-gate.sh').read_text()
        script = script.replace('/run/homecloud', str(self.runroot))
        script = script.replace('/proc/self/mountinfo', str(self.mounts))
        script = script.replace('data=/storage', 'data=' + str(self.data))
        script = script.replace('[ -b "$device" ]', '[ -e "$device" ]')
        script = script.replace('[ -b "$source_device" ]', '[ -e "$source_device" ]')
        script = script.replace('exec sh docker/entrypoint.sh', 'exec ' + str(self.writer))
        self.script = self.root / 'gate.sh'
        self.script.write_text(script)

    def run_gate(self, allowed=False, *, args=None):
        args = ['node', 'dist/main.js', 'literal arg'] if args is None else list(args)
        result = subprocess.run(['sh', str(self.script), self.role, *args],
                                capture_output=True, text=True,
                                env={**{k: v for k, v in os.environ.items()
                                            if not k.startswith('UPLOAD_SSD_')},
                                     **getattr(self, 'ssd_env', {}), 'PATH': str(self.bin) + ':' + os.environ['PATH'],
                                     'FIXTURE_METADATA': json.dumps(self.metadata), 'PGDATA': str(self.data), 'STORAGE_PATH': str(self.data)})
        self.assertEqual(result.returncode == 0, allowed, result.stderr)
        self.assertEqual(self.proof.exists(), allowed)
        if allowed:
            self.assertEqual(self.proof.read_text(), ''.join(arg + '\n' for arg in args))

    def test_correct_bind_and_literal_argv(self): self.run_gate(True)
    def test_missing_host_mount_existing_directory(self):
        self.host.write_text('1 0 8:2 / / rw - ext4 /dev/sda2 rw\n')
        self.run_gate()
    def test_late_correct_host_mount_stale_underlay_bind(self):
        self.mounts.write_text(self.mounts.read_text().replace('2 0 8:1', '2 0 8:2'))
        self.run_gate()
    def test_cloned_marker_on_root_disk(self):
        self.mounts.write_text(self.mounts.read_text().replace('8:1', '8:2'))
        self.run_gate()
    def test_wrong_source(self):
        self.mounts.write_text(self.mounts.read_text().replace('/dev/sda1', '/dev/sdb1'))
        self.run_gate()
    def test_wrong_bind_root(self):
        self.mounts.write_text(self.mounts.read_text().replace('/storage ', '/wrong '))
        self.run_gate()
    def test_wrong_uuid(self):
        self.config.write_text(self.config.read_text().replace('real-uuid', 'other-uuid'))
        self.run_gate()
    def test_readonly_data(self):
        self.mounts.write_text(self.mounts.read_text().replace(f'{self.data} rw', f'{self.data} ro'))
        self.run_gate()
    def test_readonly_superblock(self):
        self.mounts.write_text(self.mounts.read_text().replace('/dev/sda1 rw', '/dev/sda1 ro'))
        self.run_gate()
    def test_wrong_marker(self):
        self.marker.write_text('homecloud-v1 backend other-uuid\n')
        self.run_gate()
    def test_marker_symlink(self):
        self.marker.unlink(); self.marker.symlink_to(self.config)
        self.run_gate()
    def test_wrong_permissions(self):
        self.metadata[str(self.data)] = '1001:65533:777'
        self.run_gate()
    def test_writable_gate(self):
        self.metadata[str(self.config)] = '1001:65533:644'
        self.run_gate()
    def test_tmp_symlink(self):
        (self.data / '.tmp').rmdir(); (self.data / '.tmp').symlink_to(self.root)
        self.run_gate()
    def test_wrong_tmp_permissions(self):
        self.metadata[str(self.data / '.tmp')] = '1001:65533:755'
        self.run_gate()
    def test_nested_file_mount(self):
        with self.mounts.open('a') as stream:
            stream.write(f'4 2 8:2 /file {self.data}/file rw - ext4 /dev/sda2 rw\n')
        self.run_gate()
    def test_ambiguous_bind(self):
        with self.mounts.open('a') as stream:
            stream.write(self.mounts.read_text().splitlines()[0] + '\n')
        self.run_gate()
    def test_ambiguous_bind_with_invalid_second_fs(self):
        with self.mounts.open('a') as stream:
            stream.write(self.mounts.read_text().splitlines()[0].replace('ext4', 'overlay') + '\n')
        self.run_gate()
    def test_ambiguous_host_with_invalid_second_fs(self):
        with self.host.open('a') as stream:
            stream.write(self.host.read_text().splitlines()[0].replace('ext4', 'overlay') + '\n')
        self.run_gate()
    def test_repeated_start_revalidates_mount(self):
        self.run_gate(True)
        self.proof.unlink()
        self.host.write_text('')
        self.run_gate()
    def test_maintenance_marker_blocks_backend(self):
        (self.maintenance / 'maintenance.inhibit').write_text('active')
        self.run_gate()

    def test_dangling_maintenance_marker_blocks_backend(self):
        (self.maintenance / 'maintenance.inhibit').symlink_to(
            self.maintenance / 'missing'
        )
        self.run_gate()

    def test_missing_maintenance_mount_blocks_backend(self):
        lines = self.mounts.read_text().splitlines(keepends=True)
        self.mounts.write_text(''.join(
            line for line in lines
            if str(self.maintenance) not in line
        ))
        self.run_gate()

    def test_writable_maintenance_mount_blocks_backend(self):
        self.mounts.write_text(
            self.mounts.read_text().replace(
                f'{self.maintenance} ro -',
                f'{self.maintenance} rw -'
            )
        )
        self.run_gate()

    def test_wrong_maintenance_permissions_block_backend(self):
        self.metadata[str(self.maintenance)] = '0:0:777'
        self.run_gate()

    def test_backend_cannot_enable_root_mode(self):
        self.config.write_text('backend real-uuid / /project/storage 1001 65533 system-root-lvm\n')
        self.run_gate()
    def test_unknown_identity_mode(self):
        self.config.write_text(self.config.read_text().rstrip()+' arbitrary\n')
        self.run_gate()
    def test_extra_fields(self):
        self.config.write_text(self.config.read_text().rstrip()+' dedicated arbitrary\n')
        self.run_gate()
    def test_legacy_cannot_use_root(self):
        self.config.write_text('backend real-uuid / /project/storage 1001 65533\n')
        self.run_gate()


class DatabaseGateTests(unittest.TestCase):
    run_gate = GateTests.run_gate
    def setUp(self):
        GateTests.setUp(self)
        self.role = 'db'
        self.config.write_text('db real-uuid /srv/hdd /srv/hdd/storage 1001 65533\n')
        self.marker.write_text('homecloud-v1 db real-uuid\n')
        self.mounts.write_text(self.mounts.read_text().replace('.homecloud-backend', '.homecloud-db'))
        script = self.script.read_text()
        script = script.replace('data=/var/lib/postgresql/data', 'data=' + str(self.data))
        script = script.replace('exec /usr/local/bin/docker-entrypoint.sh', 'exec ' + str(self.writer))
        self.script.write_text(script)
    test_verified_database = GateTests.test_correct_bind_and_literal_argv
    test_missing_mount = GateTests.test_missing_host_mount_existing_directory
    test_stale_bind = GateTests.test_late_correct_host_mount_stale_underlay_bind
    test_nested_file_mount = GateTests.test_nested_file_mount
    test_ambiguous_bind = GateTests.test_ambiguous_bind_with_invalid_second_fs
    def test_wal_symlink(self):
        (self.data / 'pg_wal').symlink_to(self.root)
        self.run_gate()
    def test_external_tablespace(self):
        (self.data / 'pg_tblspc').mkdir()
        (self.data / 'pg_tblspc/42').symlink_to(self.root)
        self.run_gate()


class RootLVMGateTests(unittest.TestCase):
    run_gate=GateTests.run_gate
    def setUp(self):
        DatabaseGateTests.setUp(self)
        self.host_data='/home/hs/homecloud-test/data/postgres'
        self.source='/dev/mapper/ubuntu--vg-ubuntu--lv'
        self.config.write_text(f'db real-uuid / {self.host_data} 1001 65533 system-root-lvm\n')
        alias=self.dev/'disk/by-uuid/real-uuid'
        alias.unlink();alias.symlink_to('../../dm-0')
        (self.dev/'dm-0').touch()
        (self.dev/'mapper').mkdir()
        (self.dev/'mapper/ubuntu--vg-ubuntu--lv').symlink_to('../dm-0')
        self.host.write_text(f'1 0 8:1 / / rw - ext4 {self.source} rw\n')
        self.mounts.write_text(f'2 0 8:1 {self.host_data} {self.data} rw - ext4 {self.source} rw\n'
                              f'3 0 8:1 /home/hs/homecloud-test/data/.homecloud-db {self.marker} ro - ext4 {self.source} rw\n')
    def test_mapper_alias_same_rdev(self):self.run_gate(True)
    def test_wrong_source_rdev(self):
        self.metadata[str(self.dev/'mapper/ubuntu--vg-ubuntu--lv')+':%T']='2'
        self.run_gate()
    def test_missing_source_metadata(self):
        (self.dev/'mapper/ubuntu--vg-ubuntu--lv').unlink()
        self.run_gate()
    def test_stale_underlay_bind(self):
        self.mounts.write_text(self.mounts.read_text().replace('2 0 8:1','2 0 8:2'))
        self.run_gate()
    def test_wrong_root_bind(self):
        self.mounts.write_text(self.mounts.read_text().replace(self.host_data+' ', '/wrong '))
        self.run_gate()
    def test_wrong_marker_root(self):
        self.mounts.write_text(self.mounts.read_text().replace('/data/.homecloud-db','/else/.homecloud-db'))
        self.run_gate()
    def test_root_subtree_mount(self):
        self.host.write_text(self.host.read_text().replace('8:1 / /','8:1 /subtree /'))
        self.run_gate()
    def test_xfs_root_refused(self):
        self.host.write_text(self.host.read_text().replace('ext4','xfs'))
        self.run_gate()
    def test_root_requires_explicit_mode(self):
        self.config.write_text(self.config.read_text().replace(' system-root-lvm',''))
        self.run_gate()
    def test_root_mode_cannot_use_plain_partition(self):
        alias=self.dev/'disk/by-uuid/real-uuid'
        alias.unlink();alias.symlink_to('../../sda1')
        self.run_gate()
    def test_repeated_start_revalidates_mapper_source(self):
        self.run_gate(True);self.proof.unlink()
        self.metadata[str(self.dev/'mapper/ubuntu--vg-ubuntu--lv')+':%T']='2'
        self.run_gate()
    def test_external_tablespace(self):
        (self.data / 'pg_tblspc').mkdir()
        (self.data / 'pg_tblspc/42').symlink_to(self.root)
        self.run_gate()


class UploadSSDGateTests(unittest.TestCase):
    run_gate = GateTests.run_gate

    def setUp(self):
        GateTests.setUp(self)

        self.off_gate = self.config.read_text()
        self.config.write_text(self.off_gate.rstrip('\n') +
                               ' dedicated-upload-on upload-uuid\n')
        self.metadata[str(self.config) + ':%u:%g:%a:%h'] = '0:0:644:1'
        with self.mounts.open('a') as f:
            f.write(f'9 0 8:2 /startup-backend.gate {self.config} '
                    'ro - ext4 /dev/sda2 rw\n')
        self.base_mounts = self.mounts.read_text()

        self.upload = self.root / 'upload'
        self.upload.mkdir(mode=0o700)

        self.upload_gate = self.runroot / 'startup-upload.gate'
        self.upload_gate.write_text(
            'upload upload-uuid /srv/upload '
            '/srv/upload/homecloud-upload '
            '1001 65533 /dev/sdc1 ext4\n'
        )

        self.upload_marker = self.upload / '.homecloud-storage-identity'
        self.upload_marker.write_text(
            '{"version":1,'
            '"storageLocationId":"99ca4521-b94d-4d54-94a8-7c207af52202",'
            '"machineKey":"ssd-upload-workspace",'
            '"mountKey":"ssd-upload-storage"}\n'
        )
        self.upload_marker.chmod(0o600)

        (self.dev / 'sdc1').touch()

        alias = self.dev / 'disk/by-uuid/upload-uuid'
        alias.symlink_to('../../sdc1')

        self.metadata.update({
            str(alias) + ':%t': '8',
            str(alias) + ':%T': '21',
            str(self.upload_gate): '0:0:644:1',
            str(self.upload): '1001:65533:700',
            str(self.upload) + ':%d': '2081',
            str(self.data) + ':%d': '2049',
        })

        with self.host.open('a') as f:
            f.write(
                '10 0 8:33 / /srv/upload rw - ext4 /dev/sdc1 rw\n'
            )

        with self.mounts.open('a') as f:
            f.write(
                f'11 0 8:33 /homecloud-upload {self.upload} '
                'rw - ext4 /dev/sdc1 rw\n'
                f'12 0 8:2 /startup-upload.gate {self.upload_gate} '
                'ro - ext4 /dev/sda2 rw\n'
            )

        self.ssd_env = {
            'UPLOAD_SSD_ENABLED': 'true',
            'UPLOAD_SSD_RECOVERY_MODE': 'manual',
            'UPLOAD_SSD_PATH': '/ssd',
            'UPLOAD_SSD_MOUNT_ROOT': '/homecloud-upload',
            'UPLOAD_SSD_MOUNT_SOURCE': '/dev/sdc1',
            'UPLOAD_SSD_FS_TYPE': 'ext4',
        }

        self.script.write_text(
            self.script.read_text().replace(
                'upload_data=/ssd',
                'upload_data=' + str(self.upload),
            ).replace(
                '[ -b "$device" ]',
                '[ -e "$device" ]',
            )
        )

    def test_enabled(self):
        self.run_gate(True)

    def test_ssd_api_without_inhibitor_needs_no_grant(self):
        self.run_gate(True, args=['node', 'dist/main.js'])

    def test_ssd_api_with_inhibitor_requires_grant(self):
        marker = self.maintenance / 'maintenance.inhibit'
        marker.write_text('homecloud-maintenance-v1\n')
        marker.chmod(0o600)
        self.run_gate(False, args=['node', 'dist/main.js'])

    def test_ssd_api_with_dangling_inhibitor_fails_closed(self):
        marker = self.maintenance / 'maintenance.inhibit'
        marker.symlink_to(self.maintenance / 'missing')
        self.run_gate(False, args=['node', 'dist/main.js'])

    def test_required_upload_refuses_missing_override(self):
        self.ssd_env = {'UPLOAD_SSD_ENABLED': 'false',
                        'UPLOAD_SSD_RECOVERY_MODE': 'manual'}
        self.upload_gate.unlink()
        self.mounts.write_text(self.base_mounts)
        self.run_gate()

    def test_required_upload_refuses_missing_environment(self):
        self.ssd_env = {}
        self.upload_gate.unlink()
        self.mounts.write_text(self.base_mounts)
        self.run_gate()

    def test_legacy_off_gate_refuses_on(self):
        self.config.write_text(self.off_gate)
        self.run_gate()

    def test_required_upload_uuid_mismatch(self):
        self.config.write_text(self.config.read_text().replace(
            'upload-uuid', 'different-uuid'))
        self.run_gate()

    def test_required_gate_mount_missing(self):
        self.mounts.write_text(''.join(line for line in
            self.mounts.read_text().splitlines(keepends=True)
            if f' {self.config} ' not in line))
        self.run_gate()

    def test_required_gate_mount_writable(self):
        self.mounts.write_text(self.mounts.read_text().replace(
            f'{self.config} ro', f'{self.config} rw'))
        self.run_gate()

    def test_required_gate_link_count(self):
        self.metadata[str(self.config) + ':%u:%g:%a:%h'] = '0:0:644:2'
        self.run_gate()

    def test_required_gate_noncanonical_spacing(self):
        self.config.write_text(self.config.read_text().replace(
            ' dedicated-upload-on', '  dedicated-upload-on'))
        self.run_gate()

    def test_upload_device_metadata_unavailable(self):
        del self.metadata[str(self.upload) + ':%d']
        self.run_gate()

    def test_storage_device_metadata_unavailable(self):
        del self.metadata[str(self.data) + ':%d']
        self.run_gate()

    def test_wrong_mode(self):
        self.ssd_env['UPLOAD_SSD_ENABLED'] = 'yes'
        self.run_gate()

    def test_off_with_mapping(self):
        self.config.write_text(self.off_gate)
        self.ssd_env['UPLOAD_SSD_ENABLED'] = 'false'
        self.run_gate()

    def test_off_with_stale_mounts(self):
        self.config.write_text(self.off_gate)
        self.ssd_env = {'UPLOAD_SSD_ENABLED': 'false'}
        self.upload_gate.unlink()
        self.run_gate()

    def test_missing_gate(self):
        self.upload_gate.unlink()
        self.run_gate()

    def test_gate_symlink(self):
        self.upload_gate.unlink()
        self.upload_gate.symlink_to(self.config)
        self.run_gate()

    def test_wrong_gate_permissions(self):
        self.metadata[str(self.upload_gate)] = '1001:65533:644:1'
        self.run_gate()

    def test_writable_gate_bind(self):
        self.mounts.write_text(self.mounts.read_text().replace(
            f'{self.upload_gate} ro', f'{self.upload_gate} rw'))
        self.run_gate()

    def test_gate_trailing_bytes(self):
        with self.upload_gate.open('a') as f:
            f.write('unexpected')
        self.run_gate()

    def test_missing_mount(self):
        self.host.write_text(
            self.host.read_text().splitlines()[0] + '\n')
        self.run_gate()

    def test_stale_underlay_bind(self):
        self.mounts.write_text(
            self.mounts.read_text().replace('11 0 8:33', '11 0 8:2'))
        self.run_gate()

    def test_wrong_uuid(self):
        self.upload_gate.write_text(self.upload_gate.read_text().replace(
            'upload-uuid', 'wrong-uuid'))
        self.run_gate()

    def test_wrong_bind_root(self):
        self.mounts.write_text(self.mounts.read_text().replace(
            '/homecloud-upload ', '/wrong-root '))
        self.run_gate()

    def test_wrong_filesystem(self):
        self.mounts.write_text(self.mounts.read_text().replace(
            'ext4 /dev/sdc1', 'xfs /dev/sdc1'))
        self.run_gate()

    def test_wrong_mapping(self):
        self.ssd_env['UPLOAD_SSD_MOUNT_SOURCE'] = '/dev/sdd1'
        self.run_gate()

    def test_readonly_bind(self):
        self.mounts.write_text(self.mounts.read_text().replace(
            f'{self.upload} rw', f'{self.upload} ro'))
        self.run_gate()

    def test_readonly_superblock(self):
        self.mounts.write_text(self.mounts.read_text().replace(
            '/dev/sdc1 rw', '/dev/sdc1 ro'))
        self.run_gate()

    def test_nested_mount(self):
        with self.mounts.open('a') as f:
            f.write(f'13 11 8:33 /nested {self.upload}/nested '
                    'rw - ext4 /dev/sdc1 rw\n')
        self.run_gate()

    def test_duplicate_host_mount(self):
        with self.host.open('a') as f:
            f.write('14 0 8:33 / /srv/duplicate rw - ext4 /dev/sdc1 rw\n')
        self.run_gate()

    def test_shared_storage_device(self):
        self.metadata[str(self.upload) + ':%d'] = '2049'
        self.run_gate()

    def test_wrong_directory_permissions(self):
        self.metadata[str(self.upload)] = '1001:65533:777'
        self.run_gate()

    def test_missing_marker(self):
        self.upload_marker.unlink()
        self.run_gate()

    def test_wrong_marker(self):
        self.upload_marker.write_text('wrong')
        self.run_gate()

    def test_marker_symlink(self):
        self.upload_marker.unlink()
        self.upload_marker.symlink_to(self.config)
        self.run_gate()

    def test_marker_permissions(self):
        self.upload_marker.chmod(0o644)
        self.run_gate()

    def test_marker_hardlink(self):
        os.link(self.upload_marker, self.upload / 'extra-link')
        self.run_gate()

    def test_marker_fifo(self):
        self.upload_marker.unlink()
        os.mkfifo(self.upload_marker)
        self.run_gate()

    def test_restart_revalidates_ssd(self):
        self.run_gate(True)
        self.proof.unlink()
        self.upload_marker.unlink()
        self.run_gate()


if __name__ == '__main__':
    unittest.main()
