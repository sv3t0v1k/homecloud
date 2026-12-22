"""Fail-closed signed external replacement controller contract."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

SPEC = importlib.util.spec_from_file_location('update_worker', Path(__file__).with_name('update-worker.py'))
WORKER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(WORKER)

GEN = 'hc_20261222T043200Z_0123456789abcdef'
KEY = 'family'
UUID = '9ac12e1a-0f63-4899-b51c-dadc1132a331'
APPROVAL = {
    'format': 'homecloud-replacement-request-v1',
    'attempt': '1' * 32,
    'channel': 'release',
    'project': 'homecloud-e2e',
    'manifest_sha256': '2' * 64,
    'runtime_sha256': '3' * 64,
    'generation': GEN,
    'source_key': KEY,
    'old_profile_sha256': '4' * 64,
    'old_overlay_sha256': '5' * 64,
    'desired_profile_sha256': '6' * 64,
    'source_receipt_sha256': '7' * 64,
}


def encoded(record):
    return json.dumps(record, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode() + b'\n'


class ApprovalTest(unittest.TestCase):
    def approve(self, raw):
        return WORKER.parse_replacement_request(
            raw, channel='release', project='homecloud-e2e',
            manifest_sha256='2' * 64, runtime_sha256='3' * 64, generation=GEN, source_key=KEY)

    def test_exact_owner_selection(self):
        self.assertEqual(self.approve(encoded(APPROVAL)), APPROVAL)
        for key, value in {'channel': 'test', 'generation': GEN[:-1] + '0', 'source_key': 'public',
                           'manifest_sha256': '8' * 64, 'runtime_sha256': '9' * 64,
                           'attempt': '..', 'target': '/etc', 'old_overlay_sha256': False}.items():
            with self.subTest(key=key), self.assertRaises(WORKER.Refusal):
                self.approve(encoded({**APPROVAL, key: value}))
        for raw in (encoded(APPROVAL) + b'\n', b'{"attempt":1,' + encoded(APPROVAL)[1:], bytes(8192)):
            with self.assertRaises(WORKER.Refusal):
                self.approve(raw)

    def test_fstab_requires_one_rw_exact_boot_target(self):
        good = f'UUID={UUID} /mnt/homecloud-external/{KEY} ext4 defaults,nofail,nosuid,nodev 0 2\n'
        self.assertIsNone(WORKER.verify_replacement_fstab(good.encode(), KEY, UUID, 'ext4'))
        wrong = [
            good.replace(UUID, '11111111-2222-3333-4444-555555555555'),
            good.replace('defaults', 'ro'),
            good.replace('defaults', 'noauto'),
            good.replace('defaults', 'bind'),
            good.replace('ext4', 'xfs'),
            good + good,
            good.replace(f'/{KEY} ', '/other '),
            good + good.replace(f'/{KEY} ', '/other '),
        ]
        for raw in wrong:
            with self.subTest(raw=raw), self.assertRaises(WORKER.Refusal):
                WORKER.verify_replacement_fstab(raw.encode(), KEY, UUID, 'ext4')


class GuardTest(unittest.TestCase):
    def test_other_worker_refuses_durable_replacement_pending(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            state = root/'maintenance'
            state.mkdir(mode=0o711)
            (state/'replacement.pending.json').write_text('{}')
            with mock.patch.multiple(WORKER, CONFIG_PATH=root/'update-worker.json', ROOT_UID=__import__('os').geteuid(),
                                     ROOT_GID=__import__('os').getegid(),
                                     verify_deployment_parents=lambda _: None,
                                     verify_deployment_directory=lambda *a, **k: None):
                with self.assertRaises(WORKER.Refusal):
                    WORKER.assert_no_foreign_operation()

    def test_ordinary_cli_cannot_consume_replacement_arguments(self):
        with mock.patch.object(WORKER, 'ordinary_archive_inspection') as action:
            with self.assertRaises(WORKER.Refusal):
                WORKER.main(['recovery-inspect', GEN, KEY], object())
            action.assert_not_called()


class JournalTest(unittest.TestCase):
    def test_resume_only_next_effect_with_bound_durable_sequence(self):
        store = FakeStore()
        actions = FakeActions(store, fail_after='VERIFIED_BYTES')
        with self.assertRaisesRegex(WORKER.Refusal, 'simulated crash'):
            WORKER.advance_replacement_cutover(store, actions)
        self.assertEqual(store.phase, 'COPYING')
        self.assertTrue(actions.inhibited)
        self.assertNotIn('ACTIVE', actions.applied)
        # Native callback re-observes completed exact bytes on same target. Crash does not
        # rewind its predecessor or perform the verified effect on another device.
        actions.fail_after = None
        self.assertEqual(WORKER.advance_replacement_cutover(store, actions), 'COMPLETE')
        self.assertEqual(actions.copied, 1)
        self.assertFalse(actions.inhibited)
        self.assertEqual(actions.applied[-3:], ['ACTIVATION_AUTHORIZED', 'ACTIVE', 'COMPLETE'])
        before = list(actions.applied)
        self.assertEqual(WORKER.advance_replacement_cutover(store, actions), 'COMPLETE')
        self.assertEqual(actions.applied, before)

    def test_wrong_resume_evidence_never_allows_clear_or_start(self):
        store = FakeStore()
        actions = FakeActions(store, fail_after='VERIFIED_MOUNT')
        with self.assertRaises(WORKER.Refusal):
            WORKER.advance_replacement_cutover(store, actions)
        actions.refuse_verify = True
        actions.fail_after = None
        with self.assertRaisesRegex(WORKER.Refusal, 'authority'):
            WORKER.advance_replacement_cutover(store, actions)
        self.assertTrue(actions.inhibited)
        self.assertEqual(store.phase, 'MOVING')
        self.assertNotIn('ACTIVE', actions.applied)


class NativeControllerContract(unittest.TestCase):
    def test_signed_launcher_is_not_optional(self):
        for args in ((GEN, KEY), (GEN, '../wrong'), ('other', KEY)):
            with mock.patch.object(WORKER, 'acquire_operation_locks') as locks, self.assertRaises(WORKER.Refusal):
                WORKER.ordinary_external_replacement(object(), *args)
            locks.assert_not_called()

    def test_lost_marker_is_not_an_authorization(self):
        controller = object.__new__(WORKER.SignedExternalReplacement)
        controller.prove_signed = mock.Mock()
        controller.verify_binding = mock.Mock()
        controller.observe_offsite = mock.Mock(return_value={})
        controller.offsite = {}
        controller.approval_pair = mock.Mock(return_value=2)
        controller.marker_proof = mock.Mock(side_effect=WORKER.Refusal('missing marker'))
        controller.prove_roles = mock.Mock()
        controller.reference = {'ref': {'index_sha256': '3'*64}}
        controller.request = APPROVAL
        proofs = {'FENCED': {'marker': [1, 2]}, 'START_READY': {'backend_id': 'a'*64}}
        with self.assertRaisesRegex(WORKER.Refusal, 'missing marker'):
            controller.verify('START_READY', proofs)
        controller.marker_proof.assert_called_once_with([1, 2], may_clear=False)
        controller.marker_proof.reset_mock()
        with self.assertRaisesRegex(WORKER.Refusal, 'durable final'):
            controller.verify('ACTIVATION_AUTHORIZED', proofs)
        controller.marker_proof.assert_not_called()

    def test_actual_owned_marker_never_claims_another_inode(self):
        with tempfile.TemporaryDirectory() as work:
            folder = Path(work)
            marker, private = folder/'maintenance.inhibit', folder/'owned'
            with mock.patch.multiple(WORKER, ROOT_UID=os.geteuid(), ROOT_GID=os.getegid()):
                marker_id = WORKER.acquire_replacement_marker(marker, private, '1' * 64)
                self.assertEqual(list(WORKER.replacement_marker_state(marker, private, '1' * 64)[0][1:3]),
                                 marker_id)
                self.assertFalse(private.exists())
                with self.assertRaises(WORKER.Refusal):
                    WORKER.acquire_replacement_marker(marker, private, '2' * 64)
                self.assertEqual(WORKER.acquire_replacement_marker(marker, private, '1' * 64), marker_id)

    def test_actual_atomic_journal_and_new_boot_are_bound_exactly_once(self):
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            state = root/'state'
            state.mkdir(mode=0o711)
            plan = root/'plan'
            plan.mkdir(mode=0o700)
            with mock.patch.multiple(WORKER, ROOT_UID=os.geteuid(), ROOT_GID=os.getegid(),
                                     verify_deployment_parents=lambda _: None):
                journal = WORKER.ReplacementJournal(state/'replacement.pending.json', plan/'receipt.json',
                                                     'f'*64, lambda: None)
                before = {'device': '11', 'inode': '7', 'mount_id': 410}
                epoch = {'boot_id': UUID, 'descriptor': before}
                journal.initialize({'boot_id': UUID, 'target': before})
                self.assertEqual(journal.read(), ('ARMED', {'ARMED': {}}))
                with self.assertRaises(WORKER.Refusal):
                    journal.advance('ARMED', 'VERIFIED_MOUNT', {})
                new = {'boot_id': '0ac12e1a-0f63-4899-b51c-dadc1132a331',
                       'descriptor': {**before, 'mount_id': 517}}
                with self.assertRaises(WORKER.Refusal):
                    journal.record_mount_epoch('MOVING', epoch, new)
                with self.assertRaises(WORKER.Refusal):
                    journal.record_mount_epoch('ARMED', epoch, {**new, 'descriptor': {**before, 'device': '12'}})
                journal.record_mount_epoch('ARMED', epoch, new)
                self.assertEqual(journal.load()['mount_epochs'], [epoch, new])
                with self.assertRaises(WORKER.Refusal):
                    journal.record_mount_epoch('ARMED', new, {**new, 'descriptor': {**before, 'mount_id': 999}})
                with self.assertRaises(WORKER.Refusal):
                    journal.complete()
                for current, following in zip(WORKER.REPLACEMENT_PHASES, WORKER.REPLACEMENT_PHASES[1:]):
                    journal.advance(current, following, {'receipt': following})
                journal.complete()
                self.assertFalse(journal.path.exists())
                self.assertEqual(journal.load(journal.archive)['history'][-1]['phase'], 'COMPLETE')
                self.assertEqual(journal.load(journal.archive)['mount_epochs'], [epoch, new])

    def test_unrelated_daemon_writer_refused(self):
        with tempfile.TemporaryDirectory() as work:
            root=Path(work)
            proc=mock.Mock()
            proc.run.side_effect = [
                mock.Mock(returncode=0, stdout=('a'*64+'\n'+'b'*64).encode()),
                mock.Mock(returncode=0, stdout=('\n'.join(map(json.dumps, [
                    'b'*64,[{'Type':'bind', 'RW':True,'Source':str(root)}], False, [],
                ]))).encode()),
            ]
            with (mock.patch.object(WORKER, 'qualified_external_compose', side_effect=AssertionError('old disk is absent')),
                  self.assertRaisesRegex(WORKER.Refusal, 'another writable Docker')):
                WORKER.replacement_no_other_writers({'docker_config':'/etc/homecloud/docker'}, proc,
                                                     database='a'*64, roots=(root,))
            self.assertEqual(proc.run.call_count, 2)


class FakeStore:
    def __init__(self):
        self.phase = 'ARMED'
        self.data = {}
    def read(self):
        return self.phase, copy.deepcopy(self.data)
    def advance(self, current, expected, proof):
        assert current == self.phase
        self.phase = expected
        self.data[expected] = proof


class FakeActions:
    def __init__(self, store, fail_after):
        self.store = store
        self.fail_after = fail_after
        self.refuse_verify = False
        self.inhibited = False
        self.copied = 0
        self.applied = []
    def verify(self, phase, data):
        if self.refuse_verify:
            raise WORKER.Refusal('replacement authority changed')
        if phase not in ('ARMED', 'ACTIVATION_AUTHORIZED', 'ACTIVE', 'COMPLETE'):
            assert self.inhibited
    def transition(self, current, target, data):
        if target == 'FENCED':
            self.inhibited = True
        if target == 'VERIFIED_BYTES' and target not in self.applied:
            self.copied += 1
        if target == 'ACTIVE':
            assert current == 'ACTIVATION_AUTHORIZED'
            self.inhibited = False
        self.applied.append(target)
        if self.fail_after == target:
            raise WORKER.Refusal('simulated crash after effect')
        return {'observed': target}


if __name__ == '__main__':
    unittest.main()
