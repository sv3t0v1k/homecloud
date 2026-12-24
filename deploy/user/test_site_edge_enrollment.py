"""Read-only qualification for first standalone edge enrollment after upgrade."""
from contextlib import ExitStack
import hashlib
import importlib.util
import json
import runpy
import sys
from pathlib import Path
import tempfile
import unittest
from unittest import mock

SPEC = importlib.util.spec_from_file_location('update_worker', Path(__file__).with_name('update-worker.py'))
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)

MANIFEST = 'a' * 64
RUNTIME = 'b' * 64
IMAGE = 'sha256:' + 'c' * 64
CONFIG_IMAGE = 'sha256:' + 'd' * 64
REF = 'ghcr.io/sv3t0v1k/homecloud-sec03-ingress@' + IMAGE
CONTAINER = 'e' * 64
PORTS = [
    {'host_ip': '192.168.3.120', 'target': 80, 'published': '8080', 'protocol': 'tcp', 'mode':'ingress'},
    {'host_ip': '192.168.3.120', 'target': 443, 'published': '8443', 'protocol': 'tcp', 'mode':'ingress'},
]
BINDINGS = {str(p['target']) + '/tcp': [{'HostIp': p['host_ip'], 'HostPort': p['published']}]
            for p in PORTS}
VALUES = dict(PUBLIC_HOST='hc.example', PUBLIC_BIND_IP='192.168.3.120',
              PUBLIC_HTTP_PORT='8080', PUBLIC_HTTPS_PORT='8443')
CONFIG = dict(public_host='hc.example', https_port=8443)
ASSETS = ('deploy/site-edge/maintenance_contract.py', 'deploy/site-edge/maintenance.html',
          'deploy/site-edge/maintenance.json')


def release_lock():
    return {'format': 'homecloud-ci-candidate-v1', 'manifest_sha256': MANIFEST,
            'source_files': {p:'f'*64 for p in ASSETS},
            'production_qualification': {'runtime': {'ingress': {
                'platform_digest': IMAGE, 'config_digest': CONFIG_IMAGE}}}}


class SiteEdgeEnrollmentTest(unittest.TestCase):
    def test_exact_signed_ingress_digest_and_config_and_signed_assets_required(self):
        lock = release_lock()
        self.assertEqual(worker.site_edge_signed_ingress(lock, REF, CONFIG_IMAGE),
                         {p: 'f'*64 for p in ASSETS})
        with self.assertRaises(worker.Refusal):
            worker.site_edge_signed_ingress(lock, REF.replace(IMAGE, 'sha256:'+'1'*64), CONFIG_IMAGE)
        with self.assertRaises(worker.Refusal):
            worker.site_edge_signed_ingress(lock, REF, 'sha256:'+'1'*64)
        old = release_lock(); old['source_files'] = {}
        with self.assertRaises(worker.Refusal):
            worker.site_edge_signed_ingress(old, REF, CONFIG_IMAGE)
        with self.assertRaises(worker.Refusal):
            worker.site_edge_signed_ingress(lock, 'ghcr.io/other/ingress@'+IMAGE, CONFIG_IMAGE)

    def test_assets_are_in_signed_test_and_release_source_but_not_legacy_extraction(self):
        root = Path(__file__).resolve().parents[2]
        sys.path.insert(0, str(root / 'scripts/ci'))
        try:
            release = runpy.run_path(str(root / 'scripts/ci/release.py'))
            bundle = runpy.run_path(str(root / 'scripts/ci/test-bundle.py'))
        finally:
            sys.path.pop(0)
        bootstrap = runpy.run_path(str(root / 'deploy/user/bootstrap.py'))
        self.assertTrue(set(ASSETS) <= set(release['SOURCE_PATHS']))
        self.assertTrue(set(ASSETS) <= set(bundle['REQUIRED_SOURCE_PATHS']))
        self.assertFalse(set(ASSETS) & set(release['USER_DEPLOYMENT_PATHS']))
        sources = {p: 'f'*64 for p in (*worker.USER_DEPLOYMENT_PATHS, *worker.UPGRADE_PATHS, *ASSETS)}
        self.assertEqual(bootstrap['deployment_paths']({'source_files': sources}),
                         worker.USER_DEPLOYMENT_PATHS + worker.UPGRADE_PATHS)

    def test_asset_bytes_match_all_signed_hashes_and_no_missing_or_extra_files(self):
        root = Path(__file__).resolve().parents[2]
        assets = {name:(root/name).read_bytes() for name in ASSETS}
        signed = {name:hashlib.sha256(payload).hexdigest() for name,payload in assets.items()}
        worker.verify_site_edge_asset_bytes(signed, assets)
        for changed in ({**assets, ASSETS[0]:b'tampered'}, {ASSETS[0]:assets[ASSETS[0]]},
                        {**assets, 'unexpected':b'file'}):
            with self.assertRaises(worker.Refusal):
                worker.verify_site_edge_asset_bytes(signed, changed)
        with self.assertRaises(worker.Refusal):
            worker.verify_site_edge_asset_bytes({**signed, ASSETS[0]:'garbage'}, assets)

    def test_embedded_capsule_is_exact_signed_source_without_network(self):
        root = Path(__file__).resolve().parents[2]
        expected = {name:(root/name).read_bytes() for name in ASSETS}
        signed = {name:hashlib.sha256(payload).hexdigest() for name,payload in expected.items()}
        self.assertEqual(worker.site_edge_embedded_capsule(signed), expected)
        signed[ASSETS[0]] = 'e'*64
        with self.assertRaises(worker.Refusal):
            worker.site_edge_embedded_capsule(signed)

    def setup_materialization(self):
        self.setup_qualification()
        root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        config_path = root / 'update-worker.json'
        self.stack.enter_context(mock.patch.object(worker, 'CONFIG_PATH', config_path))
        # Only the temporary fixture's external /tmp ancestor is not a trusted
        # /etc ancestor. All capsule directories/files use real validators.
        self.stack.enter_context(mock.patch.object(worker, 'verify_deployment_parents'))
        self.stack.enter_context(mock.patch.object(worker, 'ROOT_UID', __import__('os').getuid()))
        self.stack.enter_context(mock.patch.object(worker, 'ROOT_GID', __import__('os').getgid()))
        source = Path(__file__).resolve().parents[2]
        assets = {name:(source/name).read_bytes() for name in ASSETS}
        self.lock['source_files'] = {name:hashlib.sha256(payload).hexdigest() for name,payload in assets.items()}
        proof = self.call()
        return root, assets, proof

    def test_atomic_capsule_materialization_is_idempotent_and_exact(self):
        root, assets, proof = self.setup_materialization()
        destination = worker.materialize_site_edge_capsule(CONFIG, object(), (3,4), proof)
        self.assertEqual(destination, root/'site-edge'/'capsules'/MANIFEST)
        self.assertEqual({p.name:p.read_bytes() for p in destination.iterdir()},
                         {Path(name).name:payload for name,payload in assets.items()})
        inode = destination.stat().st_ino
        self.assertEqual(worker.materialize_site_edge_capsule(CONFIG, object(), (3,4), proof), destination)
        self.assertEqual(destination.stat().st_ino, inode)
        # A corrupt already-published generation must not be overwritten.
        file = destination/'maintenance.html'; file.write_bytes(b'changed')
        with self.assertRaises(worker.Refusal):
            worker.materialize_site_edge_capsule(CONFIG, object(), (3,4), proof)
        self.assertEqual(file.read_bytes(), b'changed')

    def test_no_capsule_on_stale_authority_or_failed_stage_write(self):
        root, _, proof = self.setup_materialization()
        with self.assertRaises(worker.Refusal):
            worker.materialize_site_edge_capsule(CONFIG, object(), (3,4), {**proof,'manifest_sha256':'5'*64})
        self.assertFalse((root/'site-edge').exists())
        original = worker.write_private_file
        def fail_second(path, payload, *args, **kwargs):
            if path.name == 'maintenance.html': raise OSError('fixture stage interrupted')
            return original(path, payload, *args, **kwargs)
        with mock.patch.object(worker, 'write_private_file', side_effect=fail_second), self.assertRaises(OSError):
            worker.materialize_site_edge_capsule(CONFIG, object(), (3,4), proof)
        directory = root/'site-edge'/'capsules'
        self.assertFalse((directory/MANIFEST).exists())
        self.assertFalse(list(directory.iterdir()))
        self.assertTrue(worker.materialize_site_edge_capsule(CONFIG, object(), (3,4), proof).is_dir())

    def test_test_bundle_uses_its_signed_artifact_not_release_fallback(self):
        lock = release_lock(); lock['format'] = 'homecloud-test-bundle-v1'
        lock['runtime'] = {'ingress': {'reference': REF, 'platform_digest': IMAGE,
                                      'config_digest': CONFIG_IMAGE}}
        self.assertEqual(worker.site_edge_signed_ingress(lock, REF, CONFIG_IMAGE),
                         {p:'f'*64 for p in ASSETS})
        lock['runtime']['ingress']['reference'] = REF.replace('ingress', 'different')
        with self.assertRaises(worker.Refusal):
            worker.site_edge_signed_ingress(lock, REF, CONFIG_IMAGE)

    def test_only_exact_legacy_port_ownership_and_no_extra_port(self):
        expected = worker.site_edge_legacy_bindings(CONFIG, VALUES, PORTS)
        self.assertEqual(expected, BINDINGS)
        worker.verify_site_edge_legacy_bindings(expected, BINDINGS, BINDINGS)
        for ports in ([*PORTS, {'host_ip':'127.0.0.1','target':4000,'published':'4000','protocol':'tcp'}],
                      [{**PORTS[0], 'host_ip':'0.0.0.0'}, PORTS[1]],
                      [PORTS[0], {**PORTS[1], 'protocol':'udp'}],
                      [PORTS[0], {**PORTS[1], 'published':'8444'}],
                      [PORTS[0], {**PORTS[1], 'mode':'host'}],
                      [PORTS[0], {**PORTS[1], 'target':80}]):
            with self.subTest(ports=ports), self.assertRaises(worker.Refusal):
                worker.site_edge_legacy_bindings(CONFIG, VALUES, ports)
        for live in ({'80/tcp': BINDINGS['80/tcp']},
                     {**BINDINGS, '443/tcp': [{'HostIp':'0.0.0.0','HostPort':'8443'}]},
                     {**BINDINGS, '123/tcp':None}):
            with self.subTest(live=live), self.assertRaises(worker.Refusal):
                worker.verify_site_edge_legacy_bindings(expected, BINDINGS, live)

    def setup_qualification(self):
        self.stack = ExitStack(); self.addCleanup(self.stack.close)
        base = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        (base / 'status').mkdir(); (base / 'inbox').mkdir()
        self.stack.enter_context(mock.patch.object(worker, 'BASE_DIR', base))
        lock = release_lock(); self.lock = lock
        signed_bytes = b'exact signed installed generation'
        self.runtime_proof = {'manifest_sha256': MANIFEST, 'project': 'hc-prod',
                              'runtime_sha256': RUNTIME, 'upload': {'mode':'on'},
                              'containers': {'ingress': {'container_id': CONTAINER,
                                                        'image_id': CONFIG_IMAGE,
                                                        'config_hash':'8'*64}}}
        self.mocks = {}
        for name, result in dict(
            verify_ssd_rollback_locks=None, assert_no_foreign_operation=None,
            load_public_key=b'verified key', read_installed_lock=(lock, signed_bytes),
            verify_local_deployment=(lock, signed_bytes), verify_ssd_archived_success=None,
            verify_recovery_runtime=('hc-prod', RUNTIME), read_runtime_values=VALUES,
            qualify_upload_runtime=self.runtime_proof,
            render_release={'name':'hc-prod', 'services': {'ingress':{'image': REF,'ports': PORTS}}},
            compose_command=['docker','compose'],
            check_output=json.dumps(BINDINGS), verify_database_migrations=None,
            smoke_https=None,
        ).items():
            self.mocks[name] = self.stack.enter_context(mock.patch.object(worker,name,return_value=result))
        return base

    def call(self):
        return worker.qualify_site_edge_enrollment_after_update(CONFIG, object(), (3,4))

    def test_preflight_uses_archived_success_and_legacy_public_smoke_and_exact_generation(self):
        self.setup_qualification()
        proof = self.call()
        self.assertEqual(proof['manifest_sha256'], MANIFEST)
        self.assertEqual(proof['runtime_sha256'], RUNTIME)
        self.assertEqual(proof['legacy_ingress']['container_id'], CONTAINER)
        self.assertEqual(proof['legacy_ingress']['image_ref'], REF)
        self.assertEqual(proof['legacy_ingress']['bindings'], BINDINGS)
        self.mocks['verify_ssd_rollback_locks'].assert_called()
        self.mocks['verify_ssd_archived_success'].assert_called_with(MANIFEST)
        self.mocks['smoke_https'].assert_called_once()
        self.mocks['verify_database_migrations'].assert_called_once()
        self.assertEqual(self.mocks['qualify_upload_runtime'].call_count, 2)
        self.assertEqual(self.mocks['check_output'].call_count, 4)
        for call in self.mocks['check_output'].call_args_list:
            self.assertEqual(call.args[2][:3], ['docker','container','inspect'])

    def test_pending_or_unarchived_or_stale_preflight_never_certifies(self):
        base = self.setup_qualification()
        for path in (base/'status'/'current.json', base/'status'/'transaction.json',
                     base/'status'/'checkpoint-intent.json', base/'status'/'archiving.json',
                     base/'inbox'/'request.json'):
            path.symlink_to(base/'missing')  # Broken symlink still blocks admission.
            with self.assertRaises(worker.Refusal): self.call()
            path.unlink()
        self.mocks['smoke_https'].assert_not_called()
        self.mocks['verify_ssd_archived_success'].side_effect = worker.Refusal('missing archived receipt')
        with self.assertRaises(worker.Refusal): self.call()
        self.mocks['smoke_https'].assert_not_called()
        self.mocks['verify_ssd_archived_success'].side_effect = None
        self.mocks['qualify_upload_runtime'].side_effect = [self.runtime_proof,
            {**self.runtime_proof, 'runtime_sha256':'5'*64}]
        with self.assertRaises(worker.Refusal): self.call()


if __name__ == '__main__':
    unittest.main()
