import copy
import unittest
from test_update_compatibility import compatibility, rendered, OLD_ROOT, NEW_ROOT


def preview(project):
    project['volumes'] = {'preview_ipc': {'name': 'homecloud_preview_ipc'}}
    project['services']['backend']['volumes'].append({
        'type': 'volume', 'source': 'preview_ipc', 'target': '/run/homecloud-preview',
        'read_only': True, 'volume': {},
    })
    project['services']['backend']['depends_on'] = {
        'preview-worker': {'condition': 'service_started', 'required': True},
    }
    project['services']['preview-worker'] = {
        'image': project['services']['backend']['image'], 'platform': 'linux/amd64',
        'entrypoint': ['node', 'dist/previews/isolated-preview/worker.js'], 'command': [],
        'user': '1001:65533', 'read_only': True, 'network_mode': 'none',
        'cap_drop': ['ALL'], 'security_opt': ['no-new-privileges:true'],
        'cpus': 1.0, 'mem_limit': 268435456, 'memswap_limit': 268435456, 'pids_limit': 32,
        'tmpfs': ['/tmp:rw,noexec,nosuid,nodev,size=33554432,mode=700,uid=1001,gid=65533'],
        'volumes': [{'type': 'volume', 'source': 'preview_ipc',
                     'target': '/run/homecloud-preview', 'volume': {}}],
        'restart': 'unless-stopped', 'init': True,
        'healthcheck': {'test': compatibility.PREVIEW_HEALTH},
    }


class PreviewTransitionTests(unittest.TestCase):
    def setUp(self):
        self.old, self.old_lock, _ = rendered(OLD_ROOT, 'a')
        self.new, self.new_lock, _ = rendered(NEW_ROOT, 'b')
        preview(self.new)

    def check(self, **kw):
        return compatibility.check_compose(
            self.old, self.new, installed_root=OLD_ROOT, candidate_root=NEW_ROOT,
            installed_lock=self.old_lock, candidate_lock=self.new_lock, **kw)

    def test_legacy_caller_fails_closed(self):
        with self.assertRaisesRegex(compatibility.Incompatible, 'PREVIEW_TRANSITION_WORKER_REQUIRED'):
            self.check()

    def test_explicit_transition_accepts_only_same_backend_digest(self):
        refs = self.check(preview_transition_supported=True)
        self.assertEqual(refs['preview-worker'], refs['backend'])
        self.new['services']['preview-worker']['image'] = refs['frontend']
        with self.assertRaises(compatibility.Incompatible):
            self.check(preview_transition_supported=True)

    def test_rejects_passive_or_replaced_healthcheck(self):
        for command in (
            ['CMD', 'true'],
            ['NONE'],
            ['CMD', 'node', '-e', 'process.exit(0)'],
            ['CMD', 'node', '-e',
             "if(!require('fs').statSync('/run/homecloud-preview/worker.sock').isSocket())process.exit(1)"],
        ):
            with self.subTest(command=command):
                self.new['services']['preview-worker']['healthcheck']['test'] = command
                with self.assertRaises(compatibility.Incompatible):
                    self.check(preview_transition_supported=True)

    def test_rejects_sandbox_and_secret_mutations(self):
        original = copy.deepcopy(self.new)
        mutations = {
            'entrypoint': ['sh'], 'environment': {'JWT_SECRET': 'secret'},
            'build': {'context': '/evil/backend', 'dockerfile': 'Dockerfile'},
            'network_mode': 'host', 'read_only': False, 'user': '0:0',
            'cap_add': ['SYS_ADMIN'], 'security_opt': ['seccomp:unconfined'],
            'cpus': 2.0, 'mem_limit': 536870912, 'pids_limit': 64,
            'memswap_limit': 536870912,
            'volumes': [], 'tmpfs': ['/tmp:size=64m'], 'ports': ['1234:1234'],
        }
        for key, value in mutations.items():
            with self.subTest(key=key):
                self.new = copy.deepcopy(original)
                self.new['services']['preview-worker'][key] = value
                with self.assertRaises(compatibility.Incompatible):
                    self.check(preview_transition_supported=True)

    def test_rejects_extra_resource_and_backend_mount_mutation(self):
        self.new['volumes']['evil'] = {}
        with self.assertRaises(compatibility.Incompatible):
            self.check(preview_transition_supported=True)
        del self.new['volumes']['evil']
        self.new['services']['backend']['volumes'][-1]['read_only'] = False
        with self.assertRaises(compatibility.Incompatible):
            self.check(preview_transition_supported=True)

    def test_five_to_five_and_explicit_rollback(self):
        preview(self.old)
        self.check(preview_transition_supported=True)
        del self.new['services']['preview-worker']
        del self.new['services']['backend']['depends_on']
        self.new['services']['backend']['volumes'].pop()
        del self.new['volumes']
        self.check(preview_transition_supported=True)

class BackupTopologyTests(unittest.TestCase):
    def test_capture_accepts_isolated_worker_identity(self):
        import importlib.util
        import json
        from pathlib import Path
        spec = importlib.util.spec_from_file_location('preview_backup', Path(__file__).with_name('update-backup.py'))
        backup = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(backup)
        env = {'HOMECLOUD_RECOVERY_MANIFEST_SHA256': 'a' * 64,
               'HOMECLOUD_RECOVERY_RUNTIME_SHA256': 'b' * 64}
        record = {
            'format': backup.CAPTURE_FORMAT, 'installed_manifest_sha256': 'a' * 64,
            'runtime_sha256': 'b' * 64, 'marker_identity': None, 'storage_identity': [1, 2],
            'operation_id': 'c' * 64,
            'service_identities': {role: ['d' * 64, 'sha256:' + 'e' * 64]
                                   for role in (*compatibility.ROLES, 'preview-worker')},
        }
        self.assertEqual(backup.parse_capture(json.dumps(record), env), record)
        record['service_identities']['evil'] = ['d' * 64, 'sha256:' + 'e' * 64]
        with self.assertRaises(Exception):
            backup.parse_capture(json.dumps(record), env)

class LegacyCallerCompatibilityTests(unittest.TestCase):
    def test_four_service_candidate_keeps_old_signature(self):
        import importlib.util
        from pathlib import Path
        spec = importlib.util.spec_from_file_location('preview_worker_host', Path(__file__).with_name('update-worker.py'))
        worker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(worker)
        old, _, _ = rendered(OLD_ROOT, 'a')
        new, _, _ = rendered(NEW_ROOT, 'b')

        def historical_check(installed, candidate, *, marker):
            return marker

        self.assertEqual(worker.admit_compose({'check_compose': historical_check}, old, new, marker='legacy'), 'legacy')
        preview(new)
        with self.assertRaises(TypeError):
            worker.admit_compose({'check_compose': historical_check}, old, new, marker='legacy')

class EffectivePreviewTests(unittest.TestCase):
    def test_compose_string_memory_is_exactly_bounded(self):
        project, _, _ = rendered(NEW_ROOT, 'b')
        preview(project)
        project['services']['preview-worker']['mem_limit'] = '268435456'
        project['services']['preview-worker']['memswap_limit'] = '268435456'
        compatibility.without_preview(project)

    def effective_item(self):
        item = {
            'Config': {'User': '1001:65533', 'Image': 'backend@sha256:' + 'a' * 64,
                       'Entrypoint': ['node', 'dist/previews/isolated-preview/worker.js'],
                       'Cmd': [], 'Env': ['NODE_ENV=production', 'PATH=/usr/bin'],
                       'Healthcheck': {
                           'Test': compatibility.PREVIEW_HEALTH,
                           'Interval': 5000000000,
                           'Timeout': 3000000000,
                           'Retries': 5,
                       }},
            'HostConfig': {'NetworkMode': 'none', 'ReadonlyRootfs': True,
                           'CapDrop': ['ALL'], 'CapAdd': None, 'SecurityOpt': ['no-new-privileges:true'],
                           'Memory': 268435456, 'MemorySwap': 268435456, 'NanoCpus': 1000000000, 'PidsLimit': 32,
                           'PidMode': '', 'IpcMode': 'private', 'CgroupnsMode': 'private',
                           'Tmpfs': {'/tmp': compatibility.PREVIEW_TMPFS.split(':', 1)[1]},
                           'Privileged': False, 'Devices': [], 'Binds': None},
        }
        item['Config']['Labels'] = {
            'com.docker.compose.project': 'homecloud-user',
            'com.docker.compose.service': 'preview-worker',
        }
        item['Mounts'] = [{
            'Type': 'volume',
            'Name': 'homecloud-user_preview_ipc',
            'Destination': '/run/homecloud-preview',
            'RW': True,
        }]
        return item

    def test_effective_runtime_rejects_security_drift(self):
        item = self.effective_item()
        compatibility.preview_inspect(item, item['Config']['Image'])
        for group, key, value in [
            ('Config', 'User', '0'), ('Config', 'Env', ['DATABASE_URL=secret']),
            ('Config', 'Healthcheck', None),
            ('Config', 'Healthcheck', {'Test': ['NONE']}),
            ('Config', 'Healthcheck', {'Test': ['CMD', 'true']}),
            ('Config', 'Healthcheck', {
                'Test': compatibility.PREVIEW_HEALTH,
                'Interval': 5000000000,
                'Timeout': 30000000000,
                'Retries': 5,
            }),
            ('Config', 'Entrypoint', ['sh']), ('HostConfig', 'NanoCpus', 2000000000),
            ('HostConfig', 'CapAdd', ['SYS_ADMIN']), ('HostConfig', 'SecurityOpt', ['seccomp:unconfined']),
            ('HostConfig', 'Tmpfs', {}), ('HostConfig', 'NetworkMode', 'host'),
            ('HostConfig', 'PidMode', 'host'), ('HostConfig', 'IpcMode', 'host'),
            ('HostConfig', 'CgroupnsMode', 'host'),
            ('HostConfig', 'MemorySwap', 536870912),
            ('HostConfig', 'MemorySwap', -1),
            ('HostConfig', 'MemorySwap', 0),
        ]:
            with self.subTest(key=key):
                changed = copy.deepcopy(item)
                changed[group][key] = value
                with self.assertRaises(compatibility.Incompatible):
                    compatibility.preview_inspect(changed, item['Config']['Image'])


    def test_native_named_volume_binds_representation(self):
        item = self.effective_item()
        for binds in (
            None,
            [],
            ['homecloud-user_preview_ipc:/run/homecloud-preview:rw'],
        ):
            with self.subTest(binds=binds):
                item['HostConfig']['Binds'] = binds
                compatibility.preview_inspect(
                    item, item['Config']['Image'])

    def test_named_volume_does_not_authorize_host_binds(self):
        for binds in (
            ['/etc:/run/homecloud-preview:rw'],
            ['/var/lib/docker:/run/homecloud-preview:rw'],
            ['foreign_preview_ipc:/run/homecloud-preview:rw'],
            ['homecloud-user_preview_ipc:/unexpected:rw'],
            ['homecloud-user_preview_ipc:/run/homecloud-preview:ro'],
            ['homecloud-user_preview_ipc:/run/homecloud-preview:rw,z'],
            ['homecloud-user_preview_ipc:/run/homecloud-preview:rw,rshared'],
            ['homecloud-user_preview_ipc:/run/homecloud-preview:rw',
             '/etc:/unexpected:rw'],
            ['homecloud-user_preview_ipc:/run/homecloud-preview:rw'] * 2,
            'homecloud-user_preview_ipc:/run/homecloud-preview:rw',
        ):
            with self.subTest(binds=binds):
                item = self.effective_item()
                item['HostConfig']['Binds'] = binds
                with self.assertRaisesRegex(
                    compatibility.Incompatible,
                    'PREVIEW_EFFECTIVE_SANDBOX_CHANGED',
                ):
                    compatibility.preview_inspect(
                        item, item['Config']['Image'])

    def test_project_and_service_identity_required(self):
        for labels in (
            None,
            {},
            {'com.docker.compose.project': '../foreign',
             'com.docker.compose.service': 'preview-worker'},
            {'com.docker.compose.project': 'foreign',
             'com.docker.compose.service': 'preview-worker'},
            {'com.docker.compose.project': 'homecloud-user',
             'com.docker.compose.service': 'backend'},
        ):
            with self.subTest(labels=labels):
                item = self.effective_item()
                item['Config']['Labels'] = labels
                item['HostConfig']['Binds'] = [
                    'homecloud-user_preview_ipc:/run/homecloud-preview:rw',
                ]
                with self.assertRaises(compatibility.Incompatible):
                    compatibility.preview_inspect(
                        item, item['Config']['Image'])


    def test_missing_swap_limit_refused(self):
        project, _, _ = rendered(NEW_ROOT, 'b')
        preview(project)
        del project['services']['preview-worker']['memswap_limit']

        with self.assertRaises(compatibility.Incompatible):
            compatibility.without_preview(project)


if __name__ == "__main__":
    unittest.main()
