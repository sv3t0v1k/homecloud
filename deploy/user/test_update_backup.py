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


class DatabaseOnlyCheckpointTests(unittest.TestCase):
    def write_db_only(self, directory):
        db_name = f'homecloud_db_{BACKUP_ID}.sql.gz'
        meta_name = f'homecloud_{BACKUP_ID}.meta'
        data = b'a database-only checkpoint'
        put(directory, db_name, data)
        meta = {'format_version': 'update-db-only-v1',
                'backup_id': BACKUP_ID,
                'app_version': 'manifest:' + IDENTITY,
                'share_policy': {'version': 1, 'configuration': {}},
                'db_dump': db_name, 'db_dump_size': len(data),
                'db_dump_sha256': hashlib.sha256(data).hexdigest()}
        raw = json.dumps(meta, sort_keys=True).encode()
        put(directory, meta_name, raw)
        put(directory, meta_name + '.sha256',
            (hashlib.sha256(raw).hexdigest() + '  ' + meta_name + '\n').encode())
        return meta

    def test_explicit_database_only_receipt_does_not_require_payload_archive(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            meta = self.write_db_only(directory)
            with mock.patch.object(backup, '__homecloud_signed_recovery_config__',
                                   {'validate_share_policy_snapshot': lambda value: value,
                                    'ConfigError': ValueError}, create=True):
                self.assertEqual(backup.verify_backup(
                    directory, BACKUP_ID, IDENTITY, db_only=True), meta)
            self.assertEqual(set(backup.artifact_names(BACKUP_ID, db_only=True)),
                             {'db_dump', 'meta', 'meta_sha256'})
            with self.assertRaises(backup.CheckpointError):
                backup.verify_backup(directory, BACKUP_ID, IDENTITY)

    def test_producer_dumps_database_and_never_opens_payload_files(self):
        import gzip
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            data = directory / 'data'
            data.mkdir()
            (data / 'untouched.bin').write_bytes(b'original payload')
            out = directory / 'checkpoint'
            out.mkdir()
            storage = mock.Mock()
            snapshot = {'source': str(data),
                        'share_policy': {'version': 1, 'configuration': {}}}
            root = Path(__file__).resolve().parents[2]
            # Real subprocess and real compression, with only the Compose
            # boundary replaced by a deterministic SQL-only fixture.
            command = ['/bin/bash', '-c', 'printf "CREATE TABLE test (id int);\\n"', 'compose']
            with mock.patch.object(backup, '__homecloud_signed_recovery_config__',
                                   {'validate_share_policy_snapshot': lambda value: value,
                                    'ConfigError': ValueError}, create=True):
                backup_id = backup.produce_db_only_backup(
                    storage, snapshot, root, command, out, IDENTITY, 30)
                meta = backup.verify_backup(out, backup_id, IDENTITY, db_only=True)
            self.assertEqual(gzip.decompress((out / meta['db_dump']).read_bytes()),
                             b'CREATE TABLE test (id int);\n')
            self.assertEqual((data / 'untouched.bin').read_bytes(), b'original payload')
            self.assertEqual(set(x.name for x in out.iterdir()),
                             set(backup.artifact_names(backup_id, db_only=True).values()))
            self.assertEqual(storage.backup_fence.call_count, 2)

    def test_database_only_corrupt_dump_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            meta = self.write_db_only(directory)
            put(directory, meta['db_dump'], b'x' * meta['db_dump_size'])
            with mock.patch.object(backup, '__homecloud_signed_recovery_config__',
                                   {'validate_share_policy_snapshot': lambda value: value,
                                    'ConfigError': ValueError}, create=True):
                with self.assertRaises(backup.CheckpointError):
                    backup.verify_backup(directory, BACKUP_ID, IDENTITY, db_only=True)

    def test_full_backup_cannot_be_substituted_for_database_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            write_backup(directory)
            with self.assertRaises(backup.CheckpointError):
                backup.verify_backup(directory, BACKUP_ID, IDENTITY, db_only=True)


class CheckpointProducerContractTests(unittest.TestCase):
    def test_ssd_checkpoint_success_has_no_ordinary_backup_marker(self):
        source = (Path(__file__).resolve().parents[2] / 'scripts/backup.sh').read_text()
        block = source.split('# Success marker\n', 1)[1].split('# Structured one-line JSON summary', 1)[0]
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            marker = directory / '.last-success'
            data = dict(os.environ, BACKUP_DIR=str(directory), LAST_SUCCESS_FILE=str(marker), TIMESTAMP='1')
            subprocess.run(['bash','-ec',block], env=data, check=True)
            self.assertTrue(marker.exists())
            marker.unlink()
            subprocess.run(['bash','-ec',block], env=dict(
                data, HOMECLOUD_CONFIG_MODE='user-recovery-v1',
                HOMECLOUD_UPDATE_CHECKPOINT_DIR=str(directory),
                HOMECLOUD_RECOVERY_UPLOAD_CONTRACT='{"mode":"on"}'), check=True)
            self.assertFalse(marker.exists())

    def test_parent_uses_injected_exact_policy_validator_not_an_ambient_import(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            write_backup(directory, format_version='2', share_policy={'fixture': True})
            check = mock.Mock()
            with mock.patch.object(backup, '__homecloud_signed_recovery_config__',
                                   {'validate_share_policy_snapshot': check,
                                    'ConfigError': ValueError}, create=True):
                backup.verify_backup(directory, BACKUP_ID, IDENTITY)
            check.assert_called_once_with({'fixture': True})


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



class UploadCheckpointReceiptTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name).resolve()
        self.environment = {'HOMECLOUD_RECOVERY_MANIFEST_SHA256': IDENTITY,
                            'HOMECLOUD_RECOVERY_RUNTIME_SHA256': RUNTIME_IDENTITY}
        self.marker = [1, 2]
        self.snapshot = {'bind_identity': [1, 3], 'container_id': SERVICES['backend'][0]}
        self.record = {'format': backup.CAPTURE_FORMAT, 'operation_id': 'd' * 64,
                       'installed_manifest_sha256': IDENTITY, 'runtime_sha256': RUNTIME_IDENTITY,
                       'marker_identity': self.marker, 'storage_identity': self.snapshot['bind_identity'],
                       'service_identities': SERVICES}
        backup.write_control(self.directory, self.record, backup.CAPTURE_FILE)
        self.evidence = {'format': 'homecloud-ssd-quiescence-v1', 'manifest_sha256': IDENTITY,
                         'runtime_sha256': RUNTIME_IDENTITY, 'marker_identity': self.marker,
                         'container_id': self.snapshot['container_id'], 'storage_identity': self.snapshot['bind_identity'],
                         'workspace_inventory_sha256': 'e' * 64, 'pending_guard_sha256': 'f' * 64,
                         'upload_contract': {'mode': 'on', 'inventory_sha256': '1' * 64,
                                             'override': '/etc/homecloud/upload-ssd.compose.json',
                                             'override_sha256': '2' * 64, 'gate_sha256': '3' * 64},
                         'upload_physical': {'uuid': 'abcd-1234', 'mount_source': '/dev/sdb1',
                                             'filesystem_type': 'ext4', 'mount_identity': [2, 4],
                                             'workspace_identity': [2, 5], 'marker_identity': [2, 6],
                                             'marker_sha256': '4' * 64}}
        self.storage = mock.Mock()
        self.storage.assert_no_release_foreign_transaction = mock.Mock()
        self.exit_error = False
        self.exit_evidence = None
        self.before_publish = lambda: None
        self.published = False
        self.capture_calls = 0

        @contextmanager
        def fence(snapshot, operation_fd, marker_identity, *, publish):
            self.assertEqual((snapshot, operation_fd, marker_identity), (self.snapshot, 10, self.marker))
            yield self.evidence, lambda: self.evidence
            if self.exit_error:
                raise recovery_storage.StorageError('final check refused')
            self.assertFalse((self.directory / backup.SSD_RECEIPT_FILE).exists())
            self.before_publish()
            publish(self.evidence if self.exit_evidence is None else self.exit_evidence)
            self.published = True
        self.storage.upload_checkpoint_fence.side_effect = fence

    def capture_artifacts(self):
        self.capture_calls += 1
        self.assertTrue((self.directory / backup.SSD_INTENT_FILE).is_file())
        self.assertFalse((self.directory / backup.SSD_RECEIPT_FILE).exists())
        write_backup(self.directory)
        return BACKUP_ID

    def capture(self, producer=None):
        return backup.capture_ssd_checkpoint(self.storage, self.snapshot, 10, self.marker,
                                             self.environment, self.directory,
                                             self.capture_artifacts if producer is None else producer)

    def verify(self, evidence=None):
        return backup.verify_ssd_checkpoint(self.directory, self.environment,
                                            self.evidence if evidence is None else evidence)

    def setup_restore_admission(self, legacy=False):
        self.snapshot['share_policy'] = {'version': 1, 'configuration': {
            'SHARE_MIME_POLICY': 'allowlist', 'ALLOWED_SHARE_MIME_TYPES': 'text/plain',
        }}
        def producer():
            if legacy:
                write_backup(self.directory)
            else:
                write_backup(self.directory, format_version='2',
                             share_policy=self.snapshot['share_policy'])
            return BACKUP_ID
        receipt = self.capture(producer)
        self.environment['HOMECLOUD_UPDATE_CHECKPOINT_DIR'] = str(self.directory)
        self.service_inventory = {
            name: {'Id': pair[0], 'Image': pair[1], 'State': {
                'Running': name == 'db', 'Paused': False, 'Restarting': False,
                'Status': 'running' if name == 'db' else 'exited',
                **({'Health': {'Status': 'healthy'}} if name == 'db' else {}),
            }} for name, pair in SERVICES.items()
        }
        self.storage.release_service_inventory.return_value = self.service_inventory
        self.storage.release_service_identities.side_effect = recovery_storage.release_service_identities
        self.final_action = lambda: None
        self.final_checks = 0

        @contextmanager
        def fence(snapshot, operation_fd, marker_identity, *, publish):
            self.assertEqual((snapshot, operation_fd, marker_identity), (self.snapshot, 10, self.marker))
            yield self.evidence, lambda: self.evidence
            if self.exit_error:
                raise recovery_storage.StorageError('final check refused')
            self.final_action()
            publish(self.evidence if self.exit_evidence is None else self.exit_evidence)
            self.final_checks += 1
        self.storage.upload_checkpoint_fence.side_effect = fence
        self.storage.upload_checkpoint_fence.reset_mock()
        return receipt

    def restore_admission(self, operation_id='d' * 64):
        return backup.qualify_ssd_checkpoint_restore(
            self.storage, self.snapshot, 10, self.marker, self.environment,
            self.directory, operation_id=operation_id)

    def test_restore_admission_binds_original_checkpoint_and_services(self):
        receipt = self.setup_restore_admission()
        before = {p.name: p.read_bytes() for p in self.directory.iterdir()}
        plan = self.restore_admission()
        self.assertEqual(plan['backup_id'], receipt['backup_id'])
        self.assertEqual(plan['operation_id'], self.record['operation_id'])
        self.assertEqual(plan['metadata_sha256'], receipt['metadata_sha256'])
        self.assertEqual(plan['upload_contract'], self.evidence['upload_contract'])
        self.assertEqual(self.storage.release_service_inventory.call_count, 2)
        self.assertEqual(self.final_checks, 1)
        self.assertEqual(before, {p.name: p.read_bytes() for p in self.directory.iterdir()})
        self.storage.abort_release_backup.assert_not_called()
        self.storage.restart_existing_services.assert_not_called()
        self.storage.finish_backup_maintenance.assert_not_called()

    def test_restore_admission_wrong_operation_or_path_refused_before_fence(self):
        self.setup_restore_admission()
        with self.assertRaises(backup.CheckpointError):
            self.restore_admission('9' * 64)
        self.environment['HOMECLOUD_UPDATE_CHECKPOINT_DIR'] += '-other'
        with self.assertRaises(backup.CheckpointError):
            self.restore_admission()
        self.storage.upload_checkpoint_fence.assert_not_called()

    def test_restore_admission_missing_receipt_or_extra_artifact_refused(self):
        self.setup_restore_admission()
        path = self.directory / backup.SSD_RECEIPT_FILE
        saved = path.read_bytes()
        path.unlink()
        with self.assertRaises(FileNotFoundError):
            self.restore_admission()
        put(self.directory, backup.SSD_RECEIPT_FILE, saved)
        put(self.directory, 'unexpected', b'foreign')
        with self.assertRaises(backup.CheckpointError):
            self.restore_admission()
        self.assertEqual(self.final_checks, 0)

    def test_restore_admission_replaced_service_or_active_writer_refused(self):
        self.setup_restore_admission()
        self.service_inventory['frontend']['Id'] = '8' * 64
        with self.assertRaisesRegex(backup.CheckpointError, 'service identities'):
            self.restore_admission()
        self.service_inventory['frontend']['Id'] = SERVICES['frontend'][0]
        self.service_inventory['frontend']['State']['Running'] = True
        with self.assertRaisesRegex(backup.CheckpointError, 'writers not stopped'):
            self.restore_admission()
        self.assertEqual(self.final_checks, 0)

    def test_restore_admission_unhealthy_database_refused(self):
        self.setup_restore_admission()
        self.service_inventory['db']['State']['Health']['Status'] = 'unhealthy'
        with self.assertRaisesRegex(backup.CheckpointError, 'database not healthy'):
            self.restore_admission()
        self.assertEqual(self.final_checks, 0)

    def test_restore_admission_applies_existing_policy_check(self):
        self.setup_restore_admission()
        self.snapshot['share_policy']['configuration']['ALLOWED_SHARE_MIME_TYPES'] = 'image/png'
        with self.assertRaisesRegex(backup.CheckpointError, 'share policy mismatch'):
            self.restore_admission()
        self.assertEqual(self.final_checks, 0)

    def test_restore_admission_legacy_metadata_refused_for_current_backend(self):
        self.setup_restore_admission(legacy=True)
        with self.assertRaisesRegex(backup.CheckpointError, 'share policy mismatch'):
            self.restore_admission()
        self.assertEqual(self.final_checks, 0)

    def test_restore_admission_rejects_artifact_changed_at_final_check(self):
        self.setup_restore_admission()
        self.final_action = lambda: put(self.directory, backup.artifact_names(BACKUP_ID)['db_dump'], b'new bytes')
        with self.assertRaisesRegex(backup.CheckpointError, 'artifacts changed'):
            self.restore_admission()
        self.assertEqual(self.final_checks, 0)

    def test_restore_admission_rejects_authority_or_service_change_at_final_check(self):
        self.setup_restore_admission()
        self.exit_evidence = json.loads(json.dumps(self.evidence))
        self.exit_evidence['upload_contract']['gate_sha256'] = '5' * 64
        with self.assertRaisesRegex(backup.CheckpointError, 'authority changed'):
            self.restore_admission()
        self.exit_evidence = None
        self.final_action = lambda: self.service_inventory['ingress'].update(Id='9' * 64)
        with self.assertRaisesRegex(backup.CheckpointError, 'service identities'):
            self.restore_admission()
        self.assertEqual(self.final_checks, 0)

    def test_restore_admission_fence_failure_never_reports_success(self):
        self.setup_restore_admission()
        self.exit_error = True
        with self.assertRaises(recovery_storage.StorageError):
            self.restore_admission()
        self.assertEqual(self.final_checks, 0)
        self.storage.restart_existing_services.assert_not_called()
        self.storage.finish_backup_maintenance.assert_not_called()

    def test_database_only_ssd_receipt_is_distinct_and_has_no_archive(self):
        self.snapshot['share_policy'] = {'version': 1, 'configuration': {}}
        self.environment['HOMECLOUD_UPDATE_CHECKPOINT_PROFILE'] = 'update-db-only-v1'
        def producer():
            DatabaseOnlyCheckpointTests().write_db_only(self.directory)
            return BACKUP_ID
        receipt = self.capture(producer)
        self.assertEqual(receipt['format'], 'homecloud-update-ssd-db-only-checkpoint-v1')
        self.assertFalse(any(p.name.endswith('.tar.gz') for p in self.directory.iterdir()))
        self.assertEqual(self.verify()[0], receipt)
        extra = put(self.directory, f'homecloud_storage_{BACKUP_ID}.tar.gz', b'foreign')
        with self.assertRaises(backup.CheckpointError):
            self.verify()
        extra.unlink()
        self.environment['HOMECLOUD_UPDATE_CHECKPOINT_PROFILE'] = 'full-v1'
        with self.assertRaises(backup.CheckpointError):
            self.verify()

    def test_receipt_binds_capture_intent_metadata_and_artifacts(self):
        receipt = self.capture()
        self.assertTrue(self.published)
        self.assertEqual(self.verify()[0], receipt)
        self.assertEqual(receipt['backup_id'], BACKUP_ID)
        self.assertFalse((self.directory / backup.CONTROL_FILE).exists())
        self.assertEqual((self.directory / backup.SSD_RECEIPT_FILE).stat().st_mode & 0o777, 0o600)

    def test_failed_final_check_retains_only_intent(self):
        self.exit_error = True
        with self.assertRaises(recovery_storage.StorageError):
            self.capture()
        self.assertTrue((self.directory / backup.SSD_INTENT_FILE).exists())
        self.assertFalse((self.directory / backup.SSD_RECEIPT_FILE).exists())
        self.assertFalse(self.published)
        with self.assertRaises(FileNotFoundError):
            self.verify()

    def test_failed_capture_retains_intent_never_publishes(self):
        def fail():
            self.capture_artifacts()
            raise RuntimeError('capture failed')
        with self.assertRaises(RuntimeError):
            self.capture(fail)
        self.assertFalse(self.published)
        self.assertFalse((self.directory / backup.SSD_RECEIPT_FILE).exists())
        with self.assertRaises(backup.CheckpointError):
            self.capture()

    def test_corrupt_backup_never_publishes(self):
        def corrupt():
            self.capture_artifacts()
            put(self.directory, backup.artifact_names(BACKUP_ID)['db_dump'], b'tampered')
            return BACKUP_ID
        with self.assertRaises(backup.CheckpointError):
            self.capture(corrupt)
        self.assertFalse(self.published)

    def test_changed_authority_at_final_publication_refused(self):
        self.exit_evidence = json.loads(json.dumps(self.evidence))
        self.exit_evidence['upload_contract']['gate_sha256'] = '5' * 64
        with self.assertRaises(backup.CheckpointError):
            self.capture()
        self.assertFalse((self.directory / backup.SSD_RECEIPT_FILE).exists())

    def test_invalid_or_wrong_capture_evidence_refused_before_backup(self):
        for key, value in (('container_id', '9' * 64), ('marker_identity', [3, 4]),
                           ('storage_identity', [3, 5]), ('runtime_sha256', '9' * 64),
                           ('upload_contract', {'mode': 'off'})):
            with self.subTest(key=key):
                original = self.evidence[key]
                self.evidence[key] = value
                with self.assertRaises(backup.CheckpointError):
                    self.capture()
                self.evidence[key] = original
        self.assertEqual(self.capture_calls, 0)

    def test_replayed_or_tampered_receipt_refused(self):
        receipt = self.capture()
        for key, value in (('operation_id', '9' * 64), ('intent_sha256', '9' * 64),
                           ('metadata_sha256', '9' * 64), ('backup_id', 'invalid')):
            with self.subTest(key=key):
                backup.write_control(self.directory, {**receipt, key: value}, backup.SSD_RECEIPT_FILE)
                with self.assertRaises(backup.CheckpointError):
                    self.verify()
        backup.write_control(self.directory, receipt, backup.SSD_RECEIPT_FILE)
        wrong = json.loads(json.dumps(self.evidence))
        wrong['upload_physical']['workspace_identity'] = [2, 9]
        with self.assertRaises(backup.CheckpointError):
            self.verify(wrong)

    def test_changed_capture_or_artifact_after_publication_refused(self):
        self.capture()
        backup.write_control(self.directory, {**self.record, 'operation_id': '9' * 64}, backup.CAPTURE_FILE)
        with self.assertRaises(backup.CheckpointError):
            self.verify()
        backup.write_control(self.directory, self.record, backup.CAPTURE_FILE)
        put(self.directory, backup.artifact_names(BACKUP_ID)['storage_archive'], b'tampered')
        with self.assertRaises(backup.CheckpointError):
            self.verify()

    def test_legacy_recovery_refuses_intent_receipt_and_dangling_links(self):
        self.storage.release_backup_operation_lock.return_value = nullcontext(10)
        for name in (backup.SSD_INTENT_FILE, backup.SSD_RECEIPT_FILE):
            for linked in (False, True):
                path = self.directory / name
                if linked:
                    path.symlink_to(self.directory / 'missing')
                else:
                    put(self.directory, name, b'{}')
                with self.assertRaisesRegex(backup.CheckpointError, 'qualified SSD recovery'):
                    backup.recover_active(self.storage, self.environment, self.directory)
                path.unlink()
        self.storage.resolve_storage.assert_not_called()
        self.storage.abort_release_backup.assert_not_called()

    def test_artifacts_changed_during_final_check_refused(self):
        self.before_publish = lambda: put(self.directory, backup.artifact_names(BACKUP_ID)['db_dump'], b'new bytes')
        with self.assertRaisesRegex(backup.CheckpointError, 'artifacts changed before publication'):
            self.capture()
        self.assertFalse((self.directory / backup.SSD_RECEIPT_FILE).exists())

    def test_old_artifacts_refused_before_capture(self):
        write_backup(self.directory)
        with self.assertRaisesRegex(backup.CheckpointError, 'fresh capture directory'):
            self.capture()
        self.assertEqual(self.capture_calls, 0)

    def test_existing_receipt_cannot_be_overwritten(self):
        put(self.directory, backup.SSD_RECEIPT_FILE, b'prior')
        with self.assertRaises(backup.CheckpointError):
            self.capture()
        self.assertEqual((self.directory / backup.SSD_RECEIPT_FILE).read_bytes(), b'prior')
        self.assertEqual(self.capture_calls, 0)


    def transaction_admission(self, validate, commit):
        return backup.qualify_ssd_checkpoint_restore(
            self.storage, self.snapshot, 10, self.marker, self.environment,
            self.directory, operation_id=self.record['operation_id'],
            validate=validate, commit=commit)

    def test_transaction_callbacks_run_before_fence_exit(self):
        self.setup_restore_admission()
        events = []
        def validate(plan):
            events.append('sql')
            self.assertEqual(self.final_checks, 0)
        def commit(plan, confirm):
            events.append('publish')
            self.assertEqual(self.final_checks, 0)
            self.assertEqual(confirm(), self.evidence)
        self.final_action = lambda: events.append('final-check')
        result = self.transaction_admission(validate, commit)
        self.assertEqual(result['backup_id'], BACKUP_ID)
        self.assertEqual(events, ['sql', 'final-check', 'publish'])
        self.assertEqual(self.final_checks, 1)

    def test_transaction_sql_failure_never_calls_publication(self):
        self.setup_restore_admission()
        publish = mock.Mock()
        validate = mock.Mock(side_effect=RuntimeError('isolated SQL refused'))
        with self.assertRaisesRegex(RuntimeError, 'isolated SQL refused'):
            self.transaction_admission(validate, publish)
        publish.assert_not_called()
        self.assertEqual(self.final_checks, 0)

    def test_transaction_final_fence_failure_never_calls_publication(self):
        self.setup_restore_admission()
        self.exit_error = True
        validate = mock.Mock()
        publish = mock.Mock()
        with self.assertRaises(recovery_storage.StorageError):
            self.transaction_admission(validate, publish)
        validate.assert_called_once()
        publish.assert_not_called()
        self.assertEqual(self.final_checks, 0)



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


    def _prepare_operational_ssd(self):
        import recovery_config

        contract = {
            'mode': 'on', 'inventory_sha256': '1' * 64,
            'override': '/etc/homecloud/upload-ssd.compose.json',
            'override_sha256': '2' * 64, 'gate_sha256': '3' * 64,
        }
        device = self.snapshot['bind_identity'][0] + 1
        physical = {
            'uuid': 'abcd-1234', 'mount_source': '/dev/sdb1',
            'filesystem_type': 'ext4',
            'mount_identity': [device, 4],
            'workspace_identity': [device, 5],
            'marker_identity': [device, 6],
            'marker_sha256': '4' * 64,
        }
        self.ssd_plan = {
            'upload_contract': contract,
            'upload_physical': physical,
            'upload_mount': '/fixture/upload',
        }

        self.snapshot['container_id'] = SERVICES['backend'][0]
        self.snapshot['share_policy'] = {
            'version': 1,
            'configuration': {
                'SHARE_MIME_POLICY': 'allowlist',
                'ALLOWED_SHARE_MIME_TYPES': 'text/plain',
            },
        }

        for name, item in self.inventory.items():
            item['State'] = {
                'Running': name == 'db',
                'Paused': False,
                'Restarting': False,
                'Status': 'running' if name == 'db' else 'exited',
                **({'Health': {'Status': 'healthy'}} if name == 'db' else {}),
            }

        self.environment.update(
            HOMECLOUD_CONFIG_MODE='user-recovery-v1',
            HOMECLOUD_RECOVERY_ROOT=str(self.root),
            HOMECLOUD_UPDATE_CHECKPOINT_DIR=str(self.directory),
            HOMECLOUD_RECOVERY_UPLOAD_CONTRACT=json.dumps(
                contract, sort_keys=True, separators=(',', ':')),
        )

        self.ssd_fail = False
        self.ssd_fence_count = 0

        @contextmanager
        def fence(snapshot, fd, marker, *, publish):
            self.assertEqual(snapshot, self.snapshot)
            self.assertEqual(fd, 10)
            self.assertTrue(self.marker.exists())

            evidence = {
                'format': 'homecloud-ssd-quiescence-v1',
                'manifest_sha256': IDENTITY,
                'runtime_sha256': RUNTIME_IDENTITY,
                'marker_identity': marker,
                'container_id': self.snapshot['container_id'],
                'storage_identity': self.snapshot['bind_identity'],
                'workspace_inventory_sha256': 'e' * 64,
                'pending_guard_sha256': 'f' * 64,
                'upload_contract': contract,
                'upload_physical': physical,
            }

            self.ssd_fence_count += 1
            yield evidence, lambda: evidence

            self.assertTrue(self.marker.exists())
            if self.ssd_fail:
                raise recovery_storage.StorageError('fixture SSD final fence refused')
            publish(evidence)

        for guard in (
            mock.patch.dict(os.environ, self.environment),
            mock.patch.object(
                recovery_config, 'qualify_user_upload_recovery_config',
                return_value=self.ssd_plan),
            mock.patch.object(
                recovery_storage, 'upload_checkpoint_fence',
                side_effect=fence),
        ):
            guard.start()
            self.addCleanup(guard.stop)

    def _ssd_backup_artifacts(self, *args, **kwargs):
        self.assertTrue(self.marker.exists())
        self.assertTrue((self.directory / backup.SSD_INTENT_FILE).exists())
        self.assertFalse((self.directory / backup.CONTROL_FILE).exists())

        return subprocess.CompletedProcess(
            args, 0,
            json.dumps(write_backup(
                self.directory, format_version='2',
                share_policy=self.snapshot['share_policy'],
            )).encode(),
        )

    def test_operational_ssd_capture_retains_marker_and_qualifies_restore(self):
        self._prepare_operational_ssd()
        with mock.patch.object(
            backup.subprocess, 'run', side_effect=self._ssd_backup_artifacts,
        ):
            receipt = self.capture()

        self.assertEqual(receipt['format'], backup.SSD_RECEIPT_FORMAT)
        self.assertEqual(receipt['backup_id'], BACKUP_ID)
        self.assertEqual(self.ssd_fence_count, 2)
        self.assertTrue(self.marker.exists())
        self.assertFalse((self.directory / backup.CONTROL_FILE).exists())
        self.restart.assert_not_called()
        recovery_storage.verify_backup_completion_data.assert_not_called()

        output = subprocess.CompletedProcess(
            [], 0, backup.ssd_record_bytes(receipt))
        with mock.patch.object(backup, 'run_helper_process', return_value=output):
            verified = backup.run_helper(
                'capture', {'compose_project_dir': str(self.root)},
                (10, 11), self.environment, self.directory,
            )
        self.assertEqual(verified, receipt)

    def test_external_capture_hash_is_durable_before_the_first_stop(self):
        self._prepare_operational_ssd()
        authority = '9' * 64
        self.environment[backup.EXTERNAL_AUTHORITY_HANDOFF] = authority
        self.ssd_plan.update(external_override='/etc/homecloud/external-libraries.compose.json',
                             external_authority_sha256=authority)

        def stop(*args, **kwargs):
            self.assertEqual(args[0], 'stop')
            self.assertEqual(self.record()['external_authority_sha256'], authority)

        self.stop.side_effect = stop
        with (mock.patch.dict(os.environ, self.environment),
              mock.patch.object(backup.subprocess, 'run', side_effect=self._ssd_backup_artifacts)):
            receipt = self.capture()
        self.stop.assert_called_once()
        signed_intent, _ = backup.read_ssd_record(self.directory, backup.SSD_INTENT_FILE)
        raw = (self.directory / backup.CAPTURE_FILE).read_bytes()
        self.assertEqual(signed_intent['capture_sha256'], hashlib.sha256(raw).hexdigest())
        self.assertEqual(receipt['format'], backup.SSD_RECEIPT_FORMAT)

    def test_operational_ssd_capture_failure_keeps_inhibitor(self):
        self._prepare_operational_ssd()
        self.ssd_fail = True

        with mock.patch.object(
            backup.subprocess, 'run', side_effect=self._ssd_backup_artifacts,
        ):
            with self.assertRaisesRegex(
                recovery_storage.StorageError, 'fixture SSD final fence refused',
            ):
                self.capture()

        self.assertTrue(self.marker.exists())
        self.assertTrue((self.directory / backup.SSD_INTENT_FILE).exists())
        self.assertFalse((self.directory / backup.SSD_RECEIPT_FILE).exists())
        self.assertFalse((self.directory / backup.CONTROL_FILE).exists())
        self.restart.assert_not_called()

    def test_operational_ssd_handoff_cannot_use_legacy_recovery(self):
        self._prepare_operational_ssd()

        with self.assertRaisesRegex(
            backup.CheckpointError, 'cannot use legacy recovery',
        ):
            self.resume()

        with mock.patch.object(backup, 'run_helper_process') as process:
            with self.assertRaisesRegex(
                backup.CheckpointError, 'cannot use legacy recovery',
            ):
                backup.run_helper(
                    'recover', {'compose_project_dir': str(self.root)},
                    (10, 11), self.environment, self.directory,
                )
            process.assert_not_called()

        self.stop.assert_not_called()
        self.restart.assert_not_called()





class SSDDrainCheckpointTransportTests(unittest.TestCase):
    def run_peer(self, body, notify, timeout=3, append_recovery=False):
        prefix = (
            'import os, socket\n'
            's = socket.socket(fileno=int(os.environ["DRAIN_FD"]))\n'
            'def ask(code):\n'
            '    s.sendall(code)\n'
            '    assert s.recv(1) == code\n'
        )
        with backup.open_ssd_drain_channel(notify) as (parent, child, handoff):
            result = backup.run_helper_process(
                [sys.executable, "-c", prefix + body],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout,
                env={"DRAIN_FD": str(child.fileno())},
                pass_fds=(child.fileno(),), drain_channel=(parent, child, handoff),
                append_recovery=append_recovery,
            )
        return result

    def test_append_only_fourth_phase_requires_explicit_parent_ack(self):
        phases=[]
        body='for code in (b"I", b"S", b"F", b"R"): ask(code)\nprint("complete")\n'
        result=self.run_peer(body,phases.append,append_recovery=True)
        self.assertEqual(phases,['before-intent','before-stop','writers-fenced','before-restart'])
        self.assertEqual(result.returncode,0)
        with self.assertRaises((ValueError,TimeoutError)):
            self.run_peer('for code in (b"I", b"S", b"R"): ask(code)\n',lambda _:None,append_recovery=True)
        def refuse(phase):
            if phase=='before-restart':raise ValueError('writer registration failed')
        with self.assertRaisesRegex(ValueError,'writer registration failed'):
            self.run_peer(body,refuse,append_recovery=True)

    def test_child_cannot_move_to_next_phase_before_parent_confirms(self):
        phases = []
        result = self.run_peer(
            'for code in (b"I", b"S", b"F"): ask(code)\nprint("complete")\n',
            phases.append)
        self.assertEqual(phases, ["before-intent", "before-stop", "writers-fenced"])
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b"complete\n")

    def test_two_real_protocol_endpoints_exchange_in_order(self):
        phases = []
        script = (
            'import importlib.util, os\n'
            'spec=importlib.util.spec_from_file_location("checkpoint",os.environ["HELPER"])\n'
            'module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)\n'
            'with module.receive_ssd_drain_channel(os.environ["DRAIN_FD"], ()) as ask:\n'
            ' for phase in ("before-intent","before-stop","writers-fenced"): ask(phase)\n'
            'print("child completed")\n'
        )
        with backup.open_ssd_drain_channel(phases.append) as channel:
            fd = channel[1].fileno()
            result = backup.run_helper_process(
                [sys.executable, "-B", "-c", script],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=3,
                env={"DRAIN_FD": str(fd), "HELPER": backup.__file__},
                pass_fds=(fd,), drain_channel=channel)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b"child completed\n")
        self.assertEqual(phases, ["before-intent", "before-stop", "writers-fenced"])

    def test_append_checkpoint_waits_for_bounded_intent_and_retirement(self):
        # Exercise the actual child protocol. Use a short legacy ACK budget
        # and slow host publication/retirement that exceeds it without delaying the suite.
        phases = []
        script = (
            'import importlib.util, os\n'
            'from pathlib import Path\n'
            'spec=importlib.util.spec_from_file_location("checkpoint",os.environ["HELPER"])\n'
            'module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)\n'
            'evidence=Path(os.environ["EVIDENCE"])\n'
            'with module.receive_ssd_drain_channel(os.environ["DRAIN_FD"], (), ack_timeout=1, append_checkpoint=True) as ask:\n'
            ' ask("before-intent")\n'
            ' assert (evidence / "intent").read_bytes() == b"durable intent"\n'
            ' (evidence / "capture").write_bytes(b"child capture")\n'
            ' ask("before-stop")\n'
            ' ask("writers-fenced")\n'
            'print("child completed")\n'
        )
        with tempfile.TemporaryDirectory() as td:
            evidence = Path(td)
            def notify(phase):
                phases.append(phase)
                if phase == 'before-intent':
                    # Host persists evidence near the end of its bounded callback,
                    # later than the child legacy ACK deadline.
                    backup.time.sleep(1.2)
                    with (evidence / 'intent').open('wb') as stream:
                        stream.write(b'durable intent')
                        stream.flush()
                        os.fsync(stream.fileno())
                if phase == 'before-stop':
                    self.assertEqual((evidence / 'capture').read_bytes(), b'child capture')
                    backup.time.sleep(1.2)
            with backup.open_ssd_drain_channel(notify) as channel:
                fd = channel[1].fileno()
                result = backup.run_helper_process(
                    [sys.executable, "-B", "-c", script],
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5,
                    env={"DRAIN_FD": str(fd), "HELPER": backup.__file__, "EVIDENCE": str(evidence)},
                    pass_fds=(fd,), drain_channel=channel)
            self.assertEqual(result.returncode, 0)
            self.assertEqual(result.stdout, b"child completed\n")
            self.assertEqual(phases, ["before-intent", "before-stop", "writers-fenced"])
            self.assertTrue((evidence / 'capture').exists())

    def test_append_checkpoint_ack_budget_is_bounded_for_publication_and_retirement(self):
        for append, expected in ((False, [15, 15, 15]), (True, [120, 120, 15])):
            with self.subTest(append=append):
                left, right = backup.socket.socketpair()
                with left, right:
                    peer = mock.MagicMock()
                    peer.__enter__.return_value = peer
                    peer.family = backup.socket.AF_UNIX
                    peer.type = backup.socket.SOCK_STREAM
                    peer.recv.side_effect = [b'I', b'S', b'F']
                    with mock.patch.object(backup.socket, 'socket', return_value=peer):
                        with backup.receive_ssd_drain_channel(
                                str(right.fileno()), (), append_checkpoint=append) as ask:
                            for phase in ('before-intent', 'before-stop', 'writers-fenced'):
                                ask(phase)
                    self.assertEqual(peer.settimeout.call_args_list, [mock.call(x) for x in expected])

    def test_out_of_order_or_eof_do_not_reach_callback(self):
        for body in ('ask(b"S")\n', 's.close()\n'):
            with self.subTest(body=body):
                phases = []
                with self.assertRaises(backup.CheckpointError):
                    self.run_peer(body, phases.append)
                self.assertEqual(phases, [])

    def test_denial_propagates_and_child_cannot_continue(self):
        phases = []
        def refuse(phase):
            phases.append(phase)
            raise backup.CheckpointError("real admission refusal")
        with self.assertRaisesRegex(backup.CheckpointError, "real admission refusal"):
            self.run_peer('ask(b"I")\nask(b"S")\n', refuse)
        self.assertEqual(phases, ["before-intent"])

    def test_hung_child_is_bounded_even_if_no_output(self):
        with self.assertRaises(TimeoutError):
            self.run_peer('import time\ntime.sleep(30)\n', lambda _: None, timeout=1)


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
