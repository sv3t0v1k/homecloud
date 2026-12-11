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


def write_backup(directory, identity=IDENTITY, *,
                 format_version='1', share_policy=None):
    db_name = f'homecloud_db_{BACKUP_ID}.sql.gz'
    storage_name = f'homecloud_storage_{BACKUP_ID}.tar.gz'
    db = b'database backup bytes'
    storage = b'storage archive bytes'
    put(directory, db_name, db)
    put(directory, storage_name, storage)
    meta = f'homecloud_{BACKUP_ID}.meta'
    sidecar = meta + '.sha256'
    payload = json.dumps({
        'format_version': format_version, 'backup_id': BACKUP_ID,
        **({'share_policy': share_policy} if share_policy is not None else {}),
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
            'HOMECLOUD_UPDATE_CAPTURE_TIMEOUT': '900',
            'HOMECLOUD_UPDATE_HELPER_TIMEOUT': '1800',
        }

        @contextmanager
        def fenced_window(*, restart, before_stop, checkpoint_operation):
            self.assertFalse(restart)
            before_stop(None, {'bind_identity': [1, 3]}, SERVICES)
            initial = json.loads(
                (self.directory / 'capture.json').read_bytes()
            )
            self.assertEqual(initial['operation_id'], checkpoint_operation)
            self.assertIsNone(initial['marker_identity'])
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
        capture = json.loads(
            (self.directory / 'capture.json').read_bytes()
        )
        self.storage.abort_release_backup.assert_called_once_with(
            {'bind_identity': [1, 3]}, 10, [1, 2], SERVICES,
            operation_id=capture['operation_id'],
        )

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
            'reconcile_checkpoint_marker': mock.Mock(return_value=True),
            'verify_backup_inhibitor': events.check_inhibitor,
            'release_compose': events.compose,
            'verify_backup_capture': events.check_stopped,
            'finish_backup_maintenance': events.finish,
            'restart_existing_services': events.restart,
        }
        with mock.patch.multiple(recovery_storage, RELEASE_MAINTENANCE_ROOT=self.directory, **calls):
            events.check_inhibitor.side_effect = recovery_storage.StorageError('different owner')
            with self.assertRaisesRegex(recovery_storage.StorageError, 'different owner'):
                recovery_storage.abort_release_backup(
                    snapshot, 10, marker_identity, SERVICES,
                    operation_id='d' * 64,
                )
            events.compose.assert_not_called()
            events.restart.assert_not_called()

            events.check_inhibitor.side_effect = None
            events.reset_mock()
            recovery_storage.abort_release_backup(
                    snapshot, 10, marker_identity, SERVICES,
                    operation_id='d' * 64,
                )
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
                recovery_storage.abort_release_backup(
                    snapshot, 10, marker_identity, SERVICES,
                    operation_id='d' * 64,
                )
            events.compose.assert_not_called()
            events.restart.assert_not_called()

    def test_rejects_replayed_manifest_and_linked_backup_artifacts(self):
        receipt = write_backup(self.directory)
        with self.assertRaises(backup.CheckpointError):
            backup.verify_backup(self.directory, BACKUP_ID, 'f' * 64)
        os.link(self.directory / receipt['db_dump'], self.directory / 'alias')
        with self.assertRaises(backup.CheckpointError):
            backup.verify_backup(self.directory, BACKUP_ID, IDENTITY)

    def test_checkpoint_v2_policy(self):
        policy = {'version': 1, 'configuration': {
            'SHARE_MIME_POLICY': 'allowlist',
            'ALLOWED_SHARE_MIME_TYPES': 'text/plain',
        }}
        write_backup(self.directory, format_version='2', share_policy=policy)
        metadata = backup.verify_backup(self.directory, BACKUP_ID, IDENTITY)
        backup.check_checkpoint_policy(metadata, {'share_policy': policy})

        with self.assertRaises(backup.CheckpointError):
            backup.check_checkpoint_policy(metadata, {
                'share_policy': {'version': 1, 'configuration': {}},
            })

        for version, value in (
            ('2', None),
            ('2', {'version': 1, 'configuration': {'MAX_SHARE_SIZE': ''}}),
            ('1', policy),
            ('3', policy),
        ):
            with self.subTest(version=version, policy=value):
                write_backup(self.directory, format_version=version,
                             share_policy=value)
                with self.assertRaises(backup.CheckpointError):
                    backup.verify_backup(self.directory, BACKUP_ID, IDENTITY)

    def test_backup_receipt_alone_cannot_authorize_marker_removal(self):
        write_backup(self.directory)
        receipt = {
            'format': backup.FORMAT,
            'installed_manifest_sha256': IDENTITY,
            'backup_id': BACKUP_ID,
            'marker_identity': [1, 2],
        }

        backup.write_control(self.directory, receipt)
        self.storage.release_backup_operation_lock.return_value = nullcontext(10)

        with self.assertRaises(FileNotFoundError):
            backup.recover_active(
                self.storage, self.environment, self.directory,
            )

        self.storage.abort_release_backup.assert_not_called()
        self.storage.finish_backup_maintenance.assert_not_called()
        self.storage.restart_existing_services.assert_not_called()

    def test_runs_signed_legacy_helper_with_active_runtime_authority(self):
        root = Path('/opt/homecloud/repo')
        directory = Path('/var/lib/homecloud-update/checkpoints') / IDENTITY
        helper_root = root.parent / '.homecloud-updater' / IDENTITY / 'repo'
        environment = {
            'HOMECLOUD_RECOVERY_ROOT': str(root),
            'HOMECLOUD_RECOVERY_MANIFEST_SHA256': IDENTITY,
            'HOMECLOUD_UPDATE_CAPTURE_TIMEOUT': '900',
            'HOMECLOUD_UPDATE_HELPER_TIMEOUT': '1800',
        }
        receipt = {
            'format': backup.FORMAT, 'installed_manifest_sha256': IDENTITY,
            'backup_id': BACKUP_ID, 'marker_identity': [1, 2],
        }
        result = subprocess.CompletedProcess([], 0, json.dumps(receipt).encode())
        with mock.patch.object(backup, 'run_helper_process', return_value=result) as process:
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



class CheckpointInterruptionTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)

        self.root = Path(temporary.name).resolve()
        self.directory = self.root / 'capture'
        self.state = self.root / 'maintenance'
        self.data = self.root / 'data'

        for path, mode in (
            (self.directory, 0o700),
            (self.state, 0o711),
            (self.data, 0o700),
        ):
            path.mkdir(mode=mode)
            path.chmod(mode)

        self.marker = self.state / 'maintenance.inhibit'
        self.environment = {
            'HOMECLOUD_RECOVERY_MANIFEST_SHA256': IDENTITY,
            'HOMECLOUD_RECOVERY_RUNTIME_SHA256': RUNTIME_IDENTITY,
            'BACKUP_DIR': str(self.directory),
            'HOMECLOUD_UPDATE_CAPTURE_TIMEOUT': '900',
            'HOMECLOUD_UPDATE_HELPER_TIMEOUT': '1800',
        }

        self.snapshot = {
            'project': 'homecloud-user',
            'type': 'bind',
            'target': '/storage',
            'source': str(self.data),
            'bind_identity': list(
                recovery_storage.inode_identity(self.data.stat())
            ),
        }

        self.inventory = {
            name: {'Id': pair[0], 'Image': pair[1]}
            for name, pair in SERVICES.items()
        }

        self.inventory['backend']['Mounts'] = [{
            'Destination': '/run/homecloud/maintenance',
            'Type': 'bind',
            'Source': str(self.state),
            'RW': False,
        }]

        checkout = Path(__file__).resolve().parents[2]

        self.stop = mock.Mock()
        self.restart = mock.Mock()

        def apply(patch):
            patch.start()
            self.addCleanup(patch.stop)

        apply(mock.patch.dict(os.environ, {
            'HOMECLOUD_UPDATE_CHECKPOINT_DIR': str(self.directory),
        }))

        apply(mock.patch.multiple(
            recovery_storage,
            RELEASE_MAINTENANCE_ROOT=self.state,
            BACKUP_STATE_UID=os.getuid(),
            BACKUP_STATE_GID=os.getgid(),
            BACKUP_STORAGE_UID=os.getuid(),
            qualified_state_path=mock.Mock(),
            backup_local_daemon=mock.Mock(),
            verified_user_recovery_root=mock.Mock(return_value=checkout),
            release_recovery_root=mock.Mock(return_value=checkout),
            release_backup_operation_lock=mock.Mock(
                side_effect=lambda *a: nullcontext(10),
            ),
            assert_no_release_foreign_transaction=mock.Mock(),
            verify_inherited_operation_lock=mock.Mock(),
            test_channel=mock.Mock(return_value=False),
            resolve_storage=mock.Mock(return_value=self.snapshot),
            release_service_inventory=mock.Mock(return_value=self.inventory),
            release_backend_admission=mock.Mock(),
            checked_storage=mock.Mock(),
            verify_backup_writers=mock.Mock(
                return_value=self.inventory['backend'],
            ),
            backup_fence=mock.Mock(),
            verify_backup_completion_data=mock.Mock(),
            release_compose=self.stop,
            restart_existing_services=self.restart,
        ))

        # macOS Python lacks Linux xattr functions.
        # The fixture preserves inode semantics across hardlinks.
        # Linux executes the actual xattr operations.
        if not hasattr(os, 'setxattr') or not hasattr(os, 'getxattr'):
            attrs = {}

            def attr_key(fd, name):
                info = os.fstat(fd)
                return (info.st_dev, info.st_ino, name)

            def set_attr(fd, name, value):
                attrs[attr_key(fd, name)] = value

            def get_attr(fd, name):
                key = attr_key(fd, name)
                if key not in attrs:
                    raise OSError('attribute absent')
                return attrs[key]

            apply(mock.patch.object(
                os, 'setxattr', set_attr, create=True,
            ))
            apply(mock.patch.object(
                os, 'getxattr', get_attr, create=True,
            ))

    def capture(self):
        return backup.capture_active(
            recovery_storage, self.root,
            (10, 11), self.environment, self.directory,
        )

    def resume(self):
        return backup.recover_active(
            recovery_storage, self.environment, self.directory,
        )

    def record(self):
        return json.loads(
            (self.directory / 'capture.json').read_bytes()
        )

    def prepared(self):
        return self.state / (
            '.checkpoint-inhibit-' + self.record()['operation_id']
        )

    def fake_backup(self, *args, **kwargs):
        return subprocess.CompletedProcess(
            args, 0,
            json.dumps(write_backup(self.directory)).encode(),
        )

    def assert_recovered(self):
        result = self.resume()
        self.assertFalse(self.marker.exists())
        self.assertFalse(self.prepared().exists())
        self.assertEqual(self.restart.call_count, 1)
        return result

    def test_crash_before_prepared_marker_creation(self):
        with mock.patch.object(
            recovery_storage, 'prepare_checkpoint_marker',
            side_effect=SystemExit('interrupted before preparation'),
        ):
            with self.assertRaises(SystemExit):
                self.capture()

        self.assertIsNone(self.record()['marker_identity'])
        self.assertFalse(self.marker.exists())
        self.stop.assert_not_called()
        self.assertIsNone(self.assert_recovered()['backup_id'])

    def test_crash_during_prepared_marker_creation(self):
        with mock.patch.object(
            os, 'setxattr',
            side_effect=SystemExit('interrupted before token write'),
        ):
            with self.assertRaises(SystemExit):
                self.capture()

        self.assertIsNone(self.record()['marker_identity'])
        self.assertTrue(self.prepared().exists())
        self.assertFalse(self.marker.exists())
        self.assert_recovered()

    def test_crash_before_public_marker_link(self):
        with mock.patch.object(
            os, 'link', side_effect=SystemExit('before publication'),
        ):
            with self.assertRaises(SystemExit):
                self.capture()

        self.assertIsNotNone(self.record()['marker_identity'])
        self.assertTrue(self.prepared().exists())
        self.assertFalse(self.marker.exists())
        self.stop.assert_not_called()
        self.assert_recovered()

    def test_crash_after_public_marker_before_unlink(self):
        actual_unlink = os.unlink

        def interrupt(path, *args, **kwargs):
            if str(path).startswith('.checkpoint-inhibit-'):
                raise SystemExit('after publication')
            return actual_unlink(path, *args, **kwargs)

        with mock.patch.object(os, 'unlink', side_effect=interrupt):
            with self.assertRaises(SystemExit):
                self.capture()

        self.assertTrue(self.marker.exists())
        self.assertTrue(self.prepared().exists())
        self.assertEqual(self.marker.stat().st_nlink, 2)
        self.stop.assert_not_called()
        self.assert_recovered()

    def test_crash_after_service_stop(self):
        self.stop.side_effect = SystemExit('after service stop')

        with self.assertRaises(SystemExit):
            self.capture()

        self.stop.side_effect = None

        self.assertTrue(self.marker.exists())
        self.assertFalse(self.prepared().exists())
        self.assert_recovered()

    def test_crash_after_backup_files_before_receipt(self):
        def interrupt(*args, **kwargs):
            write_backup(self.directory)
            raise SystemExit('backup files already written')

        with mock.patch.object(
            backup.subprocess, 'run', side_effect=interrupt,
        ):
            with self.assertRaises(SystemExit):
                self.capture()

        self.assertFalse(
            (self.directory / 'checkpoint.json').exists()
        )
        self.assertIsNone(self.assert_recovered()['backup_id'])

        self.assertTrue(
            (self.directory / f'homecloud_{BACKUP_ID}.meta').exists()
        )

    def test_crash_after_durable_backup_receipt_and_repeat_resume(self):
        write_control = backup.write_control

        def interrupt(directory, receipt, name=backup.CONTROL_FILE):
            write_control(directory, receipt, name)

            if name == backup.CONTROL_FILE:
                raise SystemExit('after durable checkpoint receipt')

        with mock.patch.object(
            backup.subprocess, 'run', side_effect=self.fake_backup,
        ), mock.patch.object(
            backup, 'write_control', side_effect=interrupt,
        ):
            with self.assertRaises(SystemExit):
                self.capture()

        result = self.assert_recovered()
        self.assertEqual(result['backup_id'], BACKUP_ID)

        stop_count = self.stop.call_count

        self.assertEqual(self.resume(), result)
        self.assertEqual(self.stop.call_count, stop_count)
        self.assertFalse(self.marker.exists())

    def test_foreign_marker_before_publication_is_never_removed(self):
        with mock.patch.object(
            os, 'link', side_effect=SystemExit('before publication'),
        ):
            with self.assertRaises(SystemExit):
                self.capture()

        put(self.state, 'maintenance.inhibit',
            recovery_storage.MAINTENANCE_PAYLOAD)

        original = self.marker.stat()

        with self.assertRaises(recovery_storage.StorageError):
            self.resume()

        self.assertEqual(self.marker.stat().st_ino, original.st_ino)
        self.assertTrue(self.prepared().exists())
        self.stop.assert_not_called()
        self.restart.assert_not_called()

    def test_wrong_operation_token_refused_even_with_correct_inode(self):
        self.stop.side_effect = SystemExit('after stop')

        with self.assertRaises(SystemExit):
            self.capture()

        self.stop.side_effect = None
        self.stop.reset_mock()

        # Keep the actual marker inode, substitute only its owner.
        with self.marker.open('rb') as stream:
            os.setxattr(
                stream.fileno(),
                recovery_storage.CHECKPOINT_OPERATION_ATTR,
                b'e' * 64,
            )

        with self.assertRaises(recovery_storage.StorageError):
            self.resume()

        self.assertTrue(self.marker.exists())
        self.stop.assert_not_called()
        self.restart.assert_not_called()




class ResourceDeadlineTests(unittest.TestCase):
    def test_expired_helper_terminates_process_group(self):
        process = mock.Mock()
        process.pid = 123456

        process.communicate.side_effect = subprocess.TimeoutExpired(
            ['fixture'], 1,
        )

        with mock.patch.object(
            backup.subprocess, 'Popen', return_value=process,
        ), mock.patch.object(os, 'killpg') as terminate:
            with self.assertRaises(subprocess.TimeoutExpired):
                backup.run_helper_process(
                    ['fixture'], timeout=1,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                )

        terminate.assert_called_once_with(
            process.pid, backup.signal.SIGKILL,
        )
        process.wait.assert_called_once_with(timeout=30)

    def test_recovery_budget_grows_with_actual_artifacts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            initial = backup.recovery_timeout(root)

            file = root / ('homecloud_db_' + BACKUP_ID + '.sql.gz')
            with file.open('wb') as stream:
                stream.truncate(128 * 1024**2)
            file.chmod(0o600)

            self.assertGreater(
                backup.recovery_timeout(root), initial,
            )

    def test_missing_time_budget_refused(self):
        with self.assertRaises(backup.CheckpointError):
            backup.configured_timeout(
                {}, 'HOMECLOUD_UPDATE_CAPTURE_TIMEOUT',
                backup.MAX_WORK_SECONDS,
            )


if __name__ == '__main__':
    unittest.main()
