#!/usr/bin/env python3
"""Синтетические тесты generate.py: контракт артефактов без root и записи."""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from pathlib import Path
import unittest
from unittest import mock

SPEC = importlib.util.spec_from_file_location(
    'generate', Path(__file__).with_name('generate.py'))
generate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(generate)


def answers(**over):
    base = {
        'project_name': 'mycloud',
        'project_root': '/opt/mycloud',
        'public_host': '192.168.1.10',
        'public_bind_ip': '192.168.1.10',
        'http_port': 80,
        'https_port': 443,
        'layout': {
            'mode': 'two-disk',
            'db_dir': '/srv/ssd/mycloud/postgres',
            'storage_dir': '/srv/data/mycloud/storage',
            'db_uuid': 'ssd-uuid',
            'storage_uuid': 'hdd-uuid-1',
            'db_serial': 'SSD123',
            'storage_serial': 'HDD456',
            'db_mount': '/srv/ssd',
            'storage_mount': '/srv/data',
        },
        'backend_image': 'ghcr.io/acme/backend@sha256:' + 'a' * 64,
        'frontend_image': 'ghcr.io/acme/frontend@sha256:' + 'b' * 64,
        'postgres_uid': 70, 'postgres_gid': 70,
        'backend_uid': 1001, 'backend_gid': 65533,
        'install_root': '/opt/mycloud',
        'tls_cert_dir': '/opt/mycloud/.runtime/tls',
        'acme_webroot_dir': '/opt/mycloud/.runtime/acme',
        'ingress_subnet': '172.29.0.0/24', 'ingress_proxy_ip': '172.29.0.10',
        'backend_proxy_subnet': '172.30.0.0/24', 'frontend_proxy_ip': '172.30.0.10',
        'update_channel': 'release',
    }
    base.update(over)
    return base


class GenerateContractTests(unittest.TestCase):
    def build(self, **over):
        return generate.build(answers(**over))

    def test_optional_upload_artifacts(self):
        p = generate.load_host_preflight()
        original = self.build()
        disk = {
            'mount': '/srv/upload',
            'uuid': 'upload-uuid',
            'serial': 'SSD-UPLOAD',
            'min_free_bytes': 4096,
            'min_free_inodes': 100,
        }
        binding = {
            'host_directory': '/srv/upload/homecloud-upload',
            'container_path': '/ssd',
            'mount_source': '/dev/sdc1',
            'filesystem_root': '/homecloud-upload',
            'filesystem_type': 'ext4',
        }

        plan = generate.add_upload_artifacts(
            original, p, disk, binding)

        data = binding['host_directory']
        files = plan['files']
        inventory_path = '/etc/homecloud/host-disks.json'
        override_path = '/etc/homecloud/upload-ssd.compose.json'
        gate_path = '/etc/homecloud/startup-upload.gate'

        self.assertNotIn(data, original['dirs'])
        self.assertNotIn(override_path, original['files'])

        self.assertEqual(
            files['/etc/homecloud/runtime.env'],
            original['files']['/etc/homecloud/runtime.env'])

        self.assertEqual(plan['dirs'][data],
                         (0o700, (1001, 65533)))

        self.assertEqual(
            files[data + '/.homecloud-storage-identity'],
            {'content': p.UPLOAD_MARKER.decode('ascii'),
             'mode': 0o600, 'owner': (1001, 65533)})

        inventory = json.loads(files[inventory_path]['content'])
        self.assertNotIn(
            'upload',
            json.loads(original['files'][inventory_path]['content']))

        expected, gate = p.upload_configuration(inventory['upload'])

        self.assertEqual(
            json.loads(files[override_path]['content']), expected)

        self.assertEqual(files[override_path]['owner'], (0, 0))
        self.assertEqual(files[override_path]['mode'], 0o600)
        self.assertEqual(files[gate_path]['content'], gate)
        backend_gate = '/etc/homecloud/startup-backend.gate'
        self.assertEqual(original['files'][backend_gate]['content'],
                         'backend hdd-uuid-1 /srv/data /srv/data/mycloud/storage 1001 65533\n')
        self.assertEqual(files[backend_gate], {
            'content': 'backend hdd-uuid-1 /srv/data /srv/data/mycloud/storage '
                       '1001 65533 dedicated-upload-on upload-uuid\n',
            'owner': (0, 0), 'mode': 0o644,
        })
        self.assertEqual(files['/etc/homecloud/startup-db.gate'],
                         original['files']['/etc/homecloud/startup-db.gate'])
        for replacement in ('wrong\n', files[backend_gate]['content']):
            from copy import deepcopy
            tampered = deepcopy(original)
            tampered['files'][backend_gate]['content'] = replacement
            with self.assertRaises(generate.Refusal):
                generate.add_upload_artifacts(tampered, p, disk, binding)

        self.assertEqual(
            gate,
            'upload upload-uuid /srv/upload '
            '/srv/upload/homecloud-upload 1001 65533 '
            '/dev/sdc1 ext4\n')

        self.assertEqual(set(expected['services']), {'backend'})

        for changed in (
            {'container_path': '/storage'},
            {'filesystem_root': '/wrong'},
            {'filesystem_type': 'tmpfs'},
            {'mount_source': '/dev/../bad'},
            {'host_directory': '/srv/data/storage'},
        ):
            with self.subTest(changed=changed):
                with self.assertRaises((generate.Refusal, p.Refusal)):
                    generate.add_upload_artifacts(
                        original, p, disk,
                        {**binding, **changed})

        for changed in (
            {'uuid': 'ssd-uuid'},
            {'min_free_bytes': 0},
            {'min_free_inodes': -1},
            {'serial': ''},
            {'mount': '/srv/../upload'},
        ):
            with self.subTest(changed=changed):
                with self.assertRaises((generate.Refusal, p.Refusal)):
                    generate.add_upload_artifacts(
                        original, p, {**disk, **changed}, binding)

        with self.assertRaises(generate.Refusal):
            generate.add_upload_artifacts(plan, p, disk, binding)

    def test_env_has_all_compose_keys(self):
        plan = self.build()
        env = plan['files']['/etc/homecloud/runtime.env']['content']
        for key in generate.ENV_KEYS:
            self.assertIn(key + '=', env)
        self.assertNotIn('None', env)
        self.assertIn('PUBLIC_ORIGIN=https://192.168.1.10:443', env)
        self.assertEqual(plan['files']['/etc/homecloud/runtime.env']['mode'], 0o600)

    def test_share_policy_defaults_to_all_and_preserves_absent_limits(self):
        env = self.build()['files']['/etc/homecloud/runtime.env']['content']
        self.assertIn('SHARE_MIME_POLICY=all\n', env)
        for key in ('ALLOWED_SHARE_MIME_TYPES', 'MAX_SHARE_SIZE', 'MAX_PUBLIC_ARCHIVE_BYTES'):
            self.assertNotIn(key + '=', env)

    def test_share_policy_normalizes_and_validates_operator_answers(self):
        env = self.build(share_policy={
            'SHARE_MIME_POLICY': 'allowlist',
            'ALLOWED_SHARE_MIME_TYPES': ' application/pdf, Application/PDF, text/plain ',
            'MAX_SHARE_SIZE': '00100',
            'MAX_PUBLIC_ARCHIVE_BYTES': '53687091200',
        })['files']['/etc/homecloud/runtime.env']['content']
        self.assertIn('ALLOWED_SHARE_MIME_TYPES=application/pdf,text/plain\n', env)
        self.assertIn('MAX_SHARE_SIZE=100\n', env)
        self.assertIn('MAX_PUBLIC_ARCHIVE_BYTES=53687091200\n', env)
        for invalid in ({'MAX_SHARE_SIZE': ''}, {'SHARE_MIME_POLICY': 'allowlist'},
                        {'SHARE_MIME_POLICY': 'all', 'ALLOWED_SHARE_MIME_TYPES': 'application/pdf'}):
            with self.subTest(invalid=invalid), self.assertRaises(generate.Refusal):
                self.build(share_policy=invalid)

    def test_secrets_unique_and_hex(self):
        plan = self.build()
        env = plan['files']['/etc/homecloud/runtime.env']['content']
        values = {}
        for line in env.splitlines():
            key, _, value = line.partition('=')
            values[key] = value
        secrets = [values[key] for key in plan['generated_keys']]
        self.assertEqual(len(set(secrets)), len(secrets))
        for value in secrets:
            self.assertRegex(value, r'^[a-f0-9]{64}$')

    def test_gates_match_startup_gate_format(self):
        plan = self.build()
        db_gate = plan['files']['/etc/homecloud/startup-db.gate']
        self.assertEqual(db_gate['mode'], 0o644)
        self.assertEqual(db_gate['owner'], (0, 0))
        line = db_gate['content']
        self.assertEqual(line.count('\n'), 1)
        fields = line.split()
        self.assertEqual(fields[0], 'db')
        self.assertEqual(fields[1], 'ssd-uuid')
        self.assertEqual(fields[2], '/srv/ssd')
        self.assertEqual(fields[3], '/srv/ssd/mycloud/postgres')
        self.assertEqual(fields[4:6], ['70', '70'])
        self.assertEqual(len(fields), 6)
        backend = plan['files']['/etc/homecloud/startup-backend.gate']['content'].split()
        self.assertEqual(backend[0], 'backend')
        self.assertEqual(backend[4:6], ['1001', '65533'])
        self.assertEqual(len(backend), 6)

    def test_system_root_gate_extra_mode(self):
        plan = self.build(layout={
            'mode': 'system-root',
            'db_dir': '/opt/mycloud/data/postgres',
            'storage_dir': '/srv/data/mycloud/storage',
            'db_uuid': 'root-uuid',
            'storage_uuid': 'hdd-uuid-1',
            'db_serial': 'SSD123',
            'storage_serial': 'HDD456',
            'storage_mount': '/srv/data'})
        fields = plan['files']['/etc/homecloud/startup-db.gate']['content'].split()
        self.assertEqual(fields[2], '/')
        self.assertEqual(fields[-1], 'system-root-lvm')

    def test_markers_at_data_parents(self):
        plan = self.build()
        marker = plan['files']['/srv/ssd/mycloud/.homecloud-db']
        self.assertEqual(marker['owner'], (70, 70))
        self.assertEqual(marker['mode'], 0o400)
        self.assertIn('ssd-uuid', marker['content'])
        backend = plan['files']['/srv/data/mycloud/.homecloud-backend']
        self.assertEqual(backend['owner'], (1001, 65533))

    def test_logical_storage_identity_marker(self):
        for channel in ('test', 'release'):
            with self.subTest(channel=channel):
                plan = self.build(update_channel=channel)
                marker = plan['files'][
                    '/srv/data/mycloud/storage/.homecloud-storage-identity']
                self.assertEqual(marker['mode'], 0o600)
                self.assertEqual(marker['owner'], (1001, 65533))
                self.assertEqual(
                    marker['content'],
                    '{"version":1,"storageLocationId":'
                    '"f2f5c4b0-8d57-4c49-9f8c-0d095b344601",'
                    '"machineKey":"legacy-storage",'
                    '"mountKey":"legacy-storage"}\\n'.replace('\\n', '\n')
                )

    def test_update_owner_binding_preserves_existing_values(self):
        raw = 'DB_PASSWORD=unchanged\nUPDATE_CHANNEL=release\n'
        self.assertEqual(
            generate.runtime_with_owner(raw, '17'),
            raw + 'UPDATE_ADMIN_USER_ID=17\n')

    def test_invalid_or_repeated_update_owner_refused(self):
        raw = 'UPDATE_CHANNEL=test\n'
        for owner in ('', '0', '-1', '2147483648', '1\nKEY=value'):
            with self.subTest(owner=owner):
                with self.assertRaises(generate.Refusal):
                    generate.runtime_with_owner(raw, owner)
        with self.assertRaises(generate.Refusal):
            generate.runtime_with_owner(
                raw + 'UPDATE_ADMIN_USER_ID=7\n', '17')

    def test_dirs_ownership(self):
        plan = self.build()
        self.assertEqual(plan['dirs']['/srv/ssd/mycloud/postgres'], (0o700, (70, 70)))
        self.assertEqual(plan['dirs']['/srv/data/mycloud/storage'], (0o700, (1001, 65533)))
        self.assertEqual(plan['dirs']['/opt/mycloud/.runtime'], (0o700, (0, 0)))

    def test_etc_homecloud_layout(self):
        plan = self.build()
        self.assertEqual(plan['dirs']['/etc/homecloud'], (0o700, (0, 0)))
        self.assertEqual(plan['dirs']['/etc/homecloud/maintenance'], (0o711, (0, 0)))
        self.assertEqual(plan['dirs']['/etc/homecloud/docker'], (0o700, (0, 0)))
        self.assertEqual(plan['dirs']['/var/lib/homecloud-update'], (0o750, (0, 0)))
        self.assertEqual(plan['dirs']['/var/lib/homecloud-update/inbox'], (0o770, (0, 65533)))
        self.assertEqual(plan['dirs']['/var/lib/homecloud-update/status'], (0o750, (0, 65533)))

    def test_inventory_matches_layout(self):
        plan = self.build()
        inventory = json.loads(plan['files']['/etc/homecloud/host-disks.json']['content'])
        self.assertEqual(inventory['ssd']['data'], '/srv/ssd/mycloud/postgres')
        self.assertEqual(inventory['ssd']['serial'], 'SSD123')
        self.assertEqual(inventory['hdd']['uuid'], 'hdd-uuid-1')
        self.assertEqual(inventory['hdd']['serial'], 'HDD456')
        self.assertEqual(inventory['hdd']['mount'], '/srv/data')
        self.assertEqual(inventory['postgres_uid'], 70)

    def test_tls_san_ip_and_dns(self):
        plan = self.build()
        self.assertEqual(plan['tls']['san_ip'], ['192.168.1.10'])
        self.assertEqual(plan['tls']['san_dns'], [])
        named = self.build(public_host='cloud.example.com')
        self.assertEqual(named['tls']['san_dns'], ['cloud.example.com'])

    def test_plan_redacts_secrets(self):
        plan = self.build()
        redacted = json.dumps(generate.redact_plan(plan))
        env = plan['files']['/etc/homecloud/runtime.env']['content']
        for line in env.splitlines():
            key, _, value = line.partition('=')
            if key in plan['generated_keys']:
                self.assertNotIn(value, redacted)
        self.assertIn('<generated>', redacted)

    def test_update_channel_and_release_key(self):
        env = self.build()['files']['/etc/homecloud/runtime.env']['content']
        self.assertIn('UPDATE_CHANNEL=release\n', env)
        key = generate.load_release_public_key()
        self.assertIn('UPDATE_RELEASE_PUBLIC_KEY=' + key + '\n', env)
        self.assertIn('UPDATE_INSTALL_BRIDGE_ENABLED=false\n', env)
        test_env = self.build(update_channel='test')['files']['/etc/homecloud/runtime.env']['content']
        self.assertIn('UPDATE_CHANNEL=test\n', test_env)

    def test_signed_test_plan_persists_separate_trust(self):
        import base64

        key = bytes.fromhex(
            '302a300506032b6570032100'
        ) + bytes([17]) * 32

        with mock.patch.object(
            generate, 'signed_test_installation',
            return_value=True,
        ), mock.patch.object(
            generate, 'load_release_bootstrap',
        ) as verifier:

            verifier.return_value.trusted_test_public_key.return_value = key

            plan = self.build(update_channel='test')

        files = plan['files']
        encoded = base64.b64encode(key).decode()

        self.assertEqual(
            files['/etc/homecloud/test-public.b64']['content'],
            encoded + '\n',
        )

        self.assertEqual(
            files['/etc/homecloud/release-public.b64']['content'].strip(),
            generate.load_release_public_key(),
        )

        self.assertIn(
            'UPDATE_RELEASE_PUBLIC_KEY=' + encoded + '\n',
            files['/etc/homecloud/runtime.env']['content'],
        )

        config = json.loads(
            files['/etc/homecloud/update-worker.json']['content']
        )

        self.assertEqual(config['channel'], 'test')

    def test_release_public_key_file(self):
        plan = self.build()
        entry = plan['files']['/etc/homecloud/release-public.b64']
        self.assertEqual(entry['mode'], 0o644)
        self.assertEqual(entry['owner'], (0, 0))
        self.assertEqual(entry['content'].strip(), generate.load_release_public_key())

    def test_worker_config_contract(self):
        plan = self.build()
        entry = plan['files']['/etc/homecloud/update-worker.json']
        self.assertEqual(entry['mode'], 0o600)
        self.assertEqual(entry['owner'], (0, 0))
        config = json.loads(entry['content'])
        self.assertEqual(config['format'], 'homecloud-user-update-worker-v1')
        self.assertEqual(config['compose_project_dir'], '/opt/mycloud')
        self.assertEqual(config['runtime_env'], '/etc/homecloud/runtime.env')
        self.assertEqual(config['docker_config'], '/etc/homecloud/docker')
        self.assertEqual(config['public_host'], '192.168.1.10')
        self.assertEqual(config['https_port'], 443)
        self.assertIn('sv3t0v1k/homecloud', config['repositories'])

    def test_host_worker_and_systemd_provisioned(self):
        plan = self.build()
        worker = plan['files']['/usr/local/sbin/homecloud-user-update']
        self.assertEqual(worker['mode'], 0o700)
        self.assertEqual(worker['owner'], (0, 0))
        self.assertIn('homecloud-user-update-worker-v1', worker['content'])
        for unit in generate.SYSTEMD_UNITS:
            entry = plan['files']['/etc/systemd/system/' + unit]
            self.assertEqual(entry['mode'], 0o644)
            self.assertEqual(entry['owner'], (0, 0))
            self.assertTrue(entry['content'].endswith('\n'))


class GenerateRefusalTests(unittest.TestCase):
    def refuse(self, **over):
        with self.assertRaises(generate.Refusal):
            generate.build(answers(**over))

    def test_reserved_project_name(self):
        self.refuse(project_name='homecloud-preview')

    def test_bad_project_name(self):
        self.refuse(project_name='My Cloud!')

    def test_bad_project_root(self):
        self.refuse(project_root='relative/path')
        self.refuse(project_root='/opt/../escape')

    def test_bad_port(self):
        self.refuse(https_port=70000)

    def test_trailing_slash_dir(self):
        self.refuse(layout={'mode': 'system-root',
                            'db_dir': '/opt/x/data/postgres/',
                            'storage_dir': '/srv/data/storage',
                            'storage_uuid': 'u', 'storage_mount': '/srv/data',
                            'db_serial': 's1', 'storage_serial': 's2'})

    def test_dot_dot_dir(self):
        self.refuse(layout={'mode': 'system-root',
                            'db_dir': '/opt/x/../postgres',
                            'storage_dir': '/srv/data/storage',
                            'storage_uuid': 'u', 'storage_mount': '/srv/data',
                            'db_serial': 's1', 'storage_serial': 's2'})

    def test_same_dirs(self):
        self.refuse(layout={'mode': 'system-root',
                            'db_dir': '/srv/data/storage',
                            'storage_dir': '/srv/data/storage',
                            'storage_uuid': 'u', 'storage_mount': '/srv/data',
                            'db_serial': 's1', 'storage_serial': 's2'})

    def test_empty_image(self):
        self.refuse(backend_image='')

    def test_zero_uid(self):
        self.refuse(postgres_uid=0)

    def test_missing_serial(self):
        layout = dict(answers()['layout'])
        layout.pop('db_serial')
        self.refuse(layout=layout)
        layout = dict(answers()['layout'])
        layout.pop('storage_serial')
        self.refuse(layout=layout)

    def test_serial_with_whitespace(self):
        layout = dict(answers()['layout'])
        layout['db_serial'] = 'SSD 123'
        self.refuse(layout=layout)

    def test_two_disk_requires_uuids(self):
        self.refuse(layout={'mode': 'two-disk',
                            'db_dir': '/opt/x/db', 'storage_dir': '/srv/data/storage',
                            'db_uuid': 'ssd-uuid', 'storage_uuid': '',
                            'db_mount': '/srv/ssd', 'storage_mount': '/srv/data',
                            'db_serial': 's1', 'storage_serial': 's2'})

    def test_same_ports(self):
        self.refuse(http_port=443, https_port=443)

    def test_storage_dir_outside_mount(self):
        self.refuse(layout={'mode': 'system-root',
                            'db_dir': '/opt/x/db', 'storage_dir': '/srv/other/storage',
                            'storage_uuid': 'u', 'storage_mount': '/srv/data',
                            'db_serial': 's1', 'storage_serial': 's2'})

    def test_db_dir_outside_mount(self):
        self.refuse(layout={'mode': 'two-disk',
                            'db_dir': '/opt/x/db', 'storage_dir': '/srv/data/storage',
                            'db_uuid': 'ssd-uuid', 'storage_uuid': 'u',
                            'db_mount': '/srv/ssd', 'storage_mount': '/srv/data',
                            'db_serial': 's1', 'storage_serial': 's2'})

    def test_system_root_requires_db_uuid(self):
        self.refuse(layout={'mode': 'system-root',
                            'db_dir': '/opt/x/db', 'storage_dir': '/srv/data/storage',
                            'db_uuid': '', 'storage_uuid': 'u',
                            'storage_mount': '/srv/data',
                            'db_serial': 's1', 'storage_serial': 's2'})

    def test_unknown_update_channel(self):
        self.refuse(update_channel='nightly')
        self.refuse(update_channel='')


class InstallerShellRegressionTests(unittest.TestCase):
    """Проверка shell-оркестратора без изменения хоста."""

    def test_default_answers_reach_real_generator(self):
        installer = Path(__file__).resolve().with_name("install.sh")
        script = installer.read_text()

        boundary = (
            'py() { env -i HOME=/root PATH="$clean_path" '
            '/usr/bin/python3 -I -B "$@"; }'
        )

        harness = """
py() {
  case "$1" in
    */probe.py)
      test "$2" = --output || exit 98
      printf '%s\\n' "$HC_TEST_PROBE" > "$3"
      ;;
    */bootstrap.py)
      test "$2" = verify-local || exit 98
      test "$3" = --repo-dir || exit 98
      printf '%s\n' "$HC_TEST_RELEASE_INFO"
      ;;
    */generate.py)
      if [ "$#" = 11 ]; then
        shift 5
        "$HC_TEST_PYTHON" -c 'import json,sys; print(json.dumps(sys.argv[1:]))' "$@"
        exit $?
      fi
      test "$#" = 5 || exit 98
      test "$2" = --answers || exit 98
      test "$4" = --mode || exit 98
      test "$5" = apply || exit 98
      "$HC_TEST_PYTHON" -I -B "$1" --answers "$3" --mode plan
      exit $?
      ;;
    *)
      "$HC_TEST_PYTHON" -I -B "$@"
      ;;
  esac
}
"""

        self.assertEqual(script.count(boundary), 1)
        script = script.replace(boundary, harness, 1)
        script = 'id() { printf "0\\n"; }\n' + script

        for root in ("/opt/homecloud", "/srv/homecloud"):
            with self.subTest(root=root):
                mount = root + "/data"

                probe = {
                    "warnings": [],
                    "system": {"arch": "x86_64"},
                    "docker": {
                        "present": True,
                        "compose_version": "5.6.0",
                    },
                    "network": {
                        "primary_ip": "192.168.1.10",
                        "listening_tcp_ports": [],
                    },
                    "mounts": [
                        {
                            "target": "/",
                            "uuid": "ssd-uuid",
                            "serial": "SSD123",
                        },
                        {
                            "target": mount,
                            "uuid": "hdd-uuid",
                            "serial": "HDD456",
                        },
                    ],
                }

                env = dict(os.environ)
                env["HC_TEST_PROBE"] = json.dumps(probe)
                env["HC_TEST_PYTHON"] = sys.executable

                images = (
                    "ghcr.io/sv3t0v1k/homecloud/backend@sha256:"
                    + "a" * 64
                    + ",ghcr.io/sv3t0v1k/homecloud/frontend@sha256:"
                    + "b" * 64
                )

                backend, frontend = images.split(",")

                env["HC_TEST_RELEASE_INFO"] = json.dumps({
                    "tag": "v1.2.0",
                    "images": {
                        "backend": backend,
                        "frontend": frontend,
                    },
                })

                args = [
                    "sh", "-c", script, str(installer),
                    "--defaults",
                    "--no-start",
                ]

                if root != "/opt/homecloud":
                    args += ["--root", root]

                result = subprocess.run(
                    args,
                    env=env,
                    cwd=installer.parents[2],
                    capture_output=True,
                    text=True,
                    timeout=30,
                )

                self.assertEqual(
                    result.returncode, 0,
                    result.stdout + result.stderr,
                )

                start = result.stdout.find("{")
                self.assertGreaterEqual(start, 0)
                plan = json.loads(result.stdout[start:])

                files = plan["files"]
                runtime = files[
                    "/etc/homecloud/runtime.env"
                ]["content"]

                inventory = json.loads(files[
                    "/etc/homecloud/host-disks.json"
                ]["content"])

                self.assertIn(
                    "COMPOSE_PROJECT_NAME=homecloud-user\n",
                    runtime,
                )
                self.assertIn(
                    "UPDATE_CHANNEL=release\n",
                    runtime,
                )
                self.assertIn(
                    "RELEASE_BACKEND_IMAGE=" + backend + "\n",
                    runtime,
                )
                self.assertIn(
                    "RELEASE_FRONTEND_IMAGE=" + frontend + "\n",
                    runtime,
                )
                self.assertEqual(
                    inventory["ssd"]["serial"], "SSD123"
                )
                self.assertEqual(
                    inventory["hdd"]["serial"], "HDD456"
                )
                self.assertEqual(
                    inventory["hdd"]["uuid"], "hdd-uuid"
                )
                self.assertEqual(
                    inventory["hdd"]["mount"], mount
                )
                self.assertEqual(
                    inventory["hdd"]["data"],
                    root + "/data/storage",
                )
                self.assertEqual(
                    inventory["ssd"]["data"],
                    root + "/postgres",
                )
                self.assertIn(
                    "DB_PASSWORD=<generated>\n",
                    runtime,
                )

                if root == "/opt/homecloud":
                    for flag in ('--check-upload-ssd', '--enable-upload-ssd'):
                        option = [flag, "/srv/upload", "uuid", "SSD123", "4096", "100"]
                        check = subprocess.run(args + option, env=env, cwd=installer.parents[2],
                                               capture_output=True, text=True, timeout=30)
                        self.assertEqual(check.returncode, 0, check.stderr)
                        self.assertEqual(json.loads(check.stdout.splitlines()[-1]), option)
                        other = '--enable-upload-ssd' if flag == '--check-upload-ssd' else '--check-upload-ssd'
                        for invalid in [option[:-1], option * 2, option[:-1] + ['--no-start'],
                                        option + [other] + option[1:]]:
                            refused = subprocess.run(args + invalid, env=env, cwd=installer.parents[2],
                                                     capture_output=True, text=True, timeout=30)
                            self.assertNotEqual(refused.returncode, 0)
                            self.assertIn('upload-ssd', refused.stderr)

    def test_upload_check_rejection_prevents_installation(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'answers.json'
            path.write_text(json.dumps(answers()))
            argv = ['generate.py', '--answers', str(path), '--mode', 'apply']
            options = ['/srv/upload', 'uuid', 'SSD123', '4096', '100']
            with mock.patch.object(sys, 'argv', argv + ['--check-upload-ssd'] + options), \
                    mock.patch.object(generate.os, 'geteuid', return_value=0), \
                    mock.patch.object(generate.platform, 'machine', return_value='x86_64'), \
                    mock.patch.object(generate.platform, 'system', return_value='Linux'), \
                    mock.patch.object(generate, 'assert_install_identity'), \
                    mock.patch.object(generate, 'assert_fresh_install'), \
                    mock.patch.object(generate, 'check_trusted_parents'), \
                    mock.patch.object(generate, 'check_host_disks') as base, \
                    mock.patch.object(generate, 'assess_upload_disk', side_effect=generate.Refusal('volume')) as check, \
                    mock.patch.object(generate, 'apply_plan') as apply, \
                    mock.patch.object(generate, 'create_tls') as tls, mock.patch.object(sys, 'stderr'):
                self.assertEqual(generate.main(), 2)
                base.assert_called_once()
                check.assert_called_once()
                self.assertEqual(check.call_args[0][3], options)
                apply.assert_not_called()
                tls.assert_not_called()


class InstallerE2ERegressionTests(unittest.TestCase):
    def test_port_prompt_retries_invalid_input(self):
        source = Path(__file__).with_name('install.sh').read_text()
        function = source.split('ask_port() {', 1)[1].split(
            '# --- Фаза 1:', 1)[0]
        harness = """
set -eu
MODE=interactive
HAVE_TTY=1
fail() { echo "$*" >&2; exit 1; }
ask() { IFS= read -r reply; printf '%s\\n' "$reply"; }
py() { "$HC_TEST_PYTHON" -I -B "$@"; }
"""
        result = subprocess.run(
            ['sh', '-c', harness + 'ask_port() {' + function +
             '\nask_port HTTPS 443 80\n'],
            input='192.168.3.122:443\n0\n65536\n80\n443\n',
            env=dict(os.environ, HC_TEST_PYTHON=sys.executable),
            capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), '443')

    def test_eof_at_database_disk_choice_stops_installer(self):
        source = Path(__file__).with_name('install.sh').read_text()
        ask = 'ask() {' + source.split('ask() {', 1)[1].split(
            'ask_port() {', 1)[0]
        self.assertEqual(ask.count('</dev/tty'), 1)
        ask = ask.replace('</dev/tty', '</dev/null', 1)

        choice = source.split('  separate_db=$(ask', 1)[1].split(
            '  storage_serial=$(mount_serial', 1)[0]
        harness = """
set -eu
MODE=interactive
HAVE_TTY=1
fail() { echo "$*" >&2; exit 1; }
mount_serial() { echo unexpected-mount-query >&2; exit 97; }
"""
        result = subprocess.run(
            ['sh', '-c', harness + ask +
             'separate_db=$(ask' + choice +
             '\necho INSTALLATION_CONTINUED\n'],
            capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('ввод прерван', result.stderr)
        self.assertNotIn('INSTALLATION_CONTINUED', result.stdout)
        self.assertNotIn('unexpected-mount-query', result.stderr)

    def test_owner_provisioning_order_and_failure(self):
        source = Path(__file__).with_name('install.sh').read_text()
        function = source.split('provision_owner() {', 1)[1].split(
            '# --- Фаза 6:', 1)[0]
        harness = """
set -eu
say() { :; }
fail() { echo "$*" >&2; exit 1; }
compose_release() {
  printf '%s\\n' "$*" >> "$HC_TEST_TRACE"
  if [ "$1" = exec ]; then
    cat >/dev/null
    printf '17\\n'
  fi
}
create_owner() {
  printf 'create_owner\\n' >> "$HC_TEST_TRACE"
  test "$HC_TEST_FAIL" = 0
}
bind_owner() {
  printf 'bind_owner %s\\n' "$1" >> "$HC_TEST_TRACE"
}
"""
        for failure in ('0', '1'):
            with self.subTest(failure=failure):
                with tempfile.TemporaryDirectory() as directory:
                    trace = Path(directory) / 'trace'
                    result = subprocess.run(
                        ['sh', '-c', harness + 'provision_owner() {' +
                         function + '\nprovision_owner\n'],
                        env=dict(os.environ, HC_TEST_TRACE=str(trace),
                                 HC_TEST_FAIL=failure),
                        capture_output=True, text=True, timeout=30)
                    calls = trace.read_text().splitlines()
                    self.assertTrue(calls[0].startswith('up -d --no-build'))
                    self.assertTrue(calls[0].endswith(' backend'))
                    self.assertEqual(calls[1:3],
                                     ['stop backend', 'create_owner'])
                    if failure == '0':
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertTrue(calls[3].startswith('exec -T db'))
                        self.assertEqual(calls[-1], 'bind_owner 17')
                    else:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertEqual(len(calls), 3)


class BootstrapChannelRegressionTests(unittest.TestCase):
    """Проверка аргументов и каналов реального shell-bootstrap."""

    def run_bootstrap(self, *args, info=None, pipe=False, real_tty_check=False):
        path = Path(__file__).resolve().with_name("bootstrap.sh")
        script = path.read_text()

        if not real_tty_check:
            guard = ('if [ "$NO_START" = 0 ] && ! ( : </dev/tty ) 2>/dev/null; then\n'
                     "  fail 'для создания первого администратора нужен интерактивный терминал'\n"
                     'fi')
            self.assertEqual(script.count(guard), 1)
            script = script.replace(guard, ':', 1)

        boundary = (
            'py() { env -i HOME=/root PATH="$clean_path" '
            '/usr/bin/python3 -I -B "$@"; }'
        )

        harness = """
py() {
  case "${2-}" in
    latest-tag)
      printf '%s\\n' v1.2.0
      ;;
    fetch)
      "$HC_TEST_PYTHON" -c 'import sys,json; print("FETCH "+json.dumps(sys.argv[1:]))' "$@" >&2
      printf '%s\\n' "$HC_TEST_INFO"
      ;;
    *)
      "$HC_TEST_PYTHON" -I -B "$@"
      ;;
  esac
}
"""

        self.assertEqual(script.count(boundary), 1)
        script = script.replace(boundary, harness, 1)

        launch = 'exec sh "$REPO_DIR/deploy/user/install.sh" "$@"'

        capture = (
            'exec "$HC_TEST_PYTHON" -c '
            "'import sys,json; print(json.dumps(sys.argv[1:]))' "
            '"$REPO_DIR/deploy/user/install.sh" "$@"'
        )

        self.assertEqual(script.count(launch), 1)
        script = script.replace(launch, capture, 1)
        script = 'id() { printf "0\\n"; }\ncurl() {\n  printf \'DOWNLOAD_OFFICIAL_BOOTSTRAP\\n\' >&2\n  while [ "$#" -gt 0 ]; do\n    case "$1" in\n      -o)\n        printf \'# fixture\\n\' > "$2"\n        return 0\n        ;;\n    esac\n    shift\n  done\n  return 1\n}\n' + script

        env = dict(os.environ)
        env["HC_TEST_PYTHON"] = sys.executable
        env["HC_TEST_INFO"] = json.dumps(info if info is not None else {
            "images": {
                "backend": "ghcr.io/example/backend@sha256:" + "a" * 64,
                "frontend": "ghcr.io/example/frontend@sha256:" + "b" * 64,
            }
        })

        if pipe:
            import tempfile

            with tempfile.TemporaryDirectory() as directory:
                foreign = Path(directory) / "bootstrap.py"
                foreign.write_text("raise RuntimeError('untrusted')")

                return subprocess.run(
                    ["sh", "-s", "--", *args],
                    input=script,
                    cwd=directory,
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=30,
                )

        return subprocess.run(
            ["sh", "-c", script, str(path), *args],
            cwd=path.parents[2],
            env=env,
            capture_output=True,
            text=True,
            start_new_session=real_tty_check,
            timeout=30,
        )

    def successful_args(self, result):
        self.assertEqual(
            result.returncode, 0,
            result.stdout + result.stderr,
        )
        return json.loads(result.stdout.splitlines()[-1])

    def fetch_args(self, result):
        lines = [
            line for line in result.stderr.splitlines()
            if line.startswith("FETCH ")
        ]
        self.assertEqual(len(lines), 1)
        return json.loads(lines[0][6:])[1:]

    def test_release_image_override_refused_before_fetch(self):
        pair = "foreign/backend:latest,foreign/frontend:latest"

        for args in (
            ["--images", pair],
            ["--channel", "release", "--images", pair],
            ["--tag", "v1.2.0", "--images", pair],
        ):
            with self.subTest(args=args):
                result = self.run_bootstrap(*args)

                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("FETCH ", result.stderr)

    def test_no_tty_refused_before_repository_fetch(self):
        result = self.run_bootstrap('--tag', 'v1.2.0', real_tty_check=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('интерактивный терминал', result.stderr)
        self.assertNotIn('DOWNLOAD_OFFICIAL_BOOTSTRAP', result.stderr)
        self.assertNotIn('FETCH ', result.stderr)

    def test_release_missing_verified_images_refused(self):
        for info in (
            {},
            {"images": None},
            {"images": {}},
            {"images": {"backend": "backend-only"}},
        ):
            with self.subTest(info=info):
                result = self.run_bootstrap(
                    "--defaults", info=info)

                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn(
                    "Запускаю установщик", result.stdout)

    def test_test_channel_explicit_images_preserved(self):
        pair = "fixture/backend:dev,fixture/frontend:dev"

        result = self.run_bootstrap(
            "--ref", "test",
            "--channel", "test",
            "--images", pair,
            "--defaults",
        )

        args = self.successful_args(result)

        self.assertEqual(args.count("--images"), 1)
        self.assertEqual(args[args.index("--images") + 1], pair)
        self.assertEqual(args[args.index("--channel") + 1], "test")

    def test_pipe_does_not_trust_neighbouring_python(self):
        result = self.run_bootstrap("--defaults", pipe=True)
        self.successful_args(result)

        self.assertIn(
            "DOWNLOAD_OFFICIAL_BOOTSTRAP", result.stderr)

        fetch = next(
            line for line in result.stderr.splitlines()
            if line.startswith("FETCH ")
        )

        path = json.loads(fetch[6:])[0]

        self.assertIn("homecloud-bootstrap.", path)
        self.assertTrue(path.endswith("/bootstrap.py"))

    def test_explicit_local_bootstrap_requires_script_file(self):
        result = self.run_bootstrap(
            "--local-bootstrap", "--defaults")

        self.successful_args(result)

        self.assertNotIn(
            "DOWNLOAD_OFFICIAL_BOOTSTRAP", result.stderr)

        result = self.run_bootstrap(
            "--local-bootstrap", "--defaults", pipe=True)

        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("FETCH ", result.stderr)

    def test_default_is_signed_release(self):
        result = self.run_bootstrap("--defaults")
        args = self.successful_args(result)
        self.assertEqual(
            self.fetch_args(result),
            ["fetch", "--latest-release", "--dest", "/opt/homecloud/repo"],
        )
        self.assertIn("--channel", args)
        self.assertEqual(args[args.index("--channel") + 1], "release")
        self.assertNotIn("--images", args)
        self.assertIn("--defaults", args)

    def test_upload_volume_options_reach_only_installer(self):
        for flag in ('--check-upload-ssd', '--enable-upload-ssd'):
            option = [flag, '/srv/upload', 'uuid', 'SSD123', '4096', '100']
            result = self.run_bootstrap('--defaults', *option, '--no-start')
            args = self.successful_args(result)
            start = args.index(option[0])
            self.assertEqual(args[start:start + len(option)], option)
            self.assertIn('--defaults', args)
            self.assertIn('--no-start', args)
            self.assertEqual(self.fetch_args(result),
                             ['fetch', '--latest-release', '--dest', '/opt/homecloud/repo'])
            other = '--enable-upload-ssd' if flag == '--check-upload-ssd' else '--check-upload-ssd'
            for invalid in [option[:-1], option * 2, option[:-1] + ['--no-start'],
                            option + [other] + option[1:]]:
                refused = self.run_bootstrap(*invalid)
                self.assertNotEqual(refused.returncode, 0)
                self.assertIn('upload-ssd', refused.stderr)
                self.assertNotIn('FETCH ', refused.stderr)

    def test_explicit_tag(self):
        result = self.run_bootstrap("--tag", "v2.0.0")
        self.successful_args(result)
        self.assertEqual(
            self.fetch_args(result)[1:3],
            ["--tag", "v2.0.0"],
        )

    def test_explicit_test_ref(self):
        result = self.run_bootstrap(
            "--ref", "test",
            "--channel", "test",
            "--defaults",
        )
        args = self.successful_args(result)
        self.assertEqual(
            self.fetch_args(result)[1:3],
            ["--ref", "test"],
        )
        self.assertEqual(args[args.index("--channel") + 1], "test")
        self.assertNotIn("--images", args)

    def test_signed_test_uses_its_own_catalogue(self):
        result = self.run_bootstrap("--channel", "test", "--defaults")
        args = self.successful_args(result)
        self.assertEqual(self.fetch_args(result), ["fetch", "--latest-test", "--dest", "/opt/homecloud/repo"])
        self.assertEqual(args[args.index("--channel") + 1], "test")

    def test_unsafe_channel_combinations_refused_before_fetch(self):
        cases = [
            ["--ref", "test"],
            ["--ref", "test", "--channel", "release"],
            ["--channel", "test", "--images", "foreign/backend,foreign/frontend"],
            ["--tag", "v1.2.0", "--ref", "test"],
            ["--tag", "v1.2.0", "--channel", "test"],
            ["--channel", "nightly"],
            ["--channel", "release", "--channel", "test"],
        ]
        for args in cases:
            with self.subTest(args=args):
                result = self.run_bootstrap(*args)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("FETCH ", result.stderr)

    def test_argument_boundaries_preserved(self):
        answers_path = "/srv/config/My answers 'draft' *.json"

        result = self.run_bootstrap(
            "--root", "/srv/homecloud",
            "--repo-dir", "/srv/homecloud/repo",
            "--answers", answers_path,
            "--name", "custom-cloud",
            "--no-start",
        )

        args = self.successful_args(result)
        self.assertEqual(args[0], "/srv/homecloud/repo/deploy/user/install.sh")
        self.assertEqual(args[args.index("--root") + 1], "/srv/homecloud")
        self.assertEqual(args[args.index("--answers") + 1], answers_path)
        self.assertEqual(args[args.index("--name") + 1], "custom-cloud")
        self.assertIn("--no-start", args)
        self.assertNotIn("--repo-dir", args)

    def test_missing_value_refused_before_fetch(self):
        for option in ("--tag", "--ref", "--root", "--answers", "--channel"):
            with self.subTest(option=option):
                result = self.run_bootstrap(option)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("FETCH ", result.stderr)

    def test_unknown_argument_refused_before_fetch(self):
        result = self.run_bootstrap("--unknown")
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("FETCH ", result.stderr)


class InstallerAnswersChannelTests(unittest.TestCase):
    """Проверка канала answers до изменения хоста."""

    def run_installer(self, answers, *args):
        path = Path(__file__).resolve().with_name("install.sh")
        script = path.read_text()

        boundary = (
            'py() { env -i HOME=/root PATH="$clean_path" '
            '/usr/bin/python3 -I -B "$@"; }'
        )

        harness = """
py() {
  case "$1" in
    */probe.py)
      printf '%s\\n' "$HC_TEST_PROBE" > "$3"
      ;;
    *)
      "$HC_TEST_PYTHON" -I -B "$@"
      ;;
  esac
}
"""

        self.assertEqual(script.count(boundary), 1)
        script = script.replace(boundary, harness, 1)

        # Останавливаем тест до фазы generate/apply.
        marker = "# --- Фаза 3:"
        self.assertEqual(script.count(marker), 1)
        script = script.split(marker, 1)[0]
        script += '\nprintf "SELECTED_CHANNEL=%s\\n" "$CHANNEL"\n'
        script = 'id() { printf "0\\n"; }\n' + script

        env = dict(os.environ)
        env["HC_TEST_PYTHON"] = sys.executable
        env["HC_TEST_PROBE"] = json.dumps({
            "warnings": [],
            "system": {"arch": "x86_64"},
            "docker": {
                "present": True,
                "compose_version": "5.6.0",
            },
            "network": {
                "primary_ip": "192.168.1.10",
                "listening_tcp_ports": [],
            },
            "mounts": [
                {
                    "target": "/",
                    "uuid": "ssd-uuid",
                    "serial": "SSD123",
                },
            ],
        })

        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "test answers.json"
            file.write_text(json.dumps(answers))

            return subprocess.run(
                ["sh", "-c", script, str(path),
                 "--answers", str(file), "--no-start", *args],
                cwd=path.parents[2],
                env=env,
                capture_output=True,
                text=True,
                timeout=30,
            )

    def test_channel_inferred_from_answers(self):
        for channel in ("release", "test"):
            with self.subTest(channel=channel):
                result = self.run_installer({
                    "update_channel": channel
                })
                self.assertEqual(
                    result.returncode, 0,
                    result.stdout + result.stderr,
                )
                self.assertIn(
                    "SELECTED_CHANNEL=" + channel,
                    result.stdout,
                )

    def test_explicit_matching_channel(self):
        result = self.run_installer(
            {"update_channel": "test"},
            "--channel", "test",
        )
        self.assertEqual(
            result.returncode, 0,
            result.stdout + result.stderr,
        )
        self.assertIn("SELECTED_CHANNEL=test", result.stdout)

    def test_conflicting_channel_rejected(self):
        for explicit, saved in (
            ("release", "test"),
            ("test", "release"),
        ):
            with self.subTest(explicit=explicit, saved=saved):
                result = self.run_installer(
                    {"update_channel": saved},
                    "--channel", explicit,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("SELECTED_CHANNEL=", result.stdout)

    def test_missing_or_invalid_channel_rejected(self):
        for answers in ({}, {"update_channel": "nightly"}):
            with self.subTest(answers=answers):
                result = self.run_installer(answers)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn("SELECTED_CHANNEL=", result.stdout)


class FreshInstallationTests(unittest.TestCase):
    """Проверка сохранности существующих файлов и каталогов."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)

        self.root = Path(directory.name).resolve()
        self.etc = self.root / "etc-homecloud"
        self.data = self.root / "storage"
        self.db = self.root / "postgres"
        self.tls = self.root / "tls"
        self.marker = self.root / ".homecloud-backend"
        self.runtime = self.etc / "runtime.env"

        self.owner = (os.getuid(), os.getgid())

        self.plan = {
            "dirs": {
                str(self.etc): (0o700, self.owner),
                str(self.data): (0o700, self.owner),
                str(self.db): (0o700, self.owner),
                str(self.tls): (0o700, self.owner),
            },
            "files": {
                str(self.runtime): {
                    "content": "DB_PASSWORD=original-secret\n",
                    "mode": 0o600,
                    "owner": self.owner,
                },
                str(self.marker): {
                    "content": "homecloud-v1 backend test-uuid\n",
                    "mode": 0o400,
                    "owner": self.owner,
                },
            },
            "tls": {
                "cert": str(self.tls / "fullchain.pem"),
                "key": str(self.tls / "privkey.pem"),
            },
        }

        patcher = mock.patch.object(
            generate, "ETC", str(self.etc)
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_fresh_apply_and_second_apply_refused(self):
        generate.apply_plan(self.plan)

        self.assertEqual(
            self.runtime.read_text(),
            "DB_PASSWORD=original-secret\n",
        )

        self.plan["files"][str(self.runtime)]["content"] = (
            "DB_PASSWORD=replacement-secret\n"
        )

        with self.assertRaises(generate.Refusal):
            generate.apply_plan(self.plan)

        self.assertEqual(
            self.runtime.read_text(),
            "DB_PASSWORD=original-secret\n",
        )

    def test_existing_config_preserved(self):
        self.etc.mkdir(mode=0o700)
        self.runtime.write_text("existing-secret\n")
        original = self.runtime.stat()

        with self.assertRaises(generate.Refusal):
            generate.apply_plan(self.plan)

        self.assertEqual(
            self.runtime.read_text(), "existing-secret\n"
        )
        self.assertEqual(
            self.runtime.stat().st_ino, original.st_ino
        )
        self.assertEqual(
            self.runtime.stat().st_mode, original.st_mode
        )
        self.assertFalse(self.data.exists())
        self.assertFalse(self.marker.exists())

    def test_existing_data_refused_before_config_write(self):
        for directory in (self.data, self.db):
            with self.subTest(directory=directory):
                directory.mkdir(mode=0o755)

                existing = directory / "important-data"
                existing.write_bytes(b"user-data")

                original = directory.stat()

                with self.assertRaises(generate.Refusal):
                    generate.apply_plan(self.plan)

                self.assertFalse(self.etc.exists())
                self.assertFalse(self.marker.exists())
                self.assertEqual(
                    existing.read_bytes(), b"user-data"
                )
                self.assertEqual(
                    directory.stat().st_mode, original.st_mode
                )

                existing.unlink()
                directory.rmdir()

    def test_existing_empty_managed_directory_refused(self):
        self.data.mkdir()

        with self.assertRaises(generate.Refusal):
            generate.apply_plan(self.plan)

        self.assertFalse(self.etc.exists())

    def test_existing_marker_refused(self):
        self.marker.write_text("old-volume-marker\n")

        with self.assertRaises(generate.Refusal):
            generate.apply_plan(self.plan)

        self.assertEqual(
            self.marker.read_text(), "old-volume-marker\n"
        )
        self.assertFalse(self.etc.exists())

    def test_existing_tls_artifact_refused(self):
        self.tls.mkdir()
        key = self.tls / "privkey.pem"
        key.write_bytes(b"existing-private-key")

        with self.assertRaises(generate.Refusal):
            generate.apply_plan(self.plan)

        self.assertEqual(
            key.read_bytes(), b"existing-private-key"
        )
        self.assertFalse(self.etc.exists())

        # Проверяем непосредственно TLS boundary:
        # openssl не должен быть запущен.
        with mock.patch.object(
            generate.subprocess, "run"
        ) as run:
            with self.assertRaises(generate.Refusal):
                generate.create_tls(self.plan["tls"])
            run.assert_not_called()

    def test_symlink_parent_refused(self):
        real = self.root / "real"
        real.mkdir()

        link = self.root / "linked"
        link.symlink_to(real, target_is_directory=True)

        self.plan["dirs"][str(link / "data")] = (
            0o700, self.owner
        )

        with self.assertRaises(generate.Refusal):
            generate.apply_plan(self.plan)

        self.assertFalse(self.etc.exists())
        self.assertFalse((real / "data").exists())

    def test_dangling_symlink_target_refused(self):
        self.data.symlink_to(self.root / "missing")

        with self.assertRaises(generate.Refusal):
            generate.apply_plan(self.plan)

        self.assertTrue(self.data.is_symlink())
        self.assertFalse(self.etc.exists())

    def test_existing_file_never_truncated(self):
        self.marker.write_text("original\n")

        with self.assertRaises(FileExistsError):
            generate.write_file(
                str(self.marker),
                "replacement\n",
                0o600,
                self.owner,
            )

        self.assertEqual(
            self.marker.read_text(), "original\n"
        )

    def test_concurrent_reservation_refused(self):
        # Имитируем появление ETC сразу после read-only admission.
        original_check = generate.assert_fresh_install

        def competing_installer(plan):
            original_check(plan)
            self.etc.mkdir(mode=0o700)
            self.runtime.write_text("other-installer\n")

        with mock.patch.object(
            generate,
            "assert_fresh_install",
            side_effect=competing_installer,
        ):
            with self.assertRaises(generate.Refusal):
                generate.apply_plan(self.plan)

        self.assertEqual(
            self.runtime.read_text(), "other-installer\n"
        )
        self.assertFalse(self.data.exists())
        self.assertFalse(self.marker.exists())


class HostAdmissionTests(unittest.TestCase):
    """Read-only disk admission before any installation writes."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)

        self.root = Path(directory.name).resolve()
        self.ssd = self.root / "ssd"
        self.hdd = self.root / "hdd"

        self.ssd.mkdir()
        self.hdd.mkdir()

        self.inventory = {
            "ssd": {
                "mount": str(self.ssd),
                "uuid": "uuid-ssd",
                "data": str(self.ssd / "homecloud/postgres"),
            },
            "hdd": {
                "mount": str(self.hdd),
                "uuid": "uuid-hdd",
                "data": str(self.hdd / "homecloud/storage"),
            },
        }

        def findmnt(*args):
            target = args[args.index("--target") + 1]

            for disk in self.inventory.values():
                if target == disk["mount"]:
                    return json.dumps({
                        "filesystems": [{
                            "target": disk["mount"],
                            "uuid": disk["uuid"],
                        }],
                    })

            raise AssertionError("Unexpected mount query: " + target)

        self.preflight = SimpleNamespace(
            check_disk=mock.Mock(
                side_effect=["/dev/sda", "/dev/sdb"]
            ),
            host_findmnt=mock.Mock(side_effect=findmnt),
        )

    def check(self):
        generate.check_host_disks(
            self.inventory,
            self.preflight,
        )

    def test_distinct_disks_and_future_paths_accepted(self):
        self.check()

        self.assertEqual(
            self.preflight.check_disk.call_args_list,
            [
                mock.call(self.inventory["ssd"], "db"),
                mock.call(self.inventory["hdd"], "backend"),
            ],
        )
        self.assertEqual(
            self.preflight.host_findmnt.call_count, 2
        )
        self.assertEqual(list(self.ssd.iterdir()), [])
        self.assertEqual(list(self.hdd.iterdir()), [])

    def test_real_preflight_disk_contract(self):
        preflight = generate.load_host_preflight()

        devices = {}

        for role, letter in (("ssd", "a"), ("hdd", "b")):
            disk = self.inventory[role]

            disk.update({
                "serial": "SERIAL-" + letter,
                "min_free_bytes": 1024,
                "min_free_inodes": 100,
            })

            devices["/dev/sd" + letter + "1"] = {
                "path": "/dev/sd" + letter,
                "type": "disk",
                "serial": disk["serial"],
                "tran": "sata",
                "rota": role == "hdd",
                "wwn": "wwn-" + letter,
            }

        def command(*args):
            if args[0] == "findmnt":
                self.assertEqual(args[1:3], ("--task", "1"))
                target = args[args.index("--target") + 1]

                for role, letter in (("ssd", "a"), ("hdd", "b")):
                    disk = self.inventory[role]

                    if target == disk["mount"]:
                        return json.dumps({
                            "filesystems": [{
                                "target": target,
                                "uuid": disk["uuid"],
                                "source": "/dev/sd" + letter + "1",
                                "fstype": "ext4",
                                "options": "rw,relatime",
                                "fsroot": "/",
                            }],
                        })

            if args[0] == "lsblk":
                source = args[-1]
                return json.dumps({
                    "blockdevices": [{
                        "path": source,
                        "type": "part",
                        "children": [devices[source]],
                    }],
                })

            raise AssertionError("Unexpected command: " + repr(args))

        capacity = SimpleNamespace(
            f_bavail=1000000,
            f_frsize=4096,
            f_favail=1000000,
        )

        with mock.patch.object(preflight, "command", side_effect=command):
            with mock.patch.object(
                preflight.os, "statvfs", return_value=capacity
            ):
                generate.check_host_disks(
                    self.inventory, preflight
                )

                # Неверный serial обязан отклонить настоящий preflight.
                self.inventory["hdd"]["serial"] = "WRONG-SERIAL"

                with self.assertRaises(preflight.Refusal):
                    generate.check_host_disks(
                        self.inventory, preflight
                    )

        self.assertEqual(list(self.ssd.iterdir()), [])
        self.assertEqual(list(self.hdd.iterdir()), [])

    def test_same_physical_device_refused(self):
        self.preflight.check_disk.side_effect = [
            "/dev/sda", "/dev/sda"
        ]

        with self.assertRaisesRegex(
            generate.Refusal, "different physical disks"
        ):
            self.check()

        self.preflight.host_findmnt.assert_not_called()

    def test_same_filesystem_uuid_refused(self):
        self.inventory["hdd"]["uuid"] = "uuid-ssd"

        with self.assertRaisesRegex(
            generate.Refusal, "different filesystem UUIDs"
        ):
            self.check()

        self.preflight.check_disk.assert_not_called()

    def test_overlapping_data_directories_refused(self):
        self.inventory["hdd"]["data"] = (
            self.inventory["ssd"]["data"] + "/storage"
        )

        with self.assertRaisesRegex(
            generate.Refusal, "data directories overlap"
        ):
            self.check()

        self.preflight.check_disk.assert_not_called()

    def test_wrong_effective_mount_refused(self):
        self.preflight.host_findmnt.side_effect = None
        self.preflight.host_findmnt.return_value = json.dumps({
            "filesystems": [{
                "target": str(self.hdd),
                "uuid": "uuid-hdd",
            }],
        })

        with self.assertRaisesRegex(
            generate.Refusal, "different mount"
        ):
            self.check()

        self.assertEqual(list(self.ssd.iterdir()), [])
        self.assertEqual(list(self.hdd.iterdir()), [])

    def test_nested_mount_refused(self):
        nested = self.ssd / "homecloud"
        nested.mkdir()

        self.preflight.host_findmnt.side_effect = None
        self.preflight.host_findmnt.return_value = json.dumps({
            "filesystems": [{
                "target": str(nested),
                "uuid": "uuid-other",
            }],
        })

        with self.assertRaisesRegex(
            generate.Refusal, "different mount"
        ):
            self.check()

        self.assertFalse((nested / "postgres").exists())

    def test_untrusted_parent_refused(self):
        plan = {
            "dirs": {"/srv/homecloud": (0o700, (0, 0))},
            "files": {},
            "tls": {
                "cert": "/srv/homecloud/tls/cert",
                "key": "/srv/homecloud/tls/key",
            },
        }

        def lstat(path):
            if str(path) == "/":
                return SimpleNamespace(
                    st_uid=0, st_mode=0o40755
                )

            if str(path) == "/srv":
                return SimpleNamespace(
                    st_uid=1000, st_mode=0o40777
                )

            raise FileNotFoundError(str(path))

        with mock.patch.object(Path, "lstat", lstat):
            with mock.patch.object(
                generate.os, "listxattr",
                return_value=[],
                create=True,
            ):
                with self.assertRaisesRegex(
                    generate.Refusal, "untrusted install parent"
                ):
                    generate.check_trusted_parents(plan)

    def test_main_never_applies_after_admission_failure(self):
        answers_path = self.root / "answers.json"
        answers_path.write_text(json.dumps(answers(
            project_root=str(Path(generate.__file__).resolve().parents[2]),
            update_channel="test",
        )))

        with mock.patch.object(
            sys, "argv",
            ["generate.py", "--answers", str(answers_path),
             "--mode", "apply"],
        ):
            with mock.patch.object(
                generate.os, "geteuid", return_value=0
            ):
                with mock.patch.object(
                    generate, "build", return_value={}
                ):
                    with mock.patch.object(
                        generate, "assert_host_admission",
                        side_effect=generate.Refusal(
                            "test disk refusal"
                        ),
                    ) as admission:
                        with mock.patch.object(
                            generate, "apply_plan"
                        ) as apply:
                            with mock.patch.object(
                                generate, "create_tls"
                            ) as tls:
                                with mock.patch.object(sys, "stderr"):
                                    self.assertEqual(generate.main(), 2)

                                admission.assert_called_once()
                                apply.assert_not_called()
                                tls.assert_not_called()


class InstallerDockerAuthorityTests(unittest.TestCase):
    def test_installer_never_builds_application_images(self):
        source = Path(__file__).with_name("install.sh").read_text()

        self.assertIn(
            "compose_release up -d --no-build --wait",
            source,
        )

    def test_compose_uses_fixed_local_authority(self):
        installer = Path(__file__).with_name("install.sh")
        source = installer.read_text()

        start = source.index("\ncompose() {\n")
        end = source.index("\ncompose_release() {\n", start)
        function = source[start:end]

        # Capture exact argv of the actual installer shell function.
        # The env command is replaced, so no Docker call is made.
        harness = """
env() {
  "$HC_TEST_PYTHON" -c 'import json,sys; print(json.dumps(sys.argv[1:]))' "$@"
}
project_root=/opt/homecloud/repo
clean_path=/usr/sbin:/usr/bin:/sbin:/bin
"""

        env = dict(os.environ)
        env["HC_TEST_PYTHON"] = sys.executable
        env["DOCKER_HOST"] = "ssh://untrusted"
        env["DOCKER_CONTEXT"] = "untrusted"

        result = subprocess.run(
            ["sh", "-c", harness + function + "\ncompose pull\n"],
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )

        self.assertEqual(result.returncode, 0, result.stderr)

        self.assertEqual(
            json.loads(result.stdout),
            [
                "-i",
                "HOME=/root",
                "PATH=/usr/sbin:/usr/bin:/sbin:/bin",
                "docker",
                "--config", "/etc/homecloud/docker",
                "--host", "unix:///var/run/docker.sock",
                "compose",
                "--project-directory", "/opt/homecloud/repo",
                "--env-file", "/etc/homecloud/runtime.env",
                "pull",
            ],
        )

        self.assertEqual(
            source.count("py deploy/linux/preflight.py --user-installer"),
            2,
        )


class ReleaseInstallationIdentityTests(unittest.TestCase):
    def test_test_channel_does_not_require_release_evidence(self):
        root = Path(generate.__file__).resolve().parents[2]

        config = answers(
            project_root=str(root),
            update_channel="test",
        )

        with mock.patch.object(
            generate, "load_release_bootstrap",
            side_effect=AssertionError("Unexpected RELEASE verifier"),
        ):
            generate.assert_install_identity(config, root)

    def test_project_root_override_rejected(self):
        root = Path(generate.__file__).resolve().parents[2]

        for channel in ("release", "test"):
            with self.subTest(channel=channel):
                config = answers(
                    project_root="/foreign/repo",
                    update_channel=channel,
                )

                with self.assertRaisesRegex(
                    generate.Refusal, "actual installer checkout"
                ):
                    generate.assert_install_identity(config, root)

    def test_runtime_environment_injection_rejected(self):
        fields = (
            "backend_image",
            "frontend_image",
            "tls_cert_dir",
            "acme_webroot_dir",
            "ingress_subnet",
            "ingress_proxy_ip",
            "backend_proxy_subnet",
            "frontend_proxy_ip",
        )

        for field in fields:
            for suffix in (
                "\nRELEASE_BACKEND_IMAGE=foreign/backend",
                "\rRELEASE_FRONTEND_IMAGE=foreign/frontend",
                "${UNTRUSTED_IMAGE}",
                "\x00",
                "#comment",
            ):
                with self.subTest(field=field, suffix=suffix):
                    config = answers()
                    config[field] += suffix

                    with self.assertRaises(generate.Refusal):
                        generate.build(config)

    def test_main_never_applies_after_identity_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "answers.json"
            path.write_text(json.dumps(answers()))

            with mock.patch.object(
                sys, "argv",
                ["generate.py", "--answers", str(path),
                 "--mode", "apply"],
            ):
                with mock.patch.object(
                    generate.os, "geteuid", return_value=0
                ):
                    with mock.patch.object(
                        generate, "assert_host_admission"
                    ) as admission:
                        with mock.patch.object(
                            generate, "apply_plan"
                        ) as apply:
                            with mock.patch.object(
                                generate, "create_tls"
                            ) as tls:
                                with mock.patch.object(sys, "stderr"):
                                    self.assertEqual(generate.main(), 2)

                                admission.assert_not_called()
                                apply.assert_not_called()
                                tls.assert_not_called()

    def test_direct_release_cli_override_rejected(self):
        harness = InstallerAnswersChannelTests()

        result = harness.run_installer(
            {"update_channel": "release"},
            "--channel", "release",
            "--images", "foreign/backend,foreign/frontend",
        )

        self.assertNotEqual(result.returncode, 0)
        self.assertIn("--images", result.stderr)
        self.assertNotIn("SELECTED_CHANNEL=", result.stdout)


class UploadActivationTests(unittest.TestCase):
    options = ['/srv/upload', 'upload-uuid', 'SSD-UPLOAD', '4096', '100']
    binding = {'host_directory': '/srv/upload/homecloud-upload',
               'container_path': '/ssd', 'mount_source': '/dev/sdc1',
               'filesystem_root': '/homecloud-upload', 'filesystem_type': 'ext4'}

    def admission(self, check=None, enable=None, refusal=False):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'answers.json'
            path.write_text(json.dumps(answers()))
            flags = []
            if check is not None:
                flags += ['--check-upload-ssd'] + check
            if enable is not None:
                flags += ['--enable-upload-ssd'] + enable
            argv = ['generate.py', '--answers', str(path), '--mode', 'apply'] + flags
            with mock.patch.object(sys, 'argv', argv), \
                    mock.patch.object(generate.os, 'geteuid', return_value=0), \
                    mock.patch.object(generate.platform, 'machine', return_value='x86_64'), \
                    mock.patch.object(generate.platform, 'system', return_value='Linux'), \
                    mock.patch.object(generate, 'assert_install_identity'), \
                    mock.patch.object(generate, 'assert_fresh_install') as fresh, \
                    mock.patch.object(generate, 'check_trusted_parents', side_effect=(
                        [None, generate.Refusal('SSD parent')] if refusal else None)) as parents, \
                    mock.patch.object(generate, 'check_host_disks') as base, \
                    mock.patch.object(generate, 'assess_upload_disk', return_value=self.binding) as assess, \
                    mock.patch.object(generate, 'apply_plan') as apply, \
                    mock.patch.object(generate, 'create_tls') as tls, \
                    mock.patch.object(sys, 'stdout'), mock.patch.object(sys, 'stderr') as stderr:
                result = generate.main()
                diagnostic_output = ''.join(
                    str(call.args[0])
                    for call in stderr.write.call_args_list
                    if call.args
                )
                self.assertEqual(
                    'Буфер загрузок останется выключенным.' in diagnostic_output,
                    check is not None,
                )
                base.assert_called_once()
                if check is not None or enable is not None:
                    assess.assert_called_once()
                else:
                    assess.assert_not_called()
                self.assertEqual(fresh.call_count, 2 if enable is not None else 1)
                self.assertEqual(parents.call_count, 2 if enable is not None else 1)
                if refusal:
                    self.assertEqual(result, 2)
                    apply.assert_not_called()
                    tls.assert_not_called()
                    return
                self.assertEqual(result, 0)
                apply.assert_called_once()
                tls.assert_called_once()
                return apply.call_args.args[0]

    def test_explicit_enable_reaches_apply(self):
        plan = self.admission(enable=self.options)
        inventory = json.loads(plan['files']['/etc/homecloud/host-disks.json']['content'])
        self.assertEqual(inventory['upload']['data'], self.binding['host_directory'])
        self.assertIn('/etc/homecloud/upload-ssd.compose.json', plan['files'])
        self.assertIn('/etc/homecloud/startup-upload.gate', plan['files'])

    def test_check_and_default_remain_off(self):
        for plan in (self.admission(), self.admission(check=self.options)):
            inventory = json.loads(plan['files']['/etc/homecloud/host-disks.json']['content'])
            self.assertNotIn('upload', inventory)
            self.assertNotIn('/etc/homecloud/upload-ssd.compose.json', plan['files'])
            self.assertNotIn('/etc/homecloud/startup-upload.gate', plan['files'])

    def test_expanded_plan_refused_before_apply(self):
        self.admission(enable=self.options, refusal=True)

    def test_invalid_activation_cli(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'answers.json'
            path.write_text(json.dumps(answers()))
            flag = ['--enable-upload-ssd'] + self.options
            check = ['--check-upload-ssd'] + self.options
            for mode, flags in [('plan', flag), ('apply', flag + flag),
                                ('apply', check + check), ('apply', flag + check)]:
                with self.subTest(mode=mode, flags=flags[:1]):
                    argv = ['generate.py', '--answers', str(path), '--mode', mode] + flags
                    with mock.patch.object(sys, 'argv', argv), \
                            mock.patch.object(generate, 'apply_plan') as apply, \
                            mock.patch.object(sys, 'stderr'):
                        try:
                            code = generate.main()
                        except SystemExit as error:
                            code = error.code
                        self.assertEqual(code, 2)
                        apply.assert_not_called()

    def test_exact_compose_argv_for_every_mode(self):
        source = Path(__file__).with_name('install.sh').read_text()
        function = source.split('\ncompose_release() {\n', 1)[1].split(
            '# --- Фаза 4:', 1)[0]
        harness = """
set -eu
compose() { "$HC_TEST_PYTHON" -c 'import json,sys; print(json.dumps(sys.argv[1:]))' "$@"; }
project_root=/opt/homecloud/repo
SIGNED=$1
UPLOAD_SSD_MODE=$2
shift 2
"""
        for signed in ('0', '1'):
            for mode in ('off', 'check', 'enable'):
                with self.subTest(signed=signed, mode=mode):
                    result = subprocess.run(
                        ['sh', '-c', harness + '\ncompose_release() {\n' + function +
                         '\ncompose_release "$@"\n', 'fixture', signed, mode,
                         'run', '--rm', 'backend', 'literal arg'],
                        env=dict(os.environ, HC_TEST_PYTHON=sys.executable),
                        capture_output=True, text=True, timeout=10)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    expected = ['-f', '/opt/homecloud/repo/docker-compose.yml',
                                '-f', '/opt/homecloud/repo/docker-compose.production.yml']
                    if signed == '1':
                        expected += ['-f', '/opt/homecloud/repo/docker-compose.production-updates.yml']
                    if mode == 'enable':
                        expected += ['-f', '/etc/homecloud/upload-ssd.compose.json']
                    self.assertEqual(json.loads(result.stdout), expected +
                                     ['run', '--rm', 'backend', 'literal arg'])

    def test_interactive_default_off_and_explicit_choice(self):
        source = Path(__file__).with_name('install.sh').read_text()
        function = source.split('\nchoose_upload_ssd() {\n', 1)[1].split(
            '\nchoose_upload_ssd\n', 1)[0]
        harness = """
set -eu
UPLOAD_SSD_MODE=off
MODE=interactive
HAVE_TTY=1
ANSWERS_OVERRIDE=''
fail() { echo "$*" >&2; exit 1; }
ask() { IFS= read -r reply || return 1; printf '%s\\n' "${reply:-$2}"; }
"""
        for replies, expected in [('\n', 'off'), ('y\n/srv/upload\nuuid\nSERIAL\n\n\n', 'enable')]:
            result = subprocess.run(['sh', '-c', harness + '\nchoose_upload_ssd() {\n' +
                                     function + '\nchoose_upload_ssd\necho "$UPLOAD_SSD_MODE"\n'],
                                    input=replies, capture_output=True, text=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), expected)

    def test_apply_plan_dispatches_ssd_paths_only_to_pinned_provisioner(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            etc = str(root / 'etc-homecloud')
            data = str(root / 'upload')
            marker = data + '/.homecloud-storage-identity'
            inventory_path = etc + '/host-disks.json'
            owner = (os.getuid(), os.getgid())
            plan = {'dirs': {etc: (0o700, owner), data: (0o700, owner)},
                    'files': {inventory_path: {'content': '{"upload": {}}',
                                              'mode': 0o600, 'owner': owner},
                              marker: {'content': 'fixture', 'mode': 0o600, 'owner': owner}},
                    'tls': {'cert': etc + '/cert', 'key': etc + '/key'}}
            def provision(candidate, inventory):
                self.assertIs(candidate, plan)
                self.assertIn('upload', inventory)
                Path(data).mkdir()
                Path(marker).write_text('pinned')
                return data, marker
            with mock.patch.object(generate, 'ETC', etc), \
                    mock.patch.object(generate, 'provision_upload_data', side_effect=provision) as create:
                created = generate.apply_plan(plan)
            create.assert_called_once()
            self.assertEqual(Path(marker).read_text(), 'pinned')
            self.assertIn(data, created)
            self.assertIn(marker, created)
            self.assertEqual(json.loads(Path(inventory_path).read_text()), {'upload': {}})

    def test_pinned_mount_refuses_wrong_device_before_directory_creation(self):
        p = generate.load_host_preflight()
        with tempfile.TemporaryDirectory() as directory:
            mount = str(Path(directory).resolve())
            disk = {'mount': mount, 'uuid': 'upload-uuid', 'serial': 'SSD-UPLOAD',
                    'min_free_bytes': 4096, 'min_free_inodes': 100}
            binding = dict(self.binding, host_directory=mount + '/homecloud-upload')
            plan = generate.add_upload_artifacts(generate.build(answers()), p, disk, binding)
            inventory = json.loads(plan['files']['/etc/homecloud/host-disks.json']['content'])
            real_stat = os.stat
            def fake_stat(path, *args, **kwargs):
                if str(path) == '/dev/sdc1':
                    return SimpleNamespace(st_mode=0o060000, st_rdev=real_stat(mount).st_dev + 1)
                return real_stat(path, *args, **kwargs)
            with mock.patch.object(generate, 'load_host_preflight', return_value=p), \
                    mock.patch.object(p, 'check_upload_mount', return_value=binding), \
                    mock.patch.object(generate.os, 'stat', side_effect=fake_stat):
                with self.assertRaises(generate.Refusal):
                    generate.provision_upload_data(plan, inventory)
            self.assertFalse(Path(binding['host_directory']).exists())

    def test_pinned_mount_creates_exact_marker(self):
        p = generate.load_host_preflight()
        with tempfile.TemporaryDirectory() as directory:
            mount = str(Path(directory).resolve())
            disk = {'mount': mount, 'uuid': 'upload-uuid', 'serial': 'SSD-UPLOAD',
                    'min_free_bytes': 4096, 'min_free_inodes': 100}
            binding = dict(self.binding, host_directory=mount + '/homecloud-upload')
            plan = generate.add_upload_artifacts(generate.build(answers()), p, disk, binding)
            inventory = json.loads(plan['files']['/etc/homecloud/host-disks.json']['content'])
            real_stat = os.stat
            def fake_stat(path, *args, **kwargs):
                if str(path) == '/dev/sdc1':
                    return SimpleNamespace(st_mode=0o060000, st_rdev=real_stat(mount).st_dev)
                return real_stat(path, *args, **kwargs)
            with mock.patch.object(generate, 'load_host_preflight', return_value=p), \
                    mock.patch.object(p, 'check_upload_mount', return_value=binding), \
                    mock.patch.object(generate.os, 'stat', side_effect=fake_stat), \
                    mock.patch.object(generate.os, 'fchown'), \
                    mock.patch.object(generate.os, 'fsync'):
                data, marker = generate.provision_upload_data(plan, inventory)
                with self.assertRaises(generate.Refusal):
                    generate.provision_upload_data(plan, inventory)
            self.assertEqual(data, binding['host_directory'])
            self.assertEqual(Path(marker).read_bytes(), p.UPLOAD_MARKER)
            self.assertEqual(Path(data).stat().st_mode & 0o777, 0o700)
            self.assertEqual(Path(marker).stat().st_mode & 0o777, 0o600)


class SSDTestInstallerArmingTests(unittest.TestCase):
    def test_only_successfully_bound_signed_ssd_test_arms_worker_units(self):
        installer = Path(__file__).with_name('install.sh').read_text()
        phase = installer.split('# --- Фаза 7:', 1)[1].split('\n', 1)[1].split('# --- Фаза 8:', 1)[0]
        prelude = (
            'say() { :; }\n'
            'py() { printf "bootstrap:%s\\n" "$2"; return "$BOOTSTRAP_STATUS"; }\n'
            'systemctl() { printf "systemctl:%s\\n" "$*"; }\n'
        )
        for channel, mode, signed, status, expected in (
                ('test', 'enable', 1, 0, 'test'),
                ('test', 'enable', 1, 1, 'failed-test'),
                ('release', 'enable', 1, 0, 'release'),
                ('release', 'enable', 1, 1, 'failed-release'),
                ('test', 'enable', 0, 0, 'disabled'),
                ('release', 'off', 1, 0, 'legacy')):
            with self.subTest(channel=channel, mode=mode, signed=signed, status=status):
                import subprocess
                run = subprocess.run(
                    ['sh', '-ec', prelude + phase], check=True, capture_output=True, text=True,
                    env={'START': '1', 'SIGNED': str(signed), 'CHANNEL': channel,
                         'UPLOAD_SSD_MODE': mode, 'BOOTSTRAP_STATUS': str(status)})
                if expected == 'disabled':
                    self.assertEqual(run.stdout, '')
                elif expected == 'failed-release':
                    self.assertEqual(run.stdout, 'bootstrap:bootstrap\n')
                elif expected == 'failed-test':
                    self.assertEqual(run.stdout, 'bootstrap:bootstrap-ssd-test\n')
                else:
                    self.assertTrue(run.stdout.startswith(
                        'bootstrap:bootstrap-ssd-test\n' if expected == 'test' else 'bootstrap:bootstrap\n'))
                    self.assertIn('homecloud-user-update.path', run.stdout)
                    self.assertIn('homecloud-user-update-archive.timer', run.stdout)


if __name__ == '__main__':
    unittest.main()
