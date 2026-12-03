import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from contextlib import contextmanager, nullcontext
from unittest import mock


SPEC = importlib.util.spec_from_file_location('update_backup', Path(__file__).with_name('update-backup.py'))
backup = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(backup)
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import recovery_storage
sys.path.pop(0)
IDENTITY = 'a' * 64
RUNTIME_IDENTITY = 'c' * 64
BACKUP_ID = '20261203_031122_1234abcd'
SERVICES = {
    name: ['a' * 64, 'sha256:' + 'b' * 64]
    for name in ('db', 'backend', 'frontend', 'ingress')
}


def put(directory, name, data):
    path = directory / name
    path.write_bytes(data)
    path.chmod(0o600)
    return path


def write_backup(directory, identity=IDENTITY):
    db_name = f'homecloud_db_{BACKUP_ID}.sql.gz'
    storage_name = f'homecloud_storage_{BACKUP_ID}.tar.gz'
    db = b'database backup bytes'
    storage = b'storage archive bytes'
    put(directory, db_name, db)
    put(directory, storage_name, storage)
    meta = f'homecloud_{BACKUP_ID}.meta'
    sidecar = meta + '.sha256'
    payload = json.dumps({
        'format_version': '1', 'backup_id': BACKUP_ID,
        'db_dump': db_name, 'db_dump_size': len(db),
        'db_dump_sha256': hashlib.sha256(db).hexdigest(),
        'storage_archive': storage_name, 'storage_archive_size': len(storage),
        'storage_archive_sha256': hashlib.sha256(storage).hexdigest(),
        'app_version': 'manifest:' + identity,
    }).encode()
    put(directory, meta, payload)
    put(directory, sidecar, (hashlib.sha256(payload).hexdigest() + '  ' + meta + '\n').encode())
    return {
        'event': 'backup_completed', 'exit_code': 0, 'backup_id': BACKUP_ID,
        'db_dump': db_name, 'storage_archive': storage_name, 'meta': meta, 'meta_sha256': sidecar,
    }


class CheckpointTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name).resolve()
        self.storage = mock.Mock()
        self.storage.assert_no_release_foreign_transaction = mock.Mock()
        self.completions = []
        self.environment = {
            'HOMECLOUD_RECOVERY_MANIFEST_SHA256': IDENTITY,
            'HOMECLOUD_RECOVERY_RUNTIME_SHA256': RUNTIME_IDENTITY,
            'BACKUP_DIR': str(self.directory),
        }

        @contextmanager
        def fenced_window(*, restart, before_stop):
            self.assertFalse(restart)
            before_stop([1, 2], {'bind_identity': [1, 3]}, SERVICES)
            self.assertTrue((self.directory / 'capture.json').is_file())
            yield {'operation_fd': 10, 'marker_identity': [1, 2]}
            self.assertTrue((self.directory / 'checkpoint.json').is_file())
            self.completions.append('fenced checkpoint complete')

        self.storage.release_backup_window.side_effect = fenced_window

    def test_publishes_verified_capture_before_releasing_maintenance_without_restart(self):
        def run(*args, **kwargs):
            self.assertEqual(kwargs['env']['BACKUP_DIR'], str(self.directory))
            self.assertEqual(kwargs['env']['HOMECLOUD_BACKUP_OPERATION_FD'], '10')
            self.assertEqual(json.loads(kwargs['env']['HOMECLOUD_BACKUP_MARKER_IDENTITY']), [1, 2])
            self.assertEqual(kwargs['pass_fds'], (10, 11))
            return subprocess.CompletedProcess(args, 0, json.dumps(write_backup(self.directory)).encode())

        with mock.patch.object(backup.subprocess, 'run', side_effect=run):
            receipt = backup.capture_active(
                self.storage, Path('/opt/homecloud/repo'), (10, 11),
                self.environment,
                self.directory,
            )
        self.assertEqual(receipt['backup_id'], BACKUP_ID)
        self.assertEqual(receipt['installed_manifest_sha256'], IDENTITY)
        self.assertEqual(receipt['marker_identity'], [1, 2])
        self.assertEqual(receipt, json.loads((self.directory / 'checkpoint.json').read_bytes()))
        self.assertEqual(self.completions, ['fenced checkpoint complete'])

    def test_corrupt_storage_keeps_maintenance_incomplete_even_with_success_event(self):
        def run(*args, **kwargs):
            receipt = write_backup(self.directory)
            put(self.directory, receipt['storage_archive'], b'changed')
            return subprocess.CompletedProcess(args, 0, json.dumps(receipt).encode())

        with mock.patch.object(backup.subprocess, 'run', side_effect=run):
            with self.assertRaises(backup.CheckpointError):
                backup.capture_active(
                    self.storage, Path('/opt/homecloud/repo'), (10, 11),
                    self.environment,
                    self.directory,
                )
        self.assertEqual(self.completions, [])
        self.assertFalse((self.directory / 'checkpoint.json').exists())
        self.assertTrue((self.directory / 'capture.json').exists())

    def test_interrupted_capture_recovers_using_pre_stop_identity_without_backup(self):
        def fail(*args, **kwargs):
            raise subprocess.TimeoutExpired(args, 3600)

        with mock.patch.object(backup.subprocess, 'run', side_effect=fail):
            with self.assertRaises(subprocess.TimeoutExpired):
                backup.capture_active(self.storage, Path('/opt/homecloud/repo'), (10, 11),
                                      self.environment, self.directory)

        self.storage.release_backup_operation_lock.return_value = nullcontext(10)
        self.storage.resolve_storage.return_value = {'bind_identity': [1, 3]}
        result = backup.recover_active(self.storage, self.environment, self.directory)

        self.assertIsNone(result['backup_id'])
        self.assertEqual(result['marker_identity'], [1, 2])
        self.storage.abort_release_backup.assert_called_once_with({'bind_identity': [1, 3]}, 10, [1, 2], SERVICES)

        with self.assertRaises(backup.CheckpointError):
            backup.recover_active(self.storage,
                                  {**self.environment, 'HOMECLOUD_RECOVERY_RUNTIME_SHA256': 'd' * 64},
                                  self.directory)
        self.assertEqual(self.storage.abort_release_backup.call_count, 1)

    def test_absent_capture_evidence_does_not_restart_or_clear(self):
        self.storage.release_backup_operation_lock.return_value = nullcontext(10)
        with self.assertRaises(FileNotFoundError):
            backup.recover_active(self.storage, self.environment, self.directory)
        self.storage.abort_release_backup.assert_not_called()
        self.storage.restart_existing_services.assert_not_called()

    def test_abort_quiesces_original_services_before_clearing_owned_marker(self):
        marker = put(self.directory, 'maintenance.inhibit', b'inhibit')
        marker_identity = [marker.stat().st_dev, marker.stat().st_ino]
        snapshot = {'project': 'homecloud-user', 'type': 'bind', 'target': '/storage'}
        inventory = {name: {'Id': pair[0], 'Image': pair[1]} for name, pair in SERVICES.items()}
        events = mock.Mock()
        calls = {
            'test_channel': mock.Mock(return_value=False),
            'verify_inherited_operation_lock': events.verify_lock,
            'assert_no_release_foreign_transaction': events.no_foreign,
            'checked_storage': events.check_storage,
            'release_service_inventory': mock.Mock(return_value=inventory),
            'release_backend_admission': events.check_backend,
            'verify_backup_inhibitor': events.check_inhibitor,
            'release_compose': events.compose,
            'verify_backup_capture': events.check_stopped,
            'finish_backup_maintenance': events.finish,
            'restart_existing_services': events.restart,
        }
        with mock.patch.multiple(recovery_storage, RELEASE_MAINTENANCE_ROOT=self.directory, **calls):
            events.check_inhibitor.side_effect = recovery_storage.StorageError('different owner')
            with self.assertRaisesRegex(recovery_storage.StorageError, 'different owner'):
                recovery_storage.abort_release_backup(snapshot, 10, marker_identity, SERVICES)
            events.compose.assert_not_called()
            events.restart.assert_not_called()

            events.check_inhibitor.side_effect = None
            events.reset_mock()
            recovery_storage.abort_release_backup(snapshot, 10, marker_identity, SERVICES)
            self.assertEqual(events.mock_calls[-5:], [
                mock.call.check_inhibitor(snapshot, inventory['backend'], expected_identity=marker_identity),
                mock.call.compose('stop', '--timeout', '60', 'ingress', 'frontend', 'backend'),
                mock.call.check_stopped(snapshot, 10, marker_identity),
                mock.call.finish(snapshot, marker_identity),
                mock.call.restart(snapshot, inventory),
            ])

            put(self.directory, 'restore.pending.json', b'{}')
            events.reset_mock()
            with self.assertRaisesRegex(recovery_storage.StorageError, 'Unfinished restore'):
                recovery_storage.abort_release_backup(snapshot, 10, marker_identity, SERVICES)
            events.compose.assert_not_called()
            events.restart.assert_not_called()

    def test_rejects_replayed_manifest_and_linked_backup_artifacts(self):
        receipt = write_backup(self.directory)
        with self.assertRaises(backup.CheckpointError):
            backup.verify_backup(self.directory, BACKUP_ID, 'f' * 64)
        os.link(self.directory / receipt['db_dump'], self.directory / 'alias')
        with self.assertRaises(backup.CheckpointError):
            backup.verify_backup(self.directory, BACKUP_ID, IDENTITY)

    def test_recovers_old_services_only_after_completing_the_recorded_marker(self):
        write_backup(self.directory)
        receipt = {
            'format': backup.FORMAT, 'installed_manifest_sha256': IDENTITY,
            'backup_id': BACKUP_ID, 'marker_identity': [1, 2],
        }
        backup.write_control(self.directory, receipt)
        self.storage.RELEASE_MAINTENANCE_ROOT = self.directory / 'maintenance'
        self.storage.RELEASE_MAINTENANCE_ROOT.mkdir()
        self.storage.MAINTENANCE_MARKER = 'maintenance.inhibit'
        put(self.storage.RELEASE_MAINTENANCE_ROOT, self.storage.MAINTENANCE_MARKER, b'inhibit')
        self.storage.release_backup_operation_lock.return_value = nullcontext(10)
        self.storage.assert_no_release_foreign_transaction = mock.Mock()
        snapshot = {'project': 'homecloud-user'}
        self.storage.resolve_storage.return_value = snapshot
        environment = {'HOMECLOUD_RECOVERY_MANIFEST_SHA256': IDENTITY}

        self.storage.finish_backup_maintenance.side_effect = ValueError('marker identity changed')
        with self.assertRaises(ValueError):
            backup.recover_active(self.storage, environment, self.directory)
        self.storage.restart_existing_services.assert_not_called()

        self.storage.finish_backup_maintenance.side_effect = None
        self.assertEqual(backup.recover_active(self.storage, environment, self.directory), receipt)
        self.assertEqual(self.storage.method_calls[-3:], [
            mock.call.verify_backup_capture(snapshot, 10, [1, 2]),
            mock.call.finish_backup_maintenance(snapshot, [1, 2]),
            mock.call.restart_existing_services(snapshot),
        ])

        marker = self.storage.RELEASE_MAINTENANCE_ROOT / self.storage.MAINTENANCE_MARKER
        marker.unlink()
        put(marker.parent, 'restore.pending.json', b'{}')
        self.storage.restart_existing_services.reset_mock()
        with self.assertRaises(backup.CheckpointError):
            backup.recover_active(self.storage, environment, self.directory)
        self.storage.restart_existing_services.assert_not_called()

    def test_runs_signed_legacy_helper_with_active_runtime_authority(self):
        root = Path('/opt/homecloud/repo')
        directory = Path('/var/lib/homecloud-update/checkpoints') / IDENTITY
        helper_root = root.parent / '.homecloud-updater' / IDENTITY / 'repo'
        environment = {
            'HOMECLOUD_RECOVERY_ROOT': str(root),
            'HOMECLOUD_RECOVERY_MANIFEST_SHA256': IDENTITY,
        }
        receipt = {
            'format': backup.FORMAT, 'installed_manifest_sha256': IDENTITY,
            'backup_id': BACKUP_ID, 'marker_identity': [1, 2],
        }
        result = subprocess.CompletedProcess([], 0, json.dumps(receipt).encode())
        with mock.patch.object(backup.subprocess, 'run', return_value=result) as process:
            self.assertEqual(backup.capture({
                'compose_project_dir': str(root), 'checkpoint_helper_root': str(helper_root),
            }, (10, 11), environment, directory), receipt)
        command = process.call_args.args[0]
        self.assertEqual(command[-2], str(helper_root / 'deploy/user/update-backup.py'))
        self.assertEqual(process.call_args.kwargs['pass_fds'], (10, 11))
        child_env = process.call_args.kwargs['env']
        self.assertEqual(child_env['HOMECLOUD_RECOVERY_ROOT'], str(root))
        self.assertEqual(child_env['HOMECLOUD_UPDATE_CHECKPOINT_HELPER_ROOT'], str(helper_root))

    def test_legacy_helper_root_bound_to_private_checkpoint_stage(self):
        root = self.directory / 'active'
        update_root = self.directory / '.homecloud-updater'
        stage = update_root / IDENTITY
        helper = stage / 'repo'
        checkpoints = self.directory / 'checkpoints'
        for path in (root, update_root, stage, helper, checkpoints, checkpoints / IDENTITY):
            path.mkdir(mode=0o700)
        directory = str(checkpoints / IDENTITY)
        environment = {
            'HOMECLOUD_CONFIG_MODE': 'user-recovery-v1',
            'HOMECLOUD_RECOVERY_ROOT': str(root),
            'HOMECLOUD_UPDATE_CHECKPOINT_HELPER_ROOT': str(helper),
            'HOMECLOUD_UPDATE_CHECKPOINT_DIR': directory,
            'BACKUP_DIR': directory,
        }
        with mock.patch.multiple(
            recovery_storage, USER_RECOVERY_ROOT=helper, RELEASE_UPDATER_ROOT=self.directory,
            qualified_state_path=mock.Mock(),
        ):
            self.assertEqual(recovery_storage.user_recovery_runtime_root(environment), root)
            for key, invalid in (
                ('HOMECLOUD_CONFIG_MODE', 'environment'),
                ('HOMECLOUD_RECOVERY_ROOT', str(root / 'foreign')),
                ('BACKUP_DIR', str(checkpoints / ('b' * 64))),
                ('HOMECLOUD_UPDATE_CHECKPOINT_HELPER_ROOT', str(root)),
            ):
                with self.subTest(key=key):
                    with self.assertRaises(recovery_storage.StorageError):
                        recovery_storage.user_recovery_runtime_root({**environment, key: invalid})
            stage.chmod(0o755)
            with self.assertRaises(recovery_storage.StorageError):
                recovery_storage.user_recovery_runtime_root(environment)


if __name__ == '__main__':
    unittest.main()
