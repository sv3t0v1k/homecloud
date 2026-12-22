#!/usr/bin/env python3
"""Изолированные D3 fixtures: без Docker API, mounts, БД и target данных."""
import copy
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace

spec = importlib.util.spec_from_file_location('preflight', Path(__file__).with_name('preflight.py'))
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)
ROOT = Path(os.environ.get('HOMECLOUD_TEST_ROOT', '/opt/homecloud'))
PROD = Path(os.environ.get('HOMECLOUD_TEST_PROD', str(ROOT / 'docker-compose.production.yml')))


class MaintenanceDirectoryTests(unittest.TestCase):
    def check(self, *, uid=0, gid=0, mode=0o40711,
              parent_uid=0, parent_mode=0o40755, attributes=None):
        from unittest.mock import Mock
        parent = Mock()
        parent.lstat.return_value = SimpleNamespace(st_mode=parent_mode, st_uid=parent_uid)
        directory = Mock(parents=[parent])
        directory.stat.return_value = SimpleNamespace(st_mode=mode, st_uid=uid, st_gid=gid)
        with patch.object(p, 'ordinary_directory', return_value=directory):
            with patch.object(p.os, 'listxattr', return_value=attributes or [], create=True):
                p.check_maintenance_directory('/fixture/maintenance')

    def test_safe_root_owned_state(self):
        self.check()

    def test_untrusted_parent_or_state_refused(self):
        for changes in ({'uid': 1001}, {'gid': 1001}, {'mode': 0o40700},
                        {'parent_uid': 1001}, {'parent_mode': 0o40777},
                        {'attributes': ['system.posix_acl_access']}):
            with self.subTest(changes=changes):
                with self.assertRaises(p.Refusal):
                    self.check(**changes)


class UpdateDirectoryTests(unittest.TestCase):
    def check(self, *, uid=0, gid=65533, mode=0o40750,
              parent_uid=0, parent_mode=0o40755, attributes=None):
        from unittest.mock import Mock
        parent = Mock()
        parent.lstat.return_value = SimpleNamespace(st_mode=parent_mode, st_uid=parent_uid)
        directory = Mock(parents=[parent])
        directory.stat.return_value = SimpleNamespace(st_mode=mode, st_uid=uid, st_gid=gid)
        with patch.object(p, 'ordinary_directory', return_value=directory):
            with patch.object(p.os, 'listxattr', return_value=attributes or [], create=True):
                p.check_update_directory('/fixture/status', 0o750)

    def test_safe_root_owned_state(self):
        self.check()

    def test_untrusted_parent_or_state_refused(self):
        for changes in ({'uid': 1001}, {'gid': 1001}, {'mode': 0o40700},
                        {'parent_uid': 1001}, {'parent_mode': 0o40777},
                        {'attributes': ['system.posix_acl_access']}):
            with self.subTest(changes=changes):
                with self.assertRaises(p.Refusal):
                    self.check(**changes)


class ConfigTests(unittest.TestCase):
    ENV_VALUES = dict(COMPOSE_PROJECT_NAME='homecloud-d3-fixture', DB_PASSWORD='a'*64,
                      JWT_SECRET='b'*64, JWT_REFRESH_SECRET='c'*64, REDIS_PASSWORD='d'*64,
                      PUBLIC_HOST='cloud.example.invalid', SSD_DB_DIR='/srv/homecloud-ssd/postgres',
                      HDD_STORAGE_DIR='/srv/homecloud-hdd/storage', TLS_CERT_DIR='/tmp/d3-tls',
                      ACME_WEBROOT_DIR='/tmp/d3-acme', RELEASE_BACKEND_IMAGE='homecloud-backend:d3-fixture',
                      RELEASE_FRONTEND_IMAGE='homecloud-frontend:d3-fixture',
                      PUBLIC_HTTP_PORT='18080', PUBLIC_HTTPS_PORT='18443', PUBLIC_ORIGIN='https://cloud.example.invalid:18443',
                      INGRESS_SUBNET='172.29.0.0/24', INGRESS_PROXY_IP='172.29.0.10',
                      BACKEND_PROXY_SUBNET='172.30.0.0/24', FRONTEND_PROXY_IP='172.30.0.10')

    def setUp(self):
        # Config fixtures do not provision real root-owned host paths.
        for name in ('check_maintenance_directory', 'check_update_directory'):
            guard = patch.object(p, name)
            guard.start()
            self.addCleanup(guard.stop)

    @staticmethod
    def compose_merge(values, *extra_files):
        extra = [arg for path in extra_files for arg in ('-f', str(path))]
        with tempfile.NamedTemporaryFile(mode='w') as env:
            env.write(''.join(k+'='+v+'\n' for k,v in values.items()))
            env.flush()
            r = subprocess.run(['docker','compose','--env-file',env.name,'-f',str(ROOT/'docker-compose.yml'),
                                '-f',str(PROD),*extra,'config','--format','json'],
                               capture_output=True,text=True,
                               env={'PATH':os.environ['PATH'],'HOME':os.environ['HOME'],'COMPOSE_DISABLE_ENV_FILE':'1'})
            if r.returncode:
                raise RuntimeError('Synthetic Compose config failure (вывод скрыт)')
            return json.loads(r.stdout)

    @classmethod
    def setUpClass(cls):
        # Отдельный synthetic env: реальный checkout .env не читается и не выводится.
        cls.config = cls.compose_merge(cls.ENV_VALUES)
        cls.inventory=json.loads(Path(__file__).with_name('host-disks.example.json').read_text())

    def test_external_profile_and_ssd_render_identically_after_qualification(self):
        import runpy
        rules = runpy.run_path(str(ROOT / 'deploy/user/update-compatibility.py'))
        disk = {
            'mount': '/srv/upload', 'uuid': 'upload-uuid', 'serial': 'SSD-UPLOAD',
            'min_free_bytes': 4096, 'min_free_inodes': 100,
            'data': '/srv/upload/homecloud-upload', 'mount_source': '/dev/sdc1',
            'filesystem_type': 'ext4',
        }
        upload, _ = p.upload_configuration(disk)
        source = '/mnt/homecloud-external/archive'
        external = {'environment': {
            'HOMECLOUD_EXTERNAL_LIBRARY_SOURCES': json.dumps([
                {'key': 'archive', 'root': '/external-libraries/archive'}]),
            'HOMECLOUD_EXTERNAL_LIBRARY_WRITERS': 'archive',
            'HOMECLOUD_EXTERNAL_LINK_REGISTRY': '{"device":"2066","inode":"2","birthtimeNs":"100"}',
        }, 'volumes': [
            p._ext_bind(Path(source), '/external-libraries/archive', True),
            p._ext_bind(Path(source), '/external-deposits/archive', False),
            p._ext_bind(Path('/mnt/homecloud-guest-registry'), '/external-link-registry', False),
        ]}
        with tempfile.TemporaryDirectory() as directory:
            ssd_file = Path(directory) / 'ssd.json'
            external_file = Path(directory) / 'external.json'
            ssd_file.write_text(json.dumps(upload))
            external_file.write_text(json.dumps({'services': {'backend': external}}))
            values = dict(self.ENV_VALUES, UPDATE_CHANNEL='test',
                          UPDATE_RELEASE_PUBLIC_KEY='MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
            updates = ROOT / 'docker-compose.production-updates.yml'
            baseline = self.compose_merge(values, updates, ssd_file)
            actual = self.compose_merge(values, updates, ssd_file, external_file)
            normalize = rules['without_qualified_external']
            self.assertEqual(normalize(actual, external), baseline)
            self.assertEqual(normalize(baseline, None), baseline)

    def test_optional_upload_override_render(self):
        disk = {
            'mount': '/srv/upload',
            'uuid': 'upload-uuid',
            'serial': 'SSD-UPLOAD',
            'min_free_bytes': 4096,
            'min_free_inodes': 100,
            'data': '/srv/upload/homecloud-upload',
            'mount_source': '/dev/sdc1',
            'filesystem_type': 'ext4',
        }
        override, _ = p.upload_configuration(disk)

        for extra in (
            (),
            (ROOT / 'docker-compose.production-updates.yml',),
        ):
            with self.subTest(extra=extra):
                values = dict(self.ENV_VALUES)
                if extra:
                    values.update(UPDATE_CHANNEL='release',
                                  UPDATE_RELEASE_PUBLIC_KEY='MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
                original = self.compose_merge(values, *extra)

                with tempfile.NamedTemporaryFile(
                    mode='w', suffix='.json'
                ) as fragment:
                    json.dump(override, fragment)
                    fragment.flush()
                    rendered = self.compose_merge(
                        values, *extra, fragment.name)

                backend = rendered['services']['backend']
                old_backend = original['services']['backend']

                expected_env = {
                    **old_backend['environment'],
                    **override['services']['backend']['environment'],
                }
                self.assertEqual(backend['environment'], expected_env)

                old_mounts = {
                    v['target']: v for v in old_backend['volumes']
                }
                mounts = {v['target']: v for v in backend['volumes']}

                self.assertEqual(
                    set(mounts),
                    set(old_mounts) | {
                        '/ssd', '/run/homecloud/startup-upload.gate',
                    })

                for target, value in old_mounts.items():
                    self.assertEqual(mounts[target], value)

                self.assertEqual(
                    mounts['/ssd']['source'], disk['data'])
                self.assertFalse(
                    mounts['/ssd'].get('read_only', False))
                self.assertFalse(
                    mounts['/ssd']['bind']['create_host_path'])

                gate = mounts['/run/homecloud/startup-upload.gate']
                self.assertEqual(
                    gate['source'], '/etc/homecloud/startup-upload.gate')
                self.assertTrue(gate['read_only'])
                self.assertFalse(gate['bind']['create_host_path'])

                # No unrelated service or project setting may change.
                comparison = copy.deepcopy(rendered)
                comparison['services']['backend']['environment'] = (
                    old_backend['environment'])
                comparison['services']['backend']['volumes'] = (
                    old_backend['volumes'])

                self.assertEqual(comparison, original)

                # An override alone must not enable SSD.
                with self.assertRaisesRegex(
                    p.Refusal, 'SSD должен оставаться OFF/manual'
                ):
                    p.check_config(rendered, self.inventory)

                inventory = copy.deepcopy(self.inventory)
                inventory['upload'] = disk
                p.check_config(rendered, inventory)
                with self.assertRaises(p.Refusal):
                    p.check_config(original, inventory)

                for key in override['services']['backend']['environment']:
                    with self.subTest(missing_env=key):
                        changed = copy.deepcopy(rendered)
                        changed['services']['backend']['environment'].pop(key)
                        with self.assertRaises(p.Refusal):
                            p.check_config(changed, inventory)

                changed = copy.deepcopy(rendered)
                changed['services']['backend']['environment']['UPLOAD_SSD_EXTRA'] = 'rogue'
                with self.assertRaises(p.Refusal):
                    p.check_config(changed, inventory)

                for destination in ('/ssd', '/run/homecloud/startup-upload.gate'):
                    for mutation in ('source', 'read_only', 'create_host_path', 'missing'):
                        with self.subTest(target=destination, mutation=mutation):
                            changed = copy.deepcopy(rendered)
                            volumes = changed['services']['backend']['volumes']
                            mount = next(v for v in volumes if v['target'] == destination)
                            if mutation == 'source':
                                mount['source'] = '/srv/incorrect'
                            elif mutation == 'read_only':
                                mount['read_only'] = not mount.get('read_only', False)
                            elif mutation == 'create_host_path':
                                mount['bind']['create_host_path'] = True
                            else:
                                volumes.remove(mount)
                            with self.assertRaises(p.Refusal):
                                p.check_config(changed, inventory)

                for role in ('db', 'frontend', 'ingress', 'preview-worker'):
                    if role not in rendered['services']:
                        continue
                    changed = copy.deepcopy(rendered)
                    changed['services'][role].setdefault('volumes', []).append({
                        'type': 'bind', 'source': disk['data'], 'target': '/rogue-ssd',
                        'bind': {'create_host_path': False},
                    })
                    with self.assertRaises(p.Refusal):
                        p.check_config(changed, inventory)

                changed = copy.deepcopy(inventory)
                changed['upload']['uuid'] = inventory['hdd']['uuid']
                with self.assertRaises(p.Refusal):
                    p.check_config(rendered, changed)

    def test_minimal_user_deployment_compose_merge(self):
        checkout = Path(__file__).resolve().parents[2]

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()

            paths = ('docker-compose.yml', 'docker-compose.production.yml', 'docker-compose.production-updates.yml', 'deploy/user/install.sh', 'deploy/user/probe.py', 'deploy/user/generate.py', 'deploy/user/update-worker.py', 'deploy/user/bootstrap.py', 'deploy/user/bootstrap.sh', 'deploy/user/release-public.b64', 'deploy/user/systemd/homecloud-user-update.path', 'deploy/user/systemd/homecloud-user-update.service', 'deploy/user/systemd/homecloud-user-update-archive.service', 'deploy/user/systemd/homecloud-user-update-archive.timer', 'deploy/linux/preflight.py', 'deploy/linux/startup-gate.sh', 'deploy/ingress/19-validate-public-host.sh', 'deploy/ingress/default.conf.template', 'deploy/ingress/upgrade.conf')

            # Disposable config fixture, not a Git checkout.
            for name in (*paths, 'deploy/user/update-compatibility.py'):
                target = root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes((checkout / name).read_bytes())

            self.assertFalse((root / 'backend').exists())
            self.assertFalse((root / 'frontend').exists())
            self.assertFalse((root / '.git').exists())

            values = dict(
                self.ENV_VALUES,
                UPDATE_CHANNEL='release',
                UPDATE_RELEASE_PUBLIC_KEY=(
                    'MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
                ),
            )

            with patch.dict(globals(), {
                'ROOT': root,
                'PROD': root / 'docker-compose.production.yml',
            }):
                config = self.compose_merge(
                    values,
                    root / 'docker-compose.production-updates.yml',
                )

            with patch.object(
                p, '__file__', str(root / 'deploy/linux/preflight.py')
            ):
                p.check_config(config, self.inventory)

            self.assertEqual(
                config['services']['backend']['image'],
                values['RELEASE_BACKEND_IMAGE'],
            )
            self.assertEqual(
                config['services']['frontend']['image'],
                values['RELEASE_FRONTEND_IMAGE'],
            )

    def test_actual_compose_merge(self):
        p.check_config(self.config,self.inventory)

    def test_fresh_user_test_install_compose_merge(self):
        values = dict(
            self.ENV_VALUES,
            UPDATE_CHANNEL='test',
            UPDATE_ADMIN_USER_ID='17',
            UPDATE_INSTALL_BRIDGE_ENABLED='false',
        )

        config = self.compose_merge(values)
        p.check_config(config, self.inventory)

        backend = config['services']['backend']

        self.assertEqual(
            backend['environment']['UPDATE_CHANNEL'], 'test')
        self.assertEqual(
            backend['environment']['UPDATE_ADMIN_USER_ID'], '17')
        self.assertEqual(
            backend['environment']['UPDATE_INSTALL_BRIDGE_ENABLED'],
            'false')

        self.assertNotIn(
            'release_egress', backend.get('networks', {}))
        self.assertNotIn(
            'release_egress', config['networks'])

        self.assertTrue(
            config['networks']['app_network']['internal'])
        self.assertTrue(
            config['networks']['backend_proxy']['internal'])

    def signed_installer_config(self, channel):
        import runpy

        fixtures = runpy.run_path(str(
            ROOT / 'deploy/user/test_generate.py'
        ))

        generate = fixtures['generate']
        answers = fixtures['answers'](
            update_channel=channel,
        )

        # Only the presence of signed TEST evidence is simulated.
        # The real generator, pinned keys, runtime.env and Compose
        # files are used. No host configuration is installed.
        with patch.object(
            generate, 'signed_test_installation',
            return_value=channel == 'test',
        ):
            plan = generate.build(answers)

        files = plan['files']

        values = dict(
            line.split('=', 1)
            for line in files[
                '/etc/homecloud/runtime.env'
            ]['content'].splitlines()
        )

        inventory = json.loads(files[
            '/etc/homecloud/host-disks.json'
        ]['content'])

        key_path = (
            '/etc/homecloud/test-public.b64'
            if channel == 'test'
            else '/etc/homecloud/release-public.b64'
        )

        self.assertEqual(
            values['UPDATE_RELEASE_PUBLIC_KEY'],
            files[key_path]['content'].strip(),
        )

        if channel == 'test':
            self.assertNotEqual(
                values['UPDATE_RELEASE_PUBLIC_KEY'],
                files[
                    '/etc/homecloud/release-public.b64'
                ]['content'].strip(),
            )

        config = self.compose_merge(
            values,
            ROOT / 'docker-compose.production-updates.yml',
        )

        return config, inventory

    def test_signed_installer_release_actual_compose(self):
        config, inventory = self.signed_installer_config(
            'release'
        )
        p.check_config(config, inventory)

    def test_signed_installer_test_actual_compose(self):
        config, inventory = self.signed_installer_config(
            'test'
        )

        env = config['services']['backend']['environment']

        self.assertEqual(env['UPDATE_CHANNEL'], 'test')
        self.assertEqual(
            env['UPDATE_INSTALL_BRIDGE_ENABLED'], 'true',
        )
        self.assertEqual(
            env['UPDATE_INSTALLED_LOCK_PATH'],
            '/run/homecloud-update/status/installed-lock.json',
        )

        p.check_config(config, inventory)

    def test_signed_profiles_reject_missing_or_mixed_evidence(self):
        for channel in ('release', 'test'):
            config, inventory = self.signed_installer_config(
                channel
            )

            for key, value in (
                ('UPDATE_INSTALLED_LOCK_PATH', None),
                ('UPDATE_INSTALLED_LOCK_PATH', '/wrong.json'),
                ('UPDATE_RELEASE_PUBLIC_KEY', ''),
                ('UPDATE_INSTALLED_METADATA_PATH',
                 '/run/homecloud-update/status/installed.json'),
                ('UPDATE_TEST_CANDIDATE_PATH',
                 '/run/homecloud-update/status/available.json'),
                ('UPDATE_GITHUB_TOKEN', 'fixture-token'),
                ('UPDATE_GITHUB_USER', 'fixture-user'),
            ):
                with self.subTest(channel=channel, key=key):
                    changed = copy.deepcopy(config)
                    env = changed[
                        'services'
                    ]['backend']['environment']

                    if value is None:
                        env.pop(key, None)
                    else:
                        env[key] = value

                    with self.assertRaises(p.Refusal):
                        p.check_config(changed, inventory)

    def test_legacy_test_actual_compose_preserved(self):
        config = self.compose_merge(
            dict(self.ENV_VALUES, PUBLIC_BIND_IP='192.0.2.10'),
            ROOT / 'docker-compose.project-test.yml',
            ROOT / 'docker-compose.project-test-updates.yml',
        )

        inventory = copy.deepcopy(self.inventory)
        inventory['project_root'] = str(ROOT)

        env = config['services']['backend']['environment']

        self.assertEqual(env['UPDATE_CHANNEL'], 'test')
        self.assertEqual(
            env['UPDATE_TEST_CANDIDATE_PATH'],
            '/run/homecloud-update/status/available.json',
        )
        self.assertNotIn('UPDATE_INSTALLED_LOCK_PATH', env)

        # Host directory ownership is tested independently.
        with patch.object(
            p, 'check_inventory_layout',
            return_value=str(ROOT / '.runtime'),
        ):
            p.check_config(config, inventory)

            for key, value in (
                ('UPDATE_INSTALLED_LOCK_PATH',
                 '/run/homecloud-update/status/installed-lock.json'),
                ('UPDATE_INSTALLED_METADATA_PATH', ''),
                ('UPDATE_TEST_CANDIDATE_PATH', ''),
                ('UPDATE_GITHUB_TOKEN', 'fixture-token'),
                ('UPDATE_GITHUB_USER', 'fixture-user'),
            ):
                with self.subTest(key=key):
                    changed = copy.deepcopy(config)
                    changed['services']['backend'][
                        'environment'
                    ][key] = value

                    with self.assertRaises(p.Refusal):
                        p.check_config(changed, inventory)

    def test_release_bridge_compose_merge_accepted(self):
        values = dict(self.ENV_VALUES, UPDATE_CHANNEL='release',
                      UPDATE_RELEASE_PUBLIC_KEY='MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
        config = self.compose_merge(values, ROOT/'docker-compose.production-updates.yml')
        p.check_config(config, self.inventory)

        backend = config['services']['backend']
        networks = config['networks']

        self.assertEqual(
            set(backend['networks']),
            {'app_network', 'backend_proxy', 'release_egress'},
        )

        self.assertTrue(networks['app_network']['internal'])
        self.assertTrue(networks['backend_proxy']['internal'])

        self.assertFalse(
            networks['release_egress'].get('internal', False))
        self.assertFalse(
            networks['release_egress'].get('external', False))
        self.assertEqual(
            networks['release_egress']['driver'], 'bridge')

        for role in ('db', 'frontend', 'ingress'):
            self.assertNotIn(
                'release_egress',
                config['services'][role].get('networks', {}),
            )

        self.assertFalse(backend.get('ports'))
        self.assertFalse(config['services']['db'].get('ports'))

    def refusal(self, edit):
        c=copy.deepcopy(self.config)
        edit(c)
        with self.assertRaises(p.Refusal):
            p.check_config(c,self.inventory)

    @staticmethod
    def mount(config, role, target):
        return next(m for m in config['services'][role]['volumes'] if m['target'] == target)

    def test_mount_order_is_not_part_of_admission_contract(self):
        for order in ('reversed', 'sorted'):
            config = copy.deepcopy(self.config)
            for role in ('db', 'backend'):
                mounts = config['services'][role]['volumes']
                config['services'][role]['volumes'] = list(reversed(mounts)) if order == 'reversed' else sorted(mounts, key=lambda m:m['target'])
            p.check_config(config, self.inventory)

    def test_duplicate_data_target_refused(self):
        self.refusal(lambda c:self.mount(c, 'backend', '/run/homecloud/dev').update(target='/storage'))

    def test_duplicate_gate_target_refused(self):
        self.refusal(lambda c:self.mount(c, 'db', '/run/homecloud/dev').update(target='/run/homecloud/startup.gate'))

    def test_extra_mount_refused(self):
        self.refusal(lambda c:c['services']['backend']['volumes'].append(dict(type='bind', source='/tmp/rogue', target='/rogue')))

    def test_restart_bypass(self):
        self.refusal(lambda c:c['services']['db'].update(restart='always'))
    def test_ssd_on(self):
        self.refusal(lambda c:c['services']['backend']['environment'].update(UPLOAD_SSD_ENABLED='true'))
    def test_empty_mapping_also_refused(self):
        self.refusal(lambda c:c['services']['backend']['environment'].update(UPLOAD_SSD_PATH=''))
    def test_fallback_creation(self):
        self.refusal(lambda c:self.mount(c, 'backend', '/storage')['bind'].update(create_host_path=True))
    def test_wrong_mapping(self):
        self.refusal(lambda c:self.mount(c, 'db', '/var/lib/postgresql/data').update(source='/srv/system/postgres'))
    def test_mac_port_leak(self):
        self.refusal(lambda c:c['services']['frontend'].update(ports=[{'published':'8080'}]))
    def test_wrong_gid(self):
        self.refusal(lambda c:c['services']['backend'].update(user='1001:1001'))
    def test_mutable_dev_image(self):
        self.refusal(lambda c:c['services']['backend'].update(image='homecloud-backend:dev'))
    def test_registry_port_without_tag(self):
        self.refusal(lambda c:c['services']['backend'].update(image='registry:5000/backend'))
    def test_memory_overcommit(self):
        self.refusal(lambda c:c['services']['backend'].update(mem_limit=8*1024**3))

    def test_missing_writer_command(self):
        self.refusal(lambda c:c['services']['db'].pop('command'))
    def test_missing_gate(self):
        self.refusal(lambda c:c['services']['db'].pop('entrypoint'))
    def test_writable_gate(self):
        self.refusal(lambda c:self.mount(c, 'backend', '/run/homecloud/startup-gate.sh').update(read_only=False))
    def test_preview_project(self):
        self.refusal(lambda c:c.update(name='homecloud-preview'))
    def test_privileged_writer(self):
        self.refusal(lambda c:c['services']['db'].update(privileged=True))
    def test_external_network(self):
        self.refusal(lambda c:c['networks']['app_network'].update(external=True))
    def test_validated_project_gate_mounts(self):
        config=copy.deepcopy(self.config)
        for role in ('db','backend'):
            mount=next(m for m in config['services'][role]['volumes'] if m['target']=='/run/homecloud/startup.gate')
            mount['source']='/home/hs/homecloud-test/.runtime/startup-'+role+'.gate'
        self.mount(config, 'backend', '/run/homecloud/maintenance')['source'] = '/home/hs/homecloud-test/.runtime/maintenance'
        with patch.object(p,'check_inventory_layout',return_value='/home/hs/homecloud-test/.runtime'):
            p.check_config(config,self.inventory)
    def test_project_gate_cannot_use_legacy_config_source(self):
        with patch.object(p,'check_inventory_layout',return_value='/home/hs/homecloud-test/.runtime'):
            with self.assertRaises(p.Refusal):p.check_config(self.config,self.inventory)

    @staticmethod
    def apply_release_bridge(c, **env_over):
        env = c['services']['backend']['environment']
        env.update(UPDATE_CHANNEL='release', UPDATE_INSTALL_BRIDGE_ENABLED='true',
                   UPDATE_REQUEST_INBOX='/run/homecloud-update/inbox',
                   UPDATE_STATUS_FILE='/run/homecloud-update/status/current.json',
                   UPDATE_INSTALLED_LOCK_PATH='/run/homecloud-update/status/installed-lock.json',
                   UPDATE_RELEASE_PUBLIC_KEY='MCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
        env.update(env_over)
        volumes = c['services']['backend']['volumes']
        volumes.append(dict(type='bind', source='/var/lib/homecloud-update/inbox',
                            target='/run/homecloud-update/inbox',
                            bind={'create_host_path': False}))
        volumes.append(dict(type='bind', source='/var/lib/homecloud-update/status',
                            target='/run/homecloud-update/status', read_only=True,
                            bind={'create_host_path': False}))
        return c

    def test_release_update_bridge_accepted(self):
        p.check_config(self.apply_release_bridge(copy.deepcopy(self.config)), self.inventory)

    def test_release_bridge_requires_public_key(self):
        self.refusal(lambda c: self.apply_release_bridge(c, UPDATE_RELEASE_PUBLIC_KEY=''))

    def test_release_bridge_requires_installed_lock_path(self):
        self.refusal(lambda c: self.apply_release_bridge(
            c, UPDATE_INSTALLED_LOCK_PATH='/run/homecloud-update/status/installed.json'))

    def test_release_bridge_missing_status_mount(self):
        def edit(c):
            self.apply_release_bridge(c)
            c['services']['backend']['volumes'] = [
                m for m in c['services']['backend']['volumes']
                if m['target'] != '/run/homecloud-update/status']
        self.refusal(edit)

    def test_bridge_requires_known_channel(self):
        self.refusal(lambda c: self.apply_release_bridge(c, UPDATE_CHANNEL='nightly'))

    def test_system_root_without_project_root_is_dedicated_layout(self):
        inventory = {'ssd': {'identity_mode': 'system-root-lvm'},
                     'hdd': {'mount': '/srv/data', 'data': '/srv/data/storage'}}
        self.assertEqual(p.check_inventory_layout(inventory), '/etc/homecloud')


class DiskTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.spec=dict(mount=str(Path(self.tmp.name).resolve()),uuid='real-uuid',serial='real-serial',min_free_bytes=1,min_free_inodes=1)
        self.mount=dict(target=str(Path(self.tmp.name).resolve()),source='/dev/fixture1',fstype='ext4',uuid='real-uuid',options='rw,relatime',fsroot='/')
        self.block=dict(path='/dev/fixture1',type='part',children=[dict(path='/dev/fixture',type='disk',serial='real-serial')])

    def run_disk(self):
        def cmd(*args):
            if args[0]=='findmnt':
                self.assertEqual(args[1:3], ('--task', '1'))
                return json.dumps({'filesystems':getattr(self, 'mount_records', [self.mount])})
            if args[0]=='lsblk':
                # Without explicit --tree lsblk JSON may flatten when NAME is absent.
                self.assertIn('--tree',args)
                return json.dumps({'blockdevices':[self.block]})
            raise AssertionError('Непредусмотренная команда')
        with patch.object(p,'command',side_effect=cmd):
            return p.check_disk(self.spec, getattr(self, 'role', None))

    def test_mount_query_uses_pid_one_namespace(self):
        with patch.object(p, 'command', return_value='{}') as command:
            p.host_findmnt('--json', '--list')
        command.assert_called_once_with('findmnt', '--task', '1', '--json', '--list')
    def test_verified_disk(self):
        self.assertEqual(self.run_disk(),'/dev/fixture')
    def test_missing_mount_existing_directory(self):
        self.mount['target']='/'
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_ambiguous_host_mount_refused(self):
        self.mount_records = [self.mount, copy.deepcopy(self.mount)]
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_wrong_uuid(self):
        self.mount['uuid']='wrong'
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_wrong_serial(self):
        self.block['children'][0]['serial']='wrong'
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_readonly_mount(self):
        self.mount['options']='ro,relatime'
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_network_fs(self):
        self.mount['fstype']='nfs'
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_insufficient_capacity(self):
        self.spec['min_free_bytes']=10**30
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_insufficient_inodes(self):
        self.spec['min_free_inodes']=10**30
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_unqualified_lvm(self):
        self.block['type']='lvm'
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_symlink_mountpoint(self):
        link=Path(str(Path(self.tmp.name).resolve()))/'link';link.symlink_to('/tmp')
        self.spec['mount']=str(link)
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_subtree_bind_mount(self):
        self.mount['fsroot']='/subdirectory'
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_optional_wwn_match(self):
        self.spec['wwn']='0xAABB'
        self.block['children'][0]['wwn']='0xaabb'
        self.run_disk()
    def test_wrong_wwn(self):
        self.spec['wwn']='0xaabb'
        self.block['children'][0]['wwn']='0xccdd'
        with self.assertRaises(p.Refusal):self.run_disk()


class RootLVMTests(DiskTests):
    def setUp(self):
        super().setUp()
        self.role='db'
        self.spec.update(mount='/',identity_mode='system-root-lvm')
        self.mount.update(target='/',source='/dev/mapper/vg-lv')
        self.block=dict(path='/dev/mapper/vg-lv',type='lvm',children=[
            dict(path='/dev/sda3',type='part',children=[
                dict(path='/dev/sda',type='disk',serial='real-serial',tran='sata',rota=False)])])
    # Dedicated fixtures remain exercised by DiskTests; root mode has its own cases.
    def test_verified_disk(self):self.assertEqual(self.run_disk(),'/dev/sda')
    def test_missing_mount_existing_directory(self):
        self.mount['target']='/wrong'
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_wrong_serial(self):
        self.block['children'][0]['children'][0]['serial']='wrong'
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_unqualified_lvm(self):
        self.spec.pop('identity_mode')
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_backend_cannot_use_root_mode(self):
        self.role='backend'
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_root_mode_requires_root_mount(self):
        self.spec['mount']=str(Path(self.tmp.name).resolve())
        self.mount['target']=self.spec['mount']
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_multiple_pv(self):
        self.block['children'].append(copy.deepcopy(self.block['children'][0]))
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_crypt_ancestry(self):
        self.block['children'][0]['type']='crypt'
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_sata_hdd_not_root_ssd(self):
        self.block['children'][0]['children'][0]['rota']=True
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_usb_root_not_qualified(self):
        self.block['children'][0]['children'][0]['tran']='usb'
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_xfs_root_not_qualified(self):
        self.mount['fstype']='xfs'
        with self.assertRaises(p.Refusal):self.run_disk()
    def test_optional_wwn_match(self):
        self.spec['wwn']='0xAABB'
        self.block['children'][0]['children'][0]['wwn']='0xaabb'
        self.run_disk()
    def test_wrong_wwn(self):
        self.spec['wwn']='0xaabb'
        self.block['children'][0]['children'][0]['wwn']='0xccdd'
        with self.assertRaises(p.Refusal):self.run_disk()


class InventoryLayoutTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name).resolve()
        for name in ('.runtime','data/postgres','data/hdd/storage'):
            (self.root/name).mkdir(parents=True,mode=0o700)
        self.inventory=dict(project_root=str(self.root),config_dir=str(self.root/'.runtime'),
                            ssd=dict(identity_mode='system-root-lvm',wwn='0xaabb',data=str(self.root/'data/postgres')),
                            hdd=dict(wwn='0xccdd',mount=str(self.root/'data/hdd'),data=str(self.root/'data/hdd/storage')))
    def run_layout(self, owner=0, mode=0o700):
        original=Path.stat
        def metadata(path, *args, **kwargs):
            result=original(path,*args,**kwargs)
            if path == self.root/'.runtime':
                return SimpleNamespace(st_uid=owner,st_gid=0,st_mode=0o040000|mode)
            return result
        with patch.object(Path,'stat',metadata), patch.object(Path,'cwd',return_value=self.root):
            return p.check_inventory_layout(self.inventory)
    def test_project_runtime_directory(self):self.assertEqual(self.run_layout(),str(self.root/'.runtime'))
    def test_nonroot_config(self):
        with self.assertRaises(p.Refusal):self.run_layout(owner=1000)
    def test_open_config_directory(self):
        with self.assertRaises(p.Refusal):self.run_layout(mode=0o755)
    def test_data_outside_project(self):
        self.inventory['ssd']['data']='/tmp'
        with self.assertRaises(p.Refusal):self.run_layout()
    def test_data_in_runtime(self):
        self.inventory['ssd']['data']=str(self.root/'.runtime')
        with self.assertRaises(p.Refusal):self.run_layout()
    def test_config_symlink(self):
        (self.root/'link').symlink_to(self.root/'.runtime')
        self.inventory['config_dir']=str(self.root/'link')
        with self.assertRaises(p.Refusal):self.run_layout()
    def test_missing_wwn(self):
        self.inventory['hdd'].pop('wwn')
        with self.assertRaises(p.Refusal):self.run_layout()
    def test_wrong_project_checkout(self):
        with patch.object(Path,'cwd',return_value=self.root.parent):
            with self.assertRaises(p.Refusal):p.check_inventory_layout(self.inventory)


class DataLayoutTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name).resolve()
        self.data=self.root/'postgres'
        self.data.mkdir(mode=0o700)
        self.disk=dict(mount=str(self.root),uuid='real-uuid')
        self.mounts=[]
    def run_data(self):
        def cmd(*args):
            if '--list' in args:return json.dumps({'filesystems':self.mounts})
            return json.dumps({'filesystems':[dict(target=str(self.root),uuid='real-uuid')]})
        with patch.object(p,'command',side_effect=cmd):
            p.check_data_directory(str(self.data),self.disk,os.getuid(),os.getgid())
    def test_plain_data(self):self.run_data()
    def test_pg_wal_nested_mount(self):
        self.mounts=[dict(target=str(self.data/'pg_wal'))]
        with self.assertRaises(p.Refusal):self.run_data()
    def test_storage_nested_file_mount(self):
        self.mounts=[dict(target=str(self.data/'user'/'file'))]
        with self.assertRaises(p.Refusal):self.run_data()
    def test_data_wrong_owner(self):
        with patch.object(p,'command',return_value=json.dumps({'filesystems':[dict(target=str(self.root),uuid='real-uuid')]})):
            with self.assertRaises(p.Refusal):
                p.check_data_directory(str(self.data),self.disk,os.getuid()+1,os.getgid())
    def test_data_unsafe_mode(self):
        self.data.chmod(0o777)
        with self.assertRaises(p.Refusal):self.run_data()
    def test_external_wal_symlink(self):
        (self.data/'pg_wal').symlink_to('/tmp')
        with self.assertRaises(p.Refusal):p.check_postgres_layout(str(self.data))
    def test_external_tablespace(self):
        (self.data/'pg_tblspc').mkdir()
        (self.data/'pg_tblspc'/'42').symlink_to('/tmp')
        with self.assertRaises(p.Refusal):p.check_postgres_layout(str(self.data))
    def test_default_pg_layout(self):
        (self.data/'pg_wal').mkdir()
        (self.data/'pg_tblspc').mkdir()
        p.check_postgres_layout(str(self.data))


class UnitTests(unittest.TestCase):
    def test_user_installer_docker_authority(self):
        with patch.object(p, 'command',
                          side_effect=AssertionError('Unexpected context lookup')):
            self.assertEqual(
                p.docker_command_prefix({}, user_installer=True),
                ['docker', '--config', '/etc/homecloud/docker',
                 '--host', 'unix:///var/run/docker.sock']
            )

    def test_user_installer_cannot_use_project_layout(self):
        for inventory in (
            {'project_root': '/home/hs/homecloud-test'},
            {'config_dir': '/etc/other'},
        ):
            with self.subTest(inventory=inventory):
                with self.assertRaises(p.Refusal):
                    p.docker_command_prefix(
                        inventory, user_installer=True)

    def test_project_uses_wrapper_daemon_without_reading_default_context(self):
        with patch.object(p,'command',side_effect=AssertionError('Default context must not be read')):
            self.assertEqual(p.docker_command_prefix({'project_root':'/home/hs/homecloud-test'}),
                             ['docker','--config','/etc/homecloud-test/docker','--host','unix:///var/run/docker.sock'])
    def test_project_docker_commands_use_qualified_config(self):
        prefix = p.docker_command_prefix(
            {'project_root': '/home/hs/homecloud-test'}
        )
        expected = [
            'docker', '--config', '/etc/homecloud-test/docker',
            '--host', 'unix:///var/run/docker.sock'
        ]
        calls = []

        def fake_run(args, **kwargs):
            calls.append(args)
            return SimpleNamespace(returncode=0, stdout='{}')

        with patch.dict(os.environ, {
            'HOME': '/untrusted',
            'DOCKER_CONFIG': '/untrusted/.docker',
        }):
            with patch.object(p.subprocess, 'run', side_effect=fake_run):
                p.command(*prefix, 'info')
                p.command(*prefix, 'compose', 'config')
                p.command(*prefix, 'image', 'inspect', 'fixture')

        self.assertEqual(len(calls), 3)
        for args in calls:
            self.assertEqual(list(args[:5]), expected)

    def test_dedicated_retains_local_context(self):
        with patch.object(p,'command',return_value='unix:///run/docker.sock') as operation:
            self.assertEqual(p.docker_command_prefix({}),['docker'])
            operation.assert_called_once_with('docker','context','inspect','--format','{{.Endpoints.docker.Host}}')
    def test_dedicated_rejects_remote_context(self):
        with patch.object(p,'command',return_value='ssh://other-host'):
            with self.assertRaises(p.Refusal):p.docker_command_prefix({})
    def test_same_authority_and_stop_on_start_failure(self):
        unit=Path(__file__).with_name('homecloud.service').read_text()
        commands=[line for line in unit.splitlines() if line.startswith('Exec')]
        self.assertEqual(len(commands),3)
        for line in commands:self.assertIn('/usr/bin/env -i PATH=',line)
        self.assertIn('ExecStopPost=',unit)
        self.assertIn('BindsTo=srv-homecloud\\x2dssd.mount srv-homecloud\\x2dhdd.mount',unit)
        self.assertIn('RemainAfterExit=yes',unit)
        self.assertIn('deploy/linux/preflight.py --legacy-systemd',unit)

    def test_legacy_systemd_refuses_ssd_on(self):
        p.check_legacy_systemd({}, True)
        p.check_legacy_systemd({'upload': {}}, False)
        with self.assertRaises(p.Refusal):
            p.check_legacy_systemd({'upload': {}}, True)


class UploadHostAdmissionTests(unittest.TestCase):
    def setUp(self):
        self.inventory = json.loads(
            Path(__file__).with_name('host-disks.example.json').read_text())
        self.disk = {
            'mount': '/srv/upload', 'uuid': 'upload-uuid', 'serial': 'SSD-UPLOAD',
            'min_free_bytes': 4096, 'min_free_inodes': 100,
            'data': '/srv/upload/homecloud-upload',
            'mount_source': '/dev/sdc1', 'filesystem_type': 'ext4',
        }
        self.inventory['upload'] = self.disk
        override, gate = p.upload_configuration(self.disk)
        self.override_bytes = (json.dumps(override, indent=2) + '\n').encode()
        self.gate_bytes = gate.encode()

    def test_exact_artifacts(self):
        with patch.object(p, 'check_upload_config_directory'):
            with patch.object(p, 'read_upload_artifact',
                              side_effect=[self.override_bytes, self.gate_bytes]) as read:
                result = p.check_upload_artifacts(self.inventory, '/etc/homecloud')
        self.assertEqual(result, Path('/etc/homecloud/upload-ssd.compose.json'))
        from unittest.mock import call
        self.assertEqual(read.call_args_list, [
            call(result, 0o600), call(result.with_name('startup-upload.gate'), 0o644)])

    def test_tampered_artifacts(self):
        for raw in ([b'{}', self.gate_bytes],
                    [self.override_bytes + b'{}', self.gate_bytes],
                    [self.override_bytes, self.gate_bytes + b'\n'],
                    [self.override_bytes, b'wrong']):
            with self.subTest(raw=raw):
                with patch.object(p, 'check_upload_config_directory'):
                    with patch.object(p, 'read_upload_artifact', side_effect=raw):
                        with self.assertRaises(p.Refusal):
                            p.check_upload_artifacts(self.inventory, '/etc/homecloud')

    def test_off_without_artifacts(self):
        self.inventory.pop('upload')
        with tempfile.TemporaryDirectory() as root:
            self.assertIsNone(p.check_upload_artifacts(self.inventory, root))

    def test_off_rejects_stale_artifact_and_dangling_symlink(self):
        self.inventory.pop('upload')
        for name in ('upload-ssd.compose.json', 'startup-upload.gate'):
            with tempfile.TemporaryDirectory() as root:
                path = Path(root) / name
                path.write_text('stale')
                with self.assertRaises(p.Refusal):
                    p.check_upload_artifacts(self.inventory, root)
                path.unlink()
                path.symlink_to(Path(root) / 'missing')
                with self.assertRaises(p.Refusal):
                    p.check_upload_artifacts(self.inventory, root)

    def test_prepared_volume_exact_binding(self):
        binding = {
            'host_directory': self.disk['data'], 'container_path': '/ssd',
            'mount_source': self.disk['mount_source'],
            'filesystem_root': '/homecloud-upload', 'filesystem_type': 'ext4',
        }
        with patch.object(p, 'check_upload_mount', return_value=binding):
            with patch.object(p, 'check_data_directory') as directory:
                with patch.object(p, 'check_upload_marker') as marker:
                    p.check_prepared_upload(self.inventory)
                    directory.assert_called_once_with(self.disk['data'], self.disk, 1001, 65533)
                    marker.assert_called_once_with(Path(self.disk['data']))

    def test_prepared_volume_wrong_source(self):
        binding = {
            'host_directory': self.disk['data'], 'container_path': '/ssd',
            'mount_source': '/dev/sdd1', 'filesystem_root': '/homecloud-upload',
            'filesystem_type': 'ext4',
        }
        with patch.object(p, 'check_upload_mount', return_value=binding):
            with patch.object(p, 'check_data_directory') as directory:
                with patch.object(p, 'check_upload_marker') as marker:
                    with self.assertRaises(p.Refusal):
                        p.check_prepared_upload(self.inventory)
                    directory.assert_not_called()
                    marker.assert_not_called()

    def test_legacy_off_does_not_probe_upload(self):
        self.inventory.pop('upload')
        with patch.object(p, 'check_upload_mount') as mount:
            p.check_prepared_upload(self.inventory)
            mount.assert_not_called()


class UploadStartupAuthorityTests(unittest.TestCase):
    def setUp(self):
        self.disk = {'uuid': 'storage-uuid', 'mount': '/srv/data',
                     'data': '/srv/data/storage'}

    def test_off_and_db_gate_bytes_unchanged(self):
        self.assertEqual(p.startup_gate_bytes('backend', self.disk, 1001, 65533),
                         b'backend storage-uuid /srv/data /srv/data/storage 1001 65533\n')
        self.assertEqual(p.startup_gate_bytes('db', self.disk, 70, 70),
                         b'db storage-uuid /srv/data /srv/data/storage 70 70\n')
        root = dict(self.disk, mount='/', identity_mode='system-root-lvm')
        self.assertEqual(p.startup_gate_bytes('db', root, 70, 70),
                         b'db storage-uuid / /srv/data/storage 70 70 system-root-lvm\n')

    def test_on_binds_exact_upload_uuid(self):
        self.assertEqual(p.startup_gate_bytes('backend', self.disk, 1001, 65533,
                                             upload_uuid='upload-uuid'),
                         b'backend storage-uuid /srv/data /srv/data/storage '
                         b'1001 65533 dedicated-upload-on upload-uuid\n')

    def test_invalid_upload_authority_refused(self):
        for role, uuid in (('db', 'upload-uuid'), ('backend', ''),
                           ('backend', 'storage-uuid'), ('backend', 'two fields'),
                           ('backend', 'x\ny'), ('backend', 1)):
            with self.subTest(role=role, uuid=uuid), self.assertRaises(p.Refusal):
                p.startup_gate_bytes(role, self.disk, 1001, 65533, upload_uuid=uuid)


class NativeReplacementMoveTests(unittest.TestCase):
    """Actual directory FDs with synthetic block/mount evidence; no live mounts."""
    def setUp(self):
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)
        self.staging_parent=self.root/'staging-parent';self.staging_parent.mkdir()
        self.final_parent=self.root/'enrollment-parent';self.final_parent.mkdir()
        self.staging=self.staging_parent/'staging';self.staging.mkdir(mode=0o700)
        (self.staging/'fixture').write_bytes(b'copied')
        self.base=self.final_parent/'external';self.base.mkdir()
        self.final=self.base/'archive';self.final.mkdir(mode=0o700)
        self.registry=self.root/'registry';self.registry.mkdir()
        self.internal=self.root/'protected';self.internal.mkdir()
        self.fd=os.open(self.staging,os.O_RDONLY|os.O_DIRECTORY)
        self.addCleanup(lambda:os.close(self.fd) if self.fd is not None else None)
        self.info=os.fstat(self.fd)
        self.dev=os.makedev(8,48)
        self.uuid='00000000-0000-0000-0000-000000000033'
        self.old_uuid='00000000-0000-0000-0000-000000000011'
        self.stamp=1767225601123456789
        self.boot='00000000-0000-0000-0000-0000000000aa'
        self.phase='MOVING'
        self.approval={'version':1,'role':'replacement','source_key':'archive','source_authority':'a'*64,
                       'path':str(self.staging),'identity':{'filesystemUuid':self.uuid,
                           'filesystemRoot':'/','filesystemType':'ext4','inode':str(self.info.st_ino),
                           'birthtimeNs':str(self.stamp)}}
        self.mounts=self.inventory(self.staging)
        self.calls=[]
        self.authorized=True
        def fake_open(path,*,profile=False):
            return os.open(path,os.O_PATH|os.O_NOFOLLOW|os.O_DIRECTORY)
        def fake_state(fd,mount):
            info=os.fstat(fd)
            return self.dev,info.st_ino,info.st_uid,info.st_gid,info.st_mode
        patches={
            '_EXT_BASE':self.base,'_EXT_REGISTRY':self.registry,
            '_EXT_REPLACEMENT_UID':os.geteuid(),'_EXT_REPLACEMENT_GID':os.getegid(),
            '_EXT_PLACEHOLDER_UID':os.geteuid(),
            '_ext_mountinfo':lambda:self.mounts,'_ext_uuid_devices':lambda:{self.uuid:{self.dev}},
            '_ext_protected_devices':lambda paths:{os.makedev(8,1)},
            '_ext_open':fake_open,'_ext_recovery_fd_state':fake_state,
            '_ext_observe':lambda path,mount,registry=False:(self.dev,path.stat().st_ino,self.stamp),
            '_ext_recovery_block_readonly':lambda device:False,'_ext_recovery_vfs_readonly':lambda fd:False,
        }
        for name,value in patches.items():
            self.enterContext(patch.object(p,name,value))

    def inventory(self,path,*,mount_id=21,source_optional='',parent_optional='',target_optional=''):
        parent=3 if path==self.staging else 4
        return (f'2 1 8:1 / / rw shared:20 - ext4 /dev/sda rw\n'
                f'3 2 8:2 / {self.staging_parent} rw {parent_optional} - ext4 /dev/sdb rw\n'
                f'4 2 8:3 / {self.final_parent} rw {target_optional} - ext4 /dev/sdc rw\n'
                f'{mount_id} {parent} 8:48 / {path} rw {source_optional} - ext4 /dev/sdd rw\n')

    def check_target(self,fd):
        if fd!=self.fd or os.fstat(fd).st_ino!=self.info.st_ino or self.staging.stat().st_ino!=self.info.st_ino:
            raise ValueError('fixture staging identity differs')

    def check_move(self):
        if not self.authorized:raise ValueError('fixture inhibitor lost')

    def simulate_move(self,source,destination):
        self.assertEqual(os.fstat(source).st_ino,self.info.st_ino)
        self.assertEqual(os.fstat(destination).st_ino,self.final.stat().st_ino)
        self.calls.append((source,destination))
        self.final.rmdir();self.staging.rename(self.final);self.staging.mkdir(mode=0o700)
        self.mounts=self.inventory(self.final)

    def pin_native(self):
        return p.pin_native_external_replacement_mount_move(
            self.approval,self.fd,revalidate_target=self.check_target,
            protected_paths=[self.internal],protected_uuids=[self.old_uuid],
            revalidate_move_authority=self.check_move,
        )

    def native_patches(self):
        from contextlib import ExitStack
        stack=ExitStack()
        stack.enter_context(patch.object(p,'_ext_move_mount_id',return_value=4))
        stack.enter_context(patch.object(p,'_ext_linux_move_mount',side_effect=self.simulate_move))
        stack.enter_context(patch.object(p,'_ext_move_boot_id',side_effect=lambda:self.boot))
        return stack

    def test_move_same_retained_descriptor_with_nearest_private_boundaries(self):
        with self.native_patches(),self.pin_native() as (retained,move,verify):
            # The original staging qualification may close its FD while the
            # independently retained OFD stays alive across MOVE.
            os.close(self.fd)
            self.fd=None
            evidence=move()
            self.assertEqual(self.calls[0][0],retained)
            self.assertEqual(evidence['new_descriptor']['mount_id'],21)
            self.assertEqual(evidence['boot_id'],self.boot)
            self.assertEqual(verify()['path'],str(self.final))
            with self.assertRaises((ValueError,OSError)):move()
        self.assertEqual((self.final/'fixture').read_bytes(),b'copied')

    def test_move_rejects_propagation_at_nearest_boundaries(self):
        for kwargs in ({'source_optional':'shared:5'},{'parent_optional':'master:8'},
                       {'target_optional':'shared:9'},{'target_optional':'unbindable'}):
            self.mounts=self.inventory(self.staging,**kwargs)
            with self.subTest(kwargs=kwargs),self.native_patches():
                with self.assertRaises((ValueError,OSError)),self.pin_native() as (_,move,_):move()
        self.assertEqual(self.calls,[])

    def test_move_rejects_stacked_nearest_boundary_alias(self):
        self.mounts=self.inventory(self.staging)+f'5 2 8:4 / {self.final_parent} rw - xfs /dev/sde rw\n'
        with self.native_patches():
            with self.assertRaises((ValueError,OSError)),self.pin_native() as (_,move,_):move()
        self.assertEqual(self.calls,[])

    def test_move_lost_inhibition_or_replaced_empty_target_refuses_and_no_retry(self):
        with self.native_patches(),self.pin_native() as (_,move,_):
            self.authorized=False
            with self.assertRaises((ValueError,OSError)):move()
            self.authorized=True
            with self.assertRaises((ValueError,OSError)):move()
        with self.native_patches(),self.pin_native() as (_,move,_):
            self.final.rename(self.final.parent/'previous')
            self.final.mkdir(mode=0o700)
            with self.assertRaises((ValueError,OSError)):move()
        self.assertEqual(self.calls,[])

    def test_post_move_inhibition_loss_retains_uncertain_move_without_retry(self):
        def lose(source,destination):
            self.simulate_move(source,destination)
            self.authorized=False
        with self.native_patches(),patch.object(p,'_ext_linux_move_mount',side_effect=lose),self.pin_native() as (_,move,verify):
            with self.assertRaises((ValueError,OSError)):move()
            with self.assertRaises((ValueError,OSError)):move()
            self.assertEqual(verify()['path'],str(self.final))
        self.assertEqual(len(self.calls),1)
        self.assertEqual((self.final/'fixture').read_bytes(),b'copied')

    def test_explicit_readonly_reopen_accepts_only_post_boot_new_id(self):
        with self.native_patches(),self.pin_native() as (_,move,_):
            original=move()
        requests=[]
        def resume(request):
            requests.append(request)
        def reopen(phase='MOVING'):
            return p.reopen_external_replacement_final_mount(
                self.approval,recorded_descriptor=original['new_descriptor'],recorded_boot_id=original['boot_id'],
                phase=phase,revalidate_resume=resume,protected_paths=[self.internal],protected_uuids=[self.old_uuid],
            )
        self.mounts=self.inventory(self.final,mount_id=22)
        with patch.object(p,'_ext_move_boot_id',side_effect=lambda:self.boot):
            with self.assertRaises((ValueError,OSError)),reopen():pass
            self.boot='00000000-0000-0000-0000-0000000000bb'
            with self.assertRaises((ValueError,OSError)),reopen('PREPARED'):pass
            with reopen() as (fd,verify):
                evidence=verify()
                self.assertEqual(evidence['new_descriptor']['mount_id'],22)
                self.assertEqual(evidence['phase'],'MOVING')
                self.assertEqual(evidence['mode'],'read-only-reopen')
                self.assertEqual(os.fstat(fd).st_ino,self.info.st_ino)
            self.assertTrue(requests)


    def test_readonly_filled_staging_reopen_preserves_exact_fd_and_final_vacancy(self):
        descriptor={'device':str(self.dev),'inode':str(self.info.st_ino),'mount_id':21}
        boot=self.boot
        requests=[]
        def resume(request):
            requests.append(request)
        def reopen(phase='VERIFIED_BYTES'):
            return p.reopen_external_replacement_staging_mount(
                self.approval,recorded_descriptor=descriptor,recorded_boot_id=boot,phase=phase,
                revalidate_resume=resume,protected_paths=[self.internal],protected_uuids=[self.old_uuid],
            )
        with patch.object(p,'_ext_move_boot_id',side_effect=lambda:self.boot):
            for phase in ('FENCED','COPYING','VERIFIED_BYTES','MOVING'):
                with reopen(phase) as (fd,verify):
                    evidence=verify()
                    self.assertEqual(evidence['location'],'staging')
                    self.assertEqual(evidence['phase'],phase)
                    self.assertEqual(os.listdir(fd),['fixture'])
                    self.assertEqual(evidence['new_descriptor'],descriptor)
            with self.assertRaises((ValueError,OSError)),reopen('ARMED'):pass
            self.mounts=self.inventory(self.staging,mount_id=22)
            with self.assertRaises((ValueError,OSError)),reopen():pass
            self.boot='00000000-0000-0000-0000-0000000000bb'
            with reopen() as (_,verify):self.assertEqual(verify()['new_descriptor']['mount_id'],22)
            (self.final/'owner-data').write_bytes(b'preserve')
            with self.assertRaises((ValueError,OSError)),reopen():pass
        self.assertEqual((self.final/'owner-data').read_bytes(),b'preserve')
        self.assertTrue(requests)


class NativeMoveMountNamespaceTests(unittest.TestCase):
    @unittest.skipUnless(os.environ.get('HOMECLOUD_TEST_NATIVE_MOVE_NAMESPACE')=='1',
                         'opt-in discarded user/mount namespace syscall fixture')
    def test_actual_linux_fd_move_mount_tmpfs_only(self):
        # This smoke deliberately does not pretend tmpfs is ext4/XFS.
        # Distinct unshare namespace owns the only mount; no host remount.
        with tempfile.TemporaryDirectory() as work:
            root=Path(work)
            (root/'from').mkdir();(root/'to').mkdir()
            outer=os.readlink('/proc/self/ns/mnt')
            code="""import os,runpy,subprocess,sys
from pathlib import Path
assert os.readlink('/proc/self/ns/mnt')!=sys.argv[1]
root=Path(sys.argv[2])
p=runpy.run_path(sys.argv[3])
subprocess.run(['/usr/bin/mount','-t','tmpfs','-o','size=1m,mode=0700','tmpfs',str(root/'from')],check=True)
(root/'from'/'fixture').write_bytes(b'isolated native mount fixture')
src=os.open(root/'from',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
dst=os.open(root/'to',os.O_PATH|os.O_DIRECTORY|os.O_NOFOLLOW)
old=p['_ext_move_mount_id'](src)
p['_ext_linux_move_mount'](src,dst)
final=os.open(root/'to',os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
assert old==p['_ext_move_mount_id'](src)==p['_ext_move_mount_id'](final)
assert os.fstat(src).st_ino==os.fstat(final).st_ino
assert (root/'to'/'fixture').read_bytes()==b'isolated native mount fixture'
assert not list((root/'from').iterdir())
"""
            result=subprocess.run(['/usr/bin/unshare','--user','--map-root-user','--mount',
                                   '--propagation','private','--fork',sys.executable,'-B','-c',code,
                                   outer,str(root),str(Path(__file__).with_name('preflight.py').resolve())],
                                  capture_output=True,text=True,timeout=30)
            self.assertEqual(result.returncode,0,result.stderr)


if __name__=='__main__':
    unittest.main()
